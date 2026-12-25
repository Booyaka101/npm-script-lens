'use strict';
const http = require('node:http');
const zlib = require('node:zlib');
const { test, before, after } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, execFileSync } = require('node:child_process');
const tar = require('tar-stream');

const ROOT = path.join(__dirname, '..');
const CLI = path.join(ROOT, 'dist', 'cli.js');
let server, tmp, projDir, basePath, requests = [], osvBatches = [];

function makeTgz(entries) {
  return new Promise((resolve, reject) => {
    const pack = tar.pack();
    for (const [name, content] of Object.entries(entries)) pack.entry({ name }, content);
    pack.finalize();
    const gz = zlib.createGzip();
    const chunks = [];
    pack.pipe(gz);
    gz.on('data', (c) => chunks.push(c));
    gz.on('end', () => resolve(Buffer.concat(chunks)));
    gz.on('error', reject);
  });
}

const writeLock = (file, packages) => fs.writeFileSync(file, JSON.stringify({
  lockfileVersion: 3,
  packages: { '': { name: 'proj', version: '1.0.0' }, ...packages },
}, null, 2));

function makeProj(name, pkgJson = { name: 'proj', version: '1.0.0' }) {
  const dir = path.join(tmp, name);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'package.json'), `${JSON.stringify(pkgJson, null, 2)}\n`);
  return dir;
}

const writeProj = (name, packages, pkgJson) => {
  const dir = makeProj(name, pkgJson);
  writeLock(path.join(dir, 'package-lock.json'), packages);
  return dir;
};

function writePnpmProj(name, packages = ['pkga@1.0.0'], workspace = 'allowBuilds:\n  pkga: true\n') {
  const dir = makeProj(name);
  fs.writeFileSync(path.join(dir, 'pnpm-lock.yaml'),
    `lockfileVersion: '9.0'\npackages:\n${packages.map((p) => `  ${JSON.stringify(p)}: {}`).join('\n')}\n`);
  fs.writeFileSync(path.join(dir, 'pnpm-workspace.yaml'), workspace);
  return dir;
}

function runCli(args, { input, env } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [CLI, ...args], { cwd: ROOT, timeout: 60000, env: { ...process.env, ...env } });
    let stdout = '', stderr = '';
    child.stdout.on('data', (d) => { stdout += d; });
    child.stderr.on('data', (d) => { stderr += d; });
    if (input !== undefined) child.stdin.write(input);
    child.stdin.end();
    child.on('error', reject);
    child.on('close', (status) => resolve({ status, stdout, stderr }));
  });
}

before(async () => {
  const netScript = { 'package/package.json': JSON.stringify({ scripts: { postinstall: 'node p.js' } }),
    'package/p.js': 'require("https").get("https://x.io");' };
  const tarballs = {
    '/pkga.tgz': await makeTgz(netScript),
    '/pkgc1.tgz': await makeTgz({
      'package/package.json': JSON.stringify({ scripts: { postinstall: 'node p.js' } }),
      'package/p.js': 'const v = process.env.FOO;',
    }),
    '/pkgc2.tgz': await makeTgz(netScript),
    '/toolpkg.tgz': await makeTgz({
      'package/package.json': JSON.stringify({ name: 'toolpkg', bin: { toolpkg: './cli.js' } }),
      'package/cli.js': 'require("fs").writeFileSync("marker", "1");',
    }),
    '/userpkg.tgz': await makeTgz({
      'package/package.json': JSON.stringify({ scripts: { postinstall: 'toolpkg install' } }),
    }),
    '/helper.tgz': await makeTgz({
      'package/package.json': JSON.stringify({ name: 'helper', main: 'index.js' }),
      'package/index.js': 'require("https").get("https://dl.example");',
    }),
    '/usehelper.tgz': await makeTgz({
      'package/package.json': JSON.stringify({ scripts: { postinstall: 'node u.js' } }),
      'package/u.js': 'require("helper");',
    }),
  };
  server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      requests.push(req.url);
      const port = server.address().port;
      if (tarballs[req.url]) return res.writeHead(200).end(tarballs[req.url]);
      if (req.url === '/v1/querybatch') {
        const queries = JSON.parse(body).queries;
        osvBatches.push(queries);
        return res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({
          results: queries.map((q) => (q.package.name === 'pkga' && ['1.0.0', '0.8.0'].includes(q.version)
            ? { vulns: [{ id: 'MAL-2026-0001' }, { id: 'GHSA-not-mal' }] } : {})),
        }));
      }
      if (req.url === '/rate-limited/v1/querybatch') return res.writeHead(429).end('{}');
      if (req.url === '/invalid-json/v1/querybatch') return res.writeHead(200).end('not json');
      if (req.url === '/downloads/point/last-week/pkga') {
        return res.writeHead(200, { 'content-type': 'application/json' }).end('{"downloads":42}');
      }
      const scriptedDoc = (v, tgz) => ({ version: v, scripts: { postinstall: 'node p.js' },
        dist: { tarball: `http://127.0.0.1:${port}${tgz}` } });
      const doc = {
        '/pkga/1.0.0': scriptedDoc('1.0.0', '/pkga.tgz'),
        '/pkga/0.9.0': scriptedDoc('0.9.0', '/pkga.tgz'),
        '/pkga/0.8.0': { version: '0.8.0', scripts: {} },
        '/pkgb/2.0.0': { version: '2.0.0', scripts: {}, dist: { tarball: `http://127.0.0.1:${port}/none.tgz` } },
        '/pkgc/1.0.0': scriptedDoc('1.0.0', '/pkgc1.tgz'),
        '/pkgc/2.0.0': scriptedDoc('2.0.0', '/pkgc2.tgz'),
        '/@scope%2fpkga/1.0.0': scriptedDoc('1.0.0', '/pkga.tgz'),
        '/toolpkg/1.0.0': { version: '1.0.0', scripts: {}, bin: { toolpkg: './cli.js' },
          dist: { tarball: `http://127.0.0.1:${port}/toolpkg.tgz` } },
        '/userpkg/1.0.0': { version: '1.0.0', scripts: { postinstall: 'toolpkg install' },
          dist: { tarball: `http://127.0.0.1:${port}/userpkg.tgz` } },
        '/helper/1.0.0': { version: '1.0.0', scripts: {}, main: 'index.js',
          dist: { tarball: `http://127.0.0.1:${port}/helper.tgz` } },
        '/usehelper/1.0.0': { version: '1.0.0', scripts: { postinstall: 'node u.js' },
          dist: { tarball: `http://127.0.0.1:${port}/usehelper.tgz` } },
        '/pkga': {
          time: { '1.0.0': '2026-07-01T00:00:00.000Z' },
          maintainers: [{ name: 'solo' }],
          versions: { '1.0.0': { dist: { attestations: { url: 'sigstore' } } } },
        },
      }[req.url];
      if (!doc) return res.writeHead(404).end('{}');
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(doc));
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  process.env.NPM_SCRIPT_LENS_REGISTRY = base;
  process.env.NPM_SCRIPT_LENS_OSV_API = base;
  process.env.NPM_SCRIPT_LENS_DL_API = base;
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lens-feat-'));
  process.env.NPM_SCRIPT_LENS_CACHE_DIR = path.join(tmp, 'cache');
  projDir = writeProj('proj', {
    'node_modules/pkga': { version: '1.0.0', dependencies: { pkgb: '^2.0.0' } },
    'node_modules/pkgb': { version: '2.0.0' },
  });
  basePath = path.join(tmp, 'base-lock.json');
  writeLock(basePath, { 'node_modules/pkgb': { version: '2.0.0' } });
});

