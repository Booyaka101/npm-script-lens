'use strict';
const { test } = require('node:test');
const assert = require('node:assert');
const {
  SPECIFICITY,
  parsePnpmSelector,
  isPnpmSelectorPattern,
  matchesPnpmSelector,
  resolvePnpmDecision,
  resolvePnpmWorkspaceDecision,
  selectorMatchesAnyDep,
} = require('../dist/pnpm-selectors');

test('parsePnpmSelector parses bare package names (scoped and unscoped)', () => {
  const bare = parsePnpmSelector('esbuild');
  assert.strictEqual(bare.valid, true);
  assert.strictEqual(bare.kind, 'bare');
  assert.strictEqual(bare.name, 'esbuild');
  assert.strictEqual(bare.isPattern, false);
  assert.strictEqual(bare.specificity, SPECIFICITY.BARE);
  assert.strictEqual(isPnpmSelectorPattern('esbuild'), false);

  const scoped = parsePnpmSelector('@scope/pkg');
  assert.strictEqual(scoped.valid, true);
  assert.strictEqual(scoped.kind, 'bare');
  assert.strictEqual(scoped.name, '@scope/pkg');
  assert.strictEqual(scoped.isPattern, false);
  assert.strictEqual(isPnpmSelectorPattern('@scope/pkg'), false);

  const dotted = parsePnpmSelector('lodash.merge');
  assert.strictEqual(dotted.valid, true);
  assert.strictEqual(dotted.kind, 'bare');
  assert.strictEqual(isPnpmSelectorPattern('lodash.merge'), false);
});

test('parsePnpmSelector parses exact versions and strips SemVer +build metadata', () => {
  const p = parsePnpmSelector('esbuild@0.25.0+build.42');
  assert.strictEqual(p.valid, true);
  assert.strictEqual(p.kind, 'version');
  assert.strictEqual(p.name, 'esbuild');
  assert.deepStrictEqual(p.versions, ['0.25.0']);
  assert.strictEqual(p.isPattern, true);
  assert.strictEqual(p.specificity, SPECIFICITY.EXACT);
  assert.strictEqual(isPnpmSelectorPattern('esbuild@0.25.0'), true);

  const scopedPre = parsePnpmSelector('@scope/pkg@1.2.3-rc.1+sha.abc');
  assert.strictEqual(scopedPre.valid, true);
  assert.strictEqual(scopedPre.kind, 'version');
  assert.strictEqual(scopedPre.name, '@scope/pkg');
  assert.deepStrictEqual(scopedPre.versions, ['1.2.3-rc.1']);
  assert.strictEqual(isPnpmSelectorPattern('@scope/pkg@1.2.3'), true);
});

test('parsePnpmSelector parses || version alternatives with whitespace and repeated names', () => {
  const alt = parsePnpmSelector('nx@21.6.4 || 21.6.5');
  assert.strictEqual(alt.valid, true);
  assert.strictEqual(alt.kind, 'version');
  assert.strictEqual(alt.name, 'nx');
  assert.deepStrictEqual(alt.versions, ['21.6.4', '21.6.5']);
  assert.strictEqual(isPnpmSelectorPattern('nx@21.6.4 || 21.6.5'), true);

  const tight = parsePnpmSelector('@scope/pkg@1.0.0||2.0.0+meta||1.0.0+dup');
  assert.strictEqual(tight.valid, true);
  assert.strictEqual(tight.name, '@scope/pkg');
  assert.deepStrictEqual(tight.versions, ['1.0.0', '2.0.0']);

  const repeated = parsePnpmSelector('nx@21.6.4 || nx@21.6.5 || nx@21.6.6+b1');
  assert.strictEqual(repeated.valid, true);
  assert.strictEqual(repeated.name, 'nx');
  assert.deepStrictEqual(repeated.versions, ['21.6.4', '21.6.5', '21.6.6']);

  const scopedRepeated = parsePnpmSelector('@scope/pkg@1.0.0 || @scope/pkg@2.0.0');
  assert.strictEqual(scopedRepeated.valid, true);
  assert.strictEqual(scopedRepeated.name, '@scope/pkg');
  assert.deepStrictEqual(scopedRepeated.versions, ['1.0.0', '2.0.0']);
});

