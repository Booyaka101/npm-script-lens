import * as fs from 'node:fs';
import * as path from 'node:path';
import { runAudit, ciCheckResult } from './cli';
import { resolveLockfile, lockfileAnchor, projectLabels, type LockfileRef } from './lockfiles';
import { buildReport, buildSarif, buildManifest, serializeManifest, diffManifests, packageRisk, buildGapsReport, type GapFinding, type Manifest } from './reporter';
import { checkV12Gaps } from './v12gaps';

interface SarifRule {
  id: string;
  [key: string]: unknown;
}

interface SarifDoc {
  runs?: Array<{
    tool: { driver: { rules?: SarifRule[]; [key: string]: unknown } };
    results?: unknown[];
  }>;
}

interface LockfileAnchor {
  path: string;
  text: string;
}

interface SourceFailure {
  kind: string;
  message: string;
}

interface SourceAnalysis {
  lockType: string;
  projectDir: string;
  git: { deps: Array<{ name: string }>; minimal: string };
  remote: { deps: Array<{ name: string }>; minimal: string };
}

interface CooldownReport {
  manager: string;
  key: string;
  raw: string | number | null;
  ok: boolean;
  statuses: Array<{ id: string; message: string }>;
}

interface PublishFailure {
  verdict: string;
  message: string;
}

interface DowngradeEntry {
  name: string;
  version: string;
  from: string;
  to: string;
  priorVersion: string;
  priorPublishedAt: string;
}

interface DowngradeResult {
  checked: number;
  downgrades: DowngradeEntry[];
  unreachable: unknown[];
}

interface HookFinding {
  file: string;
  line?: number;
  command?: string;
  note?: string;
  surface?: string;
  fromDep?: string;
}

const errorMessage = (err: unknown): string => (err instanceof Error ? err.message : String(err));
const input = (name: string, dflt: string): string => process.env[`INPUT_${name}`] || dflt;

// POST the report as a PR comment via the GitHub REST API (the same
// issues.createComment call octokit makes, sans the dependency).
async function commentOnPr(body: string): Promise<void> {
  const event = JSON.parse(fs.readFileSync(process.env.GITHUB_EVENT_PATH!, 'utf8')) as { pull_request?: { number?: number } };
  const pr = event.pull_request && event.pull_request.number;
  if (!pr) return console.log('not a pull_request event; skipping comment');
  if (body.length > 60000) {
    body = `${body.slice(0, 60000)}\n\n…_report truncated (GitHub comment size limit); full version in the job summary._`;
  }
  const api = process.env.GITHUB_API_URL || 'https://api.github.com';
  const res = await fetch(`${api}/repos/${process.env.GITHUB_REPOSITORY}/issues/${pr}/comments`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${process.env.GITHUB_TOKEN}`,
      accept: 'application/vnd.github+json',
      'content-type': 'application/json',
    },
    body: JSON.stringify({ body }),
  });
  if (!res.ok) console.log(`::warning::PR comment failed: HTTP ${res.status} ${await res.text()}`);
  else console.log(`posted audit comment on PR #${pr}`);
}

async function main(): Promise<void> {
  const target = input('PATH', '.');
  const diffBase = input('DIFF_BASE', '') || null;
  const results = await runAudit(target, {
    log: console.log,
    diffBase,
    trust: input('TRUST', 'true') === 'true',
    deep: input('DEEP', 'false') === 'true',
  });
  const note = diffBase
    ? `_Diff mode: only packages added or upgraded relative to \`${diffBase}\` were audited._`
    : undefined;
  const report = buildReport(results, { note });
  console.log(report);
  if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${report}\n`);
  const sarifFile = input('SARIF_FILE', '');
  if (sarifFile) {
    const { path: lp } = resolveLockfile(target);
    let rel = path.relative(process.cwd(), lp).replace(/\\/g, '/');
    if (rel.startsWith('..')) rel = path.basename(lp);
    fs.writeFileSync(sarifFile,
      JSON.stringify(buildSarif(results, { lockPath: rel, lockText: fs.readFileSync(lp, 'utf8') }), null, 2));
    console.log(`SARIF written to ${sarifFile}`);
  }
  if (input('COMMENT_ON_PR', 'true') === 'true' && process.env.GITHUB_EVENT_PATH && process.env.GITHUB_TOKEN) {
    await commentOnPr(report);
  }
  const bad = results.filter((r) => r.malicious || packageRisk(r) === 'HIGH').length;
  if (input('FAIL_ON_HIGH', 'true') === 'true' && bad > 0) {
    console.log(`::error::${bad} package(s) with HIGH risk or known-malicious install scripts`);
    process.exitCode = 1;
  }
  // manifest-check: fail when the committed behavior receipt is stale
  if (input('MANIFEST_CHECK', 'false') === 'true') {
    const { path: lp } = resolveLockfile(target);
    const file = path.join(path.dirname(lp), input('MANIFEST_FILE', 'script-lens.json'));
    const { manifest } = buildManifest(results, { deep: input('DEEP', 'false') === 'true' });
    const json = serializeManifest(manifest);
    if (!fs.existsSync(file)) {
      console.log(`::error::no audit manifest at ${file}. Run: npx npm-script-lens manifest --write`);
      process.exitCode = 1;
    } else if (fs.readFileSync(file, 'utf8') !== json) {
      let parsed: Partial<Manifest>; try { parsed = JSON.parse(fs.readFileSync(file, 'utf8')) as Partial<Manifest>; } catch { parsed = {}; }
      const drift = diffManifests(parsed, manifest);
      console.log('::error::audit manifest is out of date, install-time behavior changed');
      for (const line of drift) console.log(`::warning::${line}`);
      if (process.env.GITHUB_STEP_SUMMARY) {
        fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY,
          `\n## ⚠️ Audit manifest out of date\n\n${drift.map((l) => `- \`${l}\``).join('\n')}\n\nRun \`npx npm-script-lens manifest --write\` and commit \`${input('MANIFEST_FILE', 'script-lens.json')}\`.\n`);
      }
      process.exitCode = 1;
    } else {
      console.log('audit manifest up to date');
    }
  }
}