after(() => server.close());

test('cache: second audit serves from disk with zero registry requests', async () => {
  const { runAudit } = require('../dist/cli');
  const first = await runAudit(projDir, { trust: false });
  assert.strictEqual(first.length, 2);
  assert.ok(requests.length > 0, 'first run hits the registry');
  const firstRows = first.map((r) => ({ name: r.name, rows: r.rows }));

  requests = [];
  const second = await runAudit(projDir, { trust: false });
  assert.strictEqual(requests.length, 0, `cached run must not fetch: ${requests}`);
  assert.ok(second.every((r) => r.cached), 'results marked as cached');
  assert.deepStrictEqual(second.map((r) => ({ name: r.name, rows: r.rows })), firstRows);

  requests = [];
  await runAudit(projDir, { cache: false, trust: false });
  assert.ok(requests.length > 0, 'cache:false goes back to the registry');
});

test('via chains come from lockfile dependency edges', async () => {
  const { runAudit } = require('../dist/cli');
  const results = await runAudit(projDir, { trust: false });
  const byName = Object.fromEntries(results.map((r) => [r.name, r]));
  assert.deepStrictEqual(byName.pkgb.via, ['pkga']);
  assert.strictEqual(byName.pkga.via, undefined, 'top-level package has no via chain');
});

test('diff mode audits only new packages and reports gained capabilities on upgrades', async () => {
  const { runAudit } = require('../dist/cli');
  const upgProj = writeProj('upgproj', { 'node_modules/pkgc': { version: '2.0.0' } });
  const upgBase = path.join(tmp, 'upg-base-lock.json');
  writeLock(upgBase, { 'node_modules/pkgc': { version: '1.0.0' }, 'node_modules/pkgb': { version: '2.0.0' } });
  const results = await runAudit(upgProj, { diffBase: upgBase, cache: false, trust: false });
  assert.deepStrictEqual(results.map((r) => r.name), ['pkgc']);
  assert.strictEqual(results[0].base.version, '1.0.0');
  assert.ok(results[0].base.gained.some((s) => s.startsWith('net: ')), JSON.stringify(results[0].base));
  // added (not upgraded) packages carry no base comparison
  const addResults = await runAudit(projDir, { diffBase: basePath, cache: false, trust: false });
  assert.deepStrictEqual(addResults.map((r) => r.name), ['pkga']);
  assert.strictEqual(addResults[0].base, undefined);
});

test('trust: OSV MAL advisory flags package, forces allowScripts false, renders badge', async () => {
  const { runAudit } = require('../dist/cli');
  const { buildReport, buildAllowScripts, buildSarif } = require('../dist/reporter');
  const results = await runAudit(projDir, { cache: false });
  const pkga = results.find((r) => r.name === 'pkga');
  assert.strictEqual(pkga.malicious, true);
  assert.deepStrictEqual(pkga.advisories, ['MAL-2026-0001'], 'GHSA ids are not malware flags');
  assert.deepStrictEqual(pkga.trust, {
    publishedAt: '2026-07-01T00:00:00.000Z',
    ageDays: pkga.trust.ageDays,
    weeklyDownloads: 42,
    maintainers: 1,
    // the mock registry has no attestation endpoint (404), so the identity
    // stays unresolved and provenance degrades to bare presence
    provenance: { present: true },
    provenanceOk: true,
    declaredRepository: null,
  });
  assert.ok(typeof pkga.trust.ageDays === 'number' && pkga.trust.ageDays >= 0);
  assert.strictEqual(buildAllowScripts(results).allowScripts['pkga@1.0.0'], false);
  const md = buildReport(results);
  assert.ok(md.includes('⛔ MALICIOUS'), md.split('\n')[2]);
  assert.ok(md.includes('KNOWN MALICIOUS'));
  assert.ok(md.includes('42 dl/wk'));
  assert.ok(md.includes('provenance ✓'));
  const sarif = buildSarif(results);
  const mal = sarif.runs[0].results.find((r) => r.ruleId === 'known-malicious-package');
  assert.strictEqual(mal.level, 'error');
});

test('offline mode analyzes node_modules without touching the registry', async () => {
  const { runAudit } = require('../dist/cli');
  const dir = writeProj('offproj', { 'node_modules/pkgx': { version: '1.0.0' } });
  const nm = path.join(dir, 'node_modules', 'pkgx');
  fs.mkdirSync(nm, { recursive: true });
  fs.writeFileSync(path.join(nm, 'package.json'),
    JSON.stringify({ name: 'pkgx', version: '1.0.0', scripts: { postinstall: 'node x.js' } }));
  fs.writeFileSync(path.join(nm, 'x.js'), 'require("child_process").execSync("id");');
  requests = [];
  const results = await runAudit(dir, { offline: true, cache: false });
  assert.strictEqual(requests.length, 0, 'offline audit must not fetch');
  assert.strictEqual(results[0].rows[0].risk, 'HIGH');
  // missing from node_modules -> clean per-package error, not a crash
  const dir2 = writeProj('offproj2', { 'node_modules/ghostpkg': { version: '3.0.0' } });
  const missing = await runAudit(dir2, { offline: true, cache: false });
  assert.ok(missing[0].error.includes('offline'), missing[0].error);
});

test('sync: preserves decisions across no-gain upgrades, drops stale, adds new', async () => {
  const dir = writeProj('syncproj', {
    'node_modules/pkga': { version: '1.0.0' },
    'node_modules/pkgc': { version: '2.0.0' },
  }, { name: 'proj', version: '1.0.0', allowScripts: { 'pkga@0.9.0': true, 'gone@1.0.0': false } });
  const out = await runCli(['sync', '--path', dir, '--no-trust', '--no-cache', '--write']);
  assert.strictEqual(out.status, 0, out.stderr);
  assert.ok(out.stdout.includes('decision **preserved**'), out.stdout);
  assert.ok(out.stdout.includes('`gone@1.0.0`'), 'stale entry reported');
  assert.ok(out.stdout.includes('new: `pkgc@2.0.0`'), out.stdout);
  const pkg = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8'));
  assert.deepStrictEqual(pkg.allowScripts, { 'pkga@1.0.0': true, 'pkgc@2.0.0': false });
  // now in sync: --check exits 0
  const check = await runCli(['sync', '--path', dir, '--no-trust', '--no-cache', '--check']);
  assert.strictEqual(check.status, 0, check.stdout + check.stderr);
});

