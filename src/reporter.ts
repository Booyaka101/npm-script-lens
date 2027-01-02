import { trustLabel, driftNote } from './trust';
import { INERT_SKIP_FROM, skipsInertOptional, PUBLISH } from './npm-contract';
import { runtimeBootstrapFindings } from './analyzer';
import { RUNTIME_MAX_FILES } from './runtime';

export type Risk = 'HIGH' | 'MEDIUM' | 'LOW' | 'SAFE' | 'ERROR';
type SarifRisk = Exclude<Risk, 'SAFE'> | 'MALICIOUS';
type TrustArg = Parameters<typeof trustLabel>[0];

export interface ScriptRow {
  script: string;
  command: string;
  risk: Risk;
  signals: string[];
}

export interface ProvenanceChange {
  field: string;
  from: string | null | undefined;
  to: string | null | undefined;
}

export interface TrustDowngrade {
  name: string;
  version: string;
  from: string;
  to: string;
  priorVersion: string;
  priorPublishedAt: string;
}

export interface RuntimePayloadHit {
  signal: string;
  files: string[];
}

export interface RuntimePayloadFinding {
  risk: Risk;
  hits: RuntimePayloadHit[];
  partial?: boolean;
  base?: { version: string; gained: string[] | null };
}

export interface RuntimeUnread {
  partial?: boolean;
  missing: string[];
}

export interface SandboxTrace {
  sandbox?: {
    landlock_abi?: number;
    seccomp?: boolean;
    netns?: boolean;
    [key: string]: unknown;
  } | null;
  summary?: {
    net?: number;
    cred_read?: number;
    outside_workdir_writes?: number;
    fs_write?: number;
    blocked?: number;
    timed_out?: boolean;
  };
  scripts?: unknown;
}

export interface SandboxFinding {
  risk: Risk;
  signals: string[];
}

export interface AuditResult {
  name: string;
  version: string;
  rows: ScriptRow[];
  cached?: boolean;
  error?: string;
  via?: string[];
  trust?: TrustArg;
  malicious?: boolean;
  advisories?: string[];
  base?: { version: string; gained: string[] | null };
  provenanceChange?: { baseVersion: string; changes: ProvenanceChange[] };
  trustDowngrade?: TrustDowngrade;
  runtimeBootstrap?: unknown[];
  runtimePayload?: RuntimePayloadFinding;
  runtimeError?: string;
  runtimeUnread?: RuntimeUnread;
  sandboxTrace?: SandboxTrace;
  sandboxFinding?: SandboxFinding;
  kind?: string;
}

export interface GapFinding {
  id: string;
  severity?: string;
  level?: string;
  package: string;
  version?: string;
  script?: string;
  file?: string;
  line?: number;
  risk?: string;
  signals?: string[];
  fix: string;
  fingerprint?: string;
}

export interface ManifestEntry {
  risk: Risk;
  capabilities: string[];
}

export interface Manifest {
  tool: string;
  version: string;
  deep?: boolean;
  packages: Record<string, ManifestEntry>;
}

const RANK: Record<Risk, number> = { HIGH: 0, MEDIUM: 1, LOW: 2, SAFE: 3, ERROR: 4 };
const BADGE: Record<Risk, string> = { HIGH: '🔴 HIGH', MEDIUM: '🟠 MEDIUM', LOW: '🟡 LOW', SAFE: '🟢 SAFE', ERROR: '⚪ ERROR' };

// results: [{ name, version, rows: [{script, command, risk, signals}], error?,
//             via?, trust?, malicious?, advisories?, base?: {version, gained} }]
function packageRisk(r: Pick<AuditResult, 'rows' | 'error'>): Risk {
  if (r.error) return 'ERROR';
  if (r.rows.length === 0) return 'SAFE';
  return r.rows.reduce<Risk>((a, b) => (RANK[b.risk] < RANK[a] ? b.risk : a), 'SAFE');
}

const sortRank = (r: AuditResult): number => (r.malicious ? -1 : RANK[packageRisk(r)]);
const esc = (s: string): string => s.replace(/\|/g, '¦');

// Suggested npm v12 allowScripts block: version-pinned entries, true only for
// packages whose scripts showed no exec/network behavior. Humans flip the
// rest after review. Known-malicious packages are always false.
function buildAllowScripts(results: AuditResult[]): { allowScripts: Record<string, boolean> } {
  const allow: Record<string, boolean> = {};
  for (const r of results) {
    if (r.rows.length === 0 && !r.error && !r.malicious) continue;
    allow[`${r.name}@${r.version}`] = r.malicious ? false : ['SAFE', 'LOW'].includes(packageRisk(r));
  }
  return { allowScripts: allow };
}

// The suggested block is computed from THIS lockfile alone: it never reads the
// allowScripts you already have. So it is only ever offered as a replacement,
// with that said out loud, and the merge is left to `allow --write` / `sync
// --write`, which read the existing block and keep your decisions. An empty
// suggestion is not something to paste at all.
function suggestionSection(allow: Record<string, boolean>): string[] {
  if (Object.keys(allow).length === 0) {
    return ['## allowScripts', '',
      'No package in this lockfile runs install scripts, so no `allowScripts` entries are needed here. '
      + 'Nothing to paste, and **if you already have an `allowScripts` block, keep it**: '
      + 'run `npm-script-lens sync --check` to see whether any of its entries have gone stale.'];
  }
  return ['## Suggested allowScripts', '',
    'Entries with risky behavior default to `false`, so review then flip the ones you trust.',
    '',
    '> This is the complete block for this lockfile, computed without reading your current one. '
    + 'Pasting it **replaces** any `allowScripts` you already have. '
    + 'To merge instead, keeping the decisions you have already made, run '
    + '`npm-script-lens allow --write` or `npm-script-lens sync --write`.',
    '',
    '```json', JSON.stringify({ allowScripts: allow }, null, 2), '```'];
}

// The package cell carries identity plus context: how it got into the tree
// (via chain) and how much to trust the publisher (trust line).
function packageCell(r: AuditResult): string {
  const parts = [`\`${r.name}@${r.version}\``];
  if (r.malicious) parts.push(`**⛔ ${esc((r.advisories || []).join(', '))}**`);
  if (r.via && r.via.length > 0) parts.push(`_via ${esc(r.via.join(' → '))}_`);
  const label = trustLabel(r.trust);
  if (label) parts.push(`_${esc(label)}_`);
  return parts.join('<br>');
}

function gainedNote(r: AuditResult): string | null {
  if (!r.base) return null;
  if (r.base.gained === null) return `_upgrade from ${r.base.version}: base version could not be compared_`;
  if (r.base.gained.length === 0) return `_no new capabilities vs ${r.base.version}_`;
  // A gained runtime bootstrap is named, not left to the raw signal list:
  // ChainDrop republished each hijacked package as an ordinary patch bump,
  // so this line is the fingerprint a reviewer scans for.
  const runtimes = [...new Set(r.base.gained.filter((s) => s.startsWith('bootstrap: ')).map((s) => s.split(/\s+/)[1]))];
  const head = runtimes.length > 0 ? ` runtime bootstrap (${runtimes.join(', ')}),` : '';
  return `**⚠️ gained vs ${r.base.version}:${head}** ${r.base.gained.map((s) => `\`${esc(s)}\``).join(' ')}`;
}

// The sibling of gainedNote, set by runAudit on the --diff/--since path.
const changeText = (changes: ProvenanceChange[]): string => changes.map((ch) => `${ch.field} ${ch.from} → ${ch.to}`).join(', ');

function provenanceChangeNote(r: AuditResult): string | null {
  if (!r.provenanceChange) return null;
  return `**⚠️ provenance identity changed vs ${r.provenanceChange.baseVersion}:** ${esc(changeText(r.provenanceChange.changes))}`;
}

// Informational only, never a severity. See trust.repoDrift for why.
function repoDriftNote(r: AuditResult): string | null {
  const note = driftNote(r.trust);
  return note ? `_ℹ️ ${esc(note)}_` : null;
}

// Trust downgrades get their own section rather than a table note: the
// downgraded package usually has no install scripts at all (axios does not),
// so it never appears in the scripted-packages table.
function trustDowngradeSection(results: AuditResult[]): string[] {
  const hit = results.filter((r): r is AuditResult & { trustDowngrade: TrustDowngrade } => Boolean(r.trustDowngrade));
  if (hit.length === 0) return [];
  const lines = [`## ⛔ Trust downgrade (${hit.length})`, '',
    'The resolved version sits below the highest trust tier an earlier version of its package reached '
    + '(trusted publisher > provenance > none, [npm/cli#9242](https://github.com/npm/cli/issues/9242)), '
    + 'the fingerprint of a publish from a stolen token that cannot run the maintainer\'s CI. '
    + 'pnpm >= 10.21 refuses these installs under `trust-policy=no-downgrade`.', ''];
  for (const r of hit) {
    const d = r.trustDowngrade;
    lines.push(`- \`${r.name}@${r.version}\` ${d.from} -> ${d.to}: highest prior trust ${d.from} `
      + `(\`${r.name}@${d.priorVersion}\`, published ${d.priorPublishedAt.slice(0, 10)})`);
  }
  lines.push('');
  return lines;
}