// `node action.js v12-gaps`, the separate Action step that runs when the
// runner's npm is v12+: report the approve-scripts gap findings to the job
// summary, annotate with ::warning (severity is warn, never fails the job),
// and fold them into the SARIF file the audit step already wrote.
async function v12GapsMain(): Promise<void> {
  const target = input('PATH', '.');
  const { findings, npmMajor, npmVersion } = await checkV12Gaps(target, { log: console.log });
  const report = buildGapsReport(findings, { npmMajor, npmVersion });
  console.log(report);
  if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, `\n${report}\n`);
  for (const f of findings) {
    const at = f.file ? ` (${f.file}:${f.line})` : '';
    console.log(`::warning::${f.id}: ${f.package}${at}: ${f.fix}`);
  }
  mergeIntoSarif(input('SARIF_FILE', ''), findings, { anchor: lockfileAnchor(target), label: 'v12 gap' });
}

// Merge findings into the SARIF file the audit step already wrote, adding any
// rule the file has not seen. Every opt-in gate here reports the same way, so
// this is one function rather than one copy per gate. `anchor` picks what a
// finding with no file of its own points at: the lockfile for gates that judge
// dependencies, package.json for gates that judge repo files.
function mergeIntoSarif(
  sarifFile: string,
  findings: GapFinding[],
  { anchor = null, label }: { anchor?: LockfileAnchor | null; label: string },
): void {
  if (!sarifFile || findings.length === 0 || !fs.existsSync(sarifFile)) return;
  const sarif = JSON.parse(fs.readFileSync(sarifFile, 'utf8')) as SarifDoc;
  const run = sarif.runs && sarif.runs[0];
  if (!run) return;
  const fresh = buildSarif([], {
    lockPath: anchor ? anchor.path : 'package.json',
    lockText: anchor ? anchor.text : '',
    findings,
  });
  const have = new Set((run.tool.driver.rules || []).map((r) => r.id));
  run.tool.driver.rules = run.tool.driver.rules || [];
  for (const rule of fresh.runs[0].tool.driver.rules) {
    if (!have.has(rule.id)) run.tool.driver.rules.push(rule);
  }
  run.results = run.results || [];
  run.results.push(...fresh.runs[0].results);
  fs.writeFileSync(sarifFile, JSON.stringify(sarif, null, 2));
  console.log(`merged ${findings.length} ${label} finding(s) into ${sarifFile}`);
}

