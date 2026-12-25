// `diff` subcommand: compare the install-time lifecycle scripts of one package
// at two versions, so an upgrade reviewer can see exactly which
// preinstall/install/postinstall behavior (and implicit node-gyp build) was
// added or changed before bumping a pin. Reuses registry.fetchPackage, which
// already downloads the tarball and indexes binding.gyp.
import { fetchPackage, LIFECYCLE } from './registry';
import { collectGypFindings } from './gyp';
import type { GypFinding } from './gyp';
import { identityChanges, classifyIdentityChanges } from './trust';
import type { ClassifiedIdentityChanges, IdentityChange, ProvenanceInfo } from './trust';
import { collectLifecycleEndpoints, diffEndpoints } from './endpoints';
import type { EndpointDiffResult, ExtractedEndpoints } from './endpoints';
import { runtimeSignals, filesWith, signalKey, RUNTIME_MAX_FILES } from './runtime';
import type { RuntimeSignalsResult } from './runtime';
import { score } from './analyzer';
import type { RiskLevel } from './analyzer';

interface DiffLine {
  t: ' ' | '-' | '+';
  line: string;
}

interface UnchangedEntry {
  key: string;
  implicit?: boolean;
}

interface AddedEntry {
  key: string;
  script: string;
  implicit?: boolean;
}

interface RemovedEntry {
  key: string;
  implicit?: boolean;
}

interface ModifiedEntry {
  key: string;
  old: string;
  new: string;
  diff: DiffLine[];
  implicit?: boolean;
  gainedChannels?: string[];
}

interface FetchedScripts {
  name: string;
  version: string;
  scripts: Record<string, string>;
  gypText: string | null;
  gypFindings: GypFinding[];
  endpoints: ExtractedEndpoints;
  runtime?: RuntimeSignalsResult;
  provenance?: ProvenanceInfo | boolean | null;
}

interface DiffSide {
  name?: string;
  version?: string;
  scripts: Record<string, string>;
  gypText?: string | null;
  hasGyp?: boolean;
  gypFindings?: GypFinding[];
  provenance?: ProvenanceInfo | boolean | null;
  endpoints?: Partial<ExtractedEndpoints> | null;
  runtime?: RuntimeSignalsResult;
}

interface ScriptDiffJson {
  unchanged: string[];
  added: Array<{ key: string; script: string; implicit?: boolean }>;
  removed: string[];
  modified: Array<{ key: string; old: string; new: string; implicit?: boolean; gainedChannels?: string[] }>;
  gyp: { changed: boolean; gainedChannels: string[] };
  provenance?: {
    changed: boolean;
    changes: IdentityChange[];
    classification: ClassifiedIdentityChanges;
    old: ProvenanceInfo | boolean | null;
    new: ProvenanceInfo | boolean | null;
  };
  endpoints?: {
    changed: boolean;
    gainedHosts: string[];
    gainedDomains: string[];
    newRawIpUrls: string[];
    suspiciousEndpoints: string[];
    old: Partial<ExtractedEndpoints> | null;
    new: Partial<ExtractedEndpoints> | null;
  };
  runtime?: RuntimeDiffResult['json'];
}

interface RuntimeDiffEntry {
  signal: string;
  kind: string;
  risk: RiskLevel;
  files: string[];
}

interface RuntimeDiffSide {
  entries: string[];
  signals: string[];
  missing: string[];
  partial: boolean;
}

interface RuntimeDiffResult {
  gained: RuntimeDiffEntry[];
  lost: RuntimeDiffEntry[];
  changed: boolean;
  json: {
    changed: boolean;
    gained: RuntimeDiffEntry[];
    lost: RuntimeDiffEntry[];
    old: RuntimeDiffSide;
    new: RuntimeDiffSide;
  };
}

interface ScriptDiffResult {
  unchanged: UnchangedEntry[];
  added: AddedEntry[];
  removed: RemovedEntry[];
  modified: ModifiedEntry[];
  changed: boolean;
  provChanges: IdentityChange[];
  provClassification: ClassifiedIdentityChanges;
  endpointDiff: EndpointDiffResult | null;
  runtime?: RuntimeDiffResult;
  json: ScriptDiffJson;
}

