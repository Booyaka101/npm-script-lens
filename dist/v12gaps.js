"use strict";
var __createBinding = (this && this.__createBinding) || (Object.create ? (function(o, m, k, k2) {
    if (k2 === undefined) k2 = k;
    var desc = Object.getOwnPropertyDescriptor(m, k);
    if (!desc || ("get" in desc ? !m.__esModule : desc.writable || desc.configurable)) {
      desc = { enumerable: true, get: function() { return m[k]; } };
    }
    Object.defineProperty(o, k2, desc);
}) : (function(o, m, k, k2) {
    if (k2 === undefined) k2 = k;
    o[k2] = m[k];
}));
var __setModuleDefault = (this && this.__setModuleDefault) || (Object.create ? (function(o, v) {
    Object.defineProperty(o, "default", { enumerable: true, value: v });
}) : function(o, v) {
    o["default"] = v;
});
var __importStar = (this && this.__importStar) || (function () {
    var ownKeys = function(o) {
        ownKeys = Object.getOwnPropertyNames || function (o) {
            var ar = [];
            for (var k in o) if (Object.prototype.hasOwnProperty.call(o, k)) ar[ar.length] = k;
            return ar;
        };
        return ownKeys(o);
    };
    return function (mod) {
        if (mod && mod.__esModule) return mod;
        var result = {};
        if (mod != null) for (var k = ownKeys(mod), i = 0; i < k.length; i++) if (k[i] !== "default") __createBinding(result, mod, k[i]);
        __setModuleDefault(result, mod);
        return result;
    };
})();
Object.defineProperty(exports, "__esModule", { value: true });
exports.ROOT_LIFECYCLE = exports.isInertHere = void 0;
exports.checkV12Gaps = checkV12Gaps;
exports.checkOptionalGap = checkOptionalGap;
exports.checkEglobal = checkEglobal;
exports.checkRootScripts = checkRootScripts;
exports.collectOptionalDeps = collectOptionalDeps;
exports.globalNpmInstalls = globalNpmInstalls;
exports.splitSpec = splitSpec;
exports.workflowFiles = workflowFiles;
exports.platformAllows = platformAllows;
exports.rootScriptsLineMap = rootScriptsLineMap;
// Detectors for npm v12 approve-scripts tooling bugs and coverage gaps:
//  - npm/cli#9562: `npm approve-scripts --allow-scripts-pending` never surfaces
//    optional dependencies, but `npm ci --strict-allow-scripts` rejects any
//    optional dep with install scripts that is missing from allowScripts.
//  - npm/cli#9463: `npm approve-scripts` errors with EGLOBAL in global-install
//    contexts, so CI lines like `npm install -g pkg` have no approval path
//    the working form is `npm install -g --allow-scripts=pkg pkg`.
//  - Root package.json lifecycle scripts: allowScripts gates dependencies only,
//    so npm v12 still runs a project's own preinstall/install/postinstall/
//    preprepare/prepare/postprepare (and implicit root binding.gyp rebuilds)
//    during `npm install` / `npm ci` without approval unless --ignore-scripts
//    is passed.
const fs = __importStar(require("node:fs"));
const path = __importStar(require("node:path"));
const lockfiles_1 = require("./lockfiles");
const registry_1 = require("./registry");
const analyzer_1 = require("./analyzer");
const review_1 = require("./review");
const npm_contract_1 = require("./npm-contract");
// Lifecycle scripts npm runs for the root package.json on bare `npm install`
// and `npm ci` (deps from the registry skip prepare/preprepare/postprepare,
// which is why registry.ts LIFECYCLE keeps the three install-time hooks only).
const ROOT_LIFECYCLE = [...registry_1.LIFECYCLE, 'preprepare', 'prepare', 'postprepare'];
exports.ROOT_LIFECYCLE = ROOT_LIFECYCLE;
// Best-effort version metadata: null on any failure, these checks warn on
// what they can confirm and stay quiet (or fall back to lockfile facts)
// otherwise.
async function versionMeta(name, version) {
    try {
        const res = await fetch(`${registry_1.REGISTRY}/${name.replace(/\//g, '%2f')}/${encodeURIComponent(version)}`, {
            signal: AbortSignal.timeout(30000),
            headers: { accept: 'application/json' },
        });
        if (!res.ok)
            return null;
        return await res.json();
    }
    catch {
        return null;
    }
}
const lifecycleNames = (meta) => (meta && meta.scripts
    ? registry_1.LIFECYCLE.filter((k) => typeof meta.scripts[k] === 'string')
    : []);