test('sync --check exits 1 on drift', async () => {
  const dir = writeProj('syncdrift', { 'node_modules/pkga': { version: '1.0.0' } });
  const out = await runCli(['sync', '--path', dir, '--no-trust', '--no-cache', '--check']);
  assert.strictEqual(out.status, 1, out.stdout);
  assert.ok(out.stderr.includes('out of sync'), out.stderr);
});

test('pnpm sync: revokes an existing malicious approval, then checks clean', async (t) => {
  const dir = writePnpmProj('pnpm-revoke');
  const file = path.join(dir, 'pnpm-workspace.yaml');
  const before = fs.readFileSync(file);
  const args = ['sync', '--manager', 'pnpm', '--path', dir, '--no-cache'];
  const check = await runCli([...args, '--check']);
  t.diagnostic(`--check exit ${check.status}\n${check.stdout}${check.stderr}`);
  assert.deepStrictEqual(fs.readFileSync(file), before);
  assert.strictEqual(check.status, 1, check.stdout + check.stderr);
  assert.ok(check.stdout.includes('0 current, 0 new, 0 removed, 1 changed.'), check.stdout);
  assert.ok(check.stdout.includes('- changed: `pkga` true -> false (known malicious)'), check.stdout);
  const write = await runCli([...args, '--write']);
  assert.strictEqual(write.status, 0, write.stderr);
  assert.strictEqual(fs.readFileSync(file, 'utf8'), 'allowBuilds:\n  pkga: false\n');
  const clean = await runCli([...args, '--check']);
  assert.strictEqual(clean.status, 0, clean.stderr);
  assert.ok(clean.stdout.includes('1 current, 0 new, 0 removed, 0 changed.'), clean.stdout);
  const stored = fs.readFileSync(file);
  const repeat = await runCli([...args, '--write']);
  assert.strictEqual(repeat.status, 0, repeat.stderr);
  assert.deepStrictEqual(fs.readFileSync(file), stored);
  assert.ok(!repeat.stderr.includes('updated'), repeat.stderr);
});

test('pnpm sync: report-only and combined check/write retain their exit semantics', async () => {
  const dir = writePnpmProj('pnpm-flags');
  const file = path.join(dir, 'pnpm-workspace.yaml');
  const before = fs.readFileSync(file);
  const args = ['sync', '--path', dir, '--no-cache'];
  const report = await runCli(args);
  assert.strictEqual(report.status, 0, report.stderr);
  assert.ok(report.stdout.includes('1 changed.'), report.stdout);
  assert.deepStrictEqual(fs.readFileSync(file), before);
  const combined = await runCli([...args, '--check', '--write']);
  assert.strictEqual(combined.status, 1, combined.stdout + combined.stderr);
  assert.match(fs.readFileSync(file, 'utf8'), /pkga: false/);
  const clean = await runCli([...args, '--check']);
  assert.strictEqual(clean.status, 0, clean.stderr);
});

test('pnpm sync: preserves clean HIGH manual approvals and existing denials without reapplying policy', async () => {
  const dir = writePnpmProj('pnpm-decisions', ['userpkg@1.0.0', 'pkga@1.0.0', 'pkgc@1.0.0'],
    'allowBuilds:\n  userpkg: true\n  pkga: false\n  pkgc: false\n');
  const audit = await runCli(['audit', '--path', dir, '--no-cache', '--json']);
  assert.strictEqual(audit.status, 0, audit.stderr);
  const report = JSON.parse(audit.stdout);
  assert.strictEqual(report.results.find((r) => r.name === 'userpkg').risk, 'HIGH');
  assert.strictEqual(report.allowScripts['userpkg@1.0.0'], false);
  const file = path.join(dir, 'pnpm-workspace.yaml');
  const before = fs.readFileSync(file);
  for (const maxRisk of ['SAFE', 'HIGH']) {
    fs.writeFileSync(path.join(dir, 'script-lens.policy.json'), JSON.stringify({ autoApprove: { maxRisk } }));
    const control = await runCli(['allow', '--manager', 'npm', '--path', dir, '--no-cache']);
    assert.strictEqual(control.status, 0, control.stderr);
    const proposal = JSON.parse(control.stdout);
    assert.strictEqual(proposal._review.includes('userpkg@1.0.0'), maxRisk === 'SAFE');
    assert.strictEqual(proposal._review.includes('pkgc@1.0.0'), maxRisk === 'SAFE');
    const out = await runCli(['sync', '--path', dir, '--no-cache', '--check', '--write']);
    assert.strictEqual(out.status, 0, out.stdout + out.stderr);
    assert.ok(out.stdout.includes('3 current, 0 new, 0 removed, 0 changed.'), out.stdout);
    assert.deepStrictEqual(fs.readFileSync(file), before);
  }
});

test('pnpm sync: counts mixed additions, removals and changes once per name', async () => {
  const dir = writePnpmProj('pnpm-mixed', ['pkga@1.0.0', 'pkga@0.9.0', 'pkgc@1.0.0', 'userpkg@1.0.0'],
    'allowBuilds:\n  gone: true\n  pkga: true\n  userpkg: true\n');
  const out = await runCli(['sync', '--path', dir, '--no-cache', '--check', '--write']);
  assert.strictEqual(out.status, 1, out.stderr);
  assert.ok(out.stdout.includes('1 current, 1 new, 1 removed, 1 changed.'), out.stdout);
  assert.ok(out.stderr.includes('(3 change(s) needed)'), out.stderr);
  const { MANAGERS } = require('../dist/pm-contract');
  assert.deepStrictEqual(MANAGERS.pnpm.readExisting(dir), { pkga: false, pkgc: true, userpkg: true });
});

test('pnpm sync: any malicious version overrides a clean representative in either order', async () => {
  const { runAudit } = require('../dist/cli');
  for (const versions of [['0.9.0', '1.0.0'], ['1.0.0', '0.9.0']]) {
    const dir = writePnpmProj(`pnpm-versions-${versions[0]}`, versions.map((v) => `pkga@${v}`));
    // Cache hits remove fetch scheduling from the representative-order check.
    await runAudit(dir, { trust: false, concurrency: 1 });
    osvBatches = [];
    const out = await runCli(['sync', '--path', dir, '--check', '--write']);
    assert.deepStrictEqual(osvBatches.map((batch) => batch.map((q) => q.version)), [versions]);
    assert.strictEqual(out.status, 1, out.stderr);
    assert.ok(out.stdout.includes('0 current, 0 new, 0 removed, 1 changed.'), out.stdout);
    assert.match(fs.readFileSync(path.join(dir, 'pnpm-workspace.yaml'), 'utf8'), /pkga: false/);
  }
});

test('pnpm sync: new names and malicious versions without scripts are denied in either order', async () => {
  for (const malicious of ['1.0.0', '0.8.0']) {
    for (const versions of [['0.9.0', malicious], [malicious, '0.9.0']]) {
      const dir = writePnpmProj(`pnpm-new-${versions.join('-')}`, versions.map((v) => `pkga@${v}`), 'allowBuilds:\n');
      const out = await runCli(['sync', '--path', dir, '--no-cache', '--check', '--write']);
      assert.strictEqual(out.status, 1, out.stderr);
      assert.ok(out.stdout.includes('0 current, 1 new, 0 removed, 0 changed.'), out.stdout);
      assert.ok(out.stdout.includes('MALICIOUS'), out.stdout);
      assert.strictEqual(fs.readFileSync(path.join(dir, 'pnpm-workspace.yaml'), 'utf8'), 'allowBuilds:\n  pkga: false\n');
    }
  }
});

test('pnpm sync: no-trust and offline preserve approvals without querying OSV', async () => {
  const dir = writePnpmProj('pnpm-trust-skipped');
  const local = path.join(dir, 'node_modules', 'pkga');
  fs.mkdirSync(local, { recursive: true });
  fs.writeFileSync(path.join(local, 'package.json'), '{"name":"pkga","version":"1.0.0","scripts":{"postinstall":"node p.js"}}');
  fs.writeFileSync(path.join(local, 'p.js'), 'require("https").get("https://x.io");');
  const file = path.join(dir, 'pnpm-workspace.yaml');
  const before = fs.readFileSync(file);
  for (const flag of ['--no-trust', '--offline']) {
    requests = [];
    const out = await runCli(['sync', '--path', dir, '--no-cache', '--check', '--write', flag]);
    assert.strictEqual(out.status, 0, out.stdout + out.stderr);
    assert.ok(out.stdout.includes('1 current, 0 new, 0 removed, 0 changed.'), out.stdout);
    assert.deepStrictEqual(fs.readFileSync(file), before);
    assert.ok(!requests.includes('/v1/querybatch'), requests.join('\n'));
    if (flag === '--offline') assert.strictEqual(requests.length, 0);
  }
});

test('pnpm sync: OSV HTTP, rate-limit and malformed-response failures remain best-effort', async () => {
  for (const endpoint of ['unavailable', 'rate-limited', 'invalid-json']) {
    const dir = writePnpmProj(`pnpm-osv-${endpoint}`, ['pkga@1.0.0', 'pkgc@1.0.0']);
    const file = path.join(dir, 'pnpm-workspace.yaml');
    const env = { NPM_SCRIPT_LENS_OSV_API: `${process.env.NPM_SCRIPT_LENS_OSV_API}/${endpoint}` };
    requests = [];
    const out = await runCli(['sync', '--path', dir, '--no-cache', '--check', '--write'], { env });
    assert.strictEqual(out.status, 1, out.stdout + out.stderr);
    assert.ok(requests.includes(`/${endpoint}/v1/querybatch`), requests.join('\n'));
    assert.ok(out.stdout.includes('1 current, 1 new, 0 removed, 0 changed.'), out.stdout);
    assert.strictEqual(fs.readFileSync(file, 'utf8'), 'allowBuilds:\n  pkga: true\n  pkgc: true\n');
  }
});

test('pnpm sync: registry read failures preserve existing decisions and deny new names', async () => {
  const dir = writePnpmProj('pnpm-registry-failure', ['missing-known@1.0.0', 'missing-new@1.0.0'],
    'allowBuilds:\n  missing-known: true\n');
  const out = await runCli(['sync', '--path', dir, '--no-cache', '--check', '--write']);
  assert.strictEqual(out.status, 1, out.stdout + out.stderr);
  assert.ok(out.stdout.includes('1 current, 1 new, 0 removed, 0 changed.'), out.stdout);
  assert.ok(out.stdout.includes('`missing-new` ERROR'), out.stdout);
  assert.strictEqual(fs.readFileSync(path.join(dir, 'pnpm-workspace.yaml'), 'utf8'),
    'allowBuilds:\n  missing-known: true\n  missing-new: false\n');
});

test('pnpm sync: removal-only drift is checked, written and idempotent', async () => {
  const dir = writePnpmProj('pnpm-removal', ['pkgb@2.0.0']);
  const file = path.join(dir, 'pnpm-workspace.yaml');
  const before = fs.readFileSync(file);
  const args = ['sync', '--path', path.join(dir, 'pnpm-lock.yaml'), '--no-cache'];
  const check = await runCli([...args, '--check']);
  assert.strictEqual(check.status, 1, check.stderr);
  assert.ok(check.stdout.includes('0 current, 0 new, 1 removed, 0 changed.'), check.stdout);
  assert.deepStrictEqual(fs.readFileSync(file), before);
  const write = await runCli([...args, '--write']);
  assert.strictEqual(write.status, 0, write.stderr);
  assert.strictEqual(fs.readFileSync(file, 'utf8'), 'allowBuilds:\n');
  const clean = await runCli([...args, '--check', '--write']);
  assert.strictEqual(clean.status, 0, clean.stderr);
  assert.ok(clean.stdout.includes('0 current, 0 new, 0 removed, 0 changed.'), clean.stdout);
  assert.ok(!clean.stderr.includes('updated'), clean.stderr);
});

test('pnpm sync: double-quoted scoped names and CRLF preserve writer surroundings', async () => {
  const workspace = '# workspace\r\npackages:\r\n  - "apps/*"\r\nallowBuilds:\r\n  "@scope/pkga": true\r\n  pkga: true\r\n# keep\r\nminimumReleaseAge: 4320';
  const dir = writePnpmProj('pnpm-crlf', ['@scope/pkga@1.0.0', 'pkga@1.0.0'], workspace);
  const out = await runCli(['sync', '--path', dir, '--no-cache', '--write']);
  assert.strictEqual(out.status, 0, out.stderr);
  assert.strictEqual(fs.readFileSync(path.join(dir, 'pnpm-workspace.yaml'), 'utf8'),
    workspace.replace('pkga: true', 'pkga: false'));
});

test('pnpm sync: supports plain or quoted top-level block permissions and cleans shadowed allowBuilds', async () => {
  for (const [index, declaration] of ['permissions:\n  pkga:\n    build: true\n',
    "'permissions':\n  pkga:\n    build: true\n", '"permissions":\r\n  pkga:\r\n    build: true\r\n'].entries()) {
    const dir = writePnpmProj(`pnpm-permissions-ok-${index}`,
      ['pkga@1.0.0'], `allowBuilds:\n  pkga: true\n${declaration}`);
    const file = path.join(dir, 'pnpm-workspace.yaml');
    const before = fs.readFileSync(file);
    const check = await runCli(['sync', '--manager', 'pnpm', '--path', dir, '--no-cache', '--check']);
    assert.strictEqual(check.status, 1, check.stdout + check.stderr);
    assert.ok(check.stdout.includes('# permissions sync (pnpm)'), check.stdout);
    assert.match(check.stderr, /shadowed by permissions\.<pkg>\.build: pkga/);
    assert.deepStrictEqual(fs.readFileSync(file), before, '--check must not modify workspace');

    const write = await runCli(['sync', '--manager', 'pnpm', '--path', dir, '--no-cache', '--write']);
    assert.strictEqual(write.status, 0, write.stdout + write.stderr);
    const after = fs.readFileSync(file, 'utf8');
    assert.ok(!after.includes('allowBuilds:'), 'shadowed allowBuilds cleaned when empty');
    assert.match(after, /build: false/, 'malicious pkga revoked to false under permissions');

    const clean = await runCli(['sync', '--manager', 'pnpm', '--path', dir, '--no-cache', '--check']);
    assert.strictEqual(clean.status, 0, clean.stdout + clean.stderr);
  }
});