// `node action.js ci-check`, the fail-fast gate step (opt-in via the
// `ci-check` input). Fails the job when npm v12 would silently disable every
// dependency's install scripts: a workflow runs npm install, package.json has
// no allowScripts block, and the runner's npm is v12+. No scan.
async function ciCheckMain(): Promise<void> {
  const target = input('PATH', '.');
  const resolved = path.resolve(target);
  const projectDir = fs.existsSync(resolved) && fs.statSync(resolved).isDirectory() ? resolved : path.dirname(resolved);
  const { willBreak, reason } = await ciCheckResult(projectDir);
  if (willBreak) {
    const msg = 'CI will break on npm v12: dependency install scripts are disabled by default and '
      + 'package.json has no allowScripts block. Run `npx npm-script-lens allow --write` to generate one.';
    console.log(`::error::${msg}`);
    if (process.env.GITHUB_STEP_SUMMARY) {
      fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, `\n## ❌ npm v12 allowScripts check\n\n${msg}\n`);
    }
    process.exitCode = 1;
    return;
  }
  console.log(`npm v12 allowScripts check passed: ${reason}.`);
  if (process.env.GITHUB_STEP_SUMMARY) {
    fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, `\n## ✅ npm v12 allowScripts check\n\nPassed: ${reason}.\n`);
  }
}

// `node action.js sources-check`, opt-in gate (the `sources-check` input):
// fails the job when the committed .npmrc allow-git/allow-remote is
// insufficient, over-permissive, or invalid for the git/remote dependencies
// actually in the lockfile: npm v12 refuses to resolve uncovered ones.
async function sourcesCheckMain(): Promise<void> {
  const target = input('PATH', '.');
  const { analyzeSources, checkSourceConfig, readSourceConfig } = require('./sources') as {
    analyzeSources: (t: string, opts: { probeNpm: boolean }) => Promise<SourceAnalysis>;
    checkSourceConfig: (a: SourceAnalysis, cfg: unknown) => { ok: boolean; failures: SourceFailure[] };
    readSourceConfig: (dir: string) => unknown;
  };
  const { SOURCES } = require('./npm-contract') as { SOURCES: { git: { key: string }; remote: { key: string } } };
  let analysis: SourceAnalysis;
  try {
    analysis = await analyzeSources(target, { probeNpm: false });
  } catch (err) {
    console.log(`npm v12 git/remote dependency check skipped: ${errorMessage(err)}`);
    return;
  }
  const counts = `${analysis.git.deps.length} git dep(s) (minimal ${SOURCES.git.key}=${analysis.git.minimal}) · ${analysis.remote.deps.length} remote dep(s) (minimal ${SOURCES.remote.key}=${analysis.remote.minimal})`;
  if (analysis.lockType !== 'npm') {
    console.log(`npm v12 git/remote dependency check: ${counts}, .npmrc check skipped (npm-only; this is a ${analysis.lockType} lockfile)`);
    return;
  }
  const { ok, failures } = checkSourceConfig(analysis, readSourceConfig(analysis.projectDir));
  if (ok) {
    console.log(`npm v12 git/remote dependency check passed: ${counts}`);
    if (process.env.GITHUB_STEP_SUMMARY) {
      fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, `\n## ✅ npm v12 git/remote dependency check\n\n${counts}, .npmrc matches.\n`);
    }
    return;
  }
  for (const f of failures) console.log(`::error::${f.message}`);
  if (process.env.GITHUB_STEP_SUMMARY) {
    fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY,
      `\n## ❌ npm v12 git/remote dependency check\n\n${counts}\n\n${failures.map((f) => `- **${f.kind}**: ${f.message}`).join('\n')}\n\nRun \`npx npm-script-lens sources --write\` and commit the updated \`.npmrc\`.\n`);
  }
  process.exitCode = 1;
}

