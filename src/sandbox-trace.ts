// Kernel-enforced Linux sandbox trace runner for install-time scripts.
// Shells out to the compiled Rust `sandbox-trace` binary (native/sandbox-trace:
// Landlock + seccomp-bpf + unprivileged CLONE_NEWNET + inotify canary
// credentials) and translates the unified JSON capability trace
// { exec, net, cred_read, fs_write, blocked, sandbox } into npm-script-lens
// risk signals.
//
// Strictly fail-closed: NEVER executes untrusted install scripts unsandboxed
// on non-Linux hosts or kernels lacking Landlock/seccomp-bpf.

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { execFileSync } from 'node:child_process';
import { score } from './analyzer';
import type { AnalysisRow } from './analyzer';

interface SandboxProbeResult {
  available: boolean;
  os?: string;
  arch?: string;
  landlock_abi?: number;
  landlock_fs?: boolean;
  landlock_net?: boolean;
  seccomp?: boolean;
  netns?: boolean;
  reason?: string;
  [key: string]: unknown;
}

interface SandboxExecEvent {
  path?: string;
  argv?: unknown[];
}

interface SandboxNetEvent {
  target?: string;
  family?: string;
  syscall?: string;
  blocked?: boolean;
}

interface SandboxCredEvent {
  kind?: string;
  name?: string;
  via?: string;
}

interface SandboxWriteEvent {
  path?: string;
  outside_workdir?: boolean;
  blocked?: boolean;
}

interface SandboxMeta {
  enforced: boolean;
  [key: string]: unknown;
}

interface SandboxTrace {
  schema: number;
  sandbox: SandboxMeta;
  workdir?: string;
  exec: SandboxExecEvent[];
  net: SandboxNetEvent[];
  cred_read: SandboxCredEvent[];
  fs_write: SandboxWriteEvent[];
  blocked: unknown[];
  timed_out?: boolean;
  [key: string]: unknown;
}

interface ExecErrorLike {
  stdout?: unknown;
  stderr?: unknown;
  code?: unknown;
  message?: unknown;
}

interface ProbeOptions {
  platform?: NodeJS.Platform | string;
  helperPath?: string;
}

interface RunSandboxedOptions {
  workdir: string;
  roPaths?: string[];
  rwPaths?: string[];
  env?: Record<string, string>;
  timeoutSec?: number;
  helperPath?: string;
  platform?: NodeJS.Platform | string;
  requireNetns?: boolean;
}

interface TracedScript {
  script: string;
  command: string;
  trace: SandboxTrace;
  signals: string[];
}

interface TraceSummary {
  exec: number;
  net: number;
  cred_read: number;
  fs_write: number;
  outside_workdir_writes: number;
  blocked: number;
  timed_out: boolean;
}

interface PackageTraceResult {
  sandbox: SandboxMeta | null;
  scripts: TracedScript[];
  summary: TraceSummary;
}

interface StageablePackage {
  name?: string;
  version?: string;
  scripts?: Record<string, string>;
  files?: Map<string, string>;
}

const TRACE_SCHEMA_VERSION = 1;
const DEFAULT_TIMEOUT_SEC = 15;
const NATIVE_ROOT = path.join(__dirname, '..', 'native');
const DIRECT_NODE_RE = /^(?:env\s+)?(?:[A-Za-z_][A-Za-z0-9_]*=\S+\s+)*(?:node|nodejs)\b/;

function resolveHelperPath(explicit?: string): string {
  if (explicit) return explicit;
  if (process.env.NPM_SCRIPT_LENS_SANDBOX_BIN) return process.env.NPM_SCRIPT_LENS_SANDBOX_BIN;
  const binName = process.platform === 'win32' ? 'sandbox-trace.exe' : 'sandbox-trace';
  const localBuild = path.join(NATIVE_ROOT, 'target', 'release', binName);
  if (fs.existsSync(localBuild)) return localBuild;
  return path.join(NATIVE_ROOT, 'bin', `sandbox-trace-${process.platform}-${process.arch}`);
}
const DEFAULT_HELPER = resolveHelperPath();

class SandboxUnavailableError extends Error {
  code: string;
  probe: SandboxProbeResult | null;

  constructor(message: string, probe: SandboxProbeResult | null = null) {
    super(message);
    this.name = 'SandboxUnavailableError';
    this.code = 'SANDBOX_UNAVAILABLE';
    this.probe = probe;
  }
}

const short = (s: string, n = 80): string => (s.length > n ? `${s.slice(0, n - 3)}...` : s);

