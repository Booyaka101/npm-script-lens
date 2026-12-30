import * as fs from 'node:fs';
import * as path from 'node:path';
import * as zlib from 'node:zlib';
import { Readable } from 'node:stream';
import type { ReadableStream as WebReadableStream } from 'node:stream/web';
import * as tar from 'tar';

interface PackageResult {
  name: string;
  version: string;
  scripts: Record<string, string>;
  allScripts: Record<string, string>;
  bin: Record<string, string>;
  files: Map<string, string>;
  skipped: string[];
  capped?: boolean;
  implicitGyp: boolean;
}

interface PackumentVersionDoc {
  version?: string;
  scripts?: Record<string, string>;
  bin?: string | Record<string, string>;
  hasInstallScript?: boolean;
  dist?: { tarball?: string; attestations?: unknown };
  repository?: string | { url?: string };
  _npmUser?: { trustedPublisher?: unknown };
}

interface Packument {
  versions?: Record<string, PackumentVersionDoc>;
  time?: Record<string, string>;
  maintainers?: unknown[];
  repository?: string | { url?: string };
}

interface FetchableError extends Error {
  final?: boolean;
}

const REGISTRY = process.env.NPM_SCRIPT_LENS_REGISTRY || 'https://registry.npmjs.org';
// What npm actually runs when installing a dependency from the registry
// (prepare only runs for git/local sources, so auditing it would false-alarm
// on the many packages that publish leftover "prepare": "husky install").
const LIFECYCLE = ['preinstall', 'install', 'postinstall'];
const MAX_FILE_BYTES = 2 * 1024 * 1024;
const TEXT_FILE = /\.(js|cjs|mjs|ts|mts|cts|json|gyp|gypi)$/;
// pnpm 12.11+ / 12.18+ agent skills live at skills/<name>/SKILL.md up to 3 levels deep.
const isSkillFile = (rel: string): boolean => /^skills\/(?:[^/]+\/){1,3}SKILL\.md$/.test(rel);
// Node runs a bin by its #! line whatever its name (bin/cli, bin/crc32.njs),
// so any other file is kept when it opens with one.
const isScript = (buf: Buffer): boolean => buf[0] === 0x23 && buf[1] === 0x21;

function pickLifecycle(scripts: Record<string, string> | undefined | null): Record<string, string> {
  const out: Record<string, string> = {};
  for (const k of LIFECYCLE) if (scripts && typeof scripts[k] === 'string') out[k] = scripts[k];
  return out;
}

// One retry on transient network failures and on a 429, after its
// Retry-After (capped); hung connections get cut by the abort timeout instead
// of stalling the whole audit.
async function fetchOk(url: string, timeoutMs: number, attempt = 0): Promise<Response> {
  let wait = 1000;
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(timeoutMs), headers: { accept: 'application/json' } });
    if (res.status === 429) {
      if (attempt > 0) throw Object.assign(new Error(`HTTP 429 (rate limited by the registry) for ${url}`), { final: true });
      wait = Math.min(Number(res.headers.get('retry-after')) || 1, 30) * 1000;
      throw new Error('HTTP 429');
    }
    if (res.status >= 500 && attempt === 0) throw new Error(`HTTP ${res.status}`);
    if (!res.ok) throw Object.assign(new Error(`HTTP ${res.status} for ${url}`), { final: true });
    return res;
  } catch (err) {
    if ((err as FetchableError)?.final || attempt > 0) throw err;
    await new Promise((r) => setTimeout(r, wait));
    return fetchOk(url, timeoutMs, 1);
  }
}