// `node action.js cooldown-check`, opt-in gate (the `cooldown-check` input):
// fails the job when the cooldown the package manager applies on every local
// install does not match the one --cooldown enforces here. All four managers
// count in a different unit, so a committed value that looks right can gate
// nothing at all (yarnpkg/berry#6991).
async function cooldownCheckMain(): Promise<void> {
  const target = input('PATH', '.');
  const { readCooldownConfig, renderCooldownConfig, cooldownFindings, isFailing } = require('./cooldown') as {
    readCooldownConfig: (lockPath: string, type: string) => CooldownReport;
    renderCooldownConfig: (report: CooldownReport) => string;
    cooldownFindings: (reports: CooldownReport[], opts: { check: boolean }) => GapFinding[];
    isFailing: (id: string) => boolean;
  };
  const { findProjects } = require('./lockfiles') as {
    findProjects: (t: string) => { lockfiles: LockfileRef[] };
  };
  let found: { lockfiles: LockfileRef[] };
  try {
    found = findProjects(target);
  } catch (err) {
    console.log(`cooldown config check skipped: ${errorMessage(err)}`);
    return;
  }
  const labels = projectLabels(target, found.lockfiles);
  const reports = found.lockfiles.map(({ path: lockPath, type }, i) => ({
    rel: labels[i],
    report: readCooldownConfig(lockPath, type),
  }));
  const failed = reports.filter((r) => !r.report.ok);
  const counts = reports.map((r) => `${r.rel}: ${r.report.manager} ${r.report.key}=${r.report.raw === null ? 'unset' : r.report.raw}`).join(' · ');
  if (failed.length === 0) {
    console.log(`cooldown config check passed: ${counts}`);
    if (process.env.GITHUB_STEP_SUMMARY) {
      fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, `\n## ✅ cooldown config check\n\n${counts}\n`);
    }
    return;
  }
  for (const { rel, report } of failed) {
    // an ::error:: per status the check actually fails on; the rest are in
    // the step summary, where they read as context rather than as breakage
    for (const st of report.statuses.filter((x) => isFailing(x.id))) {
      console.log(`::error::${st.id} (${rel}): ${st.message}`);
    }
  }
  if (process.env.GITHUB_STEP_SUMMARY) {
    const bodies = failed.map(({ rel, report }) => `### \`${rel}\`\n\n\`\`\`\n${renderCooldownConfig(report)}\n\`\`\``).join('\n\n');
    fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY,
      `\n## ❌ cooldown config check\n\n${bodies}\n\nRun \`npx npm-script-lens cooldown --write\` and commit the updated config.\n`);
  }
  mergeIntoSarif(input('SARIF_FILE', ''), cooldownFindings(failed.map((f) => f.report), { check: true }),
    { anchor: lockfileAnchor(target), label: 'cooldown-config' });
  process.exitCode = 1;
}

// `node action.js publish-check`, opt-in gate (the `publish-check` input):
// fails the job when a CI publish path still authenticates with a long-lived
// npm token (which loses direct publish around January 2027), is BROKEN by
// setup-node, or is reachable from a DANGEROUS trigger crates.io banned.
// Each failure gets an ::error and a SARIF result merged into the file the
// audit step wrote; UNKNOWN paths and no-publish repos pass.
async function publishCheckMain(): Promise<void> {
  const target = input('PATH', '.');
  const { analyzePublish, checkPublish, publishFindings } = require('./publish') as {
    analyzePublish: (t: string) => Promise<unknown>;
    checkPublish: (a: unknown) => { ok: boolean; reason: string; failures: PublishFailure[] };
    publishFindings: (a: unknown) => GapFinding[];
  };
  const { PUBLISH } = require('./npm-contract') as {
    PUBLISH: { cliff: { date: string; changelog: string }; oidc: { setupNodeFixedIn: string; issues: string[] }; gates: { cratesio: { source: string } } };
  };
  let analysis: unknown;
  try {
    analysis = await analyzePublish(target);
  } catch (err) {
    console.log(`npm token-cliff publish check skipped: ${errorMessage(err)}`);
    return;
  }
  const { ok, reason, failures } = checkPublish(analysis);
  if (ok) {
    console.log(`npm token-cliff publish check passed: ${reason}.`);
    if (process.env.GITHUB_STEP_SUMMARY) {
      fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, `\n## ✅ npm token-cliff publish check\n\nPassed: ${reason}.\n`);
    }
    return;
  }
  for (const f of failures) console.log(`::error::${f.message}`);
  if (process.env.GITHUB_STEP_SUMMARY) {
    const broken = failures.filter((f) => f.verdict === 'BROKEN').length;
    const dangerous = failures.filter((f) => f.verdict === 'DANGEROUS').length;
    const intro = `Direct token publishing ends around **${PUBLISH.cliff.date}** (${PUBLISH.cliff.changelog}).`
      + (broken > 0 ? `\n\n${broken} path(s) are **BROKEN**: trusted publishing is granted but setup-node older than v${PUBLISH.oidc.setupNodeFixedIn} with \`registry-url\` writes a dummy \`_authToken\` that blocks the OIDC exchange (${PUBLISH.oidc.issues[0]}).` : '')
      + (dangerous > 0 ? `\n\n${dangerous} path(s) are **DANGEROUS**: reachable from a trigger crates.io removed from Trusted Publishing (${PUBLISH.gates.cratesio.source}).` : '');
    fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY,
      `\n## ❌ npm token-cliff publish check\n\n${intro}\n\n${failures.map((f) => `- **${f.verdict}**: ${f.message}`).join('\n')}\n\nRun \`npx npm-script-lens publish\` for the migration patch and the pre-filled npmjs.com trusted-publisher checklist.\n`);
  }
  mergeIntoSarif(input('SARIF_FILE', ''), publishFindings(analysis), { label: 'publish-token-cliff' });
  process.exitCode = 1;
}

