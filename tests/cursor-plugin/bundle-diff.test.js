/**
 * Unit tests for cursor-plugin bundle-diff (pure helpers + verify integration).
 *
 * Run with: node tests/cursor-plugin/bundle-diff.test.js
 */

'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const {
  normalizeLineEndings,
  hashContent,
  compareBundleMaps,
  compareBundleTrees,
  categorizeBundlePath,
  evaluateBundleDiffPolicy,
  assertBundleDiffNarrow,
  mergeBundleDiff,
  ensureBaseBundle,
  runBundleDiffStep,
  isCacheValid,
  worktreeDirForSha,
} = require('../../scripts/lib/cursor-plugin/bundle-diff');
const {
  loadPhaseProfile,
  PhaseLoadError,
} = require('../../scripts/lib/cursor-plugin/verify');

function test(name, fn) {
  try {
    fn();
    console.log(`  PASS: ${name}`);
    return true;
  } catch (err) {
    console.log(`  FAIL: ${name}`);
    console.log(`    Error: ${err.message}`);
    return false;
  }
}

function withTempDir(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ecc-bundle-diff-'));
  try {
    return fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function writeFile(dir, rel, body) {
  const abs = path.join(dir, rel);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, body, 'utf8');
}

function makeMaps(treeRoot) {
  const map = new Map();
  const walk = (d, prefix) => {
    for (const entry of fs.readdirSync(d, { withFileTypes: true })) {
      const full = path.join(d, entry.name);
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) walk(full, rel);
      else map.set(rel, hashContent(fs.readFileSync(full, 'utf8')));
    }
  };
  if (fs.existsSync(treeRoot)) walk(treeRoot, '');
  return map;
}