// Download a tarball and index its text files (js/ts/json/gyp/gypi, and
// #! scripts) into a Map of path (without the leading "package/"
// folder) -> file content string. .gypi is indexed too because binding.gyp
// routinely `includes` one (better-sqlite3's deps/common.gypi) and the gyp
// scanner follows those; .ts because deno/tsx/bun entry points are
// TypeScript. Resolves { files, skipped }: skipped lists the files over the
// size cap, so a missing entry point can say why.
async function downloadTarball(url: string): Promise<{ files: Map<string, string>; skipped: string[] }> {
  const res = await fetchOk(url, 120000);
  if (!res.body) throw new Error(`Empty response body for ${url}`);
  const body = res.body;
  return new Promise((resolve, reject) => {
    const files = new Map<string, string>();
    const skipped = new Set<string>();
    const gunzip = zlib.createGunzip();
    const src = Readable.fromWeb(body as WebReadableStream);
    let settled = false;
    const fail = (err: unknown): void => {
      if (settled) return;
      settled = true;
      src.destroy();
      gunzip.destroy();
      reject(err);
    };
    const parser = new tar.Parser({
      onReadEntry(entry: tar.ReadEntry): void {
        const rel = entry.path.replace(/^(?:\.\/)+/, '');
        if (!rel || rel.startsWith('/') || rel === '..' || rel.startsWith('../')) {
          entry.resume();
          return;
        }
        const p = path.posix.normalize(rel.replace(/^[^/]+\//, ''));
        // node-tar unpack treats ContiguousFile ('7') identically to File ('0'/'\0')
        // and refuses entries that traverse above the extraction root.
        const isFile = entry.type === 'File' || entry.type === 'ContiguousFile';
        if (!isFile || !p || p === '.' || p === '..' || p.startsWith('../') || p.startsWith('/')) {
          entry.resume();
          return;
        }
        const text = TEXT_FILE.test(p) || isSkillFile(p);
        const fits = entry.size <= MAX_FILE_BYTES;
        if (!fits) {
          files.delete(p);
          skipped.add(p);
          entry.resume();
          return;
        }
        let keep = true;
        const chunks: Buffer[] = [];
        entry.on('error', fail);
        entry.on('data', (chunk: Buffer) => {
          if (keep && !text && chunks.length === 0 && !isScript(chunk)) {
            keep = false;
            files.delete(p);
            skipped.delete(p);
          }
          if (keep) chunks.push(chunk);
        });
        entry.on('end', () => {
          if (keep) {
            if (text || chunks.length > 0) {
              skipped.delete(p);
              files.set(p, Buffer.concat(chunks).toString('utf8'));
            } else {
              files.delete(p);
              skipped.delete(p);
            }
          }
        });
        entry.resume();
      },
    });
    parser.on('error', fail);
    parser.on('end', () => {
      if (!settled) {
        settled = true;
        resolve({ files, skipped: [...skipped] });
      }
    });
    // Node's Readable.pipe accepts node-tar's Minipass-style writable Parser.
    src
      .on('error', fail)
      .pipe(gunzip)
      .on('error', fail)
      .pipe(parser as unknown as NodeJS.WritableStream);
  });
}

// The whole packument for one name: every version doc plus per-version publish
// times. One GET, shared by trust enrichment (fetchTrust) and the
// trust-downgrade check, which both read versions[v].dist and time[v].
async function fetchPackument(name: string): Promise<Packument> {
  const res = await fetchOk(`${REGISTRY}/${name.replace(/\//g, '%2f')}`, 30000);
  return (await res.json()) as Packument;
}

// Fetch one package version: its lifecycle scripts plus the tarball file index
// needed for deep analysis. Packages with no install-time behavior skip the
// tarball download entirely (the registry's hasInstallScript flag covers
// implicit node-gyp builds too).
const normalizeBin = (bin: unknown, name: string): Record<string, string> => (
  typeof bin === 'string' ? { [name.split('/').pop() as string]: bin } : ((bin as Record<string, string>) || {})
);

async function fetchPackage(
  name: string,
  version: string,
  { forceTarball = false }: { forceTarball?: boolean } = {},
): Promise<PackageResult> {
  const meta = (await fetchOk(`${REGISTRY}/${name.replace('/', '%2f')}/${encodeURIComponent(version)}`, 30000)
    .then((r) => r.json())) as PackumentVersionDoc;
  let scripts = pickLifecycle(meta.scripts);
  let allScripts: Record<string, string> = meta.scripts || {};
  let bin = normalizeBin(meta.bin, name);
  if ((Object.keys(scripts).length === 0 && !meta.hasInstallScript && !forceTarball) || !meta.dist || !meta.dist.tarball) {
    return { name, version, scripts, allScripts, bin, files: new Map(), skipped: [], implicitGyp: false };
  }
  const { files, skipped } = await downloadTarball(meta.dist.tarball);
  const pkgJson = files.get('package.json');
  if (pkgJson) {
    try {
      const parsed = JSON.parse(pkgJson) as PackumentVersionDoc;
      allScripts = parsed.scripts || {};
      scripts = pickLifecycle(allScripts);
      bin = normalizeBin(parsed.bin, name);
    } catch { /* keep registry copy */ }
  }
  // npm runs an implicit `node-gyp rebuild` for packages shipping a root
  // binding.gyp without their own install/preinstall script: npm v12 blocks
  // these too, so surface them as a synthetic install script.
  const implicitGyp = files.has('binding.gyp') && !scripts.install && !scripts.preinstall;
  if (implicitGyp) scripts.install = 'node-gyp rebuild';
  return { name, version, scripts, allScripts, bin, files, skipped, implicitGyp };
}

function opensWithShebang(file: string): boolean {
  const fd = fs.openSync(file, 'r');
  try {
    const head = Buffer.alloc(2);
    return isScript(head.subarray(0, fs.readSync(fd, head, 0, 2, 0)));
  } finally {
    fs.closeSync(fd);
  }
}

// Offline mode: index the package already unpacked in node_modules the same
// way downloadTarball indexes a tarball (same files, size-capped), stopping
// at `limit` files. skipped lists the oversize ones; capped means the limit
// cut the walk short.
function indexLocalDir(dir: string, limit: number): { files: Map<string, string>; skipped: string[]; capped: boolean } {
  const files = new Map<string, string>();
  const skipped: string[] = [];
  let capped = false;
  const walk = (d: string, rel: string): void => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      if (files.size >= limit) {
        capped = true;
        return;
      }
      if (e.name === 'node_modules' || e.name.startsWith('.')) continue;
      const full = path.join(d, e.name);
      const r = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) walk(full, r);
      else if (e.isFile()) {
        if (fs.statSync(full).size > MAX_FILE_BYTES) skipped.push(r);
        else if (TEXT_FILE.test(e.name) || isSkillFile(r) || opensWithShebang(full)) files.set(r, fs.readFileSync(full, 'utf8'));
      }
    }
  };
  walk(dir, '');
  return { files, skipped, capped };
}