test('parsePnpmSelector parses glob patterns and glob-with-version selectors', () => {
  for (const pat of ['@native/*', '*-plugin', '@scope/foo-*', '*', '@*/*']) {
    const p = parsePnpmSelector(pat);
    assert.strictEqual(p.valid, true, pat);
    assert.strictEqual(p.kind, 'glob', pat);
    assert.strictEqual(p.glob, pat);
    assert.strictEqual(p.isPattern, true);
    assert.strictEqual(p.specificity, SPECIFICITY.GLOB);
    assert.strictEqual(isPnpmSelectorPattern(pat), true);
  }

  const gv = parsePnpmSelector('@scope/*@1.0.0 || 2.0.0');
  assert.strictEqual(gv.valid, true);
  assert.strictEqual(gv.kind, 'glob-version');
  assert.strictEqual(gv.glob, '@scope/*');
  assert.deepStrictEqual(gv.versions, ['1.0.0', '2.0.0']);
  assert.strictEqual(gv.specificity, SPECIFICITY.GLOB_VERSION);
  assert.strictEqual(isPnpmSelectorPattern('@scope/*@1.0.0'), true);
});

test('parsePnpmSelector parses pnpm 12.29+ crate selectors', () => {
  const anyVer = parsePnpmSelector('crate:cargo-nextest');
  assert.strictEqual(anyVer.valid, true);
  assert.strictEqual(anyVer.kind, 'crate');
  assert.strictEqual(anyVer.name, 'cargo-nextest');
  assert.deepStrictEqual(anyVer.crate, { name: 'cargo-nextest', versions: null });
  assert.strictEqual(anyVer.isPattern, true);
  assert.strictEqual(anyVer.specificity, SPECIFICITY.CRATE);
  assert.strictEqual(isPnpmSelectorPattern('crate:cargo-nextest'), true);

  const exactVer = parsePnpmSelector('cargo-nextest@crate:0.9.87+build1');
  assert.strictEqual(exactVer.valid, true);
  assert.strictEqual(exactVer.kind, 'crate-version');
  assert.strictEqual(exactVer.name, 'cargo-nextest');
  assert.deepStrictEqual(exactVer.versions, ['0.9.87']);
  assert.deepStrictEqual(exactVer.crate, { name: 'cargo-nextest', versions: ['0.9.87'] });
  assert.strictEqual(exactVer.specificity, SPECIFICITY.EXACT);
  assert.strictEqual(isPnpmSelectorPattern('cargo-nextest@crate:0.9.87'), true);

  const multiCrate = parsePnpmSelector('ripgrep@crate:14.1.0 || crate:14.1.1');
  assert.strictEqual(multiCrate.valid, true);
  assert.strictEqual(multiCrate.kind, 'crate-version');
  assert.deepStrictEqual(multiCrate.versions, ['14.1.0', '14.1.1']);
});