test('pnpm sync: refuses unparseable flow/anchor permissions before network or writes', async () => {
  for (const [index, declaration] of ['permissions: {pkga: {build: true}}\n',
    "'permissions': {pkga: {build: true}}\n",
    '"permissions" \t: {pkga: {build: true}}\r\n',
    'permissions: &p\n  pkga:\n    build: true\n',
    'permissions:\n\tpkga:\n\t\tbuild: true\n',
    'permissions:\n  pkga:\n    build: "yes"\n'].entries()) {
    const dir = writePnpmProj(`pnpm-permissions-bad-${index}`,
      ['pkga@1.0.0'], `allowBuilds:\n  pkga: true\n${declaration}`);
    const files = ['package.json', 'pnpm-lock.yaml', 'pnpm-workspace.yaml'];
    const before = files.map((f) => fs.readFileSync(path.join(dir, f)));
    for (const flags of [[], ['--check'], ['--write'], ['--check', '--write']]) {
      requests = [];
      const out = await runCli(['sync', '--manager', 'pnpm', '--path', dir, '--no-cache', ...flags]);
      assert.strictEqual(out.status, 2, out.stdout + out.stderr);
      assert.match(out.stderr, /error:/);
      assert.deepStrictEqual(files.map((f) => fs.readFileSync(path.join(dir, f))), before);
      assert.deepStrictEqual(requests, [], 'unsupported permissions must fail before network access');
    }
  }
});

test('pnpm sync: worked example retains drizzle-kit, keeps skills on removed-dep, drops pure-build, adds new SAFE dep', async () => {
  const dir = writePnpmProj('pnpm-worked-example', ['pkgc@1.0.0', 'toolpkg@1.0.0', 'usehelper@1.0.0'], [
    '# workspace config',
    'packages:',
    '  - "apps/*"',
    'permissions:',
    '  pkgc:',
    '    build: true # kept',
    '    skills: [guide]',
    '  removed-dep:',
    '    build: true',
    '    skills: false',
    '  pure-build:',
    '    build: true',
  ].join('\r\n') + '\r\n');
  // pkgc@1.0.0 is LOW (kept true); usehelper@1.0.0 is SAFE (added true); toolpkg@1.0.0 has no install script.
  const file = path.join(dir, 'pnpm-workspace.yaml');
  const check = await runCli(['sync', '--path', dir, '--no-cache', '--no-trust', '--check']);
  assert.strictEqual(check.status, 1, check.stdout + check.stderr);
  assert.ok(check.stdout.includes('# permissions sync (pnpm)'), check.stdout);
  assert.ok(check.stdout.includes('1 current, 1 new, 2 removed, 0 changed.'), check.stdout);
  assert.ok(check.stdout.includes('`removed-dep` (removed `build`; kept other permissions)'), check.stdout);
  assert.ok(check.stdout.includes('- `pure-build`'), check.stdout);
  assert.ok(check.stdout.includes('- new: `usehelper` SAFE → true'), check.stdout);

  const write = await runCli(['sync', '--path', dir, '--no-cache', '--no-trust', '--write']);
  assert.strictEqual(write.status, 0, write.stdout + write.stderr);
  assert.strictEqual(fs.readFileSync(file, 'utf8'), [
    '# workspace config',
    'packages:',
    '  - "apps/*"',
    'permissions:',
    '  pkgc:',
    '    build: true # kept',
    '    skills: [guide]',
    '  removed-dep:',
    '    skills: false',
    '  usehelper:',
    '    build: true',
  ].join('\r\n') + '\r\n');

  const clean = await runCli(['sync', '--path', dir, '--no-cache', '--no-trust', '--check']);
  assert.strictEqual(clean.status, 0, clean.stdout + clean.stderr);
  assert.ok(clean.stdout.includes('2 current, 0 new, 0 removed, 0 changed.'), clean.stdout);
});

test('pnpm sync: permissions.build overrides allowBuilds and skills-only entries count as undecided', async () => {
  const dir = writePnpmProj('pnpm-precedence-sync', ['pkga@1.0.0', 'pkgc@1.0.0'], [
    'allowBuilds:',
    '  pkga: true',
    'permissions:',
    '  pkga:',
    '    build: false',
    '  pkgc:',
    '    skills: [guide]',
  ].join('\n') + '\n');
  const check = await runCli(['sync', '--path', dir, '--no-cache', '--check']);
  assert.strictEqual(check.status, 1, check.stdout + check.stderr);
  assert.ok(check.stdout.includes('1 current, 1 new, 0 removed, 0 changed.'), check.stdout);
  assert.match(check.stderr, /shadowed by permissions\.<pkg>\.build: pkga/);

  const write = await runCli(['sync', '--path', dir, '--no-cache', '--write']);
  assert.strictEqual(write.status, 0, write.stdout + write.stderr);
  assert.strictEqual(fs.readFileSync(path.join(dir, 'pnpm-workspace.yaml'), 'utf8'), [
    'permissions:',
    '  pkga:',
    '    build: false',
    '  pkgc:',
    '    build: true',
    '    skills: [guide]',
  ].join('\n') + '\n');
});

test('pnpm sync --pnpm-permissions migrates allowBuilds into permissions cleanly', async () => {
  const dir = writePnpmProj('pnpm-migrate-optin', ['pkgc@1.0.0'], 'allowBuilds:\n  pkgc: true\n');
  const out = await runCli(['sync', '--path', dir, '--no-cache', '--no-trust', '--pnpm-permissions', '--write']);
  assert.strictEqual(out.status, 0, out.stdout + out.stderr);
  assert.ok(out.stdout.includes('# permissions sync (pnpm)'), out.stdout);
  assert.strictEqual(fs.readFileSync(path.join(dir, 'pnpm-workspace.yaml'), 'utf8'),
    'permissions:\n  pkgc:\n    build: true\n');
});

test('pnpm sync: workspace read errors exit 2 before auditing or changing project files', async () => {
  const dir = writePnpmProj('pnpm-workspace-read-error');
  const workspace = path.join(dir, 'pnpm-workspace.yaml');
  fs.renameSync(workspace, `${workspace}.saved`);
  fs.mkdirSync(workspace);
  const files = ['package.json', 'pnpm-lock.yaml', 'pnpm-workspace.yaml.saved'];
  const before = files.map((f) => fs.readFileSync(path.join(dir, f)));
  requests = [];
  const out = await runCli(['sync', '--path', dir, '--no-cache', '--check', '--write']);
  assert.strictEqual(out.status, 2, out.stdout + out.stderr);
  assert.match(out.stderr, /EISDIR/);
  assert.deepStrictEqual(requests, []);
  assert.deepStrictEqual(files.map((f) => fs.readFileSync(path.join(dir, f))), before);
  assert.ok(fs.statSync(workspace).isDirectory());
});