// Validate the unified JSON capability trace contract shared with
// rust-symbol-audit. Rejects malformed or unenforced traces fail-closed.
function validateTrace(trace: unknown): SandboxTrace {
  if (!trace || typeof trace !== 'object') {
    throw new Error('sandbox trace must be a JSON object');
  }
  const obj = trace as Record<string, unknown>;
  if (obj.schema !== TRACE_SCHEMA_VERSION) {
    throw new Error(`unsupported sandbox trace schema: ${obj.schema} (expected ${TRACE_SCHEMA_VERSION})`);
  }
  const sandbox = obj.sandbox as Record<string, unknown> | undefined;
  if (!sandbox || typeof sandbox !== 'object' || sandbox.enforced !== true) {
    throw new Error('sandbox trace did not confirm kernel enforcement (sandbox.enforced !== true)');
  }
  for (const key of ['exec', 'net', 'cred_read', 'fs_write', 'blocked']) {
    if (!Array.isArray(obj[key])) {
      throw new Error(`sandbox trace missing array field '${key}'`);
    }
  }
  return obj as SandboxTrace;
}

// Probe whether this host can enforce the Linux kernel sandbox (Landlock +
// seccomp-bpf). Never runs untrusted code.
function probeSandbox({ platform = process.platform, helperPath }: ProbeOptions = {}): SandboxProbeResult {
  if (platform !== 'linux') {
    return {
      available: false,
      os: platform,
      arch: process.arch,
      landlock_abi: 0,
      landlock_fs: false,
      landlock_net: false,
      seccomp: false,
      netns: false,
      reason: `Linux kernel sandbox (--trace) requires Linux with Landlock + seccomp-bpf (current platform: ${platform})`,
    };
  }
  const helper = resolveHelperPath(helperPath);
  if (!fs.existsSync(helper)) {
    return {
      available: false,
      os: 'linux',
      arch: process.arch,
      landlock_abi: 0,
      landlock_fs: false,
      landlock_net: false,
      seccomp: false,
      netns: false,
      reason: `sandbox helper not found at ${helper}`,
    };
  }
  try {
    const out = execFileSync(helper, ['--probe'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 10000,
    });
    const parsed = JSON.parse(out) as SandboxProbeResult;
    return parsed;
  } catch (err) {
    const execErr = err as ExecErrorLike | null;
    if (execErr && typeof execErr.stdout === 'string' && execErr.stdout.trim().startsWith('{')) {
      try {
        return JSON.parse(execErr.stdout) as SandboxProbeResult;
      } catch { /* fall through */ }
    }
    const detail = execErr && execErr.code === 'ENOENT'
      ? `sandbox binary '${helper}' not found`
      : String((execErr && (execErr.stderr || execErr.message)) || err).trim();
    return {
      available: false,
      os: 'linux',
      arch: process.arch,
      landlock_abi: 0,
      landlock_fs: false,
      landlock_net: false,
      seccomp: false,
      netns: false,
      reason: `sandbox probe failed: ${detail}`,
    };
  }
}

// Fail closed before any execution if the kernel sandbox is unavailable.
function assertSandboxAvailable(opts: ProbeOptions = {}): SandboxProbeResult {
  const probe = probeSandbox(opts);
  if (!probe.available) {
    throw new SandboxUnavailableError(
      `--trace requires a Linux kernel sandbox (Landlock + seccomp-bpf) and refuses to run install scripts unsandboxed: ${probe.reason || 'unavailable'}`,
      probe,
    );
  }
  return probe;
}

// Execute a single command inside the Linux kernel sandbox and return the
// validated unified JSON capability trace.
function runSandboxedCommand(command: string[], {
  workdir,
  roPaths = [],
  rwPaths = [],
  env = {},
  timeoutSec = DEFAULT_TIMEOUT_SEC,
  helperPath,
  platform = process.platform,
  requireNetns = false,
}: RunSandboxedOptions): SandboxTrace {
  if (!Array.isArray(command) || command.length === 0) {
    throw new Error('runSandboxedCommand requires a non-empty command array');
  }
  assertSandboxAvailable({ platform, helperPath });
  const helper = resolveHelperPath(helperPath);
  const args = ['--workdir', workdir, '--timeout', String(timeoutSec)];
  for (const p of roPaths) args.push('--ro-path', p);
  for (const p of rwPaths) args.push('--rw-path', p);
  for (const [k, v] of Object.entries(env)) args.push('--env', `${k}=${v}`);
  if (requireNetns) args.push('--require-netns');
  args.push('--', ...command);

  let stdout: string;
  try {
    stdout = execFileSync(helper, args, {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      maxBuffer: 16 * 1024 * 1024,
      timeout: Math.max(15000, (Number(timeoutSec) + 10) * 1000),
    });
  } catch (err) {
    const execErr = err as ExecErrorLike | null;
    const detail = String((execErr && (execErr.stderr || execErr.message)) || err).trim();
    throw new SandboxUnavailableError(`sandbox execution failed closed: ${detail}`);
  }
  return validateTrace(JSON.parse(stdout));
}