test('parsePnpmSelector parses git and tarball selectors', () => {
  const gitRepo = parsePnpmSelector('foo@git+https://GitHub.com/org/foo.git/');
  assert.strictEqual(gitRepo.valid, true);
  assert.strictEqual(gitRepo.kind, 'git');
  assert.strictEqual(gitRepo.name, 'foo');
  assert.strictEqual(gitRepo.git.normalizedUrl, 'https://github.com/org/foo');
  assert.strictEqual(gitRepo.git.commit, null);
  assert.strictEqual(gitRepo.specificity, SPECIFICITY.GIT_REPO);
  assert.strictEqual(isPnpmSelectorPattern('foo@git+https://github.com/org/foo.git'), true);

  const gitCommit = parsePnpmSelector('bar@git+https://github.com/org/bar.git#abc123');
  assert.strictEqual(gitCommit.valid, true);
  assert.strictEqual(gitCommit.kind, 'git');
  assert.strictEqual(gitCommit.git.normalizedUrl, 'https://github.com/org/bar');
  assert.strictEqual(gitCommit.git.commit, 'abc123');
  assert.strictEqual(gitCommit.specificity, SPECIFICITY.EXACT);

  const gitSsh = parsePnpmSelector('@scope/bar@git+ssh://git@github.com/org/bar.git#commit=deadbeef');
  assert.strictEqual(gitSsh.valid, true);
  assert.strictEqual(gitSsh.kind, 'git');
  assert.strictEqual(gitSsh.name, '@scope/bar');
  assert.strictEqual(gitSsh.git.normalizedUrl, 'ssh://git@github.com/org/bar');
  assert.strictEqual(gitSsh.git.commit, 'deadbeef');

  const tgz = parsePnpmSelector('foo@https://CDN.Example.com/pkgs/foo-1.0.0.tgz');
  assert.strictEqual(tgz.valid, true);
  assert.strictEqual(tgz.kind, 'tarball');
  assert.strictEqual(tgz.name, 'foo');
  assert.strictEqual(tgz.tarball.normalizedUrl, 'https://cdn.example.com/pkgs/foo-1.0.0.tgz');
  assert.strictEqual(tgz.specificity, SPECIFICITY.EXACT);
  assert.strictEqual(isPnpmSelectorPattern('foo@https://example.com/foo.tgz'), true);
});

test('parsePnpmSelector rejects malformed inputs cleanly', () => {
  const bad = [
    null,
    undefined,
    123,
    '',
    '   ',
    'esbuild\nmalicious',
    '@',
    '@scope',
    '@scope/',
    '/foo',
    'foo/',
    '.',
    '..',
    'foo@',
    '@scope/pkg@',
    'nx@21.6.4 || ',
    'nx@ || 21.6.5',
    'nx@21.6.4 || || 21.6.5',
    'nx@21.6.4 || other@21.6.5',
    'foo || bar',
    'foo@1.0.0+',
    'foo@not-a-semver',
    'crate:',
    'crate:bad/name',
    'foo@crate:',
    'foo@git+',
    'foo@git+https://github.com/org/foo.git#',
    'foo@git+https://github.com/org/foo.git#commit=',
    'foo@https://',
    'https://example.com/foo.tgz',
    'foo bar',
    'foo/*',
  ];
  for (const input of bad) {
    const res = parsePnpmSelector(input);
    assert.strictEqual(res.valid, false, `expected invalid for ${JSON.stringify(input)}`);
    assert.strictEqual(res.kind, 'invalid', `expected kind=invalid for ${JSON.stringify(input)}`);
    assert.strictEqual(res.specificity, SPECIFICITY.NONE);
    assert.strictEqual(isPnpmSelectorPattern(input), false);
  }
});

test('bare-name approval matches registry only; bare-name denial blocks all kinds', () => {
  const reg = { name: 'foo', version: '1.0.0' };
  const git = { name: 'foo', kind: 'git', resolution: 'git+https://github.com/org/foo.git#abc123' };
  const tgz = { name: 'foo', kind: 'remote', resolved: 'https://example.com/foo-1.0.0.tgz' };
  const crate = { name: 'foo', version: '0.9.0', kind: 'crate' };

  assert.strictEqual(matchesPnpmSelector('foo', reg, { decision: true }), true);
  assert.strictEqual(matchesPnpmSelector('foo', git, { decision: true }), false);
  assert.strictEqual(matchesPnpmSelector('foo', tgz, { decision: true }), false);
  assert.strictEqual(matchesPnpmSelector('foo', crate, { decision: true }), false);

  assert.strictEqual(matchesPnpmSelector('foo', reg, { decision: false }), true);
  assert.strictEqual(matchesPnpmSelector('foo', git, { decision: false }), true);
  assert.strictEqual(matchesPnpmSelector('foo', tgz, { decision: false }), true);
  assert.strictEqual(matchesPnpmSelector('foo', crate, { decision: false }), true);
});