// `node action.js hooks-check`, opt-in gate (the `hooks-check` input): fails
// the job when the working tree carries a HIGH open-time execution entry, a
// .vscode/tasks.json task with runOn: folderOpen or an auto-firing
// .claude/settings.json command hook (SessionStart/Setup/InstructionsLoaded).
// Code that runs when the folder is OPENED, before any install step the other
// gates cover. ::error per finding and a hook-auto-run SARIF result merged
// into the file the audit step wrote. No network.
async function hooksCheckMain(): Promise<void> {
  const target = input('PATH', '.');
  const { scanProject, checkHooks, renderHooks, surfaceCaveats, hooksFindings } = require('./hooks') as {
    scanProject: (t: string) => { findings: HookFinding[]; partials: unknown[] };
    checkHooks: (findings: HookFinding[], level: string) => { ok: boolean; over: HookFinding[] };
    renderHooks: (findings: HookFinding[], partials: unknown[]) => string;
    surfaceCaveats: (findings: HookFinding[]) => string[];
    hooksFindings: (findings: HookFinding[]) => GapFinding[];
  };
  let scan: { findings: HookFinding[]; partials: unknown[] };
  try {
    scan = scanProject(target);
  } catch (err) {
    console.log(`open-time execution check skipped: ${errorMessage(err)}`);
    return;
  }
  const { ok, over } = checkHooks(scan.findings, 'high');
  if (ok) {
    const detail = scan.findings.length === 0 && scan.partials.length === 0
      ? 'no folderOpen tasks or Claude Code hooks in the working tree'
      : `${scan.findings.length} entr${scan.findings.length === 1 ? 'y' : 'ies'} found, none HIGH${scan.partials.length ? ` (${scan.partials.length} file(s) partial)` : ''}`;
    console.log(`open-time execution check passed: ${detail}.`);
    if (process.env.GITHUB_STEP_SUMMARY) {
      fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, `\n## ✅ open-time execution check\n\nPassed: ${detail}.\n`);
    }
    return;
  }
  for (const f of over) console.log(`::error::open-time execution: ${f.file}:${f.line || 1}: ${f.command || f.note || f.surface}${f.fromDep ? ` (shipped in ${f.fromDep})` : ''}`);
  if (process.env.GITHUB_STEP_SUMMARY) {
    fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY,
      `\n## ❌ open-time execution check\n\n\`\`\`\n${renderHooks(scan.findings, scan.partials)}\n\`\`\`\n\n${surfaceCaveats(scan.findings).map((c) => `> ${c}`).join('\n')}\n\nInspect with \`npx npm-script-lens hooks\` (add \`--deps\` to also scan dependency tarballs).\n`);
  }
  mergeIntoSarif(input('SARIF_FILE', ''), hooksFindings(scan.findings), { label: 'hook-auto-run' });
  process.exitCode = 1;
}