// Materialize an in-memory tarball file Map into a fresh temporary directory,
// rejecting any path traversal attempts before anything executes.
function materializePackage(pkg: StageablePackage | null | undefined, baseDir = os.tmpdir()): string {
  const dir = fs.mkdtempSync(path.join(baseDir, 'lens-trace-'));
  const resolvedRoot = fs.realpathSync(dir);
  const files = pkg && pkg.files instanceof Map ? pkg.files : new Map<string, string>();
  for (const [rel, content] of files.entries()) {
    if (typeof rel !== 'string' || !rel || rel.startsWith('/') || rel.startsWith('\\')) continue;
    const norm = path.posix.normalize(rel.replace(/\\/g, '/'));
    if (norm === '..' || norm.startsWith('../') || path.isAbsolute(norm)) {
      throw new Error(`refusing unsafe tarball path during sandbox staging: ${rel}`);
    }
    const dest = path.resolve(resolvedRoot, norm);
    if (dest !== resolvedRoot && !dest.startsWith(resolvedRoot + path.sep)) {
      throw new Error(`refusing path escaping sandbox workdir: ${rel}`);
    }
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest, content, 'utf8');
    if (typeof content === 'string' && content.startsWith('#!')) {
      try { fs.chmodSync(dest, 0o755); } catch { /* non-posix */ }
    }
  }
  if (!files.has('package.json')) {
    fs.writeFileSync(path.join(resolvedRoot, 'package.json'), JSON.stringify({
      name: (pkg && pkg.name) || 'pkg',
      version: (pkg && pkg.version) || '0.0.0',
      scripts: (pkg && pkg.scripts) || {},
    }, null, 2));
  }
  return resolvedRoot;
}

// Translate a unified kernel sandbox trace into npm-script-lens signal strings
// compatible with analyzer.score().
function traceToSignals(
  trace: unknown,
  { scriptCommand = '', workdir = '' }: { scriptCommand?: string; workdir?: string } = {},
): string[] {
  const valid = validateTrace(trace);
  const signals = new Set<string>();
  const normWork = workdir ? path.posix.normalize(workdir.replace(/\\/g, '/')).replace(/\/$/, '') : '';
  const directNode = DIRECT_NODE_RE.test(scriptCommand.trim());
  let skippedWrapper = false;
  let skippedDirectNode = false;

  for (const e of valid.exec) {
    const exePath = String(e.path || '');
    const base = path.posix.basename(exePath.replace(/\\/g, '/'));
    const argv = Array.isArray(e.argv) ? e.argv.map(String) : [];
    const cmdText = argv.length > 0 ? argv.join(' ') : exePath;

    // Ignore the outer `/bin/sh -c <scriptCommand>` launcher itself
    if (!skippedWrapper && (base === 'sh' || base === 'dash' || base === 'bash') && argv[1] === '-c' && argv[2] === scriptCommand) {
      skippedWrapper = true;
      continue;
    }
    // Ignore the single top-level `node <entry>` when the script itself directly runs node
    if (directNode && !skippedDirectNode && (base === 'node' || base === 'nodejs')) {
      skippedDirectNode = true;
      continue;
    }
    signals.add(`exec: [sandbox] ${short(cmdText)}`);
  }

  for (const n of valid.net) {
    const target = n.target || n.family || 'unknown';
    const suffix = n.blocked ? ' (blocked)' : '';
    signals.add(`net: [sandbox] ${n.syscall || 'connect'} ${short(String(target))}${suffix}`);
  }

  for (const c of valid.cred_read) {
    const label = c.kind === 'env' ? `env ${c.name}` : `file ${c.name}`;
    const via = c.via ? ` (${c.via})` : '';
    signals.add(`cred: [sandbox] ${label}${via}`);
  }

  for (const w of valid.fs_write) {
    const rawPath = String(w.path || '').replace(/\\/g, '/');
    if (w.outside_workdir || w.blocked) {
      signals.add(`sandbox-escape: [sandbox] write outside workdir ${short(rawPath)} (blocked)`);
    } else {
      let rel = rawPath;
      if (normWork && rawPath.startsWith(`${normWork}/`)) rel = rawPath.slice(normWork.length + 1);
      signals.add(`fs: [sandbox] write ${short(rel)}`);
    }
  }

  return [...signals].sort();
}

// Merge per-script sandbox traces into existing static analysis rows and
// recompute risk scores.
type MergeableRow = Omit<AnalysisRow, 'risk'> & { risk: AnalysisRow['risk'] | 'ERROR' };

