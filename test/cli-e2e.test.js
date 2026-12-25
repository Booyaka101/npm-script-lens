'use strict';
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');

const ROOT = path.join(__dirname, '..');
const CLI = path.join(ROOT, 'dist', 'cli.js');

function run(args) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [CLI, ...args], { cwd: ROOT, timeout: 170000 });
    let stdout = '', stderr = '';
    child.stdout.on('data', (d) => { stdout += d; });
    child.stderr.on('data', (d) => { stderr += d; });
    child.on('exit', (status) => resolve({ status, stdout, stderr }));
  });
}

test('audit without --fail-on-high exits 0 even with HIGH deps', async () => {
  const out = await run(['audit', '--path', 'fixtures/demo']);
  assert.strictEqual(out.status, 0, out.stderr);
  assert.ok(out.stdout.includes('# npm-script-lens report'));
  assert.ok(out.stdout.includes('🔴 HIGH'));
});

test('audit --fail-on-high exits 1 on the demo fixture', async () => {
  const tmp = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'lens-cli-')), 'report.md');
  const out = await run(['audit', '--path', 'fixtures/demo', '--fail-on-high', '--out', tmp]);
  assert.strictEqual(out.status, 1, out.stderr);
  assert.ok(out.stderr.includes('FAIL: '), out.stderr);
  // Asserts on --out, never on fixtures/demo-report.md. That file is rendered
  // from the live registry, so a test that rewrote it dirtied the tree on every
  // run; the churn got reverted so routinely that the sample went stale instead.
  // Refresh it deliberately with `npm run demo:report`.
  const report = fs.readFileSync(tmp, 'utf8');
  assert.ok(report.startsWith('# npm-script-lens report'), report.slice(0, 80));
  assert.ok(report.includes('`sharp@0.33.5`'));
  assert.strictEqual(JSON.parse(report.match(/```json\n([\s\S]*?)\n```/)[1]).allowScripts['sharp@0.33.5'], false);
});

test('audit --json emits machine-readable output with per-package risk', async () => {
  const out = await run(['audit', '--path', 'fixtures/demo', '--json']);
  assert.strictEqual(out.status, 0, out.stderr);
  const j = JSON.parse(out.stdout);
  const byName = Object.fromEntries(j.results.map((r) => [r.name, r]));
  assert.strictEqual(byName['sharp'].risk, 'HIGH');
  assert.strictEqual(byName['chalk'].risk, 'SAFE');
  assert.strictEqual(byName['core-js'].risk, 'LOW');
  assert.strictEqual(j.allowScripts['sharp@0.33.5'], false);
  assert.strictEqual(j.allowScripts['core-js@3.38.1'], true);
});

test('diff reports changed install scripts across versions, exit 1', async () => {
  const out = await run(['diff', 'sharp@0.32.6', 'sharp@0.33.0']);
  assert.strictEqual(out.status, 1, out.stderr);
  assert.ok(out.stdout.includes('sharp@0.32.6 → sharp@0.33.0'), out.stdout);
  assert.ok(out.stdout.includes('MODIFIED: install'), out.stdout);
});

test('diff --json emits the four buckets and exit 0 when identical', async () => {
  const out = await run(['diff', 'sharp@0.33.0', 'sharp@0.33.0', '--json']);
  assert.strictEqual(out.status, 0, out.stderr);
  const j = JSON.parse(out.stdout);
  assert.deepStrictEqual(Object.keys(j).sort(), ['added', 'gyp', 'modified', 'provenance', 'removed', 'unchanged']);
  assert.deepStrictEqual(j.added, []);
  assert.deepStrictEqual(j.modified, []);
  assert.ok(j.unchanged.includes('install'));
  // same version on both sides: the binding.gyp bytes are identical, so the
  // gyp channel reports no change and nothing was gained
  assert.deepStrictEqual(j.gyp, { changed: false, gainedChannels: [] });
});

test('diff on a bad spec is a clean usage error, exit 2', async () => {
  const out = await run(['diff', 'sharp', 'sharp@0.33.0']);
  assert.strictEqual(out.status, 2, out.stderr);
  assert.ok(out.stderr.includes('expected <package>@<version>'), out.stderr);
});

// A directory of checkouts, the shape that used to be a hard "lockfile not
// found" even though every project under it was auditable.
function bulkTree() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lens-bulk-'));
  for (const rel of ['app1', 'app2/nested']) {
    fs.mkdirSync(path.join(root, rel), { recursive: true });
    fs.writeFileSync(path.join(root, rel, 'package-lock.json'),
      '{"lockfileVersion":3,"packages":{"":{"name":"p","version":"1.0.0"}}}');
  }
  return root;
}

test('a directory of projects audits every one of them', async () => {
  const out = await run(['audit', '--path', bulkTree(), '--no-trust']);
  assert.strictEqual(out.status, 0, out.stderr);
  assert.ok(out.stderr.includes('auditing 2 projects'), out.stderr);
  assert.ok(out.stdout.includes('Audited **2** projects'), out.stdout);
  assert.ok(out.stdout.includes('**Project `app1`**'), out.stdout);
  assert.ok(out.stdout.includes('**Project `app2/nested`**'), out.stdout);
});

test('multi-project --json keys results by project', async () => {
  const out = await run(['audit', '--path', bulkTree(), '--no-trust', '--json']);
  assert.strictEqual(out.status, 0, out.stderr);
  const j = JSON.parse(out.stdout);
  assert.deepStrictEqual(j.projects.map((p) => p.project), ['app1', 'app2/nested']);
});

test('single-project artifacts refuse to guess across projects', async () => {
  const out = await run(['audit', '--path', bulkTree(), '--no-trust', '--sarif', 'x.sarif']);
  assert.strictEqual(out.status, 2);
  assert.ok(out.stderr.includes('--sarif describes a single project'), out.stderr);
});

test('audit run from a subdirectory finds the project above it', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lens-up-'));
  fs.writeFileSync(path.join(root, 'package-lock.json'),
    '{"lockfileVersion":3,"packages":{"":{"name":"p","version":"1.0.0"}}}');
  const deep = path.join(root, 'src', 'components');
  fs.mkdirSync(deep, { recursive: true });
  const out = await run(['audit', '--path', deep, '--no-trust']);
  assert.strictEqual(out.status, 0, out.stderr);
  assert.ok(out.stderr.includes(path.join(root, 'package-lock.json')), out.stderr);
});

test('missing lockfile is a clean error, exit 2', async () => {
  const out = await run(['audit', '--path', 'does/not/exist']);
  assert.strictEqual(out.status, 2);
  assert.ok(out.stderr.includes('lockfile not found'), out.stderr);
});
