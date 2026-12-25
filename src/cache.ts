import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
const TOOL_VERSION: string = (require('../package.json') as { version: string }).version;

// Published tarballs are immutable, so analysis rows for name@version are
// deterministic per analyzer version: cache entries never expire, they are
// invalidated wholesale by a tool version bump.
function cacheDir(): string {
  if (process.env.NPM_SCRIPT_LENS_CACHE_DIR) return process.env.NPM_SCRIPT_LENS_CACHE_DIR;
  const base = process.env.XDG_CACHE_HOME ||
    (process.platform === 'win32'
      ? (process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local'))
      : path.join(os.homedir(), '.cache'));
  return path.join(base, 'npm-script-lens');
}

const fileFor = (name: string, version: string): string => path.join(cacheDir(), `${name.replace('/', '+')}@${version}.json`);

function cacheGet<T = unknown>(name: string, version: string): T | null {
  try {
    const doc = JSON.parse(fs.readFileSync(fileFor(name, version), 'utf8')) as { tool?: unknown; rows?: T };
    return doc.tool === TOOL_VERSION ? (doc.rows ?? null) : null;
  } catch {
    return null;
  }
}

function cacheSet(name: string, version: string, rows: unknown): void {
  try {
    fs.mkdirSync(cacheDir(), { recursive: true });
    fs.writeFileSync(fileFor(name, version), JSON.stringify({ tool: TOOL_VERSION, rows }));
  } catch { /* cache is best-effort */ }
}

// Trust data (downloads, advisories, provenance) drifts over time, same disk
// cache, but with a TTL instead of tool-version pinning.
const TRUST_TTL_MS = 24 * 60 * 60 * 1000;
const trustFile = (name: string, version: string): string => path.join(cacheDir(), `trust-${name.replace('/', '+')}@${version}.json`);

function trustGet<T = unknown>(name: string, version: string): T | null {
  try {
    const doc = JSON.parse(fs.readFileSync(trustFile(name, version), 'utf8')) as { ts: number; trust?: T };
    return Date.now() - doc.ts < TRUST_TTL_MS ? (doc.trust ?? null) : null;
  } catch {
    return null;
  }
}

function trustSet(name: string, version: string, trust: unknown): void {
  try {
    fs.mkdirSync(cacheDir(), { recursive: true });
    fs.writeFileSync(trustFile(name, version), JSON.stringify({ ts: Date.now(), trust }));
  } catch { /* cache is best-effort */ }
}

export { cacheGet, cacheSet, cacheDir, trustGet, trustSet };
