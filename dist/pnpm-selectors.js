"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.SPECIFICITY = void 0;
exports.parsePnpmSelector = parsePnpmSelector;
exports.isPnpmSelectorPattern = isPnpmSelectorPattern;
exports.matchesPnpmSelector = matchesPnpmSelector;
exports.resolvePnpmDecision = resolvePnpmDecision;
exports.resolvePnpmWorkspaceDecision = resolvePnpmWorkspaceDecision;
exports.selectorMatchesAnyDep = selectorMatchesAnyDep;
/**
 * Precedence tiers for pnpm build/permission selectors (pnpm 12.11+ / 12.29+).
 * Higher numbers take precedence; ties resolve safely to `false`.
 */
const SPECIFICITY = Object.freeze({
    NONE: 0,
    GLOB: 10,
    GLOB_VERSION: 15,
    BARE: 20,
    CRATE: 30,
    GIT_REPO: 35,
    EXACT: 40,
});
exports.SPECIFICITY = SPECIFICITY;
const BARE_PKG_RE = /^(?:@[A-Za-z0-9._-]+\/)?[A-Za-z0-9._-]+$/;
const CRATE_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const SEMVER_CORE_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;
const BUILD_META_RE = /^[0-9A-Za-z.-]+$/;
const WHITESPACE_RE = /\s/;
const GIT_SHORTHAND_RE = /^(github|gitlab|bitbucket):([^/\s#]+)\/([^/\s#]+?)(?:\.git)?(?:#(.+))?$/i;
const GIT_HOST_PATH_RE = /^(github\.com|gitlab\.com|bitbucket\.org)\/([^/\s#]+)\/([^/\s#]+?)(?:\/([^/\s#]+))?$/i;
const CODELOAD_RE = /^https?:\/\/codeload\.github\.com\/([^/\s]+)\/([^/\s]+)\/tar\.gz\/([^/\s?#]+)$/i;
function invalidSelector(raw, error) {
    return {
        raw: typeof raw === 'string' ? raw : String(raw ?? ''),
        kind: 'invalid',
        name: null,
        versions: null,
        glob: null,
        crate: null,
        git: null,
        tarball: null,
        isPattern: false,
        valid: false,
        specificity: SPECIFICITY.NONE,
        error,
    };
}
function isValidBarePackageName(name) {
    if (!name || name === '.' || name === '..')
        return false;
    if (name.startsWith('@')) {
        const slash = name.indexOf('/');
        if (slash <= 1 || slash === name.length - 1)
            return false;
        const pkg = name.slice(slash + 1);
        if (pkg === '.' || pkg === '..')
            return false;
    }
    return BARE_PKG_RE.test(name);
}
function isValidGlobPackageName(pattern) {
    if (!pattern || !pattern.includes('*') || WHITESPACE_RE.test(pattern))
        return false;
    if (pattern.includes(':') || pattern.includes('|') || pattern.includes('#'))
        return false;
    if (pattern.startsWith('/') || pattern.endsWith('/'))
        return false;
    if (pattern.startsWith('@')) {
        if (pattern.length === 1 || pattern === '@/')
            return false;
        const slash = pattern.indexOf('/');
        if (slash !== -1 && (slash === 1 || slash === pattern.length - 1 || pattern.indexOf('/', slash + 1) !== -1)) {
            return false;
        }
        if (pattern.indexOf('@', 1) !== -1)
            return false;
        return true;
    }
    return !pattern.includes('@') && !pattern.includes('/');
}
/** Strip SemVer `+build` metadata, returning null if syntax is invalid. */
function stripBuildMetadata(rawVersion) {
    if (typeof rawVersion !== 'string')
        return null;
    const trimmed = rawVersion.trim();
    if (!trimmed || WHITESPACE_RE.test(trimmed))
        return null;
    const plus = trimmed.indexOf('+');
    let core = trimmed;
    if (plus !== -1) {
        const build = trimmed.slice(plus + 1);
        if (!build || !BUILD_META_RE.test(build))
            return null;
        core = trimmed.slice(0, plus);
    }
    if (!SEMVER_CORE_RE.test(core))
        return null;
    return core;
}
/**
 * Linear-time glob match for `*` wildcards (no regex backtracking).
 * Greedy left-to-right matching is exact for `*` because matching each
 * literal segment as early as possible leaves the largest suffix for the rest.
 */
function matchGlob(pattern, text) {
    if (typeof pattern !== 'string' || typeof text !== 'string')
        return false;
    if (!pattern.includes('*'))
        return pattern === text;
    const parts = pattern.split('*');
    const first = parts[0];
    const last = parts[parts.length - 1];
    if (first && !text.startsWith(first))
        return false;
    if (last && !text.endsWith(last))
        return false;
    let pos = first.length;
    const end = text.length - last.length;
    if (end < pos)
        return false;
    for (let i = 1; i < parts.length - 1; i++) {
        const seg = parts[i];
        if (!seg)
            continue;
        const hit = text.indexOf(seg, pos);
        if (hit === -1 || hit + seg.length > end)
            return false;
        pos = hit + seg.length;
    }
    return true;
}
function trimTrailingSlashes(str) {
    let end = str.length;
    while (end > 0 && str.charCodeAt(end - 1) === 47)
        end--;
    return end === str.length ? str : str.slice(0, end);
}
function normalizeGitUrl(rawSpec, { allowShorthand = false } = {}) {
    if (typeof rawSpec !== 'string')
        return null;
    const trimmed = rawSpec.trim();
    if (!trimmed || WHITESPACE_RE.test(trimmed))
        return null;
    if (allowShorthand) {
        const codeload = CODELOAD_RE.exec(trimmed);
        if (codeload) {
            return {
                url: trimmed,
                normalizedUrl: `https://github.com/${codeload[1]}/${codeload[2]}`,
                commit: codeload[3],
            };
        }
        const short = GIT_SHORTHAND_RE.exec(trimmed);
        if (short) {
            const host = short[1].toLowerCase() === 'bitbucket' ? 'bitbucket.org' : `${short[1].toLowerCase()}.com`;
            const commit = short[4] ? (short[4].startsWith('commit=') ? short[4].slice(7) : short[4]) : null;
            return {
                url: trimmed,
                normalizedUrl: `https://${host}/${short[2]}/${short[3]}`,
                commit: commit || null,
            };
        }
        const hostPath = GIT_HOST_PATH_RE.exec(trimmed);
        if (hostPath) {
            const repo = hostPath[3].endsWith('.git') ? hostPath[3].slice(0, -4) : hostPath[3];
            return {
                url: trimmed,
                normalizedUrl: `https://${hostPath[1].toLowerCase()}/${hostPath[2]}/${repo}`,
                commit: hostPath[4] || null,
            };
        }
    }
    let withoutPlus = trimmed;
    if (/^git\+/i.test(withoutPlus))
        withoutPlus = withoutPlus.slice(4);
    if (!/^(?:https?|ssh|git):\/\//i.test(withoutPlus))
        return null;
    let commit = null;
    let baseUrl = withoutPlus;
    const hashIdx = withoutPlus.indexOf('#');
    if (hashIdx !== -1) {
        const frag = withoutPlus.slice(hashIdx + 1);
        if (!frag)
            return null;
        commit = frag.startsWith('commit=') ? frag.slice(7) : frag;
        if (!commit || WHITESPACE_RE.test(commit))
            return null;
        baseUrl = withoutPlus.slice(0, hashIdx);
    }
    let parsed;
    try {
        parsed = new URL(baseUrl);
    }
    catch {
        return null;
    }
    if (!parsed.hostname)
        return null;
    let pathname = trimTrailingSlashes(parsed.pathname);
    if (pathname.toLowerCase().endsWith('.git')) {
        pathname = trimTrailingSlashes(pathname.slice(0, -4));
    }
    const auth = parsed.username ? `${parsed.username}${parsed.password ? `:${parsed.password}` : ''}@` : '';
    const port = parsed.port ? `:${parsed.port}` : '';
    const normalizedUrl = `${parsed.protocol.toLowerCase()}//${auth}${parsed.hostname.toLowerCase()}${port}${pathname}`;
    return { url: trimmed, normalizedUrl, commit };
}
function normalizeTarballUrl(rawSpec) {
    if (typeof rawSpec !== 'string')
        return null;
    const trimmed = rawSpec.trim();
    if (!trimmed || WHITESPACE_RE.test(trimmed))
        return null;
    if (!/^https?:\/\//i.test(trimmed))
        return null;
    let parsed;
    try {
        parsed = new URL(trimmed);
    }
    catch {
        return null;
    }
    if (!parsed.hostname)
        return null;
    return { url: trimmed, normalizedUrl: parsed.href };
}
function isGitSpec(spec) {
    if (/^git(?:\+[a-z]+)?:\/\//i.test(spec))
        return true;
    if (/^https?:\/\//i.test(spec)) {
        const hash = spec.indexOf('#');
        const beforeHash = hash === -1 ? spec : spec.slice(0, hash);
        const frag = hash === -1 ? '' : spec.slice(hash + 1);
        return trimTrailingSlashes(beforeHash).toLowerCase().endsWith('.git') || frag.startsWith('commit=');
    }
    return false;
}
function parseVersionAlternatives(spec, pkgName, { isCrate = false } = {}) {
    const branches = spec.split('||');
    const versions = [];
    const seen = new Set();
    for (const rawBranch of branches) {
        let part = rawBranch.trim();
        if (!part)
            return null;
        if (part.startsWith(`${pkgName}@`)) {
            part = part.slice(pkgName.length + 1).trim();
        }
        else if (part.includes('@')) {
            return null;
        }
        if (isCrate && part.startsWith('crate:')) {
            part = part.slice(6).trim();
        }
        const clean = stripBuildMetadata(part);
        if (!clean)
            return null;
        if (!seen.has(clean)) {
            seen.add(clean);
            versions.push(clean);
        }
    }
    return versions.length > 0 ? versions : null;
}
/** Parse a pnpm `allowBuilds` or `permissions` selector key into a structured descriptor. */
function parsePnpmSelector(raw) {
    if (typeof raw !== 'string')
        return invalidSelector(raw, 'selector must be a string');
    const trimmed = raw.trim();
    if (!trimmed || /[\r\n\t]/.test(trimmed))
        return invalidSelector(raw, 'empty or multiline selector');
    if (trimmed.startsWith('crate:')) {
        const crateName = trimmed.slice(6);
        if (!CRATE_NAME_RE.test(crateName))
            return invalidSelector(raw, 'invalid crate name');
        return {
            raw,
            kind: 'crate',
            name: crateName,
            versions: null,
            glob: null,
            crate: { name: crateName, versions: null },
            git: null,
            tarball: null,
            isPattern: true,
            valid: true,
            specificity: SPECIFICITY.CRATE,
        };
    }
    // First '@' past index 0 splits package name (including @scope/pkg) from version/source spec.
    const at = trimmed.indexOf('@', 1);
    if (at !== -1) {
        const name = trimmed.slice(0, at);
        const spec = trimmed.slice(at + 1).trim();
        if (!name || !spec)
            return invalidSelector(raw, 'missing package name or specifier after @');
        if (spec.startsWith('crate:')) {
            if (!CRATE_NAME_RE.test(name))
                return invalidSelector(raw, 'invalid crate name');
            const versions = parseVersionAlternatives(spec, name, { isCrate: true });
            if (!versions)
                return invalidSelector(raw, 'invalid crate version specifier');
            return {
                raw,
                kind: 'crate-version',
                name,
                versions,
                glob: null,
                crate: { name, versions },
                git: null,
                tarball: null,
                isPattern: true,
                valid: true,
                specificity: SPECIFICITY.EXACT,
            };
        }
        if (isGitSpec(spec)) {
            if (!isValidBarePackageName(name))
                return invalidSelector(raw, 'invalid package name in git selector');
            const git = normalizeGitUrl(spec);
            if (!git)
                return invalidSelector(raw, 'invalid git URL in selector');
            return {
                raw,
                kind: 'git',
                name,
                versions: null,
                glob: null,
                crate: null,
                git,
                tarball: null,
                isPattern: true,
                valid: true,
                specificity: git.commit ? SPECIFICITY.EXACT : SPECIFICITY.GIT_REPO,
            };
        }
        if (/^https?:\/\//i.test(spec)) {
            if (!isValidBarePackageName(name))
                return invalidSelector(raw, 'invalid package name in tarball selector');
            const tarball = normalizeTarballUrl(spec);
            if (!tarball)
                return invalidSelector(raw, 'invalid tarball URL in selector');
            return {
                raw,
                kind: 'tarball',
                name,
                versions: null,
                glob: null,
                crate: null,
                git: null,
                tarball,
                isPattern: true,
                valid: true,
                specificity: SPECIFICITY.EXACT,
            };
        }
        if (name.includes('*')) {
            if (!isValidGlobPackageName(name))
                return invalidSelector(raw, 'invalid glob pattern');
            const versions = parseVersionAlternatives(spec, name);
            if (!versions)
                return invalidSelector(raw, 'invalid version specifier');
            return {
                raw,
                kind: 'glob-version',
                name,
                versions,
                glob: name,
                crate: null,
                git: null,
                tarball: null,
                isPattern: true,
                valid: true,
                specificity: SPECIFICITY.GLOB_VERSION,
            };
        }
        if (!isValidBarePackageName(name))
            return invalidSelector(raw, 'invalid package name');
        const versions = parseVersionAlternatives(spec, name);
        if (!versions)
            return invalidSelector(raw, 'invalid version specifier');
        return {
            raw,
            kind: 'version',
            name,
            versions,
            glob: null,
            crate: null,
            git: null,
            tarball: null,
            isPattern: true,
            valid: true,
            specificity: SPECIFICITY.EXACT,
        };
    }
    if (trimmed.includes('||') || trimmed.includes('://')) {
        return invalidSelector(raw, 'missing package name prefix before version or URL');
    }
    if (trimmed.includes('*')) {
        if (!isValidGlobPackageName(trimmed))
            return invalidSelector(raw, 'invalid glob pattern');
        return {
            raw,
            kind: 'glob',
            name: trimmed,
            versions: null,
            glob: trimmed,
            crate: null,
            git: null,
            tarball: null,
            isPattern: true,
            valid: true,
            specificity: SPECIFICITY.GLOB,
        };
    }
    if (!isValidBarePackageName(trimmed))
        return invalidSelector(raw, 'invalid package name');
    return {
        raw,
        kind: 'bare',
        name: trimmed,
        versions: null,
        glob: null,
        crate: null,
        git: null,
        tarball: null,
        isPattern: false,
        valid: true,
        specificity: SPECIFICITY.BARE,
    };
}
/** Return true when `key` is a valid pnpm selector pattern rather than a plain bare package name. */
function isPnpmSelectorPattern(key) {
    const parsed = parsePnpmSelector(key);
    return parsed.valid && parsed.isPattern;
}
function extractLockKeyTail(lockKey) {
    if (typeof lockKey !== 'string' || !lockKey)
        return null;
    const trimmed = lockKey.trim().replace(/^\/+/, '');
    if (trimmed.startsWith('crate:'))
        return trimmed;
    const at = trimmed.indexOf('@', 1);
    return at !== -1 ? trimmed.slice(at + 1) : null;
}
function normalizeDep(dep) {
    if (!dep || typeof dep !== 'object' || typeof dep.name !== 'string' || !dep.name.trim())
        return null;
    let name = dep.name.trim();
    let explicitKind = typeof dep.kind === 'string' ? dep.kind.toLowerCase() : null;
    if (explicitKind === 'remote')
        explicitKind = 'tarball';
    if (name.startsWith('crate:')) {
        name = name.slice(6);
        if (!explicitKind)
            explicitKind = 'crate';
    }
    const rawVer = typeof dep.version === 'string' ? dep.version.trim() : '';
    const lockTail = extractLockKeyTail(dep.lockKey);
    const res = dep.resolution;
    const resObj = typeof res === 'object' && res !== null ? res : null;
    const resStr = typeof res === 'string' ? res.trim() : (typeof dep.resolved === 'string' ? dep.resolved.trim() : '');
    // Detect crate metadata from kind, version, lockKey, or resolution.
    const isCrate = explicitKind === 'crate'
        || rawVer.startsWith('crate:')
        || (lockTail && lockTail.startsWith('crate:'))
        || (resObj !== null && resObj.type === 'crate')
        || resStr.startsWith('crate:');
    if (isCrate) {
        let verCandidate = rawVer.startsWith('crate:') ? rawVer.slice(6) : rawVer;
        if (!verCandidate && lockTail && lockTail.startsWith('crate:')) {
            const tail = lockTail.slice(6);
            const atIdx = tail.indexOf('@');
            verCandidate = atIdx !== -1 ? tail.slice(atIdx + 1) : tail;
        }
        if (!verCandidate && resObj && typeof resObj.version === 'string') {
            verCandidate = resObj.version;
        }
        if (!verCandidate && resStr.startsWith('crate:')) {
            const tail = resStr.slice(6);
            const atIdx = tail.indexOf('@');
            verCandidate = atIdx !== -1 ? tail.slice(atIdx + 1) : tail;
        }
        return {
            name,
            kind: 'crate',
            version: verCandidate ? stripBuildMetadata(verCandidate) : null,
            git: null,
            tarball: null,
        };
    }
    // Detect git resolution from explicit kind, structured resolution, resolved/spec URL, lockKey, or version.
    const gitFromObj = (resObj !== null && (resObj.type === 'git' || typeof resObj.repo === 'string'))
        ? (() => {
            const base = normalizeGitUrl(resObj.repo || '', { allowShorthand: true });
            if (!base)
                return null;
            return {
                url: base.url,
                normalizedUrl: base.normalizedUrl,
                commit: typeof resObj.commit === 'string' && resObj.commit ? resObj.commit : base.commit,
            };
        })()
        : null;
    const gitCandidates = [resStr, dep.spec, lockTail, rawVer].filter((s) => typeof s === 'string' && Boolean(s));
    const hasGitSignal = explicitKind === 'git'
        || Boolean(gitFromObj)
        || gitCandidates.some((s) => isGitSpec(s) || CODELOAD_RE.test(s) || GIT_SHORTHAND_RE.test(s) || GIT_HOST_PATH_RE.test(s));
    if (hasGitSignal) {
        let git = gitFromObj;
        if (!git) {
            for (const candidate of gitCandidates) {
                git = normalizeGitUrl(candidate, { allowShorthand: true });
                if (git)
                    break;
            }
        }
        return { name, kind: 'git', version: null, git, tarball: null };
    }
    // Detect tarball / remote resolution without misclassifying registry deps that carry a tarball field.
    const tarballObjUrl = (resObj !== null && typeof resObj.tarball === 'string') ? resObj.tarball : null;
    const urlCandidate = [tarballObjUrl, resStr, dep.spec, lockTail, rawVer]
        .find((s) => typeof s === 'string' && /^https?:\/\//i.test(s.trim()));
    const explicitTarballUrl = [lockTail, dep.spec, typeof res === 'string' ? res : null]
        .some((s) => typeof s === 'string' && /^https?:\/\//i.test(s.trim()));
    const isTarball = explicitKind === 'tarball'
        || (explicitKind !== 'registry' && (explicitTarballUrl
            || (resObj !== null && resObj.type === 'tarball')
            || Boolean(urlCandidate && (!rawVer || /^https?:\/\//i.test(rawVer)))));
    if (isTarball) {
        const tarball = urlCandidate ? normalizeTarballUrl(urlCandidate) : null;
        return { name, kind: 'tarball', version: null, git: null, tarball };
    }
    const version = rawVer ? stripBuildMetadata(rawVer) : null;
    return { name, kind: 'registry', version, git: null, tarball: null };
}
/**
 * Test whether a pnpm selector matches a lockfile dependency record.
 * Bare-name approvals (`decision: true`) match registry packages only, while
 * bare-name denials (`decision: false`) match registry, git, tarball, and crate deps.
 */
function matchesPnpmSelector(selector, dep, options = {}) {
    const parsed = typeof selector === 'string' ? parsePnpmSelector(selector) : selector;
    if (!parsed || !parsed.valid)
        return false;
    const info = normalizeDep(dep);
    if (!info)
        return false;
    const isDenial = Boolean(options && options.decision === false);
    switch (parsed.kind) {
        case 'bare':
            return info.name === parsed.name && (isDenial || info.kind === 'registry');
        case 'glob':
            return parsed.glob !== null && matchGlob(parsed.glob, info.name) && (isDenial || info.kind === 'registry');
        case 'version':
            return info.kind === 'registry'
                && info.name === parsed.name
                && info.version !== null
                && parsed.versions !== null
                && parsed.versions.includes(info.version);
        case 'glob-version':
            return info.kind === 'registry'
                && parsed.glob !== null
                && matchGlob(parsed.glob, info.name)
                && info.version !== null
                && parsed.versions !== null
                && parsed.versions.includes(info.version);
        case 'crate':
            return info.kind === 'crate' && parsed.crate !== null && info.name === parsed.crate.name;
        case 'crate-version':
            return info.kind === 'crate'
                && parsed.crate !== null
                && info.name === parsed.crate.name
                && info.version !== null
                && parsed.crate.versions !== null
                && parsed.crate.versions.includes(info.version);
        case 'git':
            return info.kind === 'git'
                && info.name === parsed.name
                && info.git !== null
                && parsed.git !== null
                && info.git.normalizedUrl === parsed.git.normalizedUrl
                && (parsed.git.commit === null || info.git.commit === parsed.git.commit);
        case 'tarball':
            return info.kind === 'tarball'
                && info.name === parsed.name
                && info.tarball !== null
                && parsed.tarball !== null
                && info.tarball.normalizedUrl === parsed.tarball.normalizedUrl;
        default:
            return false;
    }
}
/**
 * Resolve the winning build decision for `dep` from a selector-to-boolean map.
 * Precedence: exact version/URL/commit/crate-version > git repo > crate:name > bare name > glob-version > glob.
 * On equal specificity, `false` wins safely.
 */
function resolvePnpmDecision(entries, dep) {
    const empty = { decision: null, matchedKey: null, specificity: SPECIFICITY.NONE };
    if (!entries || typeof entries !== 'object')
        return empty;
    const pairs = entries instanceof Map ? [...entries.entries()] : Object.entries(entries);
    if (pairs.length === 0)
        return empty;
    let best = empty;
    for (const [key, decision] of pairs) {
        if (typeof decision !== 'boolean')
            continue;
        const parsed = parsePnpmSelector(key);
        if (!parsed.valid)
            continue;
        if (!matchesPnpmSelector(parsed, dep, { decision }))
            continue;
        if (parsed.specificity > best.specificity) {
            best = { decision, matchedKey: key, specificity: parsed.specificity };
        }
        else if (parsed.specificity === best.specificity) {
            if (best.decision === true && decision === false) {
                best = { decision, matchedKey: key, specificity: parsed.specificity };
            }
            else if (best.decision === decision && best.matchedKey !== null && key < best.matchedKey) {
                best = { decision, matchedKey: key, specificity: parsed.specificity };
            }
        }
    }
    return best;
}
function extractBuildMap(source) {
    if (!source || typeof source !== 'object')
        return {};
    if ('buildEntries' in source && source.buildEntries && typeof source.buildEntries === 'object') {
        return source.buildEntries;
    }
    const out = {};
    const pairs = source instanceof Map ? [...source.entries()] : Object.entries(source);
    for (const [k, v] of pairs) {
        if (typeof v === 'boolean')
            out[k] = v;
        else if (v && typeof v === 'object' && 'build' in v && typeof v.build === 'boolean')
            out[k] = v.build;
    }
    return out;
}
/**
 * Resolve a build decision across pnpm workspace `permissions` (checked first)
 * and legacy `allowBuilds` (fallback).
 */
function resolvePnpmWorkspaceDecision(workspace, dep) {
    if (!workspace || typeof workspace !== 'object') {
        return { decision: null, matchedKey: null, source: null };
    }
    const permHit = resolvePnpmDecision(extractBuildMap(workspace.permissions), dep);
    if (permHit.decision !== null) {
        return { decision: permHit.decision, matchedKey: permHit.matchedKey, source: 'permissions' };
    }
    const abHit = resolvePnpmDecision(extractBuildMap(workspace.allowBuilds), dep);
    if (abHit.decision !== null) {
        return { decision: abHit.decision, matchedKey: abHit.matchedKey, source: 'allowBuilds' };
    }
    return { decision: null, matchedKey: null, source: null };
}
/**
 * Check whether a selector key covers at least one dependency in `deps`
 * (used to distinguish active selectors from stale entries).
 */
function selectorMatchesAnyDep(selector, deps, decision = true) {
    const parsed = typeof selector === 'string' ? parsePnpmSelector(selector) : selector;
    if (!parsed || !parsed.valid || !deps)
        return false;
    const dec = typeof decision === 'object' && decision !== null ? decision.decision : decision;
    const opts = { decision: dec === false ? false : true };
    for (const dep of deps) {
        if (matchesPnpmSelector(parsed, dep, opts))
            return true;
    }
    return false;
}