// Runtime bootstraps get their own section so the report names the technique
// (Microsoft's ChainDrop detections are literally "Suspicious installation of
// Bun runtime") instead of folding it into a generic "spawns processes".
function runtimeBootstrapSection(results: AuditResult[]): string[] {
  const hit = results.filter((r) => runtimeBootstrapFindings(r.rows).length > 0);
  if (hit.length === 0) return [];
  const lines = [`## 🔴 Runtime bootstrap (${hit.length})`, '',
    'An install-time script (or a file it runs) fetches or installs another JavaScript runtime. '
    + 'Approval tooling models a Node payload; handing the real payload to a freshly downloaded '
    + 'bun or deno is how the ChainDrop worm (2026-08-04, 400+ packages) stepped outside that model.', ''];
  for (const r of hit) {
    const caps = [...new Set((r.rows || []).flatMap((row) => (row.signals || []).filter((s) => !s.startsWith('bootstrap: '))))].sort();
    for (const f of runtimeBootstrapFindings(r.rows)) {
      lines.push(`- \`${r.name}@${r.version}\` **RUNTIME_BOOTSTRAP** ${f.runtime} ${esc(f.detail)}`
        + (caps.length > 0 ? ` (${esc(caps.join('; '))})` : ''));
    }
  }
  lines.push('');
  return lines;
}

// audit --runtime: payload-shaped signals in the code a package runs when it
// is required, which no install-script audit reads.
function runtimePayloadSection(results: AuditResult[]): string[] {
  const hit = results.filter((r): r is AuditResult & { runtimePayload: RuntimePayloadFinding } => Boolean(r.runtimePayload));
  const failed = results.filter((r): r is AuditResult & { runtimeError: string } => Boolean(r.runtimeError));
  // a finding already says partial; these are the ones whose silence is not a clean bill
  const unread = results.filter((r): r is AuditResult & { runtimeUnread: RuntimeUnread } => Boolean(r.runtimeUnread && !r.runtimePayload));
  if (hit.length === 0 && failed.length === 0 && unread.length === 0) return [];
  const high = hit.some((r) => r.runtimePayload.risk === 'HIGH');
  const icon = high ? '🔴 ' : hit.length > 0 ? '🟠 ' : '';
  const lines = [`## ${icon}Runtime payload (${hit.length})`, '',
    'Code the package runs when it is required or its bin is invoked (main, exports, bin) names a C2 or exfiltration '
    + 'endpoint, starts node on a file it ships, or is an obfuscator.io string-array payload. No install script is involved: the btree loader (2026-09-17) '
    + 'fired from inside `BTree.prototype.set`. A lone RPC host is normal in a web3 client and a lone local spawn in a '
    + 'worker pool, so those rank MEDIUM; an exfil endpoint or two kinds together rank HIGH.', ''];
  for (const r of hit) {
    const f = r.runtimePayload;
    const isNew = (h: RuntimePayloadHit): boolean => Boolean(f.base && f.base.gained && f.base.gained.includes(h.signal));
    const hits = f.hits.slice(0, 5).map((h) => `\`${esc(h.signal)}\`${h.files.length ? ` (${esc(h.files.join(', '))})` : ''}`
      + (isNew(h) && f.base ? ` **new since ${f.base.version}**` : ''));
    if (f.hits.length > 5) hits.push(`and ${f.hits.length - 5} more in --json`);
    const vsBase = !f.base ? ''
      : f.base.gained === null ? ` _(${f.base.version} could not be read to compare)_`
      : f.base.gained.length === 0 ? ` _(all present in ${f.base.version} too)_` : '';
    lines.push(`- \`${r.name}@${r.version}\` ${BADGE[f.risk]} **RUNTIME_PAYLOAD** ${hits.join('; ')}${vsBase}`
      + (f.partial ? ` _(partial: past the ${RUNTIME_MAX_FILES}-file budget)_` : ''));
  }
  if (failed.length > 0) {
    lines.push('', `_Runtime code not checked for ${failed.length} package(s): `
      + `${failed.map((r) => `\`${r.name}@${r.version}\` (${esc(r.runtimeError)})`).join(', ')}._`);
  }
  if (unread.length > 0) {
    const why = (u: RuntimeUnread): string => [...u.missing, ...(u.partial ? [`past the ${RUNTIME_MAX_FILES}-file budget`] : [])].join('; ');
    const named = unread.slice(0, 10).map((r) => `\`${r.name}@${r.version}\` (${esc(why(r.runtimeUnread))})`);
    if (unread.length > 10) named.push(`and ${unread.length - 10} more in --json`);
    lines.push('', `_Runtime code only partly read for ${unread.length} package(s), no finding there is not a clean bill: ${named.join(', ')}._`);
  }
  lines.push('');
  return lines;
}

function sandboxTraceSection(results: AuditResult[]): string[] {
  const traced = results.filter((r): r is AuditResult & { sandboxTrace: SandboxTrace } => Boolean(r.sandboxTrace));
  if (traced.length === 0) return [];
  const meta = traced[0].sandboxTrace.sandbox || {};
  const layers = [
    meta.landlock_abi ? `Landlock ABI v${meta.landlock_abi}` : null,
    meta.seccomp ? 'seccomp-bpf' : null,
    meta.netns ? 'CLONE_NEWNET' : null,
  ].filter(Boolean).join(' + ');
  const lines = [`## Kernel sandbox trace (${traced.length})`, '',
    `Install scripts were executed inside an isolated Linux kernel sandbox (${layers || 'kernel-enforced'}) with canary credentials and outbound network denied.`, ''];
  for (const r of traced) {
    const s = r.sandboxTrace.summary || {};
    const parts: string[] = [];
    if ((s.net ?? 0) > 0) parts.push(`${s.net} net`);
    if ((s.cred_read ?? 0) > 0) parts.push(`${s.cred_read} cred_read`);
    if ((s.outside_workdir_writes ?? 0) > 0) parts.push(`${s.outside_workdir_writes} blocked fs_write escape`);
    else if ((s.fs_write ?? 0) > 0) parts.push(`${s.fs_write} fs_write`);
    if ((s.blocked ?? 0) > 0) parts.push(`${s.blocked} blocked`);
    if (s.timed_out) parts.push('timed out');
    const summaryText = parts.length > 0 ? parts.join(', ') : 'no sensitive runtime activity observed';
    const badge = r.sandboxFinding ? `${BADGE[r.sandboxFinding.risk]} ` : `${BADGE.SAFE} `;
    lines.push(`- \`${r.name}@${r.version}\` ${badge}${esc(summaryText)}`);
  }
  lines.push('');
  return lines;
}