function mergeTraceIntoRows(
  rows: MergeableRow[] | null | undefined,
  scriptTraces: Array<{ script: string; command: string; trace: SandboxTrace }> | null | undefined,
): MergeableRow[] {
  const byScript = new Map((rows || []).map((r) => [r.script, r]));
  const merged: MergeableRow[] = (rows || []).map((r) => ({ ...r, signals: [...(r.signals || [])] }));
  const mergedByScript = new Map(merged.map((r) => [r.script, r]));

  for (const entry of scriptTraces || []) {
    const obsSignals = traceToSignals(entry.trace, {
      scriptCommand: entry.command,
      workdir: entry.trace.workdir,
    });
    let row = mergedByScript.get(entry.script);
    if (!row) {
      row = { script: entry.script, command: entry.command, risk: 'SAFE', signals: [] };
      merged.push(row);
      mergedByScript.set(entry.script, row);
    }
    const sigs = new Set(row.signals);
    for (const s of obsSignals) sigs.add(s);
    row.signals = [...sigs].sort();
    row.risk = score(row.signals);
    // Preserve reference lookup even if byScript existed
    if (byScript.has(entry.script)) row.traced = true;
  }
  return merged;
}

// Run every lifecycle script in `pkg` inside the Linux kernel sandbox and
// return { sandbox, scripts: [{ script, command, trace, signals }], summary }.
function tracePackageScripts(
  pkg: StageablePackage,
  {
    timeoutSec = DEFAULT_TIMEOUT_SEC,
    helperPath,
    platform = process.platform,
    requireNetns = false,
  }: {
    timeoutSec?: number;
    helperPath?: string;
    platform?: NodeJS.Platform | string;
    requireNetns?: boolean;
  } = {},
): PackageTraceResult | null {
  assertSandboxAvailable({ platform, helperPath });
  const scripts = (pkg && pkg.scripts) || {};
  const entries = Object.entries(scripts);
  if (entries.length === 0) return null;

  const workdir = materializePackage(pkg);
  const nodeDir = path.dirname(process.execPath);
  const nodeParent = path.basename(nodeDir) === 'bin' ? path.dirname(nodeDir) : nodeDir;
  const roPaths = [nodeParent];
  const basePath = process.env.PATH || '/usr/local/bin:/usr/bin:/bin';
  const childPath = basePath.split(path.delimiter).includes(nodeDir)
    ? basePath
    : `${nodeDir}${path.delimiter}${basePath}`;

  const traced: TracedScript[] = [];
  let sandboxMeta: SandboxMeta | null = null;
  try {
    for (const [script, command] of entries) {
      const trace = runSandboxedCommand(['/bin/sh', '-c', command], {
        workdir,
        roPaths,
        env: {
          PATH: childPath,
          npm_lifecycle_event: script,
          npm_package_name: String(pkg.name || ''),
          npm_package_version: String(pkg.version || ''),
        },
        timeoutSec,
        helperPath,
        platform,
        requireNetns,
      });
      sandboxMeta = trace.sandbox;
      const signals = traceToSignals(trace, { scriptCommand: command, workdir: trace.workdir });
      traced.push({ script, command, trace, signals });
    }
  } finally {
    fs.rmSync(workdir, { recursive: true, force: true });
  }

  return {
    sandbox: sandboxMeta,
    scripts: traced,
    summary: summarizeTracedScripts(traced),
  };
}

function summarizeTracedScripts(
  scriptTraces: Array<{ trace?: SandboxTrace | null }> | null | undefined,
): TraceSummary {
  let execCount = 0;
  let netCount = 0;
  let credCount = 0;
  let writeCount = 0;
  let outsideWriteCount = 0;
  let blockedCount = 0;
  let timedOut = false;

  for (const entry of scriptTraces || []) {
    const t = entry.trace;
    if (!t) continue;
    execCount += (t.exec || []).length;
    netCount += (t.net || []).length;
    credCount += (t.cred_read || []).length;
    writeCount += (t.fs_write || []).length;
    outsideWriteCount += (t.fs_write || []).filter((w) => w.outside_workdir || w.blocked).length;
    blockedCount += (t.blocked || []).length;
    if (t.timed_out) timedOut = true;
  }

  return {
    exec: execCount,
    net: netCount,
    cred_read: credCount,
    fs_write: writeCount,
    outside_workdir_writes: outsideWriteCount,
    blocked: blockedCount,
    timed_out: timedOut,
  };
}

export {
  TRACE_SCHEMA_VERSION,
  DEFAULT_TIMEOUT_SEC,
  DEFAULT_HELPER,
  resolveHelperPath,
  SandboxUnavailableError,
  validateTrace,
  probeSandbox,
  assertSandboxAvailable,
  runSandboxedCommand,
  materializePackage,
  traceToSignals,
  mergeTraceIntoRows,
  tracePackageScripts,
  summarizeTracedScripts,
};
export type { SandboxProbeResult, SandboxTrace, TracedScript, TraceSummary, PackageTraceResult };