test('version and || matching ignores +build metadata on both sides', () => {
  assert.strictEqual(matchesPnpmSelector('esbuild@0.25.0', { name: 'esbuild', version: '0.25.0+20260101' }), true);
  assert.strictEqual(matchesPnpmSelector('esbuild@0.25.0+meta', { name: 'esbuild', version: '0.25.0' }), true);
  assert.strictEqual(matchesPnpmSelector('esbuild@0.25.0+a', { name: 'esbuild', version: '0.25.0+b' }), true);
  assert.strictEqual(matchesPnpmSelector('esbuild@0.25.0', { name: 'esbuild', version: '0.25.1' }), false);
  assert.strictEqual(matchesPnpmSelector('esbuild@0.25.0', { name: 'esbuild', version: '0.25.0', kind: 'crate' }), false);

  assert.strictEqual(matchesPnpmSelector('nx@21.6.4 || 21.6.5', { name: 'nx', version: '21.6.4' }), true);
  assert.strictEqual(matchesPnpmSelector('nx@21.6.4 || 21.6.5', { name: 'nx', version: '21.6.5+build' }), true);
  assert.strictEqual(matchesPnpmSelector('nx@21.6.4 || 21.6.5', { name: 'nx', version: '21.6.6' }), false);
  assert.strictEqual(matchesPnpmSelector('@scope/pkg@1.0.0 || @scope/pkg@2.0.0', { name: '@scope/pkg', version: '2.0.0' }), true);
});

test('glob matching handles wildcards, glob-version, non-registry semantics, and ReDoS inputs', () => {
  assert.strictEqual(matchesPnpmSelector('@native/*', { name: '@native/linux-x64', version: '1.0.0' }), true);
  assert.strictEqual(matchesPnpmSelector('@native/*', { name: '@other/linux-x64', version: '1.0.0' }), false);
  assert.strictEqual(matchesPnpmSelector('*-plugin', { name: 'vite-plugin', version: '1.0.0' }), true);
  assert.strictEqual(matchesPnpmSelector('*-plugin', { name: 'plugin-vite', version: '1.0.0' }), false);
  assert.strictEqual(matchesPnpmSelector('@scope/foo-*', { name: '@scope/foo-bar', version: '1.0.0' }), true);
  assert.strictEqual(matchesPnpmSelector('@scope/*@1.0.0', { name: '@scope/a', version: '1.0.0+meta' }), true);
  assert.strictEqual(matchesPnpmSelector('@scope/*@1.0.0', { name: '@scope/a', version: '2.0.0' }), false);

  const gitDep = { name: '@native/linux-x64', kind: 'git', resolution: 'git+https://github.com/org/x.git#111' };
  assert.strictEqual(matchesPnpmSelector('@native/*', gitDep, { decision: true }), false);
  assert.strictEqual(matchesPnpmSelector('@native/*', gitDep, { decision: false }), true);

  // Adversarial ReDoS pattern completes in linear time.
  const evilPattern = `${'*a'.repeat(40)}*b`;
  const evilInput = 'a'.repeat(50000);
  const start = Date.now();
  assert.strictEqual(matchesPnpmSelector(evilPattern, { name: evilInput, version: '1.0.0' }), false);
  assert.ok(Date.now() - start < 200, 'glob match must remain linear on adversarial input');

  // Slash-heavy URLs complete in linear time (no polynomial /\/+$/ backtracking).
  const slashStart = Date.now();
  const slashTarball = parsePnpmSelector(`foo@https://example.com/${'/'.repeat(50000)}a`);
  const slashGit = parsePnpmSelector(`foo@git+https://example.com/${'/'.repeat(50000)}a`);
  assert.strictEqual(slashTarball.valid, true);
  assert.strictEqual(slashGit.valid, true);
  assert.ok(Date.now() - slashStart < 200, 'URL parsing must remain linear on slash-heavy input');
});