function buildReport(results: AuditResult[], { note }: { note?: string } = {}): string {
  const scripted = results.filter((r) => r.rows.length > 0 || r.error || r.malicious);
  const payloads = results.filter((r) => r.runtimePayload).length;
  const clean = results.length - scripted.length;
  const counts: Record<Risk, number> = { HIGH: 0, MEDIUM: 0, LOW: 0, SAFE: 0, ERROR: 0 };
  let malicious = 0;
  for (const r of scripted) {
    counts[packageRisk(r)]++;
    if (r.malicious) malicious++;
  }
  const lines = ['# npm-script-lens report', ''];
  lines.push(`Audited **${results.length}** locked packages: ` +
    (malicious ? `**${malicious}** ⛔ KNOWN MALICIOUS, ` : '') +
    `**${counts.HIGH}** HIGH, **${counts.MEDIUM}** MEDIUM, **${counts.LOW}** LOW risk install scripts; ` +
    `**${counts.SAFE + clean}** with no risky install-time behavior` +
    (counts.ERROR ? `; **${counts.ERROR}** could not be fetched` : '') +
    (payloads ? `; **${payloads}** with a runtime payload` : '') + '.', '');
  if (note) lines.push(note, '');
  if (scripted.length > 0) {
    lines.push('| package | script | risk | signals |', '|---|---|---|---|');
    for (const r of [...scripted].sort((a, b) => sortRank(a) - sortRank(b))) {
      const badge = r.malicious ? '⛔ MALICIOUS' : BADGE[packageRisk(r)];
      if (r.error) {
        lines.push(`| ${packageCell(r)} | - | ${BADGE.ERROR} | ${r.error} |`);
        continue;
      }
      if (r.rows.length === 0) {
        lines.push(`| ${packageCell(r)} | - | ${badge} | flagged by OSV advisory |`);
        continue;
      }
      r.rows.forEach((row, i) => {
        const cell: string[] = [];
        if (row.signals.length > 0) cell.push(row.signals.map((s) => `\`${esc(s)}\``).join('<br>'));
        const gained = i === 0 ? gainedNote(r) : null;
        if (gained) cell.push(gained);
        const prov = i === 0 ? provenanceChangeNote(r) : null;
        if (prov) cell.push(prov);
        const drift = i === 0 ? repoDriftNote(r) : null;
        if (drift) cell.push(drift);
        lines.push(`| ${packageCell(r)} | ${row.script} | ` +
          `${r.malicious ? badge : BADGE[row.risk]} | ${cell.join('<br>') || '-'} |`);
      });
    }
    lines.push('');
  }
  lines.push(...sandboxTraceSection(results));
  lines.push(...runtimeBootstrapSection(results));
  lines.push(...runtimePayloadSection(results));
  lines.push(...trustDowngradeSection(results));
  lines.push(...suggestionSection(buildAllowScripts(results).allowScripts));
  lines.push('', '_HIGH = spawns processes, runs constructed code, or reads credentials next to network access · MEDIUM = network access · LOW = fs/env only · generated by npm-script-lens_');
  return lines.join('\n');
}

// npm v12 approve-scripts gap findings (from src/v12gaps.ts):
// [{ id, severity, package, version?, script?, file?, line?, risk?, signals?, fix }]
const GAP_RULES = {
  'v12-optional-gap': {
    id: 'v12-optional-gap',
    text: 'Optional dependency with install scripts is missing from allowScripts: npm approve-scripts does not surface it, but npm ci --strict-allow-scripts rejects it (npm/cli#9562)',
  },
  'v12-eglobal-risk': {
    id: 'v12-eglobal-risk',
    text: 'CI workflow installs a package with install scripts globally without --allow-scripts: npm approve-scripts fails with EGLOBAL in global contexts (npm/cli#9463)',
  },
  'v12-root-lifecycle': {
    id: 'v12-root-lifecycle',
    text: 'Root package.json defines a lifecycle script (or root binding.gyp) that npm v12 runs during npm install / npm ci without allowScripts gating (allowScripts covers dependencies only)',
  },
};

function buildGapsReport(findings: GapFinding[], { npmMajor = null, npmVersion = null }: { npmMajor?: number | null; npmVersion?: string | null } = {}): string {
  const lines = ['# npm v12 approve-scripts gap check', ''];
  lines.push('Checks for two known npm v12 tooling bugs and one coverage gap: optional dependencies with install scripts that '
    + '`npm approve-scripts` never surfaces but `npm ci --strict-allow-scripts` rejects '
    + '([npm/cli#9562](https://github.com/npm/cli/issues/9562)), global installs in CI where '
    + '`approve-scripts` fails with EGLOBAL ([npm/cli#9463](https://github.com/npm/cli/issues/9463)), '
    + 'and lifecycle scripts in the root `package.json` (`preinstall`, `install`, `postinstall`, `preprepare`, `prepare`, `postprepare`, '
    + 'or an implicit root `binding.gyp` rebuild) that npm v12 runs without `allowScripts` gating.', '');
  const shownVersion = npmVersion || (npmMajor === null ? null : `${npmMajor}.x`);
  lines.push(`_Checked against your local npm ${shownVersion === null ? '(version could not be determined)' : `v${shownVersion}`}. `
    + 'The first two detectors track specific npm bugs (follow each linked issue for current upstream status, '
    + 'since a fixed npm can make a detector obsolete); the root lifecycle check reports npm v12 behavior by design '
    + '(`allowScripts` gates dependencies only)._', '');
  lines.push(`_npm/cli#9562 (optional deps) was fixed by [PR #9597](https://github.com/npm/cli/pull/9597), `
    + `\`--strict-allow-scripts\` skips **inert** optional dependencies from npm **${INERT_SKIP_FROM.npm11}** `
    + `(and **${INERT_SKIP_FROM.npm12}** on the v12 line). `
    + (skipsInertOptional(npmVersion)
      ? 'Your npm carries that fix, so optional deps whose `os`/`cpu` exclude this platform are **not** reported below, only ones that really would install here.'
      : 'Your npm predates that fix (or its version could not be read), so every uncovered optional dep with install scripts is reported.')
    + '_', '');
  if (findings.length === 0) {
    lines.push('🟢 **No gaps found**. Every optional dependency with install scripts is covered by '
      + '`allowScripts`, no CI workflow installs a scripted package globally without `--allow-scripts`, '
      + 'and the root `package.json` defines no install/prepare lifecycle scripts (or root `binding.gyp`).');
  } else {
    lines.push(`🟠 **${findings.length} gap(s) found.**`, '');
    lines.push('| check | package | where | fix |', '|---|---|---|---|');
    for (const f of findings) {
      const pkg = `\`${f.package}${f.version ? `@${f.version}` : ''}\``;
      const where = f.file ? `\`${esc(f.file)}:${f.line}\`` : `script: \`${esc(f.script || '')}\``;
      lines.push(`| \`${f.id}\` | ${pkg} | ${where} | ${esc(f.fix)} |`);
    }
  }
  lines.push('', '_generated by npm-script-lens audit --check-v12-gaps_');
  return lines.join('\n');
}

// A publish path that authenticates with a long-lived token (from
// src/publish.js): direct token publishing ends around January 2027, so this
// gets its own rule id, anchored to the workflow line that publishes.
const PUBLISH_RULE = {
  id: 'publish-token-cliff',
  text: 'CI publish step authenticates with a long-lived npm token. 2FA-bypass tokens lose direct publish around January 2027; migrate to trusted publishing (OIDC) or staged publishing',
};

// A trusted-publishing path broken by setup-node older than v7 writing a
// dummy _authToken: the workflow looks migrated, but the publish fails.
const PUBLISH_OIDC_RULE = {
  id: 'publish-oidc-broken',
  text: 'Trusted publishing (OIDC) is granted but actions/setup-node older than v7 with registry-url writes a dummy _authToken into .npmrc, so npm skips the OIDC token exchange and the publish fails; bump setup-node to v7 or later, drop registry-url, or strip the _authToken line',
};

// Release-gate rules (from src/publish.js): a publish reachable from a
// trigger crates.io removed from Trusted Publishing, and (opt-in via
// --require-gate) a gate weaker than the configured bar. Both anchor to the
// trigger line in the workflow file.
const PUBLISH_GATE_RULES = {
  'publish-dangerous-trigger': {
    id: 'publish-dangerous-trigger',
    text: `A CI npm publish is reachable from ${PUBLISH.gates.dangerousTriggers.join(' or ')}, triggers crates.io removed from Trusted Publishing after past CI security incidents; move the publish into its own release/tag/workflow_dispatch workflow`,
  },
  'publish-ungated': {
    id: 'publish-ungated',
    text: 'A CI npm publish runs without the release gate --require-gate demands; declare an environment: with required reviewers on the publish job, or move it behind a tag, release or workflow_dispatch trigger',
  },
};

// repo-drift is a note and must never be promoted: npm's publish flow rejects
// a provenance repository mismatch, so a live drift is a rename, not an
// attack signal.
const PROVENANCE_RULES = {
  'provenance-identity-changed': {
    id: 'provenance-identity-changed',
    text: 'The attested build identity (source repository, workflow path or ref) differs between the base and upgraded version, or provenance appeared/disappeared across the upgrade',
  },
  'provenance-repo-drift': {
    id: 'provenance-repo-drift',
    text: 'The provenance attestation names a different repository than the package declares, likely a repo rename or transfer since publish (informational, npm rejects a mismatch at publish time)',
  },
};

// A resolved version below its package's historical-max trust tier (from
// src/downgrade.js). error, not warning: the shape is precisely how the
// unpublished axios 1.14.1 / 0.30.4 credential-theft releases looked, and the
// check only runs when the user opted in.
const TRUST_DOWNGRADE_RULE = {
  id: 'trust-downgrade',
  text: 'The resolved version\'s trust tier (trusted publisher > provenance > none, npm/cli#9242) is lower than the highest tier an earlier version of the package reached, the fingerprint of a publish from a stolen token; pnpm >= 10.21 refuses this install under trust-policy=no-downgrade',
};

// An open-time execution entry (from src/hooks.js): a .vscode/tasks.json task
// with runOn: folderOpen, or a .claude/settings.json hook, code that runs
// when the folder is opened, before any install step. warning by default,
// error when the entry scores HIGH (or ships inside a dependency tarball).
const HOOK_RULE = {
  id: 'hook-auto-run',
  text: 'Editor or agent configuration runs a command automatically at open time (.vscode/tasks.json runOn: folderOpen, or a .claude/settings.json hook), so code executes when the folder is opened, with no install step involved',
};

// The cooldown the package manager applies on every local install (from
// src/cooldown.js), reconciled against the --cooldown the repo's CI enforces.
// The four managers count DAYS, MINUTES, minutes-or-duration-string and
// SECONDS respectively, so a wrong unit gates nothing and says nothing.
const COOLDOWN_CONFIG_RULE = {
  id: 'cooldown-config',
  text: 'The package manager\'s own minimum-release-age setting is missing, written in the wrong unit for that manager, or below the threshold --cooldown enforces in CI, so local installs are not waiting as long as CI believes they are',
};

// SARIF 2.1.0 for GitHub code scanning: one result per risky package, level
// mapped from risk, anchored to the package's line in the lockfile so alerts
// annotate the right place.
const SARIF_RULES: Record<SarifRisk, { id: string; text: string }> = {
  MALICIOUS: { id: 'known-malicious-package', text: 'Package is flagged as malicious by an OSV advisory' },
  HIGH: { id: 'high-risk-install-script', text: 'Install script can spawn processes or execute dynamically-built code' },
  MEDIUM: { id: 'network-install-script', text: 'Install script can reach the network' },
  LOW: { id: 'fs-env-install-script', text: 'Install script writes files or reads environment variables' },
  ERROR: { id: 'audit-error', text: 'Package could not be fetched from the registry for auditing' },
};
const SARIF_LEVEL: Record<SarifRisk, string> = { MALICIOUS: 'error', HIGH: 'error', MEDIUM: 'warning', LOW: 'note', ERROR: 'note' };

// A lifecycle script, an analyzed JS file, or a binding.gyp expansion that
// fetches or installs another JavaScript runtime (the analyzer's RUNTIME_DIST
// table). Always error: ChainDrop's payload only ever ran under the bun it
// downloaded, so this is the rule that names the attack.
const RUNTIME_BOOTSTRAP_RULE = {
  id: 'runtime-bootstrap',
  text: 'Install-time code fetches or installs another JavaScript runtime (bun/deno), the ChainDrop pattern: tooling that models a Node payload never sees what runs under the bootstrapped runtime',
};

// audit --runtime. error at HIGH (exfil, or two payload kinds together),
// warning at MEDIUM.
const RUNTIME_PAYLOAD_RULE = {
  id: 'runtime-payload',
  text: 'Runtime code (main/exports/bin) names a C2 or exfiltration endpoint, starts node on a file the package ships, or is an obfuscator.io string-array payload, the btree loader pattern: it runs when the package is used, with no install script',
};

// Kernel sandbox trace finding (--trace): runtime-observed network, canary
// credential access, unexpected exec, or blocked filesystem escape.
const SANDBOX_TRACE_RULE = {
  id: 'sandbox-trace-behavior',
  text: 'Install script exhibited sensitive or blocked runtime behavior inside the Linux kernel sandbox (Landlock + seccomp-bpf + netns + canary credentials)',
};

// binding.gyp / .gypi execution channels, reported alongside the risk rules.
// A separate rule id so code-scanning can triage "this package's BUILD FILE
// runs shell commands" apart from "this package's install SCRIPT does".
const GYP_RULE = {
  id: 'gyp-exec-channel',
  text: 'binding.gyp or an included .gypi uses a gyp execution channel (command expansion, pymod_do_main, listfile, action, make_global_settings, or a Python-eval condition), and node-gyp runs it at install time',
};

function buildSarif(
  results: AuditResult[],
  { lockPath = 'package-lock.json', lockText = '', findings = [] }: { lockPath?: string; lockText?: string; findings?: GapFinding[] } = {},
) {
  const uri = lockPath.replace(/\\/g, '/');
  const lines = lockText.split(/\r?\n/);
  const lineOf = (name: string): number => {
    const i = lines.findIndex((l) => l.includes(`node_modules/${name}"`) ||
      l.includes(`"${name}@`) || l.startsWith(`${name}@`) || l.includes(`/${name}@`) || l.includes(`/${name}/`));
    return i >= 0 ? i + 1 : 1;
  };
  // v12 gap findings anchor to the workflow line that triggered them, or to
  // the package's lockfile line for optional-dep gaps
  const gapResults = findings.map((f) => ({
    ruleId: f.id,
    level: f.level || 'warning',
    message: { text: `${f.package}${f.version ? `@${f.version}` : ''}: ${f.fix}` },
    locations: [{
      physicalLocation: f.file
        ? { artifactLocation: { uri: f.file }, region: { startLine: f.line || 1 } }
        : { artifactLocation: { uri }, region: { startLine: lineOf(f.package) } },
    }],
    partialFingerprints: { gap: f.fingerprint || `${f.id}:${f.package}` },
  }));
  const sarifResults = [];
  const gypSarifResults = [];
  const provSarifResults = [];
  for (const r of results) {
    if (r.provenanceChange) {
      provSarifResults.push({
        ruleId: 'provenance-identity-changed',
        level: 'warning',
        message: { text: `${r.name}@${r.version}: provenance identity changed vs ${r.provenanceChange.baseVersion}: ${changeText(r.provenanceChange.changes)}` },
        locations: [{ physicalLocation: { artifactLocation: { uri }, region: { startLine: lineOf(r.name) } } }],
        partialFingerprints: { provenance: `provenance-identity-changed:${r.name}@${r.version}` },
      });
    }
    const drift = driftNote(r.trust);
    if (drift) {
      provSarifResults.push({
        ruleId: 'provenance-repo-drift',
        level: 'note',
        message: { text: `${r.name}@${r.version}: ${drift}` },
        locations: [{ physicalLocation: { artifactLocation: { uri }, region: { startLine: lineOf(r.name) } } }],
        partialFingerprints: { provenance: `provenance-repo-drift:${r.name}@${r.version}` },
      });
    }
    const bootFindings = runtimeBootstrapFindings(r.rows);
    if (bootFindings.length > 0) {
      gypSarifResults.push({
        ruleId: RUNTIME_BOOTSTRAP_RULE.id,
        level: 'error',
        message: { text: `${r.name}@${r.version}: ${RUNTIME_BOOTSTRAP_RULE.text}. ${bootFindings.map((f) => `${f.runtime} ${f.detail}`).join(' | ')}` },
        locations: [{ physicalLocation: { artifactLocation: { uri }, region: { startLine: lineOf(r.name) } } }],
        partialFingerprints: { bootstrap: `runtime-bootstrap:${r.name}@${r.version}` },
      });
    }
    if (r.runtimePayload) {
      gypSarifResults.push({
        ruleId: RUNTIME_PAYLOAD_RULE.id,
        level: r.runtimePayload.risk === 'HIGH' ? 'error' : 'warning',
        message: { text: `${r.name}@${r.version}: ${RUNTIME_PAYLOAD_RULE.text}. ${r.runtimePayload.hits.map((h) => `${h.signal} (${h.files.join(', ')})`).join(' | ')}` },
        locations: [{ physicalLocation: { artifactLocation: { uri }, region: { startLine: lineOf(r.name) } } }],
        partialFingerprints: { runtimePayload: `runtime-payload:${r.name}@${r.version}` },
      });
    }
    if (r.sandboxFinding && ['HIGH', 'MEDIUM'].includes(r.sandboxFinding.risk)) {
      gypSarifResults.push({
        ruleId: SANDBOX_TRACE_RULE.id,
        level: r.sandboxFinding.risk === 'HIGH' ? 'error' : 'warning',
        message: { text: `${r.name}@${r.version}: ${SANDBOX_TRACE_RULE.text}. ${r.sandboxFinding.signals.join(' | ')}` },
        locations: [{ physicalLocation: { artifactLocation: { uri }, region: { startLine: lineOf(r.name) } } }],
        partialFingerprints: { sandboxTrace: `sandbox-trace:${r.name}@${r.version}` },
      });
    }
    const gypSignals = (r.rows || []).flatMap((row) => (row.signals || []).filter((s) => s.startsWith('gyp: ')));
    if (gypSignals.length > 0) {
      gypSarifResults.push({
        ruleId: GYP_RULE.id,
        level: 'warning',
        message: { text: `${r.name}@${r.version}: ${GYP_RULE.text}. ${[...new Set(gypSignals)].join(' | ')}` },
        locations: [{ physicalLocation: { artifactLocation: { uri }, region: { startLine: lineOf(r.name) } } }],
        partialFingerprints: { gyp: `gyp-exec-channel:${r.name}@${r.version}` },
      });
    }
    const risk = r.malicious ? 'MALICIOUS' : packageRisk(r);
    if (risk === 'SAFE') continue;
    const detail = r.malicious ? `Advisories: ${(r.advisories || []).join(', ')}`
      : r.error ? r.error
        : r.rows.filter((row) => row.risk !== 'SAFE')
          .map((row) => `${row.script}: ${row.signals.join(' · ') || row.command}`).join(' | ');
    sarifResults.push({
      ruleId: SARIF_RULES[risk].id,
      level: SARIF_LEVEL[risk],
      message: { text: `${r.name}@${r.version}: ${SARIF_RULES[risk].text}. ${detail}` },
      locations: [{
        physicalLocation: {
          artifactLocation: { uri },
          region: { startLine: lineOf(r.name) },
        },
      }],
      partialFingerprints: { packageVersion: `${r.name}@${r.version}` },
    });
  }
  sarifResults.push(...gypSarifResults, ...provSarifResults, ...gapResults);
  return {
    version: '2.1.0',
    $schema: 'https://raw.githubusercontent.com/oasis-tcs/sarif-spec/master/Schemata/sarif-schema-2.1.0.json',
    runs: [{
      tool: {
        driver: {
          name: 'npm-script-lens',
          informationUri: 'https://github.com/Booyaka101/npm-script-lens',
          version: require('../package.json').version,
          rules: [...Object.values(SARIF_RULES), GYP_RULE, SANDBOX_TRACE_RULE, RUNTIME_BOOTSTRAP_RULE, RUNTIME_PAYLOAD_RULE, ...Object.values(GAP_RULES), PUBLISH_RULE, PUBLISH_OIDC_RULE, ...Object.values(PUBLISH_GATE_RULES), HOOK_RULE, ...Object.values(PROVENANCE_RULES), TRUST_DOWNGRADE_RULE, COOLDOWN_CONFIG_RULE].map((rule) => ({
            id: rule.id,
            shortDescription: { text: rule.text },
          })),
        },
      },
      results: sarifResults,
    }],
  };
}

