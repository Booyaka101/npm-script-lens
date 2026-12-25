"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.stripComments = stripComments;
exports.isPrivateOrReservedIpv4 = isPrivateOrReservedIpv4;
exports.registrableDomain = registrableDomain;
exports.extractEndpointsFromTexts = extractEndpointsFromTexts;
exports.collectLifecycleEndpoints = collectLifecycleEndpoints;
exports.diffEndpoints = diffEndpoints;
// Install-time endpoint extractor and host-diff forecaster. Walks JS/TS files
// reachable from lifecycle scripts plus binding.gyp, strips comments so docs
// URLs do not create noise, and flags newly introduced external domains, public
// IPv4 URLs, and webhook/paste/tunnel exfil endpoints even when package.json is
// unchanged.
const analyzer_1 = require("./analyzer");
const MAX_URLS = 40;
const MULTI_PART_TLDS = new Set([
    'co.uk', 'com.au', 'org.uk', 'gov.uk', 'co.jp', 'com.br', 'net.au', 'org.au', 'co.nz',
]);
const BENIGN_DOMAINS = new Set([
    'localhost',
    'example.com',
    'example.org',
    'example.net',
    'schema.org',
    'json-schema.org',
    'w3.org',
    'spdx.org',
    'opensource.org',
    'creativecommons.org',
    'nodejs.org',
    'npmjs.org',
    'yarnpkg.com',
    'mozilla.org',
    'ecma-international.org',
    'unicode.org',
    'ietf.org',
    'wikipedia.org',
    'gnu.org',
    'apache.org',
    'mit-license.org',
]);
const SUSPICIOUS_ENDPOINT_PATTERNS = [
    /(?:^|\.)webhook\.site$/i,
    /(?:^|\.)requestbin\.(?:com|net|io)$/i,
    /(?:^|\.)pipedream\.net$/i,
    /(?:^|\.)ngrok-free\.app$/i,
    /(?:^|\.)ngrok\.io$/i,
    /(?:^|\.)trycloudflare\.com$/i,
    /(?:^|\.)interact\.sh$/i,
    /(?:^|\.)oastify\.com$/i,
    /(?:^|\.)burpcollaborator\.net$/i,
    /(?:^|\.)pastebin\.com$/i,
    /(?:^|\.)paste\.ee$/i,
    /(?:^|\.)hastebin\.com$/i,
    /(?:^|\.)transfer\.sh$/i,
    /(?:^|\.)file\.io$/i,
];
const SUSPICIOUS_PATH_ENDPOINTS = [
    'discord.com/api/webhooks',
    'discordapp.com/api/webhooks',
    'api.telegram.org/bot',
    'hooks.slack.com/services',
    'slack.com/api/chat.postmessage',
];
const URL_RE = /\b(?:https?|wss?):\/\/([^\s"'`<>()[\]{}\\]+)(?:[^\s"'`<>)\]}]*)/gi;
const IPV4_RE = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/;
/** Strip JS line and block comments while preserving string and template literals. */
function stripComments(code = '') {
    const src = String(code || '');
    let out = '';
    let quote = '';
    let inLineComment = false;
    let inBlockComment = false;
    for (let i = 0; i < src.length; i++) {
        const ch = src[i];
        const next = src[i + 1];
        if (inLineComment) {
            if (ch === '\n' || ch === '\r') {
                inLineComment = false;
                out += ch;
            }
            continue;
        }
        if (inBlockComment) {
            if (ch === '*' && next === '/') {
                inBlockComment = false;
                i++;
                out += ' ';
            }
            else if (ch === '\n') {
                out += '\n';
            }
            continue;
        }
        if (quote) {
            out += ch;
            if (ch === '\\' && i + 1 < src.length) {
                out += next;
                i++;
            }
            else if (ch === quote) {
                quote = '';
            }
            continue;
        }
        if (ch === "'" || ch === '"' || ch === '`') {
            quote = ch;
            out += ch;
            continue;
        }
        if (ch === '/' && next === '/') {
            inLineComment = true;
            i++;
            continue;
        }
        if (ch === '/' && next === '*') {
            inBlockComment = true;
            i++;
            continue;
        }
        out += ch;
    }
    return out;
}
function isIpv4Literal(host = '') {
    const m = IPV4_RE.exec(String(host || '').trim());
    if (!m)
        return false;
    return Number(m[1]) <= 255 && Number(m[2]) <= 255 && Number(m[3]) <= 255 && Number(m[4]) <= 255;
}
function isPrivateOrReservedIpv4(host = '') {
    const clean = String(host || '').trim().replace(/^\[|\]$/g, '');
    const m = IPV4_RE.exec(clean);
    if (!m)
        return false;
    const a = Number(m[1]);
    const b = Number(m[2]);
    const c = Number(m[3]);
    const d = Number(m[4]);
    if (a > 255 || b > 255 || c > 255 || d > 255)
        return false;
    if (a === 0 || a === 10 || a === 127)
        return true;
    if (a === 169 && b === 254)
        return true;
    if (a === 172 && b >= 16 && b <= 31)
        return true;
    if (a === 192 && b === 168)
        return true;
    if (a === 100 && b >= 64 && b <= 127)
        return true;
    return a >= 224;
}
function registrableDomain(rawHost = '') {
    const clean = String(rawHost || '')
        .trim()
        .toLowerCase()
        .replace(/:\d+$/, '')
        .replace(/\.+$/, '');
    if (!clean)
        return '';
    if (clean === 'localhost' || isIpv4Literal(clean))
        return clean;
    const labels = clean.split('.').filter(Boolean);
    let domain;
    if (labels.length <= 2) {
        domain = labels.join('.');
    }
    else {
        const tail2 = labels.slice(-2).join('.');
        domain = MULTI_PART_TLDS.has(tail2) ? labels.slice(-3).join('.') : tail2;
    }
    // Collapse GitHub/npm release CDN domains so download redirects stay quiet.
    if (domain === 'githubusercontent.com')
        return 'github.com';
    if (domain === 'npmjs.com')
        return 'npmjs.org';
    return domain;
}
function normalizeExtractedHost(raw = '') {
    let host = String(raw || '').toLowerCase().trim();
    const slash = host.indexOf('/');
    if (slash >= 0)
        host = host.slice(0, slash);
    const at = host.lastIndexOf('@');
    if (at >= 0)
        host = host.slice(at + 1);
    host = host.replace(/:\d+$/, '').replace(/\.+$/, '').replace(/[,;:'"]+$/, '');
    if (!host || host.includes('${') || (!host.includes('.') && host !== 'localhost'))
        return '';
    return host;
}
function extractEndpointsFromTexts(entries = []) {
    const urls = new Set();
    const hosts = new Set();
    const domains = new Set();
    const rawIpUrls = new Set();
    const suspiciousEndpoints = new Set();
    for (const entry of entries || []) {
        if (!entry || !entry.text)
            continue;
        const text = entry.stripJsComments ? stripComments(entry.text) : String(entry.text);
        URL_RE.lastIndex = 0;
        let match;
        while ((match = URL_RE.exec(text)) !== null) {
            const fullUrl = match[0].replace(/[),.;:'"`]+$/, '');
            const host = normalizeExtractedHost(match[1]);
            if (!host)
                continue;
            if (isIpv4Literal(host)) {
                if (isPrivateOrReservedIpv4(host))
                    continue;
                if (urls.size < MAX_URLS)
                    urls.add(fullUrl);
                hosts.add(host);
                domains.add(host);
                rawIpUrls.add(fullUrl);
                continue;
            }
            const domain = registrableDomain(host);
            if (!domain || BENIGN_DOMAINS.has(domain))
                continue;
            if (urls.size < MAX_URLS)
                urls.add(fullUrl);
            hosts.add(host);
            domains.add(domain);
            const lowerUrl = fullUrl.toLowerCase();
            if (SUSPICIOUS_ENDPOINT_PATTERNS.some((re) => re.test(host)) ||
                SUSPICIOUS_PATH_ENDPOINTS.some((p) => lowerUrl.includes(p))) {
                suspiciousEndpoints.add(fullUrl);
            }
        }
    }
    return {
        urls: [...urls],
        hosts: [...hosts].sort(),
        domains: [...domains].sort(),
        rawIpUrls: [...rawIpUrls].sort(),
        suspiciousEndpoints: [...suspiciousEndpoints].sort(),
    };
}
function collectLifecycleEndpoints(pkg) {
    const files = pkg && pkg.files instanceof Map ? pkg.files : new Map();
    const scripts = (pkg && (pkg.scripts || pkg.allScripts)) || {};
    const entrySet = new Set();
    const byFile = new Map();
    const seen = new Set();
    for (const cmd of Object.values(scripts)) {
        if (typeof cmd !== 'string' || !cmd.trim())
            continue;
        for (const ep of (0, analyzer_1.commandEntryFiles)(cmd, files))
            entrySet.add(ep);
    }
    const entryFiles = [...entrySet];
    if (entryFiles.length > 0 && files.size > 0) {
        (0, analyzer_1.walkFiles)(files, entryFiles, new Set(), byFile, { seen });
    }
    const reachable = new Set([...entryFiles, ...byFile.keys()]);
    for (const name of files.keys()) {
        if (name === 'binding.gyp' || name.endsWith('.gypi'))
            reachable.add(name);
    }
    const entries = [];
    for (const [k, cmd] of Object.entries(scripts)) {
        if (typeof cmd === 'string' && cmd.trim()) {
            entries.push({ file: `package.json#scripts.${k}`, text: cmd, stripJsComments: false });
        }
    }
    for (const filePath of reachable) {
        const content = files.get(filePath);
        if (typeof content !== 'string')
            continue;
        const isGyp = filePath === 'binding.gyp' || filePath.endsWith('.gypi');
        entries.push({ file: filePath, text: content, stripJsComments: !isGyp });
    }
    return extractEndpointsFromTexts(entries);
}
function diffEndpoints(prevEndpoints, nextEndpoints) {
    const next = nextEndpoints || { hosts: [], domains: [], rawIpUrls: [], suspiciousEndpoints: [] };
    if (!prevEndpoints) {
        return {
            gainedHosts: [],
            gainedDomains: [],
            newRawIpUrls: [...(next.rawIpUrls || [])],
            suspiciousEndpoints: [...(next.suspiciousEndpoints || [])],
        };
    }
    const prevHosts = new Set(prevEndpoints.hosts || []);
    const prevDomains = new Set(prevEndpoints.domains || []);
    const prevRawHosts = new Set((prevEndpoints.rawIpUrls || []).map((u) => {
        try {
            return new URL(u).hostname;
        }
        catch {
            return u;
        }
    }));
    const gainedHosts = (next.hosts || []).filter((h) => !prevHosts.has(h));
    const gainedDomains = (next.domains || []).filter((d) => !prevDomains.has(d));
    const newRawIpUrls = (next.rawIpUrls || []).filter((u) => {
        try {
            return !prevRawHosts.has(new URL(u).hostname);
        }
        catch {
            return true;
        }
    });
    return {
        gainedHosts,
        gainedDomains,
        newRawIpUrls,
        suspiciousEndpoints: [...(next.suspiciousEndpoints || [])],
    };
}
