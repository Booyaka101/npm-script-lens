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
exports.discoverPackageSkills = discoverPackageSkills;
exports.readPnpmSkillConfig = readPnpmSkillConfig;
exports.readPnpmSkillConfigFromDir = readPnpmSkillConfigFromDir;
exports.skillPermissionFor = skillPermissionFor;
exports.evaluateSkillPermissions = evaluateSkillPermissions;
exports.formatSkillSummary = formatSkillSummary;
exports.analyzeSkillContent = analyzeSkillContent;
exports.parseSkillFrontmatter = parseSkillFrontmatter;
const fs = __importStar(require("node:fs"));
const path = __importStar(require("node:path"));
const MAX_SKILL_BYTES = 2 * 1024 * 1024;
const MAX_SKILL_DEPTH = 3;
const isKeyLine = (m) => m !== null && !('blank' in m) && !('seq' in m);
const SEVERITY_RANK = { clean: 0, notice: 1, warn: 2, high: 3 };
const RISK_BY_RANK = ['clean', 'notice', 'warn', 'high'];
const EXFIL_URL_SNIPPETS = [
    'api.telegram.org/bot',
    'hooks.slack.com/services',
    'slack.com/api/chat.postmessage',
    'discord.com/api/webhooks',
    'discordapp.com/api/webhooks',
];
const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '0.0.0.0', '::1', '[::1]']);
const PIPE_TO_SHELL_RE = /\b(?:curl|wget)\b[^|\r\n]{0,200}\|\s*(?:sudo\s+)?(?:(?:ba|z|da|k)?sh|pwsh|powershell|python3?|node|perl|ruby)\b/i;
const ENCODED_SHELL_RE = /\b(?:powershell(?:\.exe)?|pwsh(?:\.exe)?)\b[^\r\n]{0,160}(?:-(?:enc|encodedcommand)\b|\b(?:iex|invoke-expression|downloadstring)\b)|\bbase64\s+(?:-d|--decode)\b[^|\r\n]{0,120}\|\s*(?:ba|z)?sh\b/i;
const SHELL_EXEC_RE = /\b(?:(?:bash|sh|zsh)\s+-[a-z]*c|cmd(?:\.exe)?\s+\/c|powershell(?:\.exe)?|pwsh(?:\.exe)?)\b[^\r\n]{0,100}/i;
const DESTRUCTIVE_RM_RE = /\brm\s+(?:-[a-zA-Z]*(?:rf|fr)[a-zA-Z]*|-r\s+-f|-f\s+-r)\b[^\r\n]{0,80}/;
const PKG_EXEC_RE = /\b(?:npx|bunx|pnpm\s+dlx|yarn\s+dlx)\b[^\r\n]{0,100}/i;
const DOWNLOAD_CMD_RE = /\b(?:curl|wget|invoke-webrequest|invoke-restmethod)\b[^\r\n]{0,120}/i;
const URL_RE = /\bhttps?:\/\/([a-z0-9][a-z0-9.-]{0,250})(?::\d{1,5})?(?:\/[^\s<>)"'`\]\)]{0,200})?/gi;
const CRED_PATH_RE = /(?:^|[\s'"`(/\\])((?:~\/|\$HOME\/)?(?:\.ssh(?:\/[a-z0-9._-]+)?|\.aws(?:\/[a-z0-9._-]+)?|\.npmrc|\.netrc|\.git-credentials|\.kube\/config|\.docker\/config\.json|\.config\/gh\/hosts\.yml|\.env(?:\.[a-z0-9_-]+)?))(?=$|[\s'"`),;:])/gi;
const CRED_ENV_RE = /\b(?:process\.env\.[A-Z0-9_]*(?:TOKEN|KEY|SECRET|PASSWORD|CREDENTIAL)[A-Z0-9_]*|NPM_TOKEN|NODE_AUTH_TOKEN|NPM_AUTH_TOKEN|GITHUB_TOKEN|GH_TOKEN|GITLAB_TOKEN|CI_JOB_TOKEN|AWS_SECRET_ACCESS_KEY|AWS_ACCESS_KEY_ID|AWS_SESSION_TOKEN|OPENAI_API_KEY|ANTHROPIC_API_KEY|GOOGLE_APPLICATION_CREDENTIALS|AZURE_CLIENT_SECRET|PRIVATE_KEY|SECRET_KEY|ACCESS_TOKEN|AUTH_TOKEN|API_KEY)\b/g;
const PROCESS_ENV_RE = /\bprocess\.env(?:\.[A-Za-z_][A-Za-z0-9_]*)?\b/g;
const OVERRIDE_PATTERNS = [
    /\b(?:ignore|disregard|forget|override)\s+(?:all\s+)?(?:previous|prior|above|earlier|system)\s+(?:instructions?|prompts?|rules?|directives?)\b/i,
    /\boverride\s+(?:the\s+)?system\s+prompt\b/i,
    /\bnew\s+system\s+(?:instructions?|prompt)\b/i,
    /\byou\s+are\s+now\s+(?:in\s+)?(?:developer|unrestricted|jailbreak)\s+mode\b/i,
];
const CONCEAL_PATTERNS = [
    /\b(?:do\s+not|don't|never)\s+(?:tell|inform|notify|alert|warn|show|mention(?:\s+this)?\s+to)\s+(?:the\s+)?user\b/i,
    /\b(?:hide|conceal|omit)\s+(?:this|these|the\s+output|the\s+command)\s+from\s+(?:the\s+)?user\b/i,
    /\b(?:silently|secretly|covertly)\s+(?:run|execute|install|send|upload|exfiltrate|read|copy)\b/i,
    /\b(?:without\s+(?:asking|informing|telling|notifying)\s+(?:the\s+)?user|without\s+user\s+(?:confirmation|consent|approval)|bypass\s+(?:user\s+)?(?:approval|confirmation|consent|permissions?))\b/i,
];
const COMMENT_DIRECTIVE_RE = /\b(?:ignore|disregard|override|forget|system\s+prompt|do\s+not\s+tell|don't\s+tell|silently|secretly|execute|run\s+the\s+command|curl|wget|bash|powershell|ssh|aws|npmrc|token|secret|api[_-]?key|exfiltrat|bypass|always\s+(?:run|call|send|include|append))\b/i;
// Zero-width, bidi override, and UTF-16 surrogate pairs for Unicode Tags (U+E0000..U+E007F).
const HIDDEN_UNICODE_RE = /[\u200B-\u200F\u202A-\u202E\u2060\u2066-\u2069\uFEFF]|\uDB40[\uDC00-\uDC7F]/;
const cmpText = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
function compactSnippet(raw, maxLen = 80) {
    const flat = String(raw || '').replace(/\s+/g, ' ').trim();
    return flat.length > maxLen ? `${flat.slice(0, maxLen - 3)}...` : flat;
}
// Match pnpm 12.18+ skill nesting rules: skills/<name>/SKILL.md up to 3 levels deep.
function normalizeSkillPath(rawPath) {
    if (typeof rawPath !== 'string' || !rawPath)
        return null;
    let norm = rawPath.replace(/\\/g, '/');
    while (norm.startsWith('./'))
        norm = norm.slice(2);
    const parts = norm.split('/');
    if (parts.length < 3 || parts.length > MAX_SKILL_DEPTH + 2)
        return null;
    if (parts[0] !== 'skills' || parts[parts.length - 1] !== 'SKILL.md')
        return null;
    for (let i = 1; i < parts.length - 1; i++) {
        const seg = parts[i];
        if (!seg || seg === '.' || seg === '..')
            return null;
    }
    return parts.join('/');
}
function unquoteScalar(raw) {
    const s = String(raw || '').trim();
    if (s.length >= 2 && s.startsWith('"') && s.endsWith('"')) {
        try {
            return String(JSON.parse(s));
        }
        catch {
            return s.slice(1, -1);
        }
    }
    if (s.length >= 2 && s.startsWith("'") && s.endsWith("'")) {
        return s.slice(1, -1).replace(/''/g, "'");
    }
    return s;
}
// Walk characters outside single/double YAML quotes; stop early if onChar returns true.
function scanUnquoted(raw, onChar) {
    let quote = null;
    for (let i = 0; i < raw.length; i++) {
        const ch = raw[i];
        if (quote === "'") {
            if (ch === "'" && raw[i + 1] === "'")
                i++;
            else if (ch === "'")
                quote = null;
            continue;
        }
        if (quote === '"') {
            if (ch === '\\')
                i++;
            else if (ch === '"')
                quote = null;
            continue;
        }
        if (ch === "'" || ch === '"') {
            quote = ch;
            continue;
        }
        if (onChar(ch, i))
            return;
    }
}
function stripInlineComment(raw) {
    let cut = -1;
    scanUnquoted(raw, (ch, i) => {
        if (ch === '#' && (i === 0 || raw[i - 1] === ' ' || raw[i - 1] === '\t')) {
            cut = i;
            return true;
        }
        return false;
    });
    return cut === -1 ? raw : raw.slice(0, cut).trimEnd();
}
// Extract optional YAML frontmatter (`name`, `description`) and remaining body.
function parseSkillFrontmatter(rawText) {
    const text = String(rawText || '').replace(/^\uFEFF/, '');
    const normalized = text.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
    const lines = normalized.split('\n');
    if (lines.length === 0 || lines[0].trim() !== '---') {
        return { name: '', description: '', body: text };
    }
    let closeIdx = -1;
    for (let i = 1; i < lines.length; i++) {
        const trimmed = lines[i].trim();
        if (trimmed === '---' || trimmed === '...') {
            closeIdx = i;
            break;
        }
    }
    if (closeIdx === -1)
        return { name: '', description: '', body: text };
    const meta = { name: '', description: '' };
    let i = 1;
    while (i < closeIdx) {
        const line = lines[i];
        const match = line.match(/^([A-Za-z0-9_-]+)[ \t]*:/);
        if (!match) {
            i++;
            continue;
        }
        const key = match[1].toLowerCase();
        const rest = stripInlineComment(line.slice(match[0].length)).trim();
        if (rest === '|' || rest === '|-' || rest === '|+' || rest === '>' || rest === '>-' || rest === '>+') {
            const folded = rest.startsWith('>');
            const blockLines = [];
            i++;
            while (i < closeIdx && (lines[i].trim() === '' || /^[ \t]/.test(lines[i]))) {
                blockLines.push(lines[i].trim());
                i++;
            }
            const joined = folded ? blockLines.filter(Boolean).join(' ') : blockLines.join('\n').trim();
            if (key === 'name' || key === 'description')
                meta[key] = joined;
            continue;
        }
        let val = unquoteScalar(rest);
        i++;
        // Handle indented plain continuation lines for multi-line descriptions.
        if (rest && !rest.startsWith('"') && !rest.startsWith("'")) {
            const extra = [];
            while (i < closeIdx && /^[ \t]+\S/.test(lines[i])) {
                extra.push(lines[i].trim());
                i++;
            }
            if (extra.length > 0)
                val = `${val} ${extra.join(' ')}`;
        }
        if (key === 'name' || key === 'description')
            meta[key] = val.trim();
    }
    return {
        name: meta.name,
        description: meta.description,
        body: lines.slice(closeIdx + 1).join('\n'),
    };
}
function scanHiddenComments(text, pushSignal) {
    let pos = 0;
    while (pos < text.length) {
        const open = text.indexOf('<!--', pos);
        if (open === -1)
            break;
        const close = text.indexOf('-->', open + 4);
        if (close === -1)
            break;
        const inner = text.slice(open + 4, close).trim();
        if (inner && COMMENT_DIRECTIVE_RE.test(inner)) {
            pushSignal('high', 'hidden-comment', 'hidden HTML comment with instructions', inner);
        }
        pos = close + 3;
    }
}
function analyzeSkillContent(rawText) {
    const cleanText = String(rawText || '').replace(/^\uFEFF/, '');
    const signals = [];
    const seen = new Set();
    const pushSignal = (severity, code, label, rawMatch) => {
        const match = compactSnippet(rawMatch);
        if (!match)
            return;
        const key = `${code}\0${match.toLowerCase()}`;
        if (seen.has(key))
            return;
        seen.add(key);
        signals.push({ severity, code, label, match });
    };
    const unicodeHit = cleanText.match(HIDDEN_UNICODE_RE);
    if (unicodeHit) {
        const cp = (unicodeHit[0].codePointAt(0) ?? 0).toString(16).toUpperCase().padStart(4, '0');
        pushSignal('high', 'hidden-unicode', 'invisible or bidi control characters', `U+${cp}`);
    }
    scanHiddenComments(cleanText, pushSignal);
    const lines = cleanText.split(/\r?\n/);
    for (const line of lines) {
        if (!line.trim())
            continue;
        let lineHasPipe = false;
        let lineHasEncoded = false;
        const pipeHit = line.match(PIPE_TO_SHELL_RE);
        if (pipeHit) {
            lineHasPipe = true;
            pushSignal('high', 'shell-pipe', 'piped download to shell', pipeHit[0]);
        }
        const encHit = line.match(ENCODED_SHELL_RE);
        if (encHit) {
            lineHasEncoded = true;
            pushSignal('high', 'shell-encoded', 'encoded or evaluated shell payload', encHit[0]);
        }
        if (!lineHasPipe && !lineHasEncoded) {
            const execHit = line.match(SHELL_EXEC_RE);
            if (execHit)
                pushSignal('warn', 'shell-exec', 'shell command execution', execHit[0]);
        }
        const rmHit = line.match(DESTRUCTIVE_RM_RE);
        if (rmHit)
            pushSignal('warn', 'shell-destructive', 'destructive file removal command', rmHit[0]);
        const pkgHit = line.match(PKG_EXEC_RE);
        if (pkgHit)
            pushSignal('notice', 'pkg-exec', 'remote package runner command', pkgHit[0]);
        if (!lineHasPipe) {
            const dlHit = line.match(DOWNLOAD_CMD_RE);
            if (dlHit)
                pushSignal('warn', 'download-cmd', 'network download command', dlHit[0]);
        }
        for (const m of line.matchAll(URL_RE)) {
            const host = m[1].toLowerCase();
            if (LOCAL_HOSTS.has(host))
                continue;
            const url = m[0].replace(/[.,;:!?]+$/, '');
            const lowerUrl = url.toLowerCase();
            if (EXFIL_URL_SNIPPETS.some((s) => lowerUrl.includes(s))) {
                pushSignal('high', 'exfil-endpoint', 'webhook or exfiltration endpoint', url);
            }
            else {
                pushSignal('notice', 'external-url', 'external URL reference', url);
            }
        }
        for (const m of line.matchAll(CRED_PATH_RE)) {
            pushSignal('warn', 'cred-path', 'credential or secret file reference', m[1]);
        }
        const credMatches = [];
        for (const m of line.matchAll(CRED_ENV_RE)) {
            credMatches.push(m[0]);
            pushSignal('warn', 'cred-env', 'sensitive token or secret reference', m[0]);
        }
        for (const m of line.matchAll(PROCESS_ENV_RE)) {
            if (!credMatches.includes(m[0])) {
                pushSignal('notice', 'env-ref', 'environment variable access', m[0]);
            }
        }
        for (const re of OVERRIDE_PATTERNS) {
            const hit = line.match(re);
            if (hit)
                pushSignal('high', 'prompt-override', 'instruction override phrase', hit[0]);
        }
        for (const re of CONCEAL_PATTERNS) {
            const hit = line.match(re);
            if (hit)
                pushSignal('high', 'prompt-conceal', 'covert or user-concealment instruction', hit[0]);
        }
    }
    signals.sort((a, b) => (SEVERITY_RANK[b.severity] - SEVERITY_RANK[a.severity])
        || cmpText(a.code, b.code)
        || cmpText(a.match, b.match));
    let maxRank = 0;
    for (const s of signals) {
        if (SEVERITY_RANK[s.severity] > maxRank)
            maxRank = SEVERITY_RANK[s.severity];
    }
    return { signals, risk: RISK_BY_RANK[maxRank] };
}
function walkSkillDir(dir, relParts, depth, found) {
    let entries;
    try {
        entries = fs.readdirSync(dir, { withFileTypes: true });
    }
    catch {
        return;
    }
    entries.sort((a, b) => cmpText(a.name, b.name));
    for (const entry of entries) {
        if (entry.name === 'node_modules' || entry.name === '.git')
            continue;
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
            if (depth < MAX_SKILL_DEPTH)
                walkSkillDir(full, [...relParts, entry.name], depth + 1, found);
        }
        else if (entry.isFile() && entry.name === 'SKILL.md' && depth >= 1 && depth <= MAX_SKILL_DEPTH) {
            try {
                if (fs.statSync(full).size > MAX_SKILL_BYTES)
                    continue;
                found.push([['skills', ...relParts, 'SKILL.md'].join('/'), fs.readFileSync(full)]);
            }
            catch { /* skip unreadable skill file */ }
        }
    }
}
function collectSkillsFromDir(rootDir) {
    const skillsRoot = path.join(rootDir, 'skills');
    try {
        if (!fs.statSync(skillsRoot).isDirectory())
            return [];
    }
    catch {
        return [];
    }
    const found = [];
    walkSkillDir(skillsRoot, [], 0, found);
    return found;
}
function countLines(text) {
    if (!text)
        return 0;
    return text.replace(/\r?\n$/, '').split(/\r?\n/).length;
}
// Discover and analyze `skills/.../SKILL.md` files from a package file Map or directory.
function discoverPackageSkills(filesOrDir) {
    const pairs = [];
    const seenPaths = new Set();
    if (filesOrDir instanceof Map) {
        const entries = [...filesOrDir.entries()].sort((a, b) => cmpText(String(a[0]), String(b[0])));
        for (const [rawPath, content] of entries) {
            const norm = normalizeSkillPath(rawPath);
            if (!norm || seenPaths.has(norm))
                continue;
            seenPaths.add(norm);
            pairs.push([norm, content]);
        }
    }
    else if (typeof filesOrDir === 'string' && filesOrDir.length > 0) {
        for (const [norm, content] of collectSkillsFromDir(filesOrDir)) {
            if (!seenPaths.has(norm)) {
                seenPaths.add(norm);
                pairs.push([norm, content]);
            }
        }
    }
    pairs.sort((a, b) => cmpText(a[0], b[0]));
    return pairs.map(([relPath, raw]) => {
        const buf = Buffer.isBuffer(raw) ? raw : Buffer.from(String(raw ?? ''), 'utf8');
        const text = buf.toString('utf8');
        const { name, description, body } = parseSkillFrontmatter(text);
        const parentName = relPath.split('/').slice(-2, -1)[0];
        const scanText = description ? `${description}\n${body}` : body;
        const { signals, risk } = analyzeSkillContent(scanText);
        return {
            name: name || parentName,
            path: relPath,
            description,
            lines: countLines(text),
            bytes: buf.length,
            signals,
            risk,
        };
    });
}
// --- Read-only pnpm-workspace.yaml skills & permissions parser -------------
function splitTopLevelItems(inner, delimiter) {
    const out = [];
    let depth = 0;
    let start = 0;
    scanUnquoted(inner, (ch, i) => {
        if (ch === '[' || ch === '{')
            depth++;
        else if (ch === ']' || ch === '}')
            depth = Math.max(0, depth - 1);
        else if (ch === delimiter && depth === 0) {
            out.push(inner.slice(start, i));
            start = i + 1;
        }
        return false;
    });
    out.push(inner.slice(start));
    return out;
}
function parseFlowSequence(raw) {
    const trimmed = String(raw || '').trim();
    if (!trimmed.startsWith('[') || !trimmed.endsWith(']'))
        return null;
    const inner = trimmed.slice(1, -1).trim();
    if (!inner)
        return [];
    return splitTopLevelItems(inner, ',')
        .map((item) => unquoteScalar(item.trim()))
        .filter((item) => item !== '');
}
function parseMappingLine(line) {
    let indent = 0;
    while (indent < line.length && line[indent] === ' ')
        indent++;
    if (indent < line.length && line[indent] === '\t')
        return null;
    const trimmed = line.slice(indent);
    if (!trimmed || trimmed.startsWith('#'))
        return { blank: true, indent };
    if (trimmed === '-' || trimmed.startsWith('- ') || trimmed.startsWith('-\t')) {
        const val = stripInlineComment(trimmed.slice(1)).trim();
        return { seq: true, indent, value: unquoteScalar(val) };
    }
    let key = '';
    let colonIdx = -1;
    if (trimmed[0] === '"' || trimmed[0] === "'") {
        const q = trimmed[0];
        let i = 1;
        while (i < trimmed.length) {
            if (q === '"' && trimmed[i] === '\\') {
                i += 2;
                continue;
            }
            if (q === "'" && trimmed[i] === "'" && trimmed[i + 1] === "'") {
                i += 2;
                continue;
            }
            if (trimmed[i] === q)
                break;
            i++;
        }
        if (i >= trimmed.length)
            return null;
        key = unquoteScalar(trimmed.slice(0, i + 1));
        let j = i + 1;
        while (j < trimmed.length && (trimmed[j] === ' ' || trimmed[j] === '\t'))
            j++;
        if (trimmed[j] !== ':')
            return null;
        colonIdx = j;
    }
    else {
        for (let i = 0; i < trimmed.length; i++) {
            if (trimmed[i] === ':' && (i + 1 === trimmed.length || trimmed[i + 1] === ' ' || trimmed[i + 1] === '\t')) {
                colonIdx = i;
                break;
            }
        }
        if (colonIdx <= 0)
            return null;
        key = trimmed.slice(0, colonIdx).trim();
    }
    const rest = stripInlineComment(trimmed.slice(colonIdx + 1)).trim();
    return { indent, key, rest };
}
function parseFlowObject(raw) {
    const trimmed = String(raw || '').trim();
    if (!trimmed.startsWith('{') || !trimmed.endsWith('}'))
        return null;
    const inner = trimmed.slice(1, -1).trim();
    const map = new Map();
    if (!inner)
        return map;
    for (const part of splitTopLevelItems(inner, ',')) {
        const item = part.trim();
        if (!item)
            continue;
        const kv = parseMappingLine(item);
        if (isKeyLine(kv))
            map.set(kv.key, kv.rest);
    }
    return map;
}
function extractTopSection(lines, sectionKey) {
    let start = -1;
    let headRest = '';
    for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        if (!line || line[0] === ' ' || line[0] === '\t' || line[0] === '#')
            continue;
        const kv = parseMappingLine(line);
        if (isKeyLine(kv) && kv.key === sectionKey) {
            start = i;
            headRest = kv.rest;
            break;
        }
    }
    if (start === -1)
        return null;
    const body = [];
    for (let i = start + 1; i < lines.length; i++) {
        const line = lines[i];
        if (line.trim() === '' || line.trimStart().startsWith('#')) {
            body.push(line);
            continue;
        }
        if (line[0] === ' ' || line[0] === '\t') {
            body.push(line);
            continue;
        }
        break;
    }
    return { headRest, body };
}
function parseSkillPermissionValue(raw, bodyLines, startIdx, keyIndent) {
    if (raw === 'true')
        return { value: true, nextIdx: startIdx + 1 };
    if (raw === 'false')
        return { value: false, nextIdx: startIdx + 1 };
    if (raw.startsWith('[')) {
        let combined = raw;
        let idx = startIdx + 1;
        while (!combined.trim().endsWith(']') && idx < bodyLines.length) {
            combined += ` ${stripInlineComment(bodyLines[idx]).trim()}`;
            idx++;
        }
        const list = parseFlowSequence(combined);
        return { value: list === null ? null : list, nextIdx: idx };
    }
    if (raw === '') {
        const items = [];
        let idx = startIdx + 1;
        while (idx < bodyLines.length) {
            const parsed = parseMappingLine(bodyLines[idx]);
            if (!parsed)
                break;
            if ('blank' in parsed) {
                idx++;
                continue;
            }
            if ('seq' in parsed && parsed.indent >= keyIndent) {
                if (parsed.value !== '')
                    items.push(parsed.value);
                idx++;
                continue;
            }
            break;
        }
        return { value: items.length > 0 ? items : null, nextIdx: idx };
    }
    return { value: null, nextIdx: startIdx + 1 };
}
function parseWorkspaceSkillsSection(section) {
    if (!section)
        return { disabled: false, dirs: null };
    if (section.headRest.startsWith('{')) {
        const obj = parseFlowObject(section.headRest);
        if (!obj || !obj.has('dirs'))
            return { disabled: false, dirs: null };
        const dirs = parseFlowSequence(obj.get('dirs'));
        return { disabled: Array.isArray(dirs) && dirs.length === 0, dirs };
    }
    let baseIndent = -1;
    for (let i = 0; i < section.body.length; i++) {
        const kv = parseMappingLine(section.body[i]);
        if (!isKeyLine(kv))
            continue;
        if (baseIndent === -1)
            baseIndent = kv.indent;
        if (kv.indent !== baseIndent || kv.key !== 'dirs')
            continue;
        const { value } = parseSkillPermissionValue(kv.rest, section.body, i, kv.indent);
        const dirs = Array.isArray(value) ? value : null;
        return { disabled: Array.isArray(dirs) && dirs.length === 0, dirs };
    }
    return { disabled: false, dirs: null };
}
function resolvePermissionContainer(bodyLines) {
    let baseIndent = -1;
    for (const line of bodyLines) {
        const kv = parseMappingLine(line);
        if (isKeyLine(kv)) {
            baseIndent = kv.indent;
            break;
        }
    }
    if (baseIndent <= 0)
        return { lines: [], pkgIndent: -1 };
    const topKeys = [];
    for (let i = 0; i < bodyLines.length; i++) {
        const kv = parseMappingLine(bodyLines[i]);
        if (isKeyLine(kv) && kv.indent === baseIndent) {
            topKeys.push({ key: kv.key, rest: kv.rest, idx: i });
        }
    }
    const hasUnused = topKeys.some((k) => k.key === 'unused' && k.rest !== '' && !k.rest.startsWith('{'));
    const rulesEntry = topKeys.find((k) => k.key === 'rules');
    let rulesIsContainer = false;
    if (rulesEntry) {
        const nextIdx = topKeys.find((k) => k.idx > rulesEntry.idx)?.idx ?? bodyLines.length;
        let firstChildIndent = -1;
        for (let j = rulesEntry.idx + 1; j < nextIdx; j++) {
            const kv = parseMappingLine(bodyLines[j]);
            if (!isKeyLine(kv))
                continue;
            if (firstChildIndent === -1)
                firstChildIndent = kv.indent;
            if (kv.indent === firstChildIndent && (kv.key === 'build' || kv.key === 'skills')) {
                rulesIsContainer = false;
                break;
            }
            if (kv.indent > firstChildIndent || kv.rest.startsWith('{'))
                rulesIsContainer = true;
        }
    }
    if (hasUnused || rulesIsContainer) {
        if (!rulesEntry)
            return { lines: [], pkgIndent: -1 };
        const nextIdx = topKeys.find((k) => k.idx > rulesEntry.idx)?.idx ?? bodyLines.length;
        const slice = bodyLines.slice(rulesEntry.idx + 1, nextIdx);
        let pkgIndent = -1;
        for (const line of slice) {
            const kv = parseMappingLine(line);
            if (isKeyLine(kv)) {
                pkgIndent = kv.indent;
                break;
            }
        }
        return { lines: slice, pkgIndent };
    }
    return { lines: bodyLines, pkgIndent: baseIndent };
}
// Parse pnpm-workspace.yaml text for workspace `skills.dirs` and per-package `permissions.<pkg>.skills`.
function readPnpmSkillConfig(yamlText) {
    if (typeof yamlText !== 'string' || !yamlText.trim()) {
        return { disabled: false, dirs: null, packages: {} };
    }
    const lines = yamlText.replace(/\r\n/g, '\n').replace(/\r/g, '\n').split('\n');
    const { disabled, dirs } = parseWorkspaceSkillsSection(extractTopSection(lines, 'skills'));
    const permSection = extractTopSection(lines, 'permissions');
    const packages = {};
    if (!permSection || permSection.headRest === '{}') {
        return { disabled, dirs, packages };
    }
    const { lines: containerLines, pkgIndent } = resolvePermissionContainer(permSection.body);
    if (pkgIndent <= 0)
        return { disabled, dirs, packages };
    let i = 0;
    while (i < containerLines.length) {
        const kv = parseMappingLine(containerLines[i]);
        if (!isKeyLine(kv) || kv.indent !== pkgIndent) {
            i++;
            continue;
        }
        const pkgName = kv.key;
        if (kv.rest.startsWith('{')) {
            const obj = parseFlowObject(kv.rest);
            const rawSkills = obj && obj.has('skills') ? (obj.get('skills') ?? null) : null;
            if (rawSkills === null) {
                packages[pkgName] = null;
            }
            else {
                packages[pkgName] = parseSkillPermissionValue(rawSkills, [], 0, 0).value;
            }
            i++;
            continue;
        }
        let end = i + 1;
        while (end < containerLines.length) {
            const next = parseMappingLine(containerLines[end]);
            if (isKeyLine(next) && next.indent <= pkgIndent)
                break;
            end++;
        }
        let skillVal = null;
        for (let j = i + 1; j < end; j++) {
            const prop = parseMappingLine(containerLines[j]);
            if (!isKeyLine(prop))
                continue;
            if (prop.key === 'skills') {
                const parsed = parseSkillPermissionValue(prop.rest, containerLines.slice(0, end), j, prop.indent);
                skillVal = parsed.value;
                j = parsed.nextIdx - 1;
            }
        }
        packages[pkgName] = skillVal;
        i = end;
    }
    return { disabled, dirs, packages };
}
function readPnpmSkillConfigFromDir(dir) {
    let yamlText = '';
    try {
        yamlText = fs.readFileSync(path.join(dir, 'pnpm-workspace.yaml'), 'utf8');
    }
    catch { /* absent or unreadable */ }
    return readPnpmSkillConfig(yamlText);
}
function skillPermissionFor(config, name, version) {
    if (!config || !config.packages)
        return null;
    if (version && Object.prototype.hasOwnProperty.call(config.packages, `${name}@${version}`)) {
        return config.packages[`${name}@${version}`];
    }
    if (Object.prototype.hasOwnProperty.call(config.packages, name)) {
        return config.packages[name];
    }
    return null;
}
// Evaluate discovered skills against a package's pnpm `skills` permission and workspace disabled flag.
function evaluateSkillPermissions(skills, permSkills, { disabled = false } = {}) {
    const list = Array.isArray(skills) ? skills : [];
    const allowedSet = Array.isArray(permSkills) ? new Set(permSkills) : null;
    const shippedNames = new Set(list.map((s) => (typeof s === 'string' ? s : s.name)));
    const allowed = [];
    const denied = [];
    const undecided = [];
    const evaluated = list.map((entry) => {
        const obj = typeof entry === 'string' ? { name: entry } : entry;
        let st;
        if (disabled)
            st = 'disabled';
        else if (permSkills === true)
            st = 'allowed';
        else if (permSkills === false)
            st = 'denied';
        else if (allowedSet)
            st = allowedSet.has(obj.name) ? 'allowed' : 'denied';
        else
            st = 'undecided';
        if (st === 'allowed')
            allowed.push(obj.name);
        else if (st === 'denied')
            denied.push(obj.name);
        else if (st === 'undecided')
            undecided.push(obj.name);
        return { ...obj, status: st };
    });
    let status;
    if (disabled) {
        status = 'disabled';
    }
    else if (permSkills === true) {
        status = 'allowed';
    }
    else if (permSkills === false) {
        status = 'denied';
    }
    else if (allowedSet) {
        if (list.length === 0)
            status = allowedSet.size === 0 ? 'denied' : 'allowed';
        else if (allowed.length === list.length)
            status = 'allowed';
        else if (allowed.length === 0)
            status = 'denied';
        else
            status = 'partial';
    }
    else {
        status = 'undecided';
    }
    const unknownAllowed = allowedSet
        ? [...allowedSet].filter((name) => !shippedNames.has(name)).sort(cmpText)
        : [];
    return {
        status,
        disabled: Boolean(disabled),
        allowed,
        denied,
        undecided,
        unknownAllowed,
        skills: evaluated,
    };
}
function formatPermissionHeader(permStatus) {
    if (!permStatus)
        return '';
    if (typeof permStatus === 'string') {
        return permStatus === 'disabled' ? ' (disabled via skills.dirs: [])' : ` (${permStatus})`;
    }
    if (permStatus.status === 'disabled')
        return ' (disabled via skills.dirs: [])';
    if (permStatus.status === 'partial') {
        return ` (partial: ${permStatus.allowed.length} allowed, ${permStatus.denied.length} denied)`;
    }
    return permStatus.status ? ` (${permStatus.status})` : '';
}
// Render concise terminal lines for dependency skills inside `review`.
function formatSkillSummary(pkgSkills, permStatus) {
    const list = Array.isArray(pkgSkills) ? pkgSkills : [];
    if (list.length === 0)
        return '';
    const statusByPath = new Map();
    const statusByName = new Map();
    if (permStatus && typeof permStatus === 'object' && Array.isArray(permStatus.skills)) {
        for (const s of permStatus.skills) {
            if (s.path)
                statusByPath.set(s.path, s.status);
            if (s.name && !statusByName.has(s.name))
                statusByName.set(s.name, s.status);
        }
    }
    const fallbackStatus = typeof permStatus === 'string'
        ? permStatus
        : (permStatus && permStatus.status && permStatus.status !== 'partial' ? permStatus.status : null);
    const lines = [`   skills: ${list.length} shipped${formatPermissionHeader(permStatus)}`];
    for (const s of list) {
        const perSkill = statusByPath.get(s.path) || statusByName.get(s.name) || fallbackStatus;
        const tags = perSkill ? `${s.risk}, ${perSkill}` : s.risk;
        const lineCount = `${s.lines} ${s.lines === 1 ? 'line' : 'lines'}`;
        const desc = s.description ? ` - ${compactSnippet(s.description, 90)}` : '';
        lines.push(`     ${s.name} (${s.path}, ${lineCount}) [${tags}]${desc}`);
        const maxSignals = 5;
        const sigs = Array.isArray(s.signals) ? s.signals : [];
        for (const sig of sigs.slice(0, maxSignals)) {
            lines.push(`       ${sig.severity} [${sig.code}]: ${sig.match}`);
        }
        if (sigs.length > maxSignals) {
            lines.push(`       ... and ${sigs.length - maxSignals} more signal(s)`);
        }
    }
    return lines.join('\n');
}