type ColorName = 'green' | 'red' | 'yellow' | 'dim' | 'bold';
type ColorFn = (s: string, name: ColorName) => string;

// Split "<pkg>@<version>" into { name, version }. Handles scoped names
// (@scope/pkg@1.2.3) by splitting on the LAST '@'.
function parseSpec(spec: string): { name: string; version: string } {
  const at = spec.lastIndexOf('@');
  if (at <= 0) throw new Error(`expected <package>@<version>, got "${spec}"`);
  return { name: spec.slice(0, at), version: spec.slice(at + 1) };
}

// Pull the lifecycle scripts + binding.gyp CONTENT for one version.
// forceTarball makes fetchPackage download even scriptless packages so
// binding.gyp is always checked. We read the raw scripts from allScripts
// (fetchPackage synthesizes scripts.install for implicit-gyp packages, which
// we don't want to conflate with a real install script here).
//
// gypText, not a boolean: a version that REWRITES an existing binding.gyp
// changes what runs at install time while `files.has('binding.gyp')` stays
// true in both versions, the false negative that let the June 2026 Miasma
// wave-2 releases diff as "UNCHANGED: implicit node-gyp rebuild".
//
// runtime also walks main/exports/bin, for payloads that need no install
// script (the btree loader ran from BTree.prototype.set).
async function fetchScripts(
  name: string,
  version: string,
  { runtime = false }: { runtime?: boolean } = {},
): Promise<FetchedScripts> {
  const pkg = await fetchPackage(name, version, { forceTarball: true });
  const { allScripts, files } = pkg;
  const scripts: Record<string, string> = {};
  for (const k of LIFECYCLE) if (typeof allScripts[k] === 'string') scripts[k] = allScripts[k];
  const gypText = files.has('binding.gyp') ? (files.get('binding.gyp') ?? null) : null;
  const gypFindings = gypText === null ? [] : collectGypFindings(files).findings;
  const endpoints = collectLifecycleEndpoints({ scripts, allScripts, files });
  const out: FetchedScripts = { name, version, scripts, gypText, gypFindings, endpoints };
  if (runtime) out.runtime = runtimeSignals(pkg);
  return out;
}

