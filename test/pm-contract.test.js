'use strict';
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { managerFor, managerById, MANAGERS, readAllowBuilds, readPermissions, inspectPnpmWorkspace } = require('../dist/pm-contract');

const mkdir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'lens-pm-'));
const read = (dir, f) => fs.readFileSync(path.join(dir, f), 'utf8');
const writePkg = (dir, obj) => fs.writeFileSync(path.join(dir, 'package.json'), `${JSON.stringify(obj, null, 2)}\n`);

test('managerFor maps lockfile types (default npm); managerById validates', () => {
  for (const id of ['npm', 'pnpm', 'yarn', 'bun']) assert.strictEqual(managerFor(id).id, id);
  assert.strictEqual(managerFor('something-new').id, 'npm', 'unknown type defaults to npm');
  assert.strictEqual(managerById('pnpm').id, 'pnpm');
  assert.throws(() => managerById('cargo'), /unknown package manager/);
});

test('each manager renders its native allowlist shape and key', () => {
  const approved = [{ name: 'core-js', version: '3.38.1' }, { name: '@scope/x', version: '2.0.0' }];
  assert.strictEqual(MANAGERS.npm.nativeKey, 'allowScripts');
  assert.deepStrictEqual(MANAGERS.npm.renderValue(approved), { '@scope/x@2.0.0': true, 'core-js@3.38.1': true });
  assert.strictEqual(MANAGERS.pnpm.nativeKey, 'allowBuilds');
  assert.deepStrictEqual(MANAGERS.pnpm.renderValue(approved), { '@scope/x': true, 'core-js': true });
  assert.strictEqual(MANAGERS.yarn.nativeKey, 'dependenciesMeta');
  assert.deepStrictEqual(MANAGERS.yarn.renderValue(approved), { '@scope/x': { built: true }, 'core-js': { built: true } });
  assert.strictEqual(MANAGERS.bun.nativeKey, 'trustedDependencies');
  assert.deepStrictEqual(MANAGERS.bun.renderValue(approved), ['@scope/x', 'core-js']);
});

test('npm.write merges allowScripts into package.json, preserving existing', () => {
  const dir = mkdir();
  writePkg(dir, { name: 'p', version: '1.0.0', allowScripts: { 'keep@1.0.0': true } });
  MANAGERS.npm.write(dir, [{ name: 'a', version: '1.0.0' }]);
  const pkg = JSON.parse(read(dir, 'package.json'));
  assert.strictEqual(pkg.allowScripts['keep@1.0.0'], true);
  assert.strictEqual(pkg.allowScripts['a@1.0.0'], true);
});

test('bun.write unions trustedDependencies and flags the replace-default semantics', () => {
  const dir = mkdir();
  writePkg(dir, { name: 'p', version: '1.0.0', trustedDependencies: ['existing'] });
  const { note } = MANAGERS.bun.write(dir, [{ name: 'a', version: '1.0.0' }, { name: 'a', version: '1.0.1' }]);
  assert.deepStrictEqual(JSON.parse(read(dir, 'package.json')).trustedDependencies, ['a', 'existing']);
  assert.match(note, /default trusted list/);
});

test('yarn.write sets dependenciesMeta.built and disables scripts in .yarnrc.yml', () => {
  const dir = mkdir();
  writePkg(dir, { name: 'p', version: '1.0.0' });
  const { note } = MANAGERS.yarn.write(dir, [{ name: 'a', version: '1.0.0' }]);
  assert.deepStrictEqual(JSON.parse(read(dir, 'package.json')).dependenciesMeta.a, { built: true });
  assert.match(read(dir, '.yarnrc.yml'), /enableScripts:\s*false/);
  assert.match(note, /enableScripts/);
});

test('pnpm.write creates a fresh allowBuilds block when there is no workspace file', () => {
  const dir = mkdir();
  const { note } = MANAGERS.pnpm.write(dir, [{ name: 'core-js', version: '3.38.1' }]);
  assert.match(read(dir, 'pnpm-workspace.yaml'), /allowBuilds:\n {2}core-js: true/);
  assert.match(note, /created/);
});

test('pnpm.write appends a block when the workspace file has none, keeping existing keys', () => {
  const dir = mkdir();
  fs.writeFileSync(path.join(dir, 'pnpm-workspace.yaml'), 'packages:\n  - "pkg/*"\n');
  const { note } = MANAGERS.pnpm.write(dir, [{ name: 'a', version: '1.0.0' }]);
  const y = read(dir, 'pnpm-workspace.yaml');
  assert.match(y, /packages:/);
  assert.match(y, /allowBuilds:\n {2}a: true/);
  assert.match(note, /appended/);
});