test('crate matching supports kind, version prefix, lockKey, and resolution metadata', () => {
  const variants = [
    { name: 'cargo-nextest', version: '0.9.87', kind: 'crate' },
    { name: 'cargo-nextest', version: 'crate:0.9.87+b1' },
    { name: 'cargo-nextest', lockKey: 'cargo-nextest@crate:0.9.87' },
    { name: 'cargo-nextest', lockKey: 'crate:cargo-nextest@0.9.87' },
    { name: 'cargo-nextest', resolution: { type: 'crate', version: '0.9.87' } },
    { name: 'crate:cargo-nextest', version: '0.9.87' },
  ];
  for (const dep of variants) {
    assert.strictEqual(matchesPnpmSelector('crate:cargo-nextest', dep), true, JSON.stringify(dep));
    assert.strictEqual(matchesPnpmSelector('cargo-nextest@crate:0.9.87', dep), true, JSON.stringify(dep));
    assert.strictEqual(matchesPnpmSelector('cargo-nextest@crate:0.9.88', dep), false, JSON.stringify(dep));
  }
  // Registry package with same name must not match crate selectors.
  const registryPkg = { name: 'cargo-nextest', version: '0.9.87' };
  assert.strictEqual(matchesPnpmSelector('crate:cargo-nextest', registryPkg), false);
  assert.strictEqual(matchesPnpmSelector('cargo-nextest@crate:0.9.87', registryPkg), false);
});

test('git and tarball matching normalizes URLs and enforces exact commits', () => {
  const gitVariants = [
    { name: 'bar', kind: 'git', resolution: 'git+https://github.com/org/bar.git#abc123' },
    { name: 'bar', kind: 'git', resolution: { type: 'git', repo: 'https://github.com/org/bar', commit: 'abc123' } },
    { name: 'bar', kind: 'git', resolved: 'github.com/org/bar/abc123' },
    { name: 'bar', kind: 'git', resolved: 'https://codeload.github.com/org/bar/tar.gz/abc123' },
    { name: 'bar', resolved: 'https://codeload.github.com/org/bar/tar.gz/abc123' },
    { name: 'bar', lockKey: 'bar@git+https://github.com/org/bar.git#abc123' },
    { name: 'bar', spec: 'github:org/bar#abc123' },
  ];
  for (const dep of gitVariants) {
    assert.strictEqual(matchesPnpmSelector('bar@git+https://github.com/org/bar.git', dep), true, JSON.stringify(dep));
    assert.strictEqual(matchesPnpmSelector('bar@git+https://github.com/org/bar', dep), true, JSON.stringify(dep));
    assert.strictEqual(matchesPnpmSelector('bar@git+https://github.com/org/bar.git#abc123', dep), true, JSON.stringify(dep));
    assert.strictEqual(matchesPnpmSelector('bar@git+https://github.com/org/bar.git#def456', dep), false, JSON.stringify(dep));
    assert.strictEqual(matchesPnpmSelector('bar@git+https://github.com/other/bar.git', dep), false, JSON.stringify(dep));
  }

  const tgzVariants = [
    { name: 'foo', kind: 'remote', resolved: 'https://example.com/pkgs/foo-1.0.0.tgz' },
    { name: 'foo', version: '1.0.0', lockKey: 'foo@https://example.com/pkgs/foo-1.0.0.tgz' },
    { name: 'foo', resolution: { type: 'tarball', tarball: 'https://EXAMPLE.COM/pkgs/foo-1.0.0.tgz' } },
  ];
  for (const dep of tgzVariants) {
    assert.strictEqual(matchesPnpmSelector('foo@https://example.com/pkgs/foo-1.0.0.tgz', dep), true, JSON.stringify(dep));
    assert.strictEqual(matchesPnpmSelector('foo@https://example.com/pkgs/foo-2.0.0.tgz', dep), false, JSON.stringify(dep));
  }

  // Registry dep with a resolution.tarball field remains registry (not tarball).
  const regWithTarball = {
    name: 'foo',
    version: '1.0.0',
    resolution: { integrity: 'sha512-xxx', tarball: 'https://registry.npmjs.org/foo/-/foo-1.0.0.tgz' },
  };
  assert.strictEqual(matchesPnpmSelector('foo', regWithTarball, { decision: true }), true);
  assert.strictEqual(matchesPnpmSelector('foo@https://registry.npmjs.org/foo/-/foo-1.0.0.tgz', regWithTarball), false);
});