test('pnpm sync: permissions comments, nested keys and longer keys do not trigger the guard', async () => {
  const workspace = '# permissions: documentation\nmetadata:\n  permissions: {}\npermissionsExtra: {}\nallowBuilds:\n  pkga: true\n';
  const dir = writePnpmProj('pnpm-permissions-unrelated', ['pkga@1.0.0'], workspace);
  const out = await runCli(['sync', '--path', dir, '--no-cache', '--write']);
  assert.strictEqual(out.status, 0, out.stdout + out.stderr);
  assert.strictEqual(fs.readFileSync(path.join(dir, 'pnpm-workspace.yaml'), 'utf8'), workspace.replace('pkga: true', 'pkga: false'));
});

test('pnpm sync: keeps active selectors (||, glob, crate, git, tarball) and prunes stale selectors', async () => {
  const dir = makeProj('pnpm-selectors-sync');
  fs.writeFileSync(path.join(dir, 'pnpm-lock.yaml'), [
    "lockfileVersion: '9.0'",
    'packages:',
    "  'pkgc@1.0.0': {}",
    "  '@scope/pkga@1.0.0': {}",
    "  'cargo-nextest@crate:0.9.87':",
    '    resolution: {type: crate}',
    "  'bar@git+https://github.com/org/bar.git#abc123':",
    "    resolution: {type: git, repo: 'https://github.com/org/bar.git', commit: abc123}",
    "  'tgzpkg@https://example.com/tgzpkg-1.0.0.tgz':",
    "    resolution: {tarball: 'https://example.com/tgzpkg-1.0.0.tgz'}",
  ].join('\n') + '\n');
  const wsFile = path.join(dir, 'pnpm-workspace.yaml');
  const activeWs = [
    'permissions:',
    '  "@scope/*":',
    '    build: true',
    '  "bar@git+https://github.com/org/bar.git#abc123":',
    '    build: true',
    '  "crate:cargo-nextest":',
    '    build: true',
    '  "pkgc@1.0.0 || 2.0.0":',
    '    build: true',
    '  "tgzpkg@https://example.com/tgzpkg-1.0.0.tgz":',
    '    build: true',
  ].join('\n') + '\n';
  fs.writeFileSync(wsFile, activeWs);

  const clean = await runCli(['sync', '--path', dir, '--no-cache', '--no-trust', '--check']);
  assert.strictEqual(clean.status, 0, clean.stdout + clean.stderr);
  assert.ok(clean.stdout.includes('5 current, 0 new, 0 removed, 0 changed.'), clean.stdout);

  // Add stale selectors and verify --check flags drift and --write drops only the stale ones.
  fs.writeFileSync(wsFile, activeWs + [
    '  "@removed/*":',
    '    build: true',
    '  "bar@git+https://github.com/org/bar.git#deadbeef":',
    '    build: true',
    '  "crate:gone-crate":',
    '    build: true',
    '  "pkgc@9.0.0 || 9.1.0":',
    '    build: true',
  ].join('\n') + '\n');

  const drift = await runCli(['sync', '--path', dir, '--no-cache', '--no-trust', '--check']);
  assert.strictEqual(drift.status, 1, drift.stdout + drift.stderr);
  assert.ok(drift.stdout.includes('5 current, 0 new, 4 removed, 0 changed.'), drift.stdout);

  const write = await runCli(['sync', '--path', dir, '--no-cache', '--no-trust', '--write']);
  assert.strictEqual(write.status, 0, write.stdout + write.stderr);
  assert.strictEqual(fs.readFileSync(wsFile, 'utf8'), activeWs);

  const after = await runCli(['sync', '--path', dir, '--no-cache', '--no-trust', '--check']);
  assert.strictEqual(after.status, 0, after.stdout + after.stderr);
});

test('pnpm sync: revokes malicious exact version selector and pins denial under broad glob', async () => {
  // Exact version selector matching only malicious pkga@1.0.0 is flipped to false.
  const exactDir = writePnpmProj('pnpm-mal-exact-sel', ['pkga@1.0.0'],
    'permissions:\n  "pkga@1.0.0":\n    build: true\n');
  const exactWrite = await runCli(['sync', '--path', exactDir, '--no-cache', '--write']);
  assert.strictEqual(exactWrite.status, 0, exactWrite.stdout + exactWrite.stderr);
  assert.ok(exactWrite.stdout.includes('- changed: `pkga@1.0.0` true -> false (known malicious)'), exactWrite.stdout);
  assert.match(fs.readFileSync(path.join(exactDir, 'pnpm-workspace.yaml'), 'utf8'), /"pkga@1\.0\.0":\n {4}build: false/);

  // Broad glob covering both clean pkgc@1.0.0 and malicious pkga@1.0.0 keeps glob and adds pkga@1.0.0: false.
  const globDir = writePnpmProj('pnpm-mal-glob-sel', ['pkga@1.0.0', 'pkgc@1.0.0'],
    'permissions:\n  "pkg*":\n    build: true\n');
  const globWrite = await runCli(['sync', '--path', globDir, '--no-cache', '--write']);
  assert.strictEqual(globWrite.status, 0, globWrite.stdout + globWrite.stderr);
  const globAfter = fs.readFileSync(path.join(globDir, 'pnpm-workspace.yaml'), 'utf8');
  assert.match(globAfter, /"pkg\*":\n {4}build: true/);
  assert.match(globAfter, /"pkga@1\.0\.0":\n {4}build: false/);
  const globClean = await runCli(['sync', '--path', globDir, '--no-cache', '--check']);
  assert.strictEqual(globClean.status, 0, globClean.stdout + globClean.stderr);
});

test('approve: interactive decisions are written to package.json', async () => {
  const dir = writeProj('approveproj', { 'node_modules/pkga': { version: '1.0.0' } });
  const out = await runCli(['approve', '--path', dir, '--no-trust', '--no-cache'], { input: 'y\n' });
  assert.strictEqual(out.status, 0, out.stderr);
  assert.ok(out.stdout.includes("net: require('https')"), 'evidence shown before the prompt');
  const pkg = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8'));
  assert.deepStrictEqual(pkg.allowScripts, { 'pkga@1.0.0': true });
});

test('mcp: initialize, tools/list, audit_package over stdio', async () => {
  const lines = [
    JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05' } }),
    JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
    JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' }),
    JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'audit_package', arguments: { name: 'pkga', version: '1.0.0' } } }),
  ].join('\n') + '\n';
  const out = await runCli(['mcp'], { input: lines });
  const responses = out.stdout.trim().split('\n').map((l) => JSON.parse(l));
  assert.strictEqual(responses.length, 3, out.stdout);
  assert.strictEqual(responses[0].result.serverInfo.name, 'npm-script-lens');
  assert.ok(responses[1].result.tools.map((t) => t.name).includes('audit_package'));
  assert.ok(responses[1].result.tools.map((t) => t.name).includes('audit_lockfile'));
  assert.ok(responses[1].result.tools.map((t) => t.name).includes('classify_allowscripts'));
  const payload = JSON.parse(responses[2].result.content[0].text);
  assert.strictEqual(payload.risk, 'MEDIUM');
  assert.strictEqual(payload.malicious, true);
  assert.ok(payload.verdict.startsWith('DO NOT INSTALL'), payload.verdict);
});