test('pnpm.write merges into an existing block, preserves surroundings, quotes scoped names', () => {
  const dir = mkdir();
  fs.writeFileSync(path.join(dir, 'pnpm-workspace.yaml'),
    '# top comment\npackages:\n  - "p/*"\nallowBuilds:\n  z-existing: false\n');
  MANAGERS.pnpm.write(dir, [{ name: '@scope/x', version: '1.0.0' }, { name: 'a', version: '1.0.0' }]);
  const y = read(dir, 'pnpm-workspace.yaml');
  assert.match(y, /# top comment/, 'comment preserved');
  assert.match(y, /packages:\n {2}- "p\/\*"/, 'packages preserved');
  assert.match(y, /"@scope\/x": true/, 'scoped name quoted');
  assert.match(y, /\n {2}a: true/);
  assert.match(y, /z-existing: false/, 'pre-existing decision preserved');
  // keys sorted: @scope/x, a, z-existing
  assert.ok(y.indexOf('"@scope/x"') < y.indexOf('  a: true'));
  assert.ok(y.indexOf('  a: true') < y.indexOf('z-existing'));
});


test('readPermissions parses nested entries, quoted keys, comments, flow/multiline skills, and ignores skills-only', () => {
  const dir = mkdir();
  fs.writeFileSync(path.join(dir, 'pnpm-workspace.yaml'), [
    '# header',
    'packages:',
    '  - "apps/*"',
    'permissions: # pnpm 12.11+',
    '  drizzle-kit:',
    '    build: true # needed for sqlite',
    '    skills: [guide, migrate]',
    "  '@scope/pkg':",
    '    build: false',
    '    skills:',
    '      - lint',
    '      - fix',
    '  "pkg@1.2.3":',
    '    build: true',
    '    skills: [',
    '      setup,',
    '      deploy',
    '    ]',
    "  'foo@git+https://github.com/org/foo.git#abc123':",
    '    build: true',
    '  crate:cargo-nextest:',
    '    build: false',
    '  skills-only-zero-indent:',
    '    skills:',
    '    - alpha',
    '    - beta',
    '  flow-entry: { build: true, skills: [one] } # keep inline',
    '',
    'minimumReleaseAge: 1440',
  ].join('\r\n') + '\r\n');

  const perm = readPermissions(dir);
  assert.strictEqual(perm.hasPermissions, true);
  assert.deepStrictEqual(perm.buildEntries, {
    'drizzle-kit': true,
    '@scope/pkg': false,
    'pkg@1.2.3': true,
    'foo@git+https://github.com/org/foo.git#abc123': true,
    'crate:cargo-nextest': false,
    'flow-entry': true,
  });
  assert.ok(perm.entries.has('skills-only-zero-indent'), 'skills-only entry retained in map');
  assert.ok(!('skills-only-zero-indent' in perm.buildEntries), 'skills-only entry has no build decision');
});

test('MANAGERS.pnpm.readExisting applies permissions.build precedence over allowBuilds', () => {
  const dir = mkdir();
  fs.writeFileSync(path.join(dir, 'pnpm-workspace.yaml'), [
    'allowBuilds:',
    "  '@scope/a': true # inline comment",
    '  b: false',
    '  c: true',
    '  only-ab: true',
    'permissions:',
    '  "@scope/a":',
    '    build: false',
    '  b:',
    '    build: true',
    '  c:',
    '    skills: [guide]',
    '  d:',
    '    skills: false',
  ].join('\n') + '\n');

  const ws = inspectPnpmWorkspace(dir);
  assert.deepStrictEqual(ws.shadowed, ['@scope/a', 'b']);
  assert.deepStrictEqual(MANAGERS.pnpm.readExisting(dir), {
    '@scope/a': false,
    b: true,
    c: true,
    'only-ab': true,
  });
});

test('pnpm.writeDecisions updates permissions.<pkg>.build, preserves skills/comments/CRLF, and cleans shadowed allowBuilds', () => {
  const dir = mkdir();
  fs.writeFileSync(path.join(dir, 'pnpm-workspace.yaml'), [
    '# top',
    'allowBuilds:',
    '  esbuild: true',
    '  legacy: true',
    'permissions:',
    '  drizzle-kit:',
    '    build: true # team note',
    '    skills: [guide, migrate]',
    '  esbuild:',
    '    build: true',
    '  skills-only:',
    '    skills: false',
  ].join('\r\n') + '\r\n');

  const res = MANAGERS.pnpm.writeDecisions(dir, [
    { name: 'drizzle-kit', allow: false },
    { name: 'skills-only', allow: true },
    { name: '@scope/new', allow: true },
  ]);
  assert.strictEqual(res.targetKey, 'permissions');
  assert.deepStrictEqual(res.cleanedAllowBuilds, ['esbuild']);
  const after = read(dir, 'pnpm-workspace.yaml');
  assert.ok(after.includes('\r\n'), 'CRLF preserved');
  assert.ok(after.includes('    build: false # team note\r\n    skills: [guide, migrate]'), after);
  assert.ok(after.includes('  skills-only:\r\n    build: true\r\n    skills: false'), after);
  assert.ok(after.includes('  "@scope/new":\r\n    build: true'), after);
  assert.ok(!after.includes('esbuild: true\r\n  legacy'), 'shadowed esbuild cleaned from allowBuilds');
  assert.ok(after.includes('allowBuilds:\r\n  legacy: true'), 'non-overlapping allowBuilds entry kept');
});

test('pnpm.writeFull handles worked example: keeps drizzle-kit, strips build from removed-dep keeping skills, drops pure-build, adds new', () => {
  const dir = mkdir();
  const initial = [
    '# workspace',
    'packages:',
    '  - "apps/*"',
    'permissions:',
    '  drizzle-kit:',
    '    build: true',
    '    skills: [guide]',
    '  removed-dep:',
    '    build: true',
    '    skills: false',
    '  pure-build:',
    '    build: true',
  ].join('\n') + '\n';
  fs.writeFileSync(path.join(dir, 'pnpm-workspace.yaml'), initial);

  const res = MANAGERS.pnpm.writeFull(dir, { 'drizzle-kit': true, 'new-safe': true });
  assert.deepStrictEqual(res.prunedWithSkills, ['removed-dep']);
  const expected = [
    '# workspace',
    'packages:',
    '  - "apps/*"',
    'permissions:',
    '  drizzle-kit:',
    '    build: true',
    '    skills: [guide]',
    '  new-safe:',
    '    build: true',
    '  removed-dep:',
    '    skills: false',
  ].join('\n') + '\n';
  assert.strictEqual(read(dir, 'pnpm-workspace.yaml'), expected);
});

test('pnpm.writeFull handles inline flow package entries and grouped permissions.rules/unused', () => {
  const dir1 = mkdir();
  fs.writeFileSync(path.join(dir1, 'pnpm-workspace.yaml'), [
    'permissions:',
    '  drizzle-kit: { build: true, skills: [guide] }',
    '  removed-dep: { build: true, skills: false }',
    '  pure-build: { build: true }',
  ].join('\n') + '\n');
  MANAGERS.pnpm.writeFull(dir1, { 'drizzle-kit': true, 'new-safe': true });
  assert.strictEqual(read(dir1, 'pnpm-workspace.yaml'), [
    'permissions:',
    '  drizzle-kit: { build: true, skills: [guide] }',
    '  new-safe:',
    '    build: true',
    '  removed-dep: { skills: false }',
  ].join('\n') + '\n');

  const dir2 = mkdir();
  fs.writeFileSync(path.join(dir2, 'pnpm-workspace.yaml'), [
    'permissions:',
    '  unused: ignore',
    '  rules:',
    '    drizzle-kit:',
    '      build: true',
    '      skills: [guide]',
    '    removed-dep:',
    '      build: true',
    '      skills: false',
  ].join('\n') + '\n');
  MANAGERS.pnpm.writeFull(dir2, { 'drizzle-kit': true, 'new-safe': true });
  assert.strictEqual(read(dir2, 'pnpm-workspace.yaml'), [
    'permissions:',
    '  unused: ignore',
    '  rules:',
    '    drizzle-kit:',
    '      build: true',
    '      skills: [guide]',
    '    new-safe:',
    '      build: true',
    '    removed-dep:',
    '      skills: false',
  ].join('\n') + '\n');
});

test('readPermissions rejects malformed, flow, anchor, duplicate, and non-boolean build forms conservatively', () => {
  const bad = [
    ['top-level flow', 'permissions: { esbuild: { build: true } }\n'],
    ['top-level anchor', 'permissions: &p\n  esbuild:\n    build: true\n'],
    ['top-level alias', 'permissions: *p\n'],
    ['top-level scalar', 'permissions: true\n'],
    ['duplicate top-level permissions', 'permissions:\n  a:\n    build: true\npermissions:\n  b:\n    build: false\n'],
    ['tab indentation', 'permissions:\n\ta:\n\t\tbuild: true\n'],
    ['multiline flow package', 'permissions:\n  a: {\n    build: true\n  }\n'],
    ['anchor inside package', 'permissions:\n  a:\n    build: &b true\n'],
    ['merge key inside package', 'permissions:\n  a:\n    <<: *base\n'],
    ['duplicate package key', 'permissions:\n  esbuild:\n    build: true\n  "esbuild":\n    build: false\n'],
    ['duplicate build key', 'permissions:\n  esbuild:\n    build: true\n    build: false\n'],
    ['non-boolean build value', 'permissions:\n  esbuild:\n    build: "yes"\n'],
    ['nested lines under build', 'permissions:\n  esbuild:\n    build: true\n      extra: 1\n'],
    ['scalar package value', 'permissions:\n  esbuild: true\n'],
  ];
  for (const [label, content] of bad) {
    const dir = mkdir();
    const file = path.join(dir, 'pnpm-workspace.yaml');
    fs.writeFileSync(file, content);
    assert.throws(() => readPermissions(dir), Error, `${label} must throw`);
    assert.strictEqual(fs.readFileSync(file, 'utf8'), content, `${label} must leave file untouched`);
  }
});

test('pnpm.writeFull pruning the sole build-only entry keeps empty permissions block cleanly', () => {
  const dir = mkdir();
  fs.writeFileSync(path.join(dir, 'pnpm-workspace.yaml'), '# keep\npermissions:\n  pure-build:\n    build: true\n');
  MANAGERS.pnpm.writeFull(dir, {});
  assert.strictEqual(read(dir, 'pnpm-workspace.yaml'), '# keep\npermissions:\n');
  assert.strictEqual(readPermissions(dir).hasPermissions, true);
});
