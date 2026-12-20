'use strict';
// Kernel-enforced Linux sandbox trace runner for install-time scripts.
// Shells out to src/sandbox-trace.py (Landlock + seccomp-bpf + unprivileged
// CLONE_NEWNET + inotify canary credentials) and translates the unified JSON
// capability trace { exec, net, cred_read, fs_write, blocked, sandbox } into
// npm-script-lens risk signals.
//
// Strictly fail-closed: NEVER executes untrusted install scripts unsandboxed
// on non-Linux hosts or kernels lacking Landlock/seccomp-bpf.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { score } = require('./analyzer');

const TRACE_SCHEMA_VERSION = 1;
const DEFAULT_TIMEOUT_SEC = 15;
const DEFAULT_HELPER = path.join(__dirname, 'sandbox-trace.py');
const DIRECT_NODE_RE = /^(?:env\s+)?(?:[A-Za-z_][A-Za-z0-9_]*=\S+\s+)*(?:node|nodejs)\b/;

class SandboxUnavailableError extends Error {
  constructor(message, probe = null) {
    super(message);
    this.name = 'SandboxUnavailableError';
    this.code = 'SANDBOX_UNAVAILABLE';
    this.probe = probe;
  }
}

const short = (s, n = 80) => (s.length > n ? `${s.slice(0, n - 3)}...` : s);

// Validate the unified JSON capability trace contract shared with
// rust-symbol-audit. Rejects malformed or unenforced traces fail-closed.
function validateTrace(trace) {
  if (!trace || typeof trace !== 'object') {
    throw new Error('sandbox trace must be a JSON object');
  }
  if (trace.schema !== TRACE_SCHEMA_VERSION) {
    throw new Error(`unsupported sandbox trace schema: ${trace.schema} (expected ${TRACE_SCHEMA_VERSION})`);
  }
  if (!trace.sandbox || typeof trace.sandbox !== 'object' || trace.sandbox.enforced !== true) {
    throw new Error('sandbox trace did not confirm kernel enforcement (sandbox.enforced !== true)');
  }
  for (const key of ['exec', 'net', 'cred_read', 'fs_write', 'blocked']) {
    if (!Array.isArray(trace[key])) {
      throw new Error(`sandbox trace missing array field '${key}'`);
    }
  }
  return trace;
}

function findPython(explicit) {
  if (explicit) return explicit;
  return process.env.NPM_SCRIPT_LENS_PYTHON || 'python3';
}

// Probe whether this host can enforce the Linux kernel sandbox (Landlock +
// seccomp-bpf). Never runs untrusted code.
function probeSandbox({ platform = process.platform, pythonBin, helperPath = DEFAULT_HELPER } = {}) {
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
  if (!fs.existsSync(helperPath)) {
    return {
      available: false,
      os: 'linux',
      arch: process.arch,
      landlock_abi: 0,
      landlock_fs: false,
      landlock_net: false,
      seccomp: false,
      netns: false,
      reason: `sandbox helper not found at ${helperPath}`,
    };
  }
  const py = findPython(pythonBin);
  try {
    const out = execFileSync(py, [helperPath, '--probe'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 10000,
    });
    const parsed = JSON.parse(out);
    return parsed;
  } catch (err) {
    if (err && typeof err.stdout === 'string' && err.stdout.trim().startsWith('{')) {
      try {
        return JSON.parse(err.stdout);
      } catch { /* fall through */ }
    }
    const detail = err && err.code === 'ENOENT'
      ? `python3 binary '${py}' not found in PATH`
      : String((err && (err.stderr || err.message)) || err).trim();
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
function assertSandboxAvailable(opts = {}) {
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
function runSandboxedCommand(command, {
  workdir,
  roPaths = [],
  rwPaths = [],
  env = {},
  timeoutSec = DEFAULT_TIMEOUT_SEC,
  pythonBin,
  helperPath = DEFAULT_HELPER,
  platform = process.platform,
  requireNetns = false,
} = {}) {
  if (!Array.isArray(command) || command.length === 0) {
    throw new Error('runSandboxedCommand requires a non-empty command array');
  }
  assertSandboxAvailable({ platform, pythonBin, helperPath });
  const py = findPython(pythonBin);
  const args = [helperPath, '--workdir', workdir, '--timeout', String(timeoutSec)];
  for (const p of roPaths) args.push('--ro-path', p);
  for (const p of rwPaths) args.push('--rw-path', p);
  for (const [k, v] of Object.entries(env)) args.push('--env', `${k}=${v}`);
  if (requireNetns) args.push('--require-netns');
  args.push('--', ...command);

  let stdout;
  try {
    stdout = execFileSync(py, args, {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      maxBuffer: 16 * 1024 * 1024,
      timeout: Math.max(15000, (Number(timeoutSec) + 10) * 1000),
    });
  } catch (err) {
    const detail = String((err && (err.stderr || err.message)) || err).trim();
    throw new SandboxUnavailableError(`sandbox execution failed closed: ${detail}`);
  }
  return validateTrace(JSON.parse(stdout));
}

// Materialize an in-memory tarball file Map into a fresh temporary directory,
// rejecting any path traversal attempts before anything executes.
function materializePackage(pkg, baseDir = os.tmpdir()) {
  const dir = fs.mkdtempSync(path.join(baseDir, 'lens-trace-'));
  const resolvedRoot = fs.realpathSync(dir);
  const files = pkg && pkg.files instanceof Map ? pkg.files : new Map();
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
function traceToSignals(trace, { scriptCommand = '', workdir = '' } = {}) {
  validateTrace(trace);
  const signals = new Set();
  const normWork = workdir ? path.posix.normalize(workdir.replace(/\\/g, '/')).replace(/\/$/, '') : '';
  const directNode = DIRECT_NODE_RE.test(scriptCommand.trim());
  let skippedWrapper = false;
  let skippedDirectNode = false;

  for (const e of trace.exec) {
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

  for (const n of trace.net) {
    const target = n.target || n.family || 'unknown';
    const suffix = n.blocked ? ' (blocked)' : '';
    signals.add(`net: [sandbox] ${n.syscall || 'connect'} ${short(String(target))}${suffix}`);
  }

  for (const c of trace.cred_read) {
    const label = c.kind === 'env' ? `env ${c.name}` : `file ${c.name}`;
    const via = c.via ? ` (${c.via})` : '';
    signals.add(`cred: [sandbox] ${label}${via}`);
  }

  for (const w of trace.fs_write) {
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
function mergeTraceIntoRows(rows, scriptTraces) {
  const byScript = new Map((rows || []).map((r) => [r.script, r]));
  const merged = (rows || []).map((r) => ({ ...r, signals: [...(r.signals || [])] }));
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
function tracePackageScripts(pkg, {
  timeoutSec = DEFAULT_TIMEOUT_SEC,
  pythonBin,
  helperPath = DEFAULT_HELPER,
  platform = process.platform,
  requireNetns = false,
} = {}) {
  assertSandboxAvailable({ platform, pythonBin, helperPath });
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

  const traced = [];
  let sandboxMeta = null;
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
        pythonBin,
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

function summarizeTracedScripts(scriptTraces) {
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

module.exports = {
  TRACE_SCHEMA_VERSION,
  DEFAULT_TIMEOUT_SEC,
  DEFAULT_HELPER,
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