// `node action.js trust-policy-check`, opt-in gate (the `trust-policy-check`
// input): fails the job when a locked version resolves BELOW the highest
// trust tier its package previously reached (trusted publisher > provenance >
// none, npm/cli#9242), the fingerprint of a publish from a stolen token.
// pnpm >= 10.21 refuses these under trust-policy=no-downgrade; this is the
// same gate for npm/yarn/bun lockfiles. Registry unreachable never fails.
async function trustPolicyCheckMain(): Promise<void> {
  const target = input('PATH', '.');
  const { checkDowngrades, renderTrustReport, trustSarifFindings } = require('./downgrade') as {
    checkDowngrades: (deps: unknown[], opts: { exclude: string[]; ignoreAfter: number; skipNames: Set<string>; log: (m: string) => void }) => Promise<DowngradeResult>;
    renderTrustReport: (result: DowngradeResult) => string;
    trustSarifFindings: (downgrades: DowngradeEntry[]) => GapFinding[];
  };
  const { loadDeps } = require('./lockfiles') as { loadDeps: (t: string) => { deps: unknown[]; lockPath: string } };
  const { loadPolicy, trustPolicyConfig } = require('./policy') as {
    loadPolicy: (dir: string) => { policy: unknown };
    trustPolicyConfig: (policy: unknown) => { exclude: string[]; ignoreAfter: number };
  };
  let deps: unknown[], projectDir: string;
  try {
    const loaded = loadDeps(target);
    deps = loaded.deps;
    projectDir = path.dirname(loaded.lockPath);
  } catch (err) {
    console.log(`trust downgrade check skipped: ${errorMessage(err)}`);
    return;
  }
  const tp = trustPolicyConfig(loadPolicy(projectDir).policy);
  const { analyzeSources } = require('./sources') as {
    analyzeSources: (t: string, opts: { probeNpm: boolean }) => Promise<SourceAnalysis>;
  };
  let skipNames = new Set<string>();
  try {
    const analysis = await analyzeSources(target, { probeNpm: false });
    skipNames = new Set([...analysis.git.deps, ...analysis.remote.deps].map((d) => d.name));
  } catch { /* no non-registry deps to skip */ }
  const result = await checkDowngrades(deps, {
    exclude: tp.exclude, ignoreAfter: tp.ignoreAfter, skipNames, log: console.log,
  });
  console.log(renderTrustReport(result));
  if (result.unreachable.length > 0) {
    console.log(`::warning::registry unreachable for ${result.unreachable.length} package(s) during the trust downgrade check; not treated as a downgrade`);
  }
  if (result.downgrades.length === 0) {
    if (process.env.GITHUB_STEP_SUMMARY) {
      fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY,
        `\n## ✅ trust downgrade check (npm/cli#9242)\n\nPassed: ${result.checked} registry package(s) match or exceed the highest trust their package previously reached.\n`);
    }
    return;
  }
  for (const d of result.downgrades) {
    console.log(`::error::trust downgrade: ${d.name}@${d.version} ${d.from} -> ${d.to} (highest prior: ${d.from} at ${d.name}@${d.priorVersion}, published ${d.priorPublishedAt.slice(0, 10)})`);
  }
  if (process.env.GITHUB_STEP_SUMMARY) {
    fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY,
      `\n## ❌ trust downgrade check (npm/cli#9242)\n\n\`\`\`\n${renderTrustReport(result)}\n\`\`\`\n\nIf a drop is intentional, exclude it with \`trustPolicyExclude: ["pkg@version"]\` in \`script-lens.policy.json\`.\n`);
  }
  mergeIntoSarif(input('SARIF_FILE', ''), trustSarifFindings(result.downgrades), { anchor: lockfileAnchor(target), label: 'trust-downgrade' });
  process.exitCode = 1;
}

const MODE: Record<string, (() => Promise<void>) | undefined> = { 'v12-gaps': v12GapsMain, 'ci-check': ciCheckMain, 'sources-check': sourcesCheckMain, 'cooldown-check': cooldownCheckMain, 'publish-check': publishCheckMain, 'hooks-check': hooksCheckMain, 'trust-policy-check': trustPolicyCheckMain };
(MODE[process.argv[2]] || main)().catch((err: unknown) => {
  console.log(`::error::${errorMessage(err)}`);
  process.exitCode = 2;
});
