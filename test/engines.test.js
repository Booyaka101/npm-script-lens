'use strict';
// The floor this package advertises has to be the one it can actually run on.
// commander 15 was ESM-only with engines >=22.12 under a declared >=20, which
// no other check here could see.
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { enginesMinimum } = require('../dist/publish');

const ROOT = path.join(__dirname, '..');
const pkg = require('../package.json');
const lock = require('../package-lock.json');

const gte = (a, b) => {
  const [x, y] = [a.split('.').map(Number), b.split('.').map(Number)];
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] > y[i];
  return true;
};

// Installed manifest when it is on disk (only that carries "type"), lockfile
// metadata otherwise, so optional deps skipped on this platform still get
// their engines checked.
const manifests = Object.entries(lock.packages)
  .filter(([spec, meta]) => spec.startsWith('node_modules/') && !meta.dev)
  .map(([spec, meta]) => {
    const onDisk = path.join(ROOT, spec, 'package.json');
    const installed = fs.existsSync(onDisk) ? JSON.parse(fs.readFileSync(onDisk, 'utf8')) : null;
    return { name: spec.slice('node_modules/'.length), installed, meta };
  });

test('every runtime dependency runs on the Node floor we advertise', () => {
  const ours = enginesMinimum(pkg.engines.node);
  assert.ok(ours, 'package.json needs an engines.node with a readable lower bound');
  const raised = manifests
    .map(({ name, installed, meta }) => {
      const declared = (installed || meta).engines && (installed || meta).engines.node;
      return { name, floor: enginesMinimum(declared), declared };
    })
    .filter(({ floor }) => floor && !gte(ours, floor));
  assert.deepStrictEqual(raised.map((r) => `${r.name} (${r.declared})`), [],
    `these need a newer Node than engines.node "${pkg.engines.node}" promises. `
    + 'Pin them back or raise engines.node to match.');
});

function hasCjsEntry(manifest, pkgDir) {
  if (manifest.type !== 'module') return true;
  const exp = manifest.exports;
  if (!exp || typeof exp !== 'object') return false;
  const root = exp['.'] || exp;
  const req = root && typeof root === 'object' ? root.require : null;
  const target = typeof req === 'string' ? req : (req && typeof req === 'object' ? req.default : null);
  if (typeof target !== 'string') return false;
  if (target.endsWith('.cjs')) return true;
  const scopePkg = path.join(pkgDir, path.dirname(target), 'package.json');
  if (fs.existsSync(scopePkg)) {
    const scoped = JSON.parse(fs.readFileSync(scopePkg, 'utf8'));
    if (scoped.type === 'commonjs') return true;
  }
  return false;
}

test('no runtime dependency is ESM-only while the entrypoint is CommonJS', () => {
  assert.strictEqual(pkg.type, undefined, 'this package is CommonJS; update this test if that changes');
  const esm = manifests
    .filter(({ name, installed }) => installed && !hasCjsEntry(installed, path.join(ROOT, 'node_modules', name)))
    .map((m) => m.name);
  assert.deepStrictEqual(esm, [],
    'require() of an ESM-only dependency needs require(esm), which silently raises the real floor to '
    + 'Node 20.19/22.12 whatever engines.node says. Pin it back or convert the CLI to ESM.');
});