// Optional entries from a package-lock.json object. hasInstallScript is
// authoritative in v2/v3 lockfiles (present iff true); null for the v1
// fallback, where only the registry can answer.
function collectOptionalDeps(lock) {
    const out = new Map();
    if (lock.packages) {
        for (const [key, entry] of Object.entries(lock.packages)) {
            if (!key.includes('node_modules/') || !entry.version || entry.link || !entry.optional)
                continue;
            const name = entry.name || key.split('node_modules/').pop();
            if (!name || name.startsWith('.'))
                continue;
            const id = `${name}@${entry.version}`;
            if (!out.has(id)) {
                out.set(id, {
                    name,
                    version: entry.version,
                    hasInstallScript: entry.hasInstallScript === true,
                    // npm records os/cpu on the lockfile entry for platform-specific
                    // deps; the registry copy (versionMeta) is the fallback.
                    os: Array.isArray(entry.os) ? entry.os : null,
                    cpu: Array.isArray(entry.cpu) ? entry.cpu : null,
                });
            }
        }
    }
    else if (lock.dependencies) {
        const visit = (obj) => {
            for (const [name, entry] of Object.entries(obj)) {
                if (entry.version && entry.optional) {
                    const id = `${name}@${entry.version}`;
                    if (!out.has(id))
                        out.set(id, { name, version: entry.version, hasInstallScript: null });
                }
                if (entry.dependencies)
                    visit(entry.dependencies);
            }
        };
        visit(lock.dependencies);
    }
    return [...out.values()];
}
const optionalGapFix = (name, npmVersion) => `Add to allowScripts in package.json: { "allowScripts": { "${name}": true } }. npm approve-scripts will not surface this package but npm ci --strict-allow-scripts will reject it (npm/cli#9562). Checked against npm ${npmVersion || 'version unknown'}; fixed for INERT optional deps in npm >= ${npm_contract_1.INERT_SKIP_FROM.npm11} (and >= ${npm_contract_1.INERT_SKIP_FROM.npm12} on the v12 line) via PR #9597, which skips inert nodes during the script-collection walk, but this package is still reported because it is not inert on this platform (or your npm predates the fix).`;
// npm's os/cpu matching: a bare entry allowlists, a `!`-prefixed one blocks.
// Empty/absent list = every platform. Mirrors npm's own checkPlatform.
function platformAllows(list, value) {
    if (!Array.isArray(list) || list.length === 0)
        return true;
    const blocked = [];
    const allowed = [];
    for (const raw of list) {
        if (typeof raw !== 'string')
            continue;
        if (raw.startsWith('!'))
            blocked.push(raw.slice(1));
        else
            allowed.push(raw);
    }
    if (blocked.includes(value))
        return false;
    if (allowed.length > 0)
        return allowed.includes(value) || allowed.includes('any');
    return true;
}
// "Inert" the way npm's reify means it: the dependency's os/cpu exclude this
// machine, so npm removes it from the tree BEFORE install scripts run. Since
// PR #9597 the strict check skips these, so warning about them (the classic
// "allowlist fsevents on Linux" false positive) is wrong on a modern npm.
const isInertHere = (osList, cpuList) => !platformAllows(osList, process.platform) || !platformAllows(cpuList, process.arch);
exports.isInertHere = isInertHere;
// Check 1, optional deps with install scripts missing from allowScripts.
// npm-lockfile-only: the bug lives in npm's own approve-scripts/ci pair.
// Version-gated: on an npm carrying PR #9597 the inert candidates are dropped.
async function checkOptionalGap(target, { concurrency = 6, npmVersion } = {}) {
    const { path: lockPath, type } = (0, lockfiles_1.resolveLockfile)(target);
    if (type !== 'npm')
        return [];
    let lock;
    try {
        lock = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
    }
    catch {
        return [];
    }
    let allow = {};
    try {
        allow = JSON.parse(fs.readFileSync(path.join(path.dirname(lockPath), 'package.json'), 'utf8')).allowScripts || {};
    }
    catch { /* no package.json, nothing is approved */ }
    const localNpm = npmVersion === undefined ? await (0, review_1.npmFullVersion)(path.dirname(lockPath)) : npmVersion;
    const skipInert = (0, npm_contract_1.skipsInertOptional)(localNpm);
    const candidates = collectOptionalDeps(lock)
        // hasInstallScript false is authoritative (v2/v3): no install scripts, skip
        .filter((d) => d.hasInstallScript !== false)
        // covered under either allowScripts key form: bare name or name@version
        .filter((d) => !(d.name in allow) && !(`${d.name}@${d.version}` in allow))
        // on a fixed npm, a dep the lockfile already marks platform-inert never
        // reaches the strict check, drop it before spending a registry request
        .filter((d) => !(skipInert && (d.os || d.cpu) && isInertHere(d.os, d.cpu)));
    const findings = [];
    let i = 0;
    await Promise.all(Array.from({ length: Math.min(concurrency, candidates.length) }, async () => {
        while (i < candidates.length) {
            const d = candidates[i++];
            const meta = await versionMeta(d.name, d.version);
            // the registry copy of os/cpu answers when the lockfile omitted them
            if (skipInert && meta && (Array.isArray(meta.os) || Array.isArray(meta.cpu))
                && isInertHere(meta.os, meta.cpu))
                continue;
            const names = lifecycleNames(meta);
            let script;
            if (names.length > 0)
                script = names.join(', ');
            else if (meta && meta.hasInstallScript)
                script = 'install (implicit node-gyp rebuild)';
            else if (meta)
                continue; // registry says no install scripts after all
            else if (d.hasInstallScript === true)
                script = 'unknown (hasInstallScript in lockfile; registry metadata unavailable)';
            else
                continue; // v1 lockfile, registry unreachable, cannot confirm
            findings.push({
                id: npm_contract_1.DETECTORS.optionalGap.id,
                severity: 'warn',
                package: d.name,
                version: d.version,
                script,
                fix: optionalGapFix(d.name, localNpm),
                issue: npm_contract_1.DETECTORS.optionalGap.issue,
                upstream: npm_contract_1.DETECTORS.optionalGap.upstream,
            });
        }
    }));
    return findings.sort((a, b) => a.package.localeCompare(b.package));
}
// --- check 2: EGLOBAL-prone global installs in CI workflows ---------------
// npm flags that consume the next token, so it must not be read as a package
// spec.
const VALUE_FLAGS = new Set(['--registry', '--location', '--prefix', '--loglevel', '--cache', '--userconfig', '--omit', '--include', '--allow-scripts']);
// `npm install|i|add …` occurrences in one line of a workflow run: block.
// Returns [{ specs, global, allowed }], allowed when the command already
// carries --allow-scripts / --ignore-scripts.
function globalNpmInstalls(line) {
    const out = [];
    for (const m of line.matchAll(/\bnpm\s+(?:install|i|add)\b([^&|;><#\n]*)/g)) {
        const args = m[1].trim().split(/\s+/).filter(Boolean).map((a) => a.replace(/^['"]|['"]$/g, ''));
        const hit = { specs: [], global: false, allowed: false };
        for (let i = 0; i < args.length; i++) {
            const a = args[i];
            if (a === '-g' || a === '--global' || a === '--location=global') {
                hit.global = true;
                continue;
            }
            if (a === '--ignore-scripts' || a === '--allow-scripts' || a.startsWith('--allow-scripts=')) {
                hit.allowed = true;
                if (a === '--allow-scripts' && args[i + 1] && !args[i + 1].startsWith('-'))
                    i++;
                continue;
            }
            if (a.startsWith('--')) {
                if (VALUE_FLAGS.has(a)) {
                    if (a === '--location' && args[i + 1] === 'global')
                        hit.global = true;
                    i++;
                }
                continue;
            }
            if (a.startsWith('-'))
                continue;
            // URLs, git refs, tarballs, and paths have no registry metadata to check
            if (/^(https?:|git(\+|:)|github:|file:|[./~\\])/.test(a))
                continue;
            hit.specs.push(a);
        }
        if (hit.global)
            out.push(hit);
    }
    return out;
}
// "name" | "name@ver" | "@scope/name" | "@scope/name@ver"
function splitSpec(spec) {
    const at = spec.indexOf('@', 1);
    return at > 0 ? { name: spec.slice(0, at), version: spec.slice(at + 1) } : { name: spec, version: null };
}
function workflowFiles(projectDir) {
    const dir = path.join(projectDir, '.github', 'workflows');
    let names = [];
    try {
        names = fs.readdirSync(dir);
    }
    catch {
        return [];
    }
    return names.filter((n) => /\.ya?ml$/i.test(n)).sort().map((n) => path.join(dir, n));
}
const eglobalFix = (name) => `Replace \`npm install -g ${name}\` with \`npm install -g --allow-scripts=${name} ${name}\`. npm approve-scripts fails with EGLOBAL in global install contexts (npm/cli#9463)`;
// Check 2, `npm install -g <pkg>` in .github/workflows/*.yml where <pkg> has
// install scripts (per registry metadata) and the command carries no
// --allow-scripts: there is no post-install approval path (EGLOBAL), the
// scripts silently stay blocked.
async function checkEglobal(target, { concurrency = 6 } = {}) {
    const { path: lockPath } = (0, lockfiles_1.resolveLockfile)(target);
    const projectDir = path.dirname(lockPath);
    const sites = [];
    const seen = new Set();
    for (const file of workflowFiles(projectDir)) {
        const rel = path.relative(projectDir, file).replace(/\\/g, '/');
        fs.readFileSync(file, 'utf8').split(/\r?\n/).forEach((line, idx) => {
            if (/^\s*#/.test(line))
                return;
            for (const hit of globalNpmInstalls(line)) {
                if (hit.allowed)
                    continue;
                for (const spec of hit.specs) {
                    const { name, version } = splitSpec(spec);
                    const key = `${name}~${rel}~${idx + 1}`;
                    if (seen.has(key))
                        continue;
                    seen.add(key);
                    sites.push({ name, version, file: rel, line: idx + 1 });
                }
            }
        });
    }
    const findings = [];
    let i = 0;
    await Promise.all(Array.from({ length: Math.min(concurrency, sites.length) }, async () => {
        while (i < sites.length) {
            const s = sites[i++];
            const exact = s.version && /^\d+\.\d+\.\d+/.test(s.version) ? s.version : 'latest';
            const meta = await versionMeta(s.name, exact);
            if (!meta)
                continue; // not on the registry (or unreachable), cannot confirm
            const names = lifecycleNames(meta);
            if (names.length === 0 && !meta.hasInstallScript)
                continue;
            findings.push({
                id: npm_contract_1.DETECTORS.eglobal.id,
                severity: 'warn',
                package: s.name,
                script: names.join(', ') || 'install (implicit node-gyp rebuild)',
                file: s.file,
                line: s.line,
                fix: eglobalFix(s.name),
                issue: npm_contract_1.DETECTORS.eglobal.issue,
                upstream: npm_contract_1.DETECTORS.eglobal.upstream,
            });
        }
    }));
    return findings.sort((a, b) => (a.file || '').localeCompare(b.file || '') || (a.line || 0) - (b.line || 0) || a.package.localeCompare(b.package));
}
// --- check 3: root package.json lifecycle scripts (ungated by allowScripts) --
// Locate line numbers for direct keys inside the top-level "scripts" object in
// package.json using a string-aware brace scan so braces inside commands or
// matching keys under "dependencies" do not skew anchors.
function rootScriptsLineMap(raw) {
    const out = {};
    let line = 1;
    let depth = 0;
    let scriptsDepth = null;
    let expectKey = false;
    let pendingKey = null;
    let sawColon = false;
    for (let i = 0; i < raw.length; i++) {
        const ch = raw[i];
        if (ch === '\n') {
            line++;
            continue;
        }
        if (ch === '"') {
            const startLine = line;
            let val = '';
            i++;
            while (i < raw.length) {
                const c = raw[i];
                if (c === '\\') {
                    val += raw[i + 1] ?? '';
                    i += 2;
                    continue;
                }
                if (c === '"')
                    break;
                if (c === '\n')
                    line++;
                val += c;
                i++;
            }
            if (expectKey && !sawColon) {
                pendingKey = val;
                if (scriptsDepth !== null && depth === scriptsDepth && !(val in out))
                    out[val] = startLine;
                expectKey = false;
            }
            continue;
        }
        if (/\s/.test(ch))
            continue;
        if (ch === ':') {
            sawColon = true;
            continue;
        }
        if (ch === '{') {
            if (depth === 1 && pendingKey === 'scripts' && sawColon)
                scriptsDepth = depth + 1;
            depth++;
            expectKey = true;
            pendingKey = null;
            sawColon = false;
            continue;
        }
        if (ch === '}') {
            if (scriptsDepth !== null && depth === scriptsDepth)
                scriptsDepth = null;
            depth--;
            expectKey = false;
            pendingKey = null;
            sawColon = false;
            continue;
        }
        if (ch === ',') {
            expectKey = depth >= 1;
            pendingKey = null;
            sawColon = false;
        }
    }
    return out;
}
const rootScriptsFix = (row, npmVersion, implicitGyp) => {
    const cmd = row.command.length > 80 ? `${row.command.slice(0, 77)}...` : row.command;
    const kind = implicitGyp && row.script === 'install'
        ? 'implicit node-gyp rebuild from root binding.gyp'
        : `root package.json "${row.script}" script (\`${cmd}\`)`;
    const signals = row.signals.length > 0 ? ` Signals: ${row.signals.join('; ')}.` : '';
    return `Runs without ${npm_contract_1.ALLOWSCRIPTS_FIELD} gating in npm v12: ${kind} (${row.risk}).${signals}`
        + ` ${npm_contract_1.ALLOWSCRIPTS_FIELD} covers dependencies only, so review before running \`npm install\` or \`npm ci\`,`
        + ` or pass \`${npm_contract_1.NPM_CMD.ignoreScriptsFlag}\` on untrusted repos.`
        + ` Checked against npm ${npmVersion || 'version unknown'}.`;
};
// Check 3, lifecycle scripts in the scanned project's own root package.json
// (plus an implicit root binding.gyp rebuild). Workspaces and sub-packages
// resolve to the lockfile's root directory rather than the subdirectory; when
// no lockfile exists, the target directory itself is inspected.
async function checkRootScripts(target, { npmVersion } = {}) {
    let projectDir;
    try {
        const { path: lockPath, type } = (0, lockfiles_1.resolveLockfile)(target);
        if (type !== 'npm')
            return [];
        projectDir = path.dirname(lockPath);
    }
    catch {
        const resolved = path.resolve(target);
        if (!fs.existsSync(resolved))
            return [];
        projectDir = fs.statSync(resolved).isDirectory() ? resolved : path.dirname(resolved);
    }
    const pkgPath = path.join(projectDir, 'package.json');
    let raw;
    let pkg;
    try {
        raw = fs.readFileSync(pkgPath, 'utf8').replace(/^\uFEFF/, '');
        pkg = JSON.parse(raw);
    }
    catch {
        return [];
    }
    const allScripts = {};
    if (pkg.scripts && typeof pkg.scripts === 'object' && !Array.isArray(pkg.scripts)) {
        for (const [k, v] of Object.entries(pkg.scripts)) {
            if (typeof v === 'string')
                allScripts[k] = v;
        }
    }
    const scripts = {};
    for (const k of ROOT_LIFECYCLE) {
        if (typeof allScripts[k] === 'string' && allScripts[k].trim().length > 0)
            scripts[k] = allScripts[k];
    }
    const hasGyp = fs.existsSync(path.join(projectDir, 'binding.gyp'));
    const implicitGyp = hasGyp && !scripts.install && !scripts.preinstall;
    if (implicitGyp)
        scripts.install = 'node-gyp rebuild';
    if (Object.keys(scripts).length === 0)
        return [];
    const localNpm = npmVersion === undefined ? await (0, review_1.npmFullVersion)(projectDir) : npmVersion;
    const pkgName = typeof pkg.name === 'string' && pkg.name.trim() ? pkg.name.trim() : path.basename(projectDir);
    const pkgVersion = typeof pkg.version === 'string' && pkg.version.trim() ? pkg.version.trim() : undefined;
    const { files } = (0, registry_1.indexLocalDir)(projectDir, 400);
    const rows = (0, analyzer_1.analyzePackage)({ name: pkgName, version: pkgVersion, scripts, allScripts, files });
    rows.sort((a, b) => ROOT_LIFECYCLE.indexOf(a.script) - ROOT_LIFECYCLE.indexOf(b.script));
    const scriptLines = rootScriptsLineMap(raw);
    return rows.map((row) => {
        const isGyp = implicitGyp && row.script === 'install';
        return {
            id: npm_contract_1.DETECTORS.rootScripts.id,
            severity: 'warn',
            package: pkgName,
            version: pkgVersion,
            script: isGyp ? 'install (implicit node-gyp rebuild)' : row.script,
            file: isGyp ? 'binding.gyp' : 'package.json',
            line: isGyp ? 1 : (scriptLines[row.script] || 1),
            risk: row.risk,
            signals: row.signals,
            fingerprint: `${npm_contract_1.DETECTORS.rootScripts.id}:${pkgName}:${row.script}`,
            fix: rootScriptsFix(row, localNpm, implicitGyp),
            issue: npm_contract_1.DETECTORS.rootScripts.issue,
            upstream: npm_contract_1.DETECTORS.rootScripts.upstream,
        };
    });
}
async function checkV12Gaps(target, { log = () => { } } = {}) {
    const { path: lockPath } = (0, lockfiles_1.resolveLockfile)(target);
    const projectDir = path.dirname(lockPath);
    // Probed once up front: the optional-gap detector is version-gated on it
    // (PR #9597), so it must not be a second, racing `npm --version` spawn.
    const npmVersion = await (0, review_1.npmFullVersion)(projectDir);
    const npmMajor = npmVersion ? parseInt(npmVersion.split('.')[0], 10) : null;
    const [optional, eglobal, rootScripts] = await Promise.all([
        checkOptionalGap(target, { npmVersion }),
        checkEglobal(target),
        checkRootScripts(target, { npmVersion }),
    ]);
    const findings = [...optional, ...eglobal, ...rootScripts];
    log(`v12 gap check: ${optional.length} optional-dep gap(s), ${eglobal.length} EGLOBAL-prone global install(s), ${rootScripts.length} root lifecycle script(s)`
        + ` (local npm ${npmVersion === null ? 'version unknown' : `v${npmVersion}`}`
        + `${(0, npm_contract_1.skipsInertOptional)(npmVersion) ? '; carries the npm/cli#9562 inert-optional fix, so inert optional deps are not reported' : ''})`);
    return { findings, npmMajor, npmVersion };
}