test('audit --since <git-ref>: audits only packages changed vs the lockfile at a ref', async () => {
  const dir = path.join(tmp, 'sinceproj');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'package.json'), '{"name":"proj","version":"1.0.0"}\n');
  writeLock(path.join(dir, 'package-lock.json'), { 'node_modules/pkgb': { version: '2.0.0' } });
  const id = ['-c', 'user.email=t@t.io', '-c', 'user.name=t', '-c', 'commit.gpgsign=false'];
  const git = (args) => execFileSync('git', ['-C', dir, ...args], { stdio: 'ignore' });
  git(['init', '-q']);
  git([...id, 'add', '-A']);
  git([...id, 'commit', '-qm', 'base']);
  // working tree now adds pkga on top of the committed pkgb-only lockfile
  writeLock(path.join(dir, 'package-lock.json'), {
    'node_modules/pkga': { version: '1.0.0' },
    'node_modules/pkgb': { version: '2.0.0' },
  });
  const out = await runCli(['audit', '--since', 'HEAD', '--json', '--no-trust', '--path', dir]);
  assert.strictEqual(out.status, 0, out.stderr);
  const parsed = JSON.parse(out.stdout);
  assert.deepStrictEqual(parsed.results.map((r) => r.name), ['pkga'], 'only the added package is audited');
});

test('audit --since <git-ref>: lockfile in a subdirectory below the repo root', async () => {
  // git resolves `<ref>:./<file>` relative to the lockfile dir, so a lockfile
  // nested under the repo root works without host-side path math (the case
  // that broke on Windows CI when os.tmpdir and git toplevel disagreed on 8.3
  // short names).
  const root = path.join(tmp, 'sincemono');
  const app = path.join(root, 'packages', 'app');
  fs.mkdirSync(app, { recursive: true });
  fs.writeFileSync(path.join(app, 'package.json'), '{"name":"app","version":"1.0.0"}\n');
  writeLock(path.join(app, 'package-lock.json'), { 'node_modules/pkgb': { version: '2.0.0' } });
  const id = ['-c', 'user.email=t@t.io', '-c', 'user.name=t', '-c', 'commit.gpgsign=false'];
  const git = (args) => execFileSync('git', ['-C', root, ...args], { stdio: 'ignore' });
  git(['init', '-q']);
  git([...id, 'add', '-A']);
  git([...id, 'commit', '-qm', 'base']);
  writeLock(path.join(app, 'package-lock.json'), {
    'node_modules/pkga': { version: '1.0.0' },
    'node_modules/pkgb': { version: '2.0.0' },
  });
  const out = await runCli(['audit', '--since', 'HEAD', '--json', '--no-trust', '--path', app]);
  assert.strictEqual(out.status, 0, out.stderr);
  assert.deepStrictEqual(JSON.parse(out.stdout).results.map((r) => r.name), ['pkga']);
});

test('init --hook installs a git pre-commit hook when .git is present', async () => {
  const dir = path.join(tmp, 'hookproj');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'package.json'), '{"name":"p","version":"1.0.0"}\n');
  execFileSync('git', ['-C', dir, 'init', '-q'], { stdio: 'ignore' });
  const out = await runCli(['init', '--path', dir, '--hook']);
  assert.strictEqual(out.status, 0, out.stderr);
  const hook = path.join(dir, '.git', 'hooks', 'pre-commit');
  assert.ok(fs.existsSync(hook), 'pre-commit hook written');
  assert.ok(fs.readFileSync(hook, 'utf8').includes('sync --check'), 'hook runs sync --check');
  assert.ok(out.stdout.includes('git pre-commit hook'), out.stdout);
});

test('audit --html writes a self-contained shareable report', async () => {
  const htmlOut = path.join(tmp, 'report.html');
  const out = await runCli(['audit', '--path', projDir, '--no-trust', '--html', htmlOut]);
  assert.strictEqual(out.status, 0, out.stderr);
  const html = fs.readFileSync(htmlOut, 'utf8');
  assert.ok(html.startsWith('<!doctype html>'), 'valid doctype');
  assert.ok(html.includes('pkga'), 'lists audited packages');
  assert.ok(html.includes('Suggested allowScripts'), 'includes the allowlist block');
  assert.ok(html.trimEnd().endsWith('</html>'), 'well-formed close');
  assert.ok(!html.includes('<script'), 'no scripts, safe to open/share');
});

test('mcp: classify_allowscripts splits packages into allowScripts + _review', async () => {
  const dir = writeProj('mcpallow', {
    'node_modules/pkgc': { version: '1.0.0' }, // LOW (env read) → auto-approve
    'node_modules/pkga': { version: '1.0.0' }, // malicious per OSV → _review
  });
  const lines = [
    JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05' } }),
    JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'classify_allowscripts', arguments: { path: dir } } }),
  ].join('\n') + '\n';
  const out = await runCli(['mcp'], { input: lines });
  const responses = out.stdout.trim().split('\n').map((l) => JSON.parse(l));
  const payload = JSON.parse(responses[1].result.content[0].text);
  assert.strictEqual(payload.allowScripts['pkgc@1.0.0'], true, JSON.stringify(payload));
  assert.ok(!('pkga@1.0.0' in payload.allowScripts), 'malicious never auto-approved');
  assert.ok(payload._review.includes('pkga@1.0.0'), JSON.stringify(payload._review));
  assert.ok(payload.summary.includes('1 package(s) auto-approved'), payload.summary);
});

test('unresolved binaries are resolved against their lockfile owner and re-scored', async () => {
  const { runAudit } = require('../dist/cli');
  const dir = writeProj('binproj', {
    'node_modules/userpkg': { version: '1.0.0' },
    'node_modules/toolpkg': { version: '1.0.0' },
  });
  const results = await runAudit(dir, { trust: false, cache: false });
  const user = results.find((r) => r.name === 'userpkg');
  const row = user.rows[0];
  assert.strictEqual(row.risk, 'LOW', JSON.stringify(row));
  assert.ok(row.signals.includes('bin: toolpkg install → toolpkg@1.0.0'), JSON.stringify(row.signals));
  assert.ok(row.signals.some((s) => s.startsWith('fs: ')), 'judged by the bin script\'s real behavior');
  assert.ok(!row.signals.some((s) => s.includes('unresolved binary')));
  // a bin with no owning package in the lockfile stays conservatively HIGH
  const lone = writeProj('binlone', { 'node_modules/userpkg': { version: '1.0.0' } });
  const loneRows = await runAudit(lone, { trust: false, cache: false });
  assert.strictEqual(loneRows[0].rows[0].risk, 'HIGH');
  assert.ok(loneRows[0].rows[0].signals.some((s) => s.includes('unresolved binary')));
});