// A stable, minimal, committable "receipt" of install-time behavior: sorted
// package keys -> { risk, capabilities } where capabilities are the signal
// KINDS (exec/net/fs/env/obf/bin), not the volatile human-readable strings.
// Deliberately excludes trust data (downloads, age, OSV) so the file changes
// only when a package's *behavior* changes, the git diff of this file IS the
// approval-surface change. Deterministic per tool version, so it round-trips
// through `manifest --check`.
function packageCapabilities(r: AuditResult): string[] {
  const kinds = new Set<string>();
  for (const row of r.rows) {
    for (const s of row.signals) {
      const kind = s.split(':')[0];
      if (kind !== 'ref') kinds.add(kind);
    }
  }
  return [...kinds].sort();
}

function buildManifest(results: AuditResult[], { deep = false }: { deep?: boolean } = {}): { manifest: Manifest; errors: string[] } {
  const packages: Record<string, ManifestEntry> = {};
  const errors: string[] = [];
  for (const r of results) {
    const key = `${r.name}@${r.version}`;
    if (r.error) { errors.push(key); continue; }
    const capabilities = packageCapabilities(r);
    if (capabilities.length === 0) continue; // no install-time behavior, omit
    packages[key] = { risk: packageRisk(r), capabilities };
  }
  const sorted: Record<string, ManifestEntry> = {};
  for (const key of Object.keys(packages).sort()) sorted[key] = packages[key];
  const manifest: Manifest = deep
    ? { tool: 'npm-script-lens', version: require('../package.json').version, deep: true, packages: sorted }
    : { tool: 'npm-script-lens', version: require('../package.json').version, packages: sorted };
  return { manifest, errors };
}

const serializeManifest = (manifest: Manifest): string => `${JSON.stringify(manifest, null, 2)}\n`;

// Human-readable drift between a committed manifest and a freshly built one.
function diffManifests(oldM: Partial<Manifest>, newM: Manifest): string[] {
  const changes: string[] = [];
  if ((oldM.version || '?') !== newM.version) {
    changes.push(`tool ${oldM.version || '?'} → ${newM.version}, detector changed, re-review`);
  }
  if (Boolean(oldM.deep) !== Boolean(newM.deep)) {
    changes.push(`deep mode ${Boolean(oldM.deep)} → ${Boolean(newM.deep)}`);
  }
  const oldP = oldM.packages || {}, newP = newM.packages || {};
  const cap = (e?: ManifestEntry): string => (e && e.capabilities ? e.capabilities.join(' ') : '');
  for (const key of [...new Set([...Object.keys(oldP), ...Object.keys(newP)])].sort()) {
    if (!(key in oldP)) changes.push(`+ ${key}  ${newP[key].risk} [${cap(newP[key])}]`);
    else if (!(key in newP)) changes.push(`- ${key}  (no longer has install-time behavior)`);
    else if (JSON.stringify(oldP[key]) !== JSON.stringify(newP[key])) {
      changes.push(`~ ${key}  ${oldP[key].risk} [${cap(oldP[key])}] → ${newP[key].risk} [${cap(newP[key])}]`);
    }
  }
  return changes;
}