test('resolvePnpmDecision enforces full specificity precedence and safe false tie-breaking', () => {
  // Registry: exact version > bare name > glob-version > glob
  const regDep = { name: '@native/linux-x64', version: '2.0.0' };
  assert.deepStrictEqual(
    resolvePnpmDecision({
      '@native/*': true,
      '@native/*@2.0.0': false,
      '@native/linux-x64': true,
      '@native/linux-x64@2.0.0': false,
    }, regDep),
    { decision: false, matchedKey: '@native/linux-x64@2.0.0', specificity: SPECIFICITY.EXACT },
  );

  assert.deepStrictEqual(
    resolvePnpmDecision({
      '@native/*': false,
      '@native/*@2.0.0': true,
      '@native/linux-x64': false,
    }, regDep),
    { decision: false, matchedKey: '@native/linux-x64', specificity: SPECIFICITY.BARE },
  );

  assert.deepStrictEqual(
    resolvePnpmDecision({
      '@native/*': false,
      '@native/*@2.0.0': true,
    }, regDep),
    { decision: true, matchedKey: '@native/*@2.0.0', specificity: SPECIFICITY.GLOB_VERSION },
  );

  // Crate: crate-version > crate:name > bare denial > glob denial
  const crateDep = { name: 'cargo-nextest', version: '0.9.87', kind: 'crate' };
  assert.deepStrictEqual(
    resolvePnpmDecision({
      'cargo-*': false,
      'cargo-nextest': false,
      'crate:cargo-nextest': true,
      'cargo-nextest@crate:0.9.87': false,
    }, crateDep),
    { decision: false, matchedKey: 'cargo-nextest@crate:0.9.87', specificity: SPECIFICITY.EXACT },
  );
  assert.deepStrictEqual(
    resolvePnpmDecision({
      'cargo-nextest': false,
      'crate:cargo-nextest': true,
    }, crateDep),
    { decision: true, matchedKey: 'crate:cargo-nextest', specificity: SPECIFICITY.CRATE },
  );
  assert.deepStrictEqual(
    resolvePnpmDecision({ 'cargo-nextest': true }, crateDep),
    { decision: null, matchedKey: null, specificity: SPECIFICITY.NONE },
  );
  assert.deepStrictEqual(
    resolvePnpmDecision({ 'cargo-nextest': false }, crateDep),
    { decision: false, matchedKey: 'cargo-nextest', specificity: SPECIFICITY.BARE },
  );

  // Git: exact commit > repo URL > bare denial
  const gitDep = { name: 'bar', kind: 'git', resolution: 'git+https://github.com/org/bar.git#abc123' };
  assert.deepStrictEqual(
    resolvePnpmDecision({
      bar: false,
      'bar@git+https://github.com/org/bar.git': true,
      'bar@git+https://github.com/org/bar.git#abc123': false,
    }, gitDep),
    { decision: false, matchedKey: 'bar@git+https://github.com/org/bar.git#abc123', specificity: SPECIFICITY.EXACT },
  );
  assert.deepStrictEqual(
    resolvePnpmDecision({
      bar: false,
      'bar@git+https://github.com/org/bar.git': true,
    }, gitDep),
    { decision: true, matchedKey: 'bar@git+https://github.com/org/bar.git', specificity: SPECIFICITY.GIT_REPO },
  );

  // Tie-breaking: false always wins on equal specificity regardless of insertion order
  assert.deepStrictEqual(
    resolvePnpmDecision({ '@native/*': true, '*-x64': false }, regDep),
    { decision: false, matchedKey: '*-x64', specificity: SPECIFICITY.GLOB },
  );
  assert.deepStrictEqual(
    resolvePnpmDecision({ '*-x64': false, '@native/*': true }, regDep),
    { decision: false, matchedKey: '*-x64', specificity: SPECIFICITY.GLOB },
  );
  assert.deepStrictEqual(
    resolvePnpmDecision({ 'nx@21.6.4 || 21.6.5': true, 'nx@21.6.5': false }, { name: 'nx', version: '21.6.5' }),
    { decision: false, matchedKey: 'nx@21.6.5', specificity: SPECIFICITY.EXACT },
  );

  // Deterministic matchedKey on equal specificity and equal decision
  const a = resolvePnpmDecision({ '*-x64': true, '@native/*': true }, regDep);
  const b = resolvePnpmDecision({ '@native/*': true, '*-x64': true }, regDep);
  assert.deepStrictEqual(a, b);

  // Map input and non-boolean/invalid entries ignored safely
  const mapEntries = new Map([['esbuild', true], ['bad@@', false], ['other', 'yes']]);
  assert.deepStrictEqual(
    resolvePnpmDecision(mapEntries, { name: 'esbuild', version: '0.25.0' }),
    { decision: true, matchedKey: 'esbuild', specificity: SPECIFICITY.BARE },
  );
});

