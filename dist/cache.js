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
exports.cacheGet = cacheGet;
exports.cacheSet = cacheSet;
exports.cacheDir = cacheDir;
exports.trustGet = trustGet;
exports.trustSet = trustSet;
const fs = __importStar(require("node:fs"));
const os = __importStar(require("node:os"));
const path = __importStar(require("node:path"));
const TOOL_VERSION = require('../package.json').version;
// Published tarballs are immutable, so analysis rows for name@version are
// deterministic per analyzer version: cache entries never expire, they are
// invalidated wholesale by a tool version bump.
function cacheDir() {
    if (process.env.NPM_SCRIPT_LENS_CACHE_DIR)
        return process.env.NPM_SCRIPT_LENS_CACHE_DIR;
    const base = process.env.XDG_CACHE_HOME ||
        (process.platform === 'win32'
            ? (process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local'))
            : path.join(os.homedir(), '.cache'));
    return path.join(base, 'npm-script-lens');
}
const fileFor = (name, version) => path.join(cacheDir(), `${name.replace('/', '+')}@${version}.json`);
function cacheGet(name, version) {
    try {
        const doc = JSON.parse(fs.readFileSync(fileFor(name, version), 'utf8'));
        return doc.tool === TOOL_VERSION ? (doc.rows ?? null) : null;
    }
    catch {
        return null;
    }
}
function cacheSet(name, version, rows) {
    try {
        fs.mkdirSync(cacheDir(), { recursive: true });
        fs.writeFileSync(fileFor(name, version), JSON.stringify({ tool: TOOL_VERSION, rows }));
    }
    catch { /* cache is best-effort */ }
}
// Trust data (downloads, advisories, provenance) drifts over time, same disk
// cache, but with a TTL instead of tool-version pinning.
const TRUST_TTL_MS = 24 * 60 * 60 * 1000;
const trustFile = (name, version) => path.join(cacheDir(), `trust-${name.replace('/', '+')}@${version}.json`);
function trustGet(name, version) {
    try {
        const doc = JSON.parse(fs.readFileSync(trustFile(name, version), 'utf8'));
        return Date.now() - doc.ts < TRUST_TTL_MS ? (doc.trust ?? null) : null;
    }
    catch {
        return null;
    }
}
function trustSet(name, version, trust) {
    try {
        fs.mkdirSync(cacheDir(), { recursive: true });
        fs.writeFileSync(trustFile(name, version), JSON.stringify({ ts: Date.now(), trust }));
    }
    catch { /* cache is best-effort */ }
}