// Minimal LCS line diff → array of { t: ' '|'-'|'+', line }.
function lineDiff(a: string, b: string): DiffLine[] {
  const A = a.split('\n');
  const B = b.split('\n');
  const m = A.length;
  const n = B.length;
  const dp: number[][] = Array.from({ length: m + 1 }, () => new Array<number>(n + 1).fill(0));
  for (let i = m - 1; i >= 0; i--) {
    for (let j = n - 1; j >= 0; j--) {
      dp[i][j] = A[i] === B[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
    }
  }
  const out: DiffLine[] = [];
  let i = 0;
  let j = 0;
  while (i < m && j < n) {
    if (A[i] === B[j]) { out.push({ t: ' ', line: A[i] }); i++; j++; }
    else if (dp[i + 1][j] >= dp[i][j + 1]) { out.push({ t: '-', line: A[i] }); i++; }
    else { out.push({ t: '+', line: B[j] }); j++; }
  }
  while (i < m) out.push({ t: '-', line: A[i++] });
  while (j < n) out.push({ t: '+', line: B[j++] });
  return out;
}

// Pure diff of two fetchScripts() results. Returns the four buckets, an
// overall `changed` flag (any ADDED or MODIFIED, the exit-1 condition), and a
// JSON-serializable view.
function computeScriptDiff(oldPkg: DiffSide, newPkg: DiffSide): ScriptDiffResult {
  const unchanged: UnchangedEntry[] = [];
  const added: AddedEntry[] = [];
  const removed: RemovedEntry[] = [];
  const modified: ModifiedEntry[] = [];
  for (const key of LIFECYCLE) {
    const o = oldPkg.scripts[key];
    const n = newPkg.scripts[key];
    if (o === undefined && n === undefined) continue;
    if (o === undefined) added.push({ key, script: n });
    else if (n === undefined) removed.push({ key });
    else if (o === n) unchanged.push({ key });
    else modified.push({ key, old: o, new: n, diff: lineDiff(o, n) });
  }
  // npm runs an implicit `node-gyp rebuild` when a package ships a root
  // binding.gyp without its own install script, treat gaining one as an
  // added install-time behavior. Keeping one but REWRITING it is equally an
  // install-time change: gyp executes `<!(...)` command expansions during
  // configure, so new bytes in binding.gyp are new commands. (`hasGyp` is
  // still honored so callers holding only the old boolean shape keep working.)
  const gypTextOf = (p: DiffSide): string | null => (typeof p.gypText === 'string' ? p.gypText : null);
  const hasGypOf = (p: DiffSide): boolean => (gypTextOf(p) !== null || p.hasGyp === true);
  const channelsOf = (p: DiffSide): Set<string> => new Set((p.gypFindings || []).map((f) => f.channel));
  let gypChanged = false;
  let gainedChannels: string[] = [];
  if (hasGypOf(newPkg) && !hasGypOf(oldPkg)) {
    added.push({ key: 'binding.gyp', script: 'node-gyp rebuild', implicit: true });
    gypChanged = true;
    gainedChannels = [...channelsOf(newPkg)].sort();
  } else if (hasGypOf(oldPkg) && !hasGypOf(newPkg)) {
    removed.push({ key: 'binding.gyp', implicit: true });
  } else if (hasGypOf(oldPkg) && hasGypOf(newPkg)) {
    const o = gypTextOf(oldPkg);
    const n = gypTextOf(newPkg);
    if (o !== null && n !== null && o !== n) {
      const oldChannels = channelsOf(oldPkg);
      gainedChannels = [...channelsOf(newPkg)].filter((c) => !oldChannels.has(c)).sort();
      modified.push({ key: 'binding.gyp', old: o, new: n, diff: lineDiff(o, n), implicit: true, gainedChannels });
      gypChanged = true;
    } else {
      unchanged.push({ key: 'binding.gyp', implicit: true });
    }
  }
  // The workflow that built the artifact is not the one you approved, so a
  // provenance regression gates like an added script. Routine release tag bumps
  // (refs/tags/v1 -> v2) and absent -> present upgrades are surfaced without failing.
  const provChanges = (oldPkg.provenance || newPkg.provenance)
    ? identityChanges(oldPkg.provenance, newPkg.provenance) : [];
  const provClassification = classifyIdentityChanges(provChanges);
  const provRegressed = provClassification.regressions.length > 0;

  const endpointDiff = (oldPkg.endpoints || newPkg.endpoints)
    ? diffEndpoints(oldPkg.endpoints || null, newPkg.endpoints || null)
    : null;
  const endpointEscalated = Boolean(
    endpointDiff && (
      endpointDiff.gainedDomains.length > 0 ||
      endpointDiff.newRawIpUrls.length > 0 ||
      endpointDiff.suspiciousEndpoints.length > 0
    ),
  );

  const changed = added.length > 0 || modified.length > 0 || provRegressed || endpointEscalated;
  const json: ScriptDiffJson = {
    unchanged: unchanged.map((e) => e.key),
    added: added.map((e) => (e.implicit ? { key: e.key, script: e.script, implicit: true } : { key: e.key, script: e.script })),
    removed: removed.map((e) => e.key),
    modified: modified.map((e) => (e.implicit
      ? { key: e.key, old: e.old, new: e.new, implicit: true, gainedChannels: e.gainedChannels }
      : { key: e.key, old: e.old, new: e.new })),
    // `changed` here means the gyp was ADDED or REWRITTEN (both grow the
    // install surface and both exit 1); a pure removal shows up in `removed`.
    gyp: { changed: gypChanged, gainedChannels },
  };
  if (oldPkg.provenance || newPkg.provenance) {
    json.provenance = {
      changed: provRegressed,
      changes: provChanges,
      classification: provClassification,
      old: oldPkg.provenance || null,
      new: newPkg.provenance || null,
    };
  }
  if (endpointEscalated && endpointDiff) {
    json.endpoints = {
      changed: endpointEscalated,
      ...endpointDiff,
      old: oldPkg.endpoints || null,
      new: newPkg.endpoints || null,
    };
  }
  return { unchanged, added, removed, modified, changed, provChanges, provClassification, endpointDiff, json };
}

// Runtime signals gained and lost between two runtimeSignals() results,
// compared by full signal string (content hashes aside) so a capability that
// only moved between files is not reported. Gaining anything that scores HIGH
// in runtime code (exec, exec-local, c2, exfil, obf) is the exit-1 condition.
function computeRuntimeDiff(oldRt: RuntimeSignalsResult, newRt: RuntimeSignalsResult): RuntimeDiffResult {
  const entry = (rt: RuntimeSignalsResult, signal: string): RuntimeDiffEntry => ({
    signal,
    kind: signal.split(':')[0],
    risk: score([signal], { runtime: true }),
    files: filesWith(rt, signal),
  });
  const oldSet = new Set(oldRt.signals.map(signalKey));
  const newSet = new Set(newRt.signals.map(signalKey));
  const gained = newRt.signals.filter((s) => !oldSet.has(signalKey(s))).map((s) => entry(newRt, s));
  const lost = oldRt.signals.filter((s) => !newSet.has(signalKey(s))).map((s) => entry(oldRt, s));
  const side = (rt: RuntimeSignalsResult): RuntimeDiffSide => ({
    entries: rt.entries, signals: rt.signals, missing: rt.missing, partial: rt.partial,
  });
  const changed = gained.some((g) => g.risk === 'HIGH');
  return { gained, lost, changed, json: { changed, gained, lost, old: side(oldRt), new: side(newRt) } };
}

const CODES: Record<ColorName, number> = { green: 32, red: 31, yellow: 33, dim: 90, bold: 1 };
function makeColor(enabled: boolean): ColorFn {
  return (s, name) => (enabled ? `\x1b[${CODES[name]}m${s}\x1b[0m` : s);
}

// Human-readable colored output. `color` defaults to auto (TTY && !NO_COLOR).
function renderDiff(
  oldPkg: DiffSide,
  newPkg: DiffSide,
  result: ScriptDiffResult,
  { color = Boolean(process.stdout.isTTY && !process.env.NO_COLOR) }: { color?: boolean } = {},
): string {
  const c = makeColor(color);
  const out: string[] = [];
  const label = (p: DiffSide): string => `${p.name}@${p.version}`;
  out.push(c(`${label(oldPkg)} → ${label(newPkg)}`, 'bold'));
  for (const e of result.unchanged) {
    out.push(c(`UNCHANGED: ${e.implicit ? 'implicit node-gyp rebuild (binding.gyp)' : e.key}`, 'green'));
  }
  for (const e of result.removed) {
    out.push(c(`REMOVED: ${e.implicit ? 'implicit node-gyp rebuild (binding.gyp)' : e.key}`, 'yellow'));
  }
  for (const e of result.added) {
    if (e.implicit) out.push(c('ADDED: implicit node-gyp rebuild (binding.gyp)', 'red'));
    else out.push(c(`ADDED: ${e.key}: ${e.script}`, 'red'));
  }
  for (const e of result.modified) {
    out.push(c(`MODIFIED: ${e.implicit ? 'binding.gyp (implicit node-gyp rebuild, contents changed)' : e.key}`, 'red'));
    if (e.gainedChannels && e.gainedChannels.length > 0) {
      out.push(c(`    gained gyp execution channel(s): ${e.gainedChannels.join(', ')}`, 'red'));
    }
    for (const d of e.diff) {
      if (d.t === ' ') out.push(c(`    ${d.t} ${d.line}`, 'dim'));
      else if (d.t === '-') out.push(c(`    - ${d.line}`, 'yellow'));
      else out.push(c(`    + ${d.line}`, 'red'));
    }
  }
  if (result.endpointDiff) {
    if (result.endpointDiff.newRawIpUrls.length > 0) {
      out.push(c(`ENDPOINT ESCALATION: raw public IP(s): ${result.endpointDiff.newRawIpUrls.join(', ')}`, 'red'));
    }
    if (result.endpointDiff.suspiciousEndpoints.length > 0) {
      out.push(c(`ENDPOINT ESCALATION: high-risk endpoint(s): ${result.endpointDiff.suspiciousEndpoints.join(', ')}`, 'red'));
    }
    if (result.endpointDiff.gainedDomains.length > 0) {
      out.push(c(`ENDPOINT ESCALATION: new external domain(s): ${result.endpointDiff.gainedDomains.join(', ')}`, 'red'));
    }
  }
  const provCls = result.provClassification || { regressions: result.provChanges || [], upgrades: [], benign: [] };
  if (provCls.regressions.length > 0) {
    out.push(c(`PROVENANCE IDENTITY CHANGED  ${result.provChanges.map((ch) => `${ch.field} ${ch.from} → ${ch.to}`).join(', ')}`, 'red'));
  } else if (provCls.upgrades.length > 0) {
    out.push(c(`PROVENANCE UPGRADED  ${provCls.upgrades.map((ch) => `${ch.field} ${ch.from} → ${ch.to}`).join(', ')}`, 'green'));
  } else if (provCls.benign.length > 0) {
    out.push(c(`PROVENANCE REF UPDATED  ${provCls.benign.map((ch) => `${ch.field} ${ch.from} → ${ch.to}`).join(', ')}`, 'dim'));
  } else if (
    result.json.provenance &&
    result.json.provenance.new && typeof result.json.provenance.new === 'object' && result.json.provenance.new.repository &&
    result.json.provenance.old && typeof result.json.provenance.old === 'object' && result.json.provenance.old.repository
  ) {
    const p = result.json.provenance.new;
    out.push(c(`UNCHANGED: provenance identity ${p.repository}${p.workflow ? ` ${p.workflow}${p.ref ? `@${p.ref}` : ''}` : ''}`, 'green'));
  }
  if (result.unchanged.length && !result.changed && !result.removed.length) {
    out.push(c('no install-time script changes', 'green'));
  }
  if (result.runtime && oldPkg.runtime && newPkg.runtime) {
    out.push(...renderRuntime(oldPkg.runtime, newPkg.runtime, result.runtime, c));
  }
  return out.join('\n');
}

function renderRuntime(oldRt: RuntimeSignalsResult, newRt: RuntimeSignalsResult, rt: RuntimeDiffResult, c: ColorFn): string[] {
  const shown = newRt.entries.slice(0, 8).join(', ') + (newRt.entries.length > 8 ? ` and ${newRt.entries.length - 8} more` : '');
  const out = [c(`runtime code (main/exports/bin): ${shown || 'no entry points'}`, 'bold')];
  const pairs: Array<[string, RuntimeSignalsResult]> = [['old', oldRt], ['new', newRt]];
  for (const [label, r] of pairs) {
    for (const m of r.missing) out.push(c(`    ${label}: ${m}`, 'yellow'));
    if (r.partial) out.push(c(`    ${label}: partial, past the ${RUNTIME_MAX_FILES}-file budget`, 'yellow'));
  }
  const line = (tag: string, g: RuntimeDiffEntry): string =>
    `${tag}: ${g.kind} (${g.files.join(', ') || '?'}) ${g.signal.slice(g.kind.length + 2)}`;
  for (const g of rt.gained) out.push(c(line('GAINED', g), g.risk === 'HIGH' ? 'red' : 'yellow'));
  for (const g of rt.lost) out.push(c(line('LOST', g), 'dim'));
  if (rt.gained.length === 0 && rt.lost.length === 0) out.push(c('no runtime capability changes', 'green'));
  return out;
}

export { parseSpec, fetchScripts, computeScriptDiff, computeRuntimeDiff, renderDiff, lineDiff };
export type { FetchedScripts, DiffSide, ScriptDiffResult, RuntimeDiffResult };