test('resolvePnpmWorkspaceDecision prefers permissions over allowBuilds and ignores skills-only entries', () => {
  const dep = { name: 'esbuild', version: '0.25.0' };

  // permissions wins even if allowBuilds has a more specific key
  assert.deepStrictEqual(
    resolvePnpmWorkspaceDecision({
      permissions: { 'es*': false },
      allowBuilds: { 'esbuild@0.25.0': true },
    }, dep),
    { decision: false, matchedKey: 'es*', source: 'permissions' },
  );

  // Falls back to allowBuilds when permissions does not cover the package
  assert.deepStrictEqual(
    resolvePnpmWorkspaceDecision({
      permissions: { 'other-pkg': true },
      allowBuilds: { 'esbuild@0.25.0': true },
    }, dep),
    { decision: true, matchedKey: 'esbuild@0.25.0', source: 'allowBuilds' },
  );

  // Accepts inspectPnpmWorkspace shape ({ permissions: { buildEntries }, allowBuilds })
  assert.deepStrictEqual(
    resolvePnpmWorkspaceDecision({
      permissions: { buildEntries: { esbuild: true } },
      allowBuilds: { esbuild: false },
    }, dep),
    { decision: true, matchedKey: 'esbuild', source: 'permissions' },
  );

  // Accepts object entries with { build, skills } and skips skills-only entries
  assert.deepStrictEqual(
    resolvePnpmWorkspaceDecision({
      permissions: { esbuild: { skills: ['guide'] } },
      allowBuilds: { esbuild: true },
    }, dep),
    { decision: true, matchedKey: 'esbuild', source: 'allowBuilds' },
  );

  assert.deepStrictEqual(
    resolvePnpmWorkspaceDecision({ permissions: {}, allowBuilds: {} }, dep),
    { decision: null, matchedKey: null, source: null },
  );
});