// A self-contained, shareable HTML dashboard using Booyaka Design System v3
// (Shell A Radar / Audit). Zero external assets and zero scripts so the file
// stays safe to open, email, or attach to a security review.
const HTML_ENTITIES: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' };
const htmlEsc = (s: unknown): string => String(s).replace(/[&<>"]/g, (c) => HTML_ENTITIES[c]);

type HtmlSeverity = 'err' | 'warn' | 'info' | 'ok' | 'muted';
const HTML_BADGE: Record<Risk | 'MALICIOUS', [HtmlSeverity, string, string]> = {
  MALICIOUS: ['err', 'status-malicious', 'MALICIOUS'],
  HIGH: ['err', 'status-err', 'HIGH'],
  MEDIUM: ['warn', 'status-warn', 'MEDIUM'],
  LOW: ['info', 'status-info', 'LOW'],
  SAFE: ['ok', 'status-ok', 'SAFE'],
  ERROR: ['muted', 'status-muted', 'ERROR'],
};

const LIGHT_TOKENS = [
  '--bg:#f8f8f9;--surface:#ffffff;--surface-2:#ffffff;--surface-subtle:#f1f1f3;--surface-hover:#e8e8ec;',
  '--border:rgba(15,15,20,0.08);--border-strong:rgba(15,15,20,0.16);',
  '--ink:#111113;--ink-2:#52525b;--ink-3:#71717a;',
  '--accent:#d94e2a;--accent-hover:#c2411f;--accent-soft:rgba(217,78,42,0.10);--accent-ink:#9f3216;--on-accent:#ffffff;',
  '--forest:#15803d;--forest-soft:rgba(21,128,61,0.10);--forest-ink:#14532d;',
  '--ochre:#b45309;--ochre-soft:rgba(180,83,9,0.11);--ochre-ink:#78350f;',
  '--crimson:#dc2626;--crimson-soft:rgba(220,38,38,0.10);--crimson-ink:#991b1b;',
  '--steel:#0369a1;--steel-soft:rgba(3,105,161,0.10);--steel-ink:#0c4a6e;',
  '--pause:#52525b;--pause-soft:#f1f1f3;--pause-ink:#27272a;',
  '--shadow-sm:0 1px 2px rgba(15,15,20,0.05);--shadow-md:0 10px 28px rgba(15,15,20,0.10);',
].join('');

const DARK_TOKENS = [
  '--bg:#0c0c0d;--surface:#131315;--surface-2:#1a1a1d;--surface-subtle:#1f1f23;--surface-hover:#27272c;',
  '--border:rgba(255,255,255,0.08);--border-strong:rgba(255,255,255,0.15);',
  '--ink:#f4f4f6;--ink-2:#a1a1aa;--ink-3:#7c7c86;',
  '--accent:#f06a43;--accent-hover:#f5805d;--accent-soft:rgba(240,106,67,0.14);--accent-ink:#ffb39b;--on-accent:#0c0c0d;',
  '--forest:#34d399;--forest-soft:rgba(52,211,153,0.13);--forest-ink:#a7f3d0;',
  '--ochre:#fbbf24;--ochre-soft:rgba(251,191,36,0.14);--ochre-ink:#fde68a;',
  '--crimson:#f87171;--crimson-soft:rgba(248,113,113,0.14);--crimson-ink:#fecaca;',
  '--steel:#60a5fa;--steel-soft:rgba(96,165,250,0.14);--steel-ink:#bfdbfe;',
  '--pause:#a1a1aa;--pause-soft:#1f1f23;--pause-ink:#d4d4d8;',
  '--shadow-sm:0 1px 2px rgba(0,0,0,0.35),0 1px 0 rgba(255,255,255,0.04) inset;--shadow-md:0 12px 32px rgba(0,0,0,0.50);',
].join('');

const badgePill = (risk: Risk | 'MALICIOUS'): { sev: HtmlSeverity; html: string } => {
  const [sev, cls, label] = HTML_BADGE[risk] || HTML_BADGE.ERROR;
  return { sev, html: `<span class="status-pill ${cls}"><span class="pill-dot"></span>${label}</span>` };
};

const pkgIdent = (name: string, version: string): string =>
  `<span class="pkg-id"><strong>${htmlEsc(name)}</strong><span class="pkg-ver">@${htmlEsc(version)}</span></span>`;

function buildHtml(results: AuditResult[], { note, title = 'npm-script-lens report' }: { note?: string; title?: string } = {}): string {
  const toolVersion = require('../package.json').version as string;
  const scripted = results.filter((r) => r.rows.length > 0 || r.error || r.malicious);
  const counts: Record<Risk, number> = { HIGH: 0, MEDIUM: 0, LOW: 0, SAFE: 0, ERROR: 0 };
  let malicious = 0;
  for (const r of scripted) { counts[packageRisk(r)]++; if (r.malicious) malicious++; }
  const payloads = results.filter((r): r is AuditResult & { runtimePayload: RuntimePayloadFinding } => Boolean(r.runtimePayload));
  // a package whose runtime code carries a payload is not clean
  const clean = results.length - scripted.length - payloads.filter((r) => packageRisk(r) === 'SAFE').length;
  const sevCounts: Record<HtmlSeverity, number> = { err: 0, warn: 0, info: 0, ok: 0, muted: 0 };
  const rows = [...scripted].sort((a, b) => sortRank(a) - sortRank(b)).map((r) => {
    const risk = r.malicious ? 'MALICIOUS' : packageRisk(r);
    const badge = badgePill(risk);
    sevCounts[badge.sev]++;
    const signals = r.error ? `<span class="err-text">${htmlEsc(r.error)}</span>`
      : r.rows.flatMap((row) => row.signals).map((s) => `<code>${htmlEsc(s)}</code>`).join(' ') || '<span class="muted">-</span>';
    const via = r.via && r.via.length ? `<div class="row-meta">via ${htmlEsc(r.via.join(' -> '))}</div>` : '';
    const tl = trustLabel(r.trust);
    const trust = tl ? `<div class="row-meta">${htmlEsc(tl)}</div>` : '';
    const provChange = r.provenanceChange
      ? `<div class="row-meta meta-warn">provenance changed vs ${htmlEsc(r.provenanceChange.baseVersion)}: ${htmlEsc(changeText(r.provenanceChange.changes))}</div>` : '';
    const dn = driftNote(r.trust);
    const drift = dn ? `<div class="row-meta meta-info">${htmlEsc(dn)}</div>` : '';
    return `<tr class="semantic-row" data-sev="${badge.sev}">
      <td>${pkgIdent(r.name, r.version)}${via}${trust}${provChange}${drift}</td>
      <td>${badge.html}</td>
      <td><div class="sig-list">${signals}</div></td></tr>`;
  }).join('\n');
  const allow = buildAllowScripts(results).allowScripts;
  const allowSec = payloads.length > 0 ? '03' : '02';
  const suggestion = Object.keys(allow).length === 0
    ? `<section id="allowscripts" class="sec-block"><div class="sec-head"><h2 class="sec-title">${allowSec} / allowScripts</h2></div>\n`
      + '<div class="ledger-panel card-pad"><p class="lead-copy">No package in this lockfile runs install scripts, so no <code>allowScripts</code> entries are needed here. '
      + 'If you already have a block, keep it and run <code>npm-script-lens sync --check</code> to find stale entries.</p></div></section>'
    : `<section id="allowscripts" class="sec-block"><div class="sec-head"><h2 class="sec-title">${allowSec} / Suggested allowScripts</h2></div>\n`
      + '<div class="ledger-panel card-pad"><p class="lead-copy">The complete block for this lockfile, computed without reading your current one. Pasting it <strong>replaces</strong> any '
      + '<code>allowScripts</code> you already have; <code>npm-script-lens allow --write</code> or <code>sync --write</code> merge instead, '
      + 'keeping decisions you have already made.</p>\n'
      + `<pre class="code-pre">${htmlEsc(JSON.stringify({ allowScripts: allow }, null, 2))}</pre></div></section>`;
  const payloadRows = payloads.map((r) => {
    const badge = badgePill(r.runtimePayload.risk);
    const hits = r.runtimePayload.hits.map((h) => `<div class="sig-item"><code>${htmlEsc(h.signal)}</code> <span class="muted mono">${htmlEsc(h.files.join(', '))}</span></div>`).join('');
    return `<tr class="semantic-row" data-sev="${badge.sev}"><td>${pkgIdent(r.name, r.version)}</td><td>${badge.html}</td><td>${hits}</td></tr>`;
  }).join('\n');
  const payloadHtml = payloads.length === 0 ? ''
    : `<section id="runtime" class="sec-block"><div class="sec-head"><h2 class="sec-title">02 / Runtime payload</h2><span class="sec-count">${payloads.length} flagged</span></div>\n`
      + `<div class="ledger-panel"><table><thead><tr><th>Package</th><th>Risk</th><th>Runtime-code signals</th></tr></thead><tbody>\n${payloadRows}\n</tbody></table></div></section>`;
  const stat = (n: number, l: string, tone = ''): string =>
    `<div class="stat"><div class="n${tone ? ` ${tone}` : ''}">${n}</div><div class="l">${l}</div></div>`;
  const telemCls = malicious || counts.HIGH ? 'telem-err' : counts.MEDIUM ? 'telem-warn' : 'telem-ok';
  const telemLabel = malicious ? 'MALICIOUS' : counts.HIGH ? 'HIGH RISK' : counts.MEDIUM ? 'REVIEW' : 'CLEAN';
  const filterBar = scripted.length === 0 ? '' : `<div class="toolbar">
<div class="seg-bar seg-bar-compact" role="group" aria-label="Filter findings by risk">
<label class="seg-opt opt-all" for="sev-all">All (${scripted.length})</label>
<label class="seg-opt opt-err" for="sev-err">High (${sevCounts.err})</label>
<label class="seg-opt opt-warn" for="sev-warn">Medium (${sevCounts.warn})</label>
<label class="seg-opt opt-info" for="sev-info">Low (${sevCounts.info})</label>
${sevCounts.muted ? `<label class="seg-opt opt-muted" for="sev-muted">Error (${sevCounts.muted})</label>` : ''}
</div>
</div>`;
  const findingsBody = scripted.length
    ? `${filterBar}<div class="ledger-panel"><table><thead><tr><th>Package</th><th>Risk</th><th>Install-script signals</th></tr></thead><tbody>\n${rows}\n</tbody></table></div>`
    : '<div class="ledger-panel empty-state"><span class="status-pill status-ok"><span class="pill-dot"></span>Clean</span><span>No package has risky install-time behavior.</span></div>';
  const noteHtml = note ? `<div class="inline-alert alert-info">${htmlEsc(note.replace(/[_`*]/g, ''))}</div>` : '';
  return `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>${htmlEsc(title)}</title>