// Same contract as fetchPackage, sourced from disk. lockKey (npm lockfiles
// only) points at the exact install path, which finds nested/deduped copies;
// otherwise the top-level node_modules/<name> is tried.
// maxFiles: runtime callers raise it, since entry points can sit anywhere.
function loadLocalPackage(
  name: string,
  version: string,
  projectDir: string,
  lockKey?: string | null,
  { forceFiles = false, maxFiles = 400 }: { forceFiles?: boolean; maxFiles?: number } = {},
): PackageResult {
  const candidates: string[] = [];
  if (lockKey) candidates.push(path.join(projectDir, ...lockKey.split('/')));
  candidates.push(path.join(projectDir, 'node_modules', ...name.split('/')));
  const dir = candidates.find((c) => fs.existsSync(path.join(c, 'package.json')));
  if (!dir) throw new Error('not found in node_modules (offline mode)');
  const pkgJson = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8')) as PackumentVersionDoc;
  if (pkgJson.version !== version) {
    throw new Error(`node_modules has ${pkgJson.version}, lockfile wants ${version} (offline mode)`);
  }
  const allScripts = pkgJson.scripts || {};
  const scripts = pickLifecycle(allScripts);
  const bin = normalizeBin(pkgJson.bin, name);
  const hasGyp = fs.existsSync(path.join(dir, 'binding.gyp'));
  if (Object.keys(scripts).length === 0 && !hasGyp && !forceFiles) {
    return { name, version, scripts, allScripts, bin, files: new Map(), skipped: [], implicitGyp: false };
  }
  const { files, skipped, capped } = indexLocalDir(dir, maxFiles);
  const implicitGyp = hasGyp && !scripts.install && !scripts.preinstall;
  if (implicitGyp) scripts.install = 'node-gyp rebuild';
  return { name, version, scripts, allScripts, bin, files, skipped, capped, implicitGyp };
}

export { fetchPackage, fetchPackument, loadLocalPackage, indexLocalDir, LIFECYCLE, REGISTRY };
export type { PackageResult, Packument, PackumentVersionDoc };