test('selectorMatchesAnyDep distinguishes active selectors from stale entries', () => {
  const deps = [
    { name: 'nx', version: '21.6.5' },
    { name: '@native/linux-x64', version: '1.0.0' },
    { name: 'cargo-nextest', version: '0.9.87', kind: 'crate' },
    { name: 'bar', kind: 'git', resolution: 'git+https://github.com/org/bar.git#abc123' },
    { name: 'tgzpkg', kind: 'remote', resolved: 'https://example.com/tgzpkg-1.0.0.tgz' },
  ];

  // Active selectors
  assert.strictEqual(selectorMatchesAnyDep('nx@21.6.4 || 21.6.5', deps, true), true);
  assert.strictEqual(selectorMatchesAnyDep('@native/*', deps, true), true);
  assert.strictEqual(selectorMatchesAnyDep('crate:cargo-nextest', deps, true), true);
  assert.strictEqual(selectorMatchesAnyDep('cargo-nextest@crate:0.9.87', deps, true), true);
  assert.strictEqual(selectorMatchesAnyDep('bar@git+https://github.com/org/bar.git', deps, true), true);
  assert.strictEqual(selectorMatchesAnyDep('bar@git+https://github.com/org/bar.git#abc123', deps, true), true);
  assert.strictEqual(selectorMatchesAnyDep('tgzpkg@https://example.com/tgzpkg-1.0.0.tgz', deps, true), true);

  // Bare approval does not cover non-registry dep; bare denial does
  assert.strictEqual(selectorMatchesAnyDep('bar', deps, true), false);
  assert.strictEqual(selectorMatchesAnyDep('bar', deps, false), true);
  assert.strictEqual(selectorMatchesAnyDep('cargo-nextest', deps, true), false);
  assert.strictEqual(selectorMatchesAnyDep('cargo-nextest', deps, false), true);

  // Stale selectors
  assert.strictEqual(selectorMatchesAnyDep('nx@21.6.0 || 21.6.1', deps, true), false);
  assert.strictEqual(selectorMatchesAnyDep('@removed/*', deps, true), false);
  assert.strictEqual(selectorMatchesAnyDep('crate:absent-crate', deps, true), false);
  assert.strictEqual(selectorMatchesAnyDep('bar@git+https://github.com/org/bar.git#999999', deps, true), false);
  assert.strictEqual(selectorMatchesAnyDep('invalid@@selector', deps, true), false);
  assert.strictEqual(selectorMatchesAnyDep('nx', [], true), false);
});

test('pre-parsed selectors, missing git commit, and null inputs are handled safely', () => {
  const parsed = parsePnpmSelector('nx@21.6.4 || 21.6.5');
  assert.strictEqual(matchesPnpmSelector(parsed, { name: 'nx', version: '21.6.4' }), true);
  assert.strictEqual(selectorMatchesAnyDep(parsed, [{ name: 'nx', version: '21.6.5' }]), true);

  // Selector requiring commit must not match a git dep that lacks a commit
  const noCommitGit = { name: 'bar', kind: 'git', resolution: 'git+https://github.com/org/bar.git' };
  assert.strictEqual(matchesPnpmSelector('bar@git+https://github.com/org/bar.git', noCommitGit), true);
  assert.strictEqual(matchesPnpmSelector('bar@git+https://github.com/org/bar.git#abc123', noCommitGit), false);

  // Null/invalid inputs never throw
  assert.strictEqual(matchesPnpmSelector('esbuild', null), false);
  assert.strictEqual(matchesPnpmSelector('esbuild', {}), false);
  assert.strictEqual(matchesPnpmSelector(null, { name: 'esbuild', version: '1.0.0' }), false);
  assert.deepStrictEqual(resolvePnpmDecision(null, { name: 'esbuild', version: '1.0.0' }), {
    decision: null, matchedKey: null, specificity: 0,
  });
  assert.deepStrictEqual(resolvePnpmWorkspaceDecision(null, { name: 'esbuild', version: '1.0.0' }), {
    decision: null, matchedKey: null, source: null,
  });
  assert.strictEqual(selectorMatchesAnyDep('esbuild', null), false);
});