<style>
:root{color-scheme:light;--radius-sm:6px;--radius:10px;--topbar-h:46px;--font-ui:system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;--font-mono:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;accent-color:var(--accent);${LIGHT_TOKENS}}
@media(prefers-color-scheme:dark){:root:not([data-theme="light"]){color-scheme:dark;${DARK_TOKENS}}}
html[data-theme="dark"]{color-scheme:dark;${DARK_TOKENS}}
html:not([data-theme]):has(#theme-toggle:checked){color-scheme:dark;${DARK_TOKENS}}
@media(prefers-color-scheme:dark){html:not([data-theme]):has(#theme-toggle:checked){color-scheme:light;${LIGHT_TOKENS}}}
*{box-sizing:border-box}
html,body{margin:0;padding:0}
body{font:13.5px/1.45 var(--font-ui);background:var(--bg);color:var(--ink);-webkit-font-smoothing:antialiased}
.sr-only{position:absolute;width:1px;height:1px;padding:0;margin:-1px;overflow:hidden;clip:rect(0,0,0,0);white-space:nowrap;border:0}
.mono{font-family:var(--font-mono);font-variant-numeric:tabular-nums}
.muted{color:var(--ink-3)}
.radar-header{position:sticky;top:0;z-index:30;background:var(--surface)}
.topbar{height:var(--topbar-h);display:grid;grid-template-columns:1fr auto 1fr;align-items:center;padding:0 16px;background:var(--surface);border-bottom:1px solid var(--border);gap:12px}
.topbar-left{display:flex;align-items:center;gap:8px;min-width:0}
.brand-mark{display:block;width:16px;height:16px;color:var(--ink);flex-shrink:0}
.brand-name{font-size:14px;font-weight:650;letter-spacing:-0.025em;color:var(--ink);white-space:nowrap}
.brand-sep{color:var(--border-strong);font-family:var(--font-mono);font-size:11px}
.brand-sub{font-family:var(--font-mono);font-size:10.5px;font-weight:600;letter-spacing:0.1em;text-transform:uppercase;color:var(--ink-3);white-space:nowrap}
.brand-ver{font-family:var(--font-mono);font-variant-numeric:tabular-nums;font-size:10.5px;color:var(--ink-3);padding:1px 5px;border:1px solid var(--border);border-radius:var(--radius-sm);background:var(--surface-subtle);white-space:nowrap}
.topbar-tabs{display:flex;align-items:stretch;height:var(--topbar-h);gap:2px}
.mode-tab{display:inline-flex;align-items:center;padding:0 14px;height:100%;font-size:12.5px;font-weight:600;letter-spacing:-0.01em;color:var(--ink-2);text-decoration:none;white-space:nowrap;transition:color .12s ease,background .12s ease}
.mode-tab:hover{color:var(--ink);background:var(--surface-subtle)}
.mode-tab.active{color:var(--ink);box-shadow:inset 0 -2px 0 var(--accent)}
.topbar-right{display:flex;align-items:center;justify-content:flex-end;gap:8px}
.telemetry-pill{display:inline-flex;align-items:center;height:28px;border:1px solid var(--border);border-radius:var(--radius-sm);background:var(--surface-subtle);overflow:hidden}
.telem-seg{display:inline-flex;align-items:center;gap:5px;padding:0 9px;height:100%;font-family:var(--font-mono);font-variant-numeric:tabular-nums;font-size:10.5px;font-weight:600;letter-spacing:0.03em;color:var(--ink-2);white-space:nowrap}
.telem-seg+.telem-seg{border-left:1px solid var(--border)}
.telem-dot{width:6px;height:6px;border-radius:50%;background:var(--ink-3);flex-shrink:0}
.telem-ok{color:var(--forest-ink)}.telem-ok .telem-dot{background:var(--forest)}
.telem-warn{color:var(--ochre-ink)}.telem-warn .telem-dot{background:var(--ochre)}
.telem-err{color:var(--crimson-ink)}.telem-err .telem-dot{background:var(--crimson)}
.icon-btn{width:28px;height:28px;padding:0;border:1px solid var(--border);border-radius:var(--radius-sm);background:var(--surface);color:var(--ink-2);display:inline-flex;align-items:center;justify-content:center;cursor:pointer;user-select:none;transition:color .12s ease,border-color .12s ease,background .12s ease}
.icon-btn:hover{color:var(--ink);border-color:var(--border-strong);background:var(--surface-subtle)}
.icon-sun{display:none}
.icon-moon{display:block}
@media(prefers-color-scheme:dark){:root:not([data-theme="light"]) .icon-sun{display:block}:root:not([data-theme="light"]) .icon-moon{display:none}}
html[data-theme="dark"] .icon-sun{display:block}
html[data-theme="dark"] .icon-moon{display:none}
html:not([data-theme]):has(#theme-toggle:checked) .icon-sun{display:block}
html:not([data-theme]):has(#theme-toggle:checked) .icon-moon{display:none}
@media(prefers-color-scheme:dark){html:not([data-theme]):has(#theme-toggle:checked) .icon-sun{display:none}html:not([data-theme]):has(#theme-toggle:checked) .icon-moon{display:block}}
.metric-bar{display:flex;align-items:center;padding:9px 20px;background:var(--surface);border-bottom:1px solid var(--border);overflow-x:auto}
.metric-ledger{display:inline-flex;align-items:center;flex-wrap:nowrap;font-family:var(--font-mono);font-variant-numeric:tabular-nums;font-size:12px}
.stat{display:inline-flex;align-items:baseline;gap:7px;padding:0 16px;white-space:nowrap}
.stat:first-child{padding-left:0}
.stat+.stat{border-left:1px solid var(--border)}
.stat .n{font-size:13px;font-weight:700;color:var(--ink)}
.stat .l{font-size:10px;font-weight:600;letter-spacing:0.08em;text-transform:uppercase;color:var(--ink-3)}
.metric-err{color:var(--crimson)!important}
.metric-ochre{color:var(--ochre)!important}
.metric-info{color:var(--steel)!important}
.metric-ok{color:var(--forest)!important}
.metric-muted{color:var(--ink-2)!important}
.radar-main{max-width:1120px;margin:0 auto;padding:18px 20px 36px}
.page-title{margin:0 0 4px;font-size:18px;font-weight:650;letter-spacing:-0.025em;color:var(--ink)}
.page-sub{margin:0 0 16px;font-size:12.5px;color:var(--ink-2)}
.inline-alert{margin:0 0 16px;padding:8px 12px;border-radius:var(--radius-sm);border:1px solid var(--border);border-left:2px solid var(--steel);background:var(--steel-soft);color:var(--steel-ink);font-size:12.5px}
.sec-block{margin-bottom:22px;scroll-margin-top:96px}
.sec-head{display:flex;align-items:center;justify-content:space-between;gap:8px;margin-bottom:10px}
.sec-title{margin:0;font-family:var(--font-mono);font-size:10.5px;font-weight:700;letter-spacing:0.09em;text-transform:uppercase;color:var(--ink-3)}
.sec-count{font-family:var(--font-mono);font-variant-numeric:tabular-nums;font-size:11px;color:var(--ink-3)}
.toolbar{display:flex;align-items:center;gap:8px;flex-wrap:wrap;margin-bottom:10px}
.seg-bar{display:inline-flex;border:1px solid var(--border);border-radius:var(--radius-sm);background:var(--surface-subtle);padding:2px;gap:2px;flex-wrap:wrap}
.seg-opt{border:1px solid transparent;background:transparent;color:var(--ink-2);padding:3px 9px;border-radius:4px;font-size:11.5px;font-weight:600;cursor:pointer;white-space:nowrap;user-select:none;font-variant-numeric:tabular-nums}
.seg-opt:hover{color:var(--ink)}
#theme-toggle:focus-visible~.radar-header .icon-btn{outline:2px solid var(--accent);outline-offset:2px}
#sev-all:focus-visible~.radar-main .opt-all,
#sev-err:focus-visible~.radar-main .opt-err,
#sev-warn:focus-visible~.radar-main .opt-warn,
#sev-info:focus-visible~.radar-main .opt-info,
#sev-muted:focus-visible~.radar-main .opt-muted{outline:2px solid var(--accent);outline-offset:1px}
#sev-all:checked~.radar-main .opt-all,
#sev-err:checked~.radar-main .opt-err,
#sev-warn:checked~.radar-main .opt-warn,
#sev-info:checked~.radar-main .opt-info,
#sev-muted:checked~.radar-main .opt-muted{background:var(--surface);color:var(--ink);border-color:var(--border-strong);box-shadow:var(--shadow-sm)}
#sev-err:checked~.radar-main #findings tbody tr[data-sev]:not([data-sev="err"]),
#sev-warn:checked~.radar-main #findings tbody tr[data-sev]:not([data-sev="warn"]),
#sev-info:checked~.radar-main #findings tbody tr[data-sev]:not([data-sev="info"]),
#sev-muted:checked~.radar-main #findings tbody tr[data-sev]:not([data-sev="muted"]){display:none}
.ledger-panel{background:var(--surface-2);border:1px solid var(--border);border-radius:var(--radius);box-shadow:var(--shadow-sm);overflow-x:auto}
.card-pad{padding:16px 18px}
table{width:100%;border-collapse:collapse;font-size:13px}
thead th{text-align:left;padding:9px 14px;font-family:var(--font-mono);font-size:10px;font-weight:600;text-transform:uppercase;letter-spacing:0.08em;color:var(--ink-3);background:var(--surface);border-bottom:1px solid var(--border);white-space:nowrap}
tbody td{text-align:left;padding:11px 14px;vertical-align:top;border-bottom:1px solid var(--border)}
tbody tr:last-child td{border-bottom:0}
tbody tr:hover{background:var(--surface-subtle)}
.semantic-row td:first-child{border-left:3px solid var(--border-strong)}
.semantic-row[data-sev="err"] td:first-child{border-left-color:var(--crimson)}
.semantic-row[data-sev="warn"] td:first-child{border-left-color:var(--ochre)}
.semantic-row[data-sev="info"] td:first-child{border-left-color:var(--steel)}
.semantic-row[data-sev="ok"] td:first-child{border-left-color:var(--forest)}
.semantic-row[data-sev="muted"] td:first-child{border-left-color:var(--pause)}
.pkg-id{font-family:var(--font-mono);font-variant-numeric:tabular-nums;font-size:12.5px;color:var(--ink)}
.pkg-id strong{font-weight:700}
.pkg-ver{color:var(--ink-2)}
.row-meta{font-family:var(--font-mono);font-variant-numeric:tabular-nums;font-size:11px;color:var(--ink-3);margin-top:3px;word-break:break-word}
.meta-warn{color:var(--ochre-ink)}
.meta-info{color:var(--steel-ink)}
.status-pill{display:inline-flex;align-items:center;gap:6px;padding:2px 8px;border-radius:var(--radius-sm);font-family:var(--font-mono);font-variant-numeric:tabular-nums;font-size:10.5px;font-weight:700;letter-spacing:0.04em;white-space:nowrap;background:var(--surface-subtle);color:var(--ink-2)}
.pill-dot{width:6px;height:6px;border-radius:50%;background:currentColor;flex-shrink:0}
.status-malicious{background:var(--crimson);color:var(--on-accent)}
.status-err{background:var(--crimson-soft);color:var(--crimson-ink)}
.status-warn{background:var(--ochre-soft);color:var(--ochre-ink)}
.status-info{background:var(--steel-soft);color:var(--steel-ink)}
.status-ok{background:var(--forest-soft);color:var(--forest-ink)}
.status-muted{background:var(--pause-soft);color:var(--pause-ink)}
.sig-list{display:flex;flex-wrap:wrap;gap:5px;align-items:center}
.sig-item{margin-bottom:4px}.sig-item:last-child{margin-bottom:0}
.err-text{color:var(--crimson-ink);font-family:var(--font-mono);font-size:12px}
code{font-family:var(--font-mono);font-variant-numeric:tabular-nums;font-size:11.5px;background:var(--surface-subtle);border:1px solid var(--border);padding:1px 5px;border-radius:4px;color:var(--ink)}
.lead-copy{margin:0 0 12px;color:var(--ink-2);font-size:13px}.lead-copy:last-child{margin-bottom:0}
.code-pre{margin:0;padding:12px 14px;background:var(--bg);border:1px solid var(--border);border-radius:var(--radius-sm);font-family:var(--font-mono);font-variant-numeric:tabular-nums;font-size:12px;line-height:1.55;overflow-x:auto;white-space:pre-wrap;overflow-wrap:anywhere;color:var(--ink)}
.empty-state{padding:24px 18px;display:flex;align-items:center;gap:10px;color:var(--ink-2);font-size:13px}
.radar-footer{margin-top:20px;padding-top:12px;border-top:1px solid var(--border);display:flex;justify-content:space-between;align-items:center;gap:12px;flex-wrap:wrap;font-family:var(--font-mono);font-size:11px;color:var(--ink-3)}
html[data-embed="1"] [data-hide-embed]{display:none!important}
@media(max-width:720px){
.topbar{grid-template-columns:1fr auto;height:auto;padding:8px 12px 0}
.topbar-tabs{grid-column:1/-1;order:3;height:38px;margin-top:6px;border-top:1px solid var(--border)}
.metric-bar{padding:9px 14px}
.radar-main{padding:14px 12px 28px}
.sec-block{scroll-margin-top:140px}
}
</style></head><body>
<input type="checkbox" id="theme-toggle" class="sr-only" aria-label="Toggle light or dark theme">
<input type="radio" name="sev" id="sev-all" class="sr-only" checked>
<input type="radio" name="sev" id="sev-err" class="sr-only">
<input type="radio" name="sev" id="sev-warn" class="sr-only">
<input type="radio" name="sev" id="sev-info" class="sr-only">
<input type="radio" name="sev" id="sev-muted" class="sr-only">
<div class="radar-header">
<header class="topbar">
<div class="topbar-left" data-hide-embed>
<svg class="brand-mark" width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true">
<rect x="0.75" y="0.75" width="14.5" height="14.5" rx="2" stroke="currentColor" stroke-width="1.25"/>
<rect x="3" y="3" width="5.5" height="5.5" rx="0.75" fill="var(--accent)"/>
<line x1="10.25" y1="3.5" x2="13" y2="3.5" stroke="currentColor" stroke-width="1.25" stroke-linecap="square"/>
<line x1="10.25" y1="6.5" x2="13" y2="6.5" stroke="currentColor" stroke-width="1.25" stroke-linecap="square"/>
<line x1="3" y1="11.5" x2="13" y2="11.5" stroke="currentColor" stroke-width="1.25" stroke-linecap="square"/>
</svg>
<span class="brand-name">npm-script-lens</span>
<span class="brand-sep" aria-hidden="true">/</span>
<span class="brand-sub">AUDIT</span>
<span class="brand-ver">v${htmlEsc(toolVersion)}</span>
</div>
<nav class="topbar-tabs" aria-label="Report sections">
<a class="mode-tab active" href="#findings">Findings</a>
${payloads.length ? '<a class="mode-tab" href="#runtime">Runtime</a>' : ''}
<a class="mode-tab" href="#allowscripts">allowScripts</a>
</nav>
<div class="topbar-right">
<div class="telemetry-pill" aria-label="Audit status">
<span class="telem-seg ${telemCls}"><span class="telem-dot"></span>${telemLabel}</span>
<span class="telem-seg">${results.length} PKG</span>
</div>
<label class="icon-btn" for="theme-toggle" data-hide-embed title="Switch light or dark theme" aria-label="Switch light or dark theme">
<svg class="icon-sun" width="15" height="15" viewBox="0 0 16 16" fill="none" aria-hidden="true"><circle cx="8" cy="8" r="3" stroke="currentColor" stroke-width="1.35"/><path d="M8 1.75v1.5M8 12.75v1.5M1.75 8h1.5M12.75 8h1.5M3.6 3.6l1.05 1.05M11.35 11.35l1.05 1.05M12.4 3.6l-1.05 1.05M4.65 11.35L3.6 12.4" stroke="currentColor" stroke-width="1.3" stroke-linecap="round"/></svg>
<svg class="icon-moon" width="15" height="15" viewBox="0 0 16 16" fill="none" aria-hidden="true"><path d="M12.75 9.9A5.25 5.25 0 0 1 6.1 3.25a5.5 5.5 0 1 0 6.65 6.65z" stroke="currentColor" stroke-width="1.35" stroke-linejoin="round"/></svg>
</label>
</div>
</header>
<div class="metric-bar" aria-label="Audit metrics">
<div class="metric-ledger">
${stat(results.length, 'audited')}
${malicious ? stat(malicious, 'malicious', 'metric-err') : ''}
${stat(counts.HIGH, 'high', 'metric-err')}${stat(counts.MEDIUM, 'medium', 'metric-ochre')}${stat(counts.LOW, 'low', 'metric-info')}${stat(counts.SAFE + clean, 'clean', 'metric-ok')}${payloads.length ? stat(payloads.length, 'runtime payload', 'metric-err') : ''}${counts.ERROR ? stat(counts.ERROR, 'errors', 'metric-muted') : ''}
</div>
</div>
</div>
<main class="radar-main">
<h1 class="page-title">${htmlEsc(title)}</h1>
<p class="page-sub">Audited <strong class="mono">${results.length}</strong> locked packages</p>
${noteHtml}
<section id="findings" class="sec-block">
<div class="sec-head"><h2 class="sec-title">01 / Install-script findings</h2><span class="sec-count">${scripted.length} scripted</span></div>
${findingsBody}
</section>
${payloadHtml}
${suggestion}
<footer class="radar-footer" data-hide-embed>
<span>Christo Bosch / Booyaka101 · npm-script-lens v${htmlEsc(toolVersion)}</span>
<span>HIGH = exec / dynamic code / creds+net · MEDIUM = net · LOW = fs/env · Zero CDN</span>
</footer>
</main></body></html>
`;
}

export {
  buildReport, buildHtml, buildAllowScripts, buildSarif, buildManifest, serializeManifest, diffManifests, packageRisk,
  buildGapsReport, BADGE,
};