test('--deep follows bare requires into lockfile packages; refs never leak', async () => {
  const { runAudit } = require('../dist/cli');
  const dir = writeProj('deepproj', {
    'node_modules/usehelper': { version: '1.0.0' },
    'node_modules/helper': { version: '1.0.0' },
  });
  const shallow = await runAudit(dir, { trust: false, cache: false });
  const sRow = shallow.find((r) => r.name === 'usehelper').rows[0];
  assert.strictEqual(sRow.risk, 'SAFE');
  assert.ok(!sRow.signals.some((s) => s.startsWith('ref: ')), 'ref breadcrumbs are internal');
  const deep = await runAudit(dir, { trust: false, cache: false, deep: true });
  const dRow = deep.find((r) => r.name === 'usehelper').rows[0];
  assert.strictEqual(dRow.risk, 'MEDIUM', JSON.stringify(dRow));
  assert.ok(dRow.signals.includes("net: require('https') (via helper)"), JSON.stringify(dRow.signals));
});

test('manifest: stable behavior receipt, --check passes clean and fails with a diff on drift', async () => {
  const { buildManifest, serializeManifest, diffManifests } = require('../dist/reporter');
  const dir = writeProj('manproj', { 'node_modules/pkga': { version: '1.0.0' } });

  // write
  const write = await runCli(['manifest', '--path', dir, '--write', '--no-cache']);
  assert.strictEqual(write.status, 0, write.stderr);
  const file = path.join(dir, 'script-lens.json');
  const manifest = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.strictEqual(manifest.tool, 'npm-script-lens');
  assert.deepStrictEqual(manifest.packages['pkga@1.0.0'], { risk: 'MEDIUM', capabilities: ['net'] });
  assert.ok(!('deep' in manifest), 'deep flag omitted when off');
  // trust data must never leak into the receipt
  assert.ok(!JSON.stringify(manifest).includes('dl/wk') && !('malicious' in (manifest.packages['pkga@1.0.0'])));

  // check: clean
  const clean = await runCli(['manifest', '--path', dir, '--check', '--no-cache']);
  assert.strictEqual(clean.status, 0, clean.stderr);
  assert.ok(clean.stderr.includes('up to date'), clean.stderr);

  // check: drift, tamper the committed capabilities, expect exit 1 + a diff line
  const tampered = JSON.parse(fs.readFileSync(file, 'utf8'));
  tampered.packages['pkga@1.0.0'].capabilities = ['fs'];
  tampered.packages['pkga@1.0.0'].risk = 'LOW';
  fs.writeFileSync(file, serializeManifest(tampered));
  const drift = await runCli(['manifest', '--path', dir, '--check', '--no-cache']);
  assert.strictEqual(drift.status, 1, drift.stderr);
  assert.ok(drift.stderr.includes('out of date'), drift.stderr);
  assert.ok(/~ pkga@1\.0\.0\s+LOW \[fs\] → MEDIUM \[net\]/.test(drift.stderr), drift.stderr);

  // check: missing file
  fs.unlinkSync(file);
  const missing = await runCli(['manifest', '--path', dir, '--check', '--no-cache']);
  assert.strictEqual(missing.status, 1);
  assert.ok(missing.stderr.includes('manifest --write'), missing.stderr);

  // unit: added/removed lines and deterministic serialization
  const base = buildManifest([
    { name: 'a', version: '1.0.0', rows: [{ signals: ['exec: x'] }] },
    { name: 'b', version: '1.0.0', rows: [{ signals: ['fs: y', 'ref: internal'] }] },
  ]).manifest;
  assert.deepStrictEqual(Object.keys(base.packages), ['a@1.0.0', 'b@1.0.0']);
  assert.deepStrictEqual(base.packages['b@1.0.0'].capabilities, ['fs'], 'ref: breadcrumbs excluded');
  assert.strictEqual(serializeManifest(base), serializeManifest(base), 'stable');
  const next = buildManifest([{ name: 'a', version: '2.0.0', rows: [{ signals: ['exec: x', 'net: z'] }] }]).manifest;
  const lines = diffManifests(base, next);
  assert.ok(lines.some((l) => l.startsWith('+ a@2.0.0')));
  assert.ok(lines.some((l) => l.startsWith('- a@1.0.0')));
  assert.ok(lines.some((l) => l.startsWith('- b@1.0.0')));
});

test('buildSarif: levels, rules, lockfile line anchors, note in report', () => {
  const { buildSarif, buildReport } = require('../dist/reporter');
  const results = [
    { name: 'pkga', version: '1.0.0', rows: [{ script: 'postinstall', command: 'node p.js', risk: 'MEDIUM', signals: ['net: https.get'] }] },
    { name: 'bad', version: '3.0.0', rows: [{ script: 'install', command: 'x', risk: 'HIGH', signals: ['exec: node-gyp rebuild'] }] },
    { name: 'meh', version: '4.0.0', rows: [{ script: 'postinstall', command: 'y', risk: 'LOW', signals: ['fs: writeFileSync'] }] },
    { name: 'clean', version: '5.0.0', rows: [] },
    { name: 'ghost', version: '6.0.0', rows: [], error: 'HTTP 404' },
  ];
  const lockText = fs.readFileSync(path.join(projDir, 'package-lock.json'), 'utf8');
  const sarif = buildSarif(results, { lockPath: 'package-lock.json', lockText });
  assert.strictEqual(sarif.version, '2.1.0');
  const run = sarif.runs[0];
  assert.strictEqual(run.tool.driver.name, 'npm-script-lens');
  assert.ok(run.tool.driver.rules.length >= 5);
  const byName = Object.fromEntries(run.results.map((r) => [r.message.text.split('@')[0], r]));
  assert.strictEqual(byName.bad.level, 'error');
  assert.strictEqual(byName.bad.ruleId, 'high-risk-install-script');
  assert.strictEqual(byName.pkga.level, 'warning');
  assert.strictEqual(byName.meh.level, 'note');
  assert.strictEqual(byName.ghost.ruleId, 'audit-error');
  assert.ok(!byName.clean, 'SAFE packages emit no SARIF result');
  assert.ok(byName.pkga.locations[0].physicalLocation.region.startLine > 1, 'pkga anchored to its lockfile line');
  assert.strictEqual(byName.pkga.locations[0].physicalLocation.artifactLocation.uri, 'package-lock.json');
  JSON.parse(JSON.stringify(sarif));

  const md = buildReport(results, { note: '_Diff mode: subset audited._' });
  assert.ok(md.includes('_Diff mode: subset audited._'));
});

test('cli e2e: --diff --sarif --json --no-cache --no-trust work together', async () => {
  const sarifOut = path.join(tmp, 'audit.sarif');
  const out = await runCli(['audit', '--path', projDir, '--diff', basePath,
    '--sarif', sarifOut, '--json', '--no-cache', '--no-trust']);
  assert.strictEqual(out.status, 0, out.stderr);
  assert.ok(out.stderr.includes('added/upgraded'), out.stderr);
  const j = JSON.parse(out.stdout);
  assert.deepStrictEqual(j.results.map((r) => r.name), ['pkga']);
  assert.strictEqual(j.results[0].risk, 'MEDIUM');
  const sarif = JSON.parse(fs.readFileSync(sarifOut, 'utf8'));
  assert.strictEqual(sarif.runs[0].results.length, 1);
  assert.strictEqual(sarif.runs[0].results[0].level, 'warning');
});