function runTests() {
  console.log('\n=== Testing cursor-plugin bundle-diff ===\n');
  let passed = 0;
  let failed = 0;
  const check = (name, fn) => {
    if (test(name, fn)) passed += 1;
    else failed += 1;
  };

  check('CRLF normalizes before hash', () => {
    const a = hashContent('line\r\n');
    const b = hashContent('line\n');
    assert.strictEqual(a, b);
    assert.strictEqual(normalizeLineEndings('a\r\nb'), 'a\nb');
  });

  check('compareBundleMaps added/removed/changed', () => {
    withTempDir(dir => {
      const base = path.join(dir, 'base');
      const head = path.join(dir, 'head');
      writeFile(base, 'rules/a.mdc', 'a');
      writeFile(base, 'skills/old/SKILL.md', 'old');
      writeFile(head, 'rules/a.mdc', 'a-changed');
      writeFile(head, 'skills/new/SKILL.md', 'new');
      const diff = compareBundleTrees(base, head);
      assert.deepStrictEqual(diff.added, ['skills/new/SKILL.md']);
      assert.deepStrictEqual(diff.removed, ['skills/old/SKILL.md']);
      assert.deepStrictEqual(diff.changed, ['rules/a.mdc']);
      assert.strictEqual(diff.byCategory.rules.changed, 1);
      assert.strictEqual(diff.byCategory.skills.added, 1);
      assert.strictEqual(categorizeBundlePath('agents/x.md'), 'agents');
      assert.strictEqual(categorizeBundlePath('package.json'), 'other');
    });
  });

  check('evaluateBundleDiffPolicy modes', () => {
    const diff = {
      counts: { added: 1, removed: 0, changed: 0 },
      added: ['rules/x.mdc'],
      removed: [],
      changed: [],
    };
    assert.strictEqual(evaluateBundleDiffPolicy(diff, undefined).ok, true);
    assert.strictEqual(evaluateBundleDiffPolicy(diff, { mode: 'none' }).ok, false);
    const allowOk = evaluateBundleDiffPolicy(diff, {
      mode: 'allow',
      paths: ['rules/**'],
    });
    assert.strictEqual(allowOk.ok, true);
    const allowFail = evaluateBundleDiffPolicy(diff, {
      mode: 'allow',
      paths: ['skills/**'],
    });
    assert.strictEqual(allowFail.ok, false);
  });

  check('mergeBundleDiff: allow parent → child none ok', () => {
    const merged = mergeBundleDiff(
      { mode: 'allow', paths: ['rules/**'] },
      { mode: 'none' },
      'child'
    );
    assert.deepStrictEqual(merged, { mode: 'none' });
  });

  check('mergeBundleDiff: none parent → child allow throws', () => {
    assert.throws(
      () => mergeBundleDiff({ mode: 'none' }, { mode: 'allow', paths: ['a/**'] }, 'child'),
      /widens bundleDiff/
    );
  });

  check('loadPhaseProfile bundleDiff inheritance via extends', () => {
    withTempDir(dir => {
      fs.writeFileSync(path.join(dir, 'base.json'), JSON.stringify({
        id: 'base',
        extends: null,
        scope: {},
        checks: [],
        bundleDiff: { mode: 'allow', paths: ['rules/**'] },
        acceptance: '',
      }));
      fs.writeFileSync(path.join(dir, 'child.json'), JSON.stringify({
        id: 'child',
        extends: 'base',
        scope: {},
        checks: [],
        bundleDiff: { mode: 'none' },
        acceptance: '',
      }));
      const profile = loadPhaseProfile('child', { phasesDir: dir });
      assert.deepStrictEqual(profile.bundleDiff, { mode: 'none' });
    });
  });

  check('loadPhaseProfile none→allow via extends → PhaseLoadError', () => {
    withTempDir(dir => {
      fs.writeFileSync(path.join(dir, 'base.json'), JSON.stringify({
        id: 'base',
        extends: null,
        scope: {},
        checks: [],
        bundleDiff: { mode: 'none' },
        acceptance: '',
      }));
      fs.writeFileSync(path.join(dir, 'child.json'), JSON.stringify({
        id: 'child',
        extends: 'base',
        scope: {},
        checks: [],
        bundleDiff: { mode: 'allow', paths: ['rules/**'] },
        acceptance: '',
      }));
      assert.throws(
        () => loadPhaseProfile('child', { phasesDir: dir }),
        err => err instanceof PhaseLoadError && err.code === 'BUNDLE_DIFF_ENLARGE'
      );
    });
  });

  check('ensureBaseBundle git error → FAIL message', () => {
    const result = ensureBaseBundle('not-a-ref-xyz', {
      repoRoot: process.cwd(),
      runGit: () => ({ status: 1, stderr: 'fatal: bad object', stdout: '' }),
    });
    assert.strictEqual(result.ok, false);
    assert.match(result.error, /bad object/);
  });

  check('worktree removed when base build fails (spawn stub)', () => {
    withTempDir(repo => {
      const { spawnSync } = require('child_process');
      const init = spawnSync('git', ['init'], { cwd: repo, encoding: 'utf8' });
      assert.strictEqual(init.status, 0);
      spawnSync('git', ['config', 'user.email', 't@example.com'], { cwd: repo });
      spawnSync('git', ['config', 'user.name', 'T'], { cwd: repo });
      fs.writeFileSync(path.join(repo, 'f.txt'), 'x\n');
      spawnSync('git', ['add', '-A'], { cwd: repo });
      spawnSync('git', ['commit', '-m', 'c'], { cwd: repo });
      const sha = spawnSync('git', ['rev-parse', 'HEAD'], { cwd: repo, encoding: 'utf8' }).stdout.trim();
      const sha8 = sha.slice(0, 8);
      const wt = worktreeDirForSha(sha8);
      const calls = [];
      const runGit = (args) => {
        calls.push(args.join(' '));
        return spawnSync('git', args, { cwd: repo, encoding: 'utf8' });
      };
      const result = ensureBaseBundle(sha, {
        repoRoot: repo,
        runGit,
        spawnNode: () => ({ status: 1, stderr: 'build boom', stdout: '' }),
      });
      assert.strictEqual(result.ok, false);
      assert.ok(calls.some(c => c.includes('worktree remove')));
      assert.ok(!fs.existsSync(wt));
    });
  });

  check('runBundleDiffStep uses injected compare (no real build)', () => {
    withTempDir(dir => {
      const baseRoot = path.join(dir, 'base-bundle');
      const headRoot = path.join(dir, 'head-bundle');
      writeFile(baseRoot, 'rules/a.mdc', 'same');
      writeFile(headRoot, 'rules/a.mdc', 'same');
      const step = runBundleDiffStep({
        base: 'abc',
        headBundleRoot: headRoot,
        bundleDiffConfig: { mode: 'none' },
        ensureBaseFn: () => ({
          ok: true,
          bundleRoot: baseRoot,
          sha: 'abc123456789',
          fromCache: true,
        }),
        compareFn: compareBundleTrees,
      });
      assert.strictEqual(step.ok, true);
      assert.match(step.details, /\+0 -0 ~0/);
    });
  });

  check('isCacheValid requires report.json', () => {
    withTempDir(dir => {
      assert.strictEqual(isCacheValid(dir), false);
      writeFile(dir, 'report.json', '{}');
      writeFile(dir, 'ecc-cursor/foo.txt', 'x');
      assert.strictEqual(isCacheValid(dir), true);
    });
  });

  console.log(`\nResults: ${passed} passed, ${failed} failed\n`);
  process.exit(failed > 0 ? 1 : 0);
}

runTests();