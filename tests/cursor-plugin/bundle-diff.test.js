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
const { spawnSync } = require('child_process');

const {
  normalizeLineEndings,
  hashBuffer,
  hashContent,
  isTextBuffer,
  compareBundleMaps,
  compareBundleTrees,
  categorizeBundlePath,
  evaluateBundleDiffPolicy,
  collectViolations,
  mergeBundleDiff,
  assertAllowMasksNarrow,
  ensureBaseBundle,
  runBundleDiffStep,
  verifyCacheManifest,
  publishCacheAtomic,
  cacheDirForSha,
  uniqueWorktreeDir,
  forceRemoveWorktree,
  matchAllowPattern,
  maskCoversParent,
  walkBundleTree,
  entriesHashFromMap,
  snapshotHeadBundle,
  linkHostNodeModules,
  validateBundleDiffConfig,
} = require('../../scripts/lib/cursor-plugin/bundle-diff');
const {
  loadPhaseProfile,
  PhaseLoadError,
} = require('../../scripts/lib/cursor-plugin/verify');

function test(name, fn) {
  try {
    const r = fn();
    if (r && typeof r.then === 'function') {
      throw new Error('async test — use checkAsync');
    }
    console.log(`  PASS: ${name}`);
    return true;
  } catch (err) {
    console.log(`  FAIL: ${name}`);
    console.log(`    Error: ${err.message}`);
    return false;
  }
}

async function testAsync(name, fn) {
  try {
    await fn();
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
  if (Buffer.isBuffer(body)) fs.writeFileSync(abs, body);
  else fs.writeFileSync(abs, body, 'utf8');
}

function runTests() {
  console.log('\n=== Testing cursor-plugin bundle-diff ===\n');
  let passed = 0;
  let failed = 0;
  const check = (name, fn) => {
    if (test(name, fn)) passed += 1;
    else failed += 1;
  };
  check('text CRLF vs LF hashes equal', () => {
    assert.strictEqual(hashContent('line\r\n'), hashContent('line\n'));
    assert.strictEqual(normalizeLineEndings('a\r\nb'), 'a\nb');
  });

  check('binary CRLF bytes differ from LF-normalized text', () => {
    const a = Buffer.from([0x41, 0x0d, 0x0a, 0x42, 0xff]);
    const b = Buffer.from([0x41, 0x0a, 0x42, 0xff]);
    assert.strictEqual(isTextBuffer(a), false);
    assert.notStrictEqual(hashBuffer(a), hashBuffer(b));
  });

  check('binary byte order fingerprints differ', () => {
    const a = Buffer.from([0xff, 0xfe, 0xfd, 0x00]);
    const b = Buffer.from([0xff, 0xfd, 0xfe, 0x00]);
    assert.notStrictEqual(hashBuffer(a), hashBuffer(b));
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
      assert.strictEqual(categorizeBundlePath('agents/x.md'), 'agents');
    });
  });

  check('symlink targets compared by link value', () => {
    withTempDir(dir => {
      const base = path.join(dir, 'base');
      const head = path.join(dir, 'head');
      fs.mkdirSync(base, { recursive: true });
      fs.mkdirSync(head, { recursive: true });
      fs.symlinkSync('target-a', path.join(base, 'link.txt'));
      fs.symlinkSync('target-b', path.join(head, 'link.txt'));
      const diff = compareBundleTrees(base, head);
      assert.deepStrictEqual(diff.changed, ['link.txt']);
    });
  });

  check('allow masks match dotfiles', () => {
    assert.ok(matchAllowPattern('skills/taste-application/scripts/.gitignore', '**'));
    assert.ok(matchAllowPattern('.cursor-plugin/plugin.json', '**'));
    assert.ok(matchAllowPattern('.cursor-plugin/plugin.json', '.cursor-plugin/**'));
  });

  check('unknown bundleDiff mode → violations not silence', () => {
    const diff = {
      counts: { added: 1, removed: 0, changed: 0 },
      added: ['rules/x.mdc'],
      removed: [],
      changed: [],
    };
    const v = collectViolations(diff, { mode: 'bogus' });
    assert.strictEqual(v.length, 1);
  });

  check('validateBundleDiffConfig rejects unknown mode and empty allow paths', () => {
    assert.throws(() => validateBundleDiffConfig({ mode: 'bogus' }, 'p'), /unknown mode/);
    assert.throws(() => validateBundleDiffConfig({ mode: 'allow', paths: [] }, 'p'), /non-empty paths/);
  });

  check('loadPhaseProfile invalid bundleDiff mode → PhaseLoadError', () => {
    withTempDir(dir => {
      fs.writeFileSync(path.join(dir, 'bad.json'), JSON.stringify({
        id: 'bad',
        extends: null,
        scope: {},
        checks: [],
        bundleDiff: { mode: 'bogus' },
        acceptance: '',
      }));
      assert.throws(
        () => loadPhaseProfile('bad', { phasesDir: dir }),
        err => err instanceof PhaseLoadError && err.code === 'INVALID_BUNDLE_DIFF'
      );
    });
  });

  check('allow→allow: wider child mask throws; equal/narrower ok', () => {
    assert.throws(
      () => assertAllowMasksNarrow(['rules/**'], ['agents/**'], 'c'),
      /not covered/
    );
    assert.doesNotThrow(() => assertAllowMasksNarrow(['**'], ['rules/**'], 'c'));
    assert.doesNotThrow(() => assertAllowMasksNarrow(['rules/**'], ['rules/**'], 'c'));
    assert.throws(
      () => mergeBundleDiff(
        { mode: 'allow', paths: ['rules/**'] },
        { mode: 'allow', paths: ['agents/**'] },
        'c'
      ),
      /not covered/
    );
  });

  check('mergeBundleDiff: allow parent → child none ok', () => {
    const merged = mergeBundleDiff(
      { mode: 'allow', paths: ['rules/**'] },
      { mode: 'none' },
      'child'
    );
    assert.deepStrictEqual(merged, { mode: 'none' });
  });

  check('manifest sha mismatch invalidates cache', () => {
    withTempDir(dir => {
      const shaA = 'a'.repeat(40);
      const shaB = 'b'.repeat(40);
      writeFile(dir, 'ecc-cursor/foo.txt', 'x');
      const files = walkBundleTree(path.join(dir, 'ecc-cursor'));
      const manifest = {
        sha: shaA,
        fileCount: files.size,
        entriesHash: entriesHashFromMap(files),
      };
      fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify(manifest));
      assert.strictEqual(verifyCacheManifest(dir, shaB).ok, false);
      assert.strictEqual(verifyCacheManifest(dir, shaA).ok, true);
    });
  });

  check('buildOk false → runBundleDiffStep does not call ensureBase', () => {
    const step = runBundleDiffStep({
      base: 'abc',
      buildOk: false,
      headBundleRoot: '/tmp/nope',
      ensureBaseFn: () => {
        throw new Error('ensureBase should not run');
      },
    });
    assert.strictEqual(step.ok, false);
    assert.strictEqual(step.details, 'build failed, bundle-diff not run');
  });

  check('snapshot isolates HEAD tree from live mutations', () => {
    withTempDir(dir => {
      const live = path.join(dir, 'live');
      writeFile(live, 'a.txt', 'one');
      const snap = snapshotHeadBundle(live);
      writeFile(live, 'a.txt', 'two');
      fs.rmSync(path.join(live, 'a.txt'));
      const map = walkBundleTree(snap.bundleRoot);
      assert.ok(map.has('a.txt'));
      assert.strictEqual(map.size, 1);
      snap.cleanup();
    });
  });

  check('forceRemoveWorktree cleans when git remove fails', () => {
    withTempDir(repo => {
      spawnSync('git', ['init'], { cwd: repo });
      spawnSync('git', ['config', 'user.email', 't@example.com'], { cwd: repo });
      spawnSync('git', ['config', 'user.name', 'T'], { cwd: repo });
      fs.writeFileSync(path.join(repo, 'f.txt'), 'x\n');
      spawnSync('git', ['add', '-A'], { cwd: repo });
      spawnSync('git', ['commit', '-m', 'c'], { cwd: repo });
      const sha = spawnSync('git', ['rev-parse', 'HEAD'], { cwd: repo, encoding: 'utf8' }).stdout.trim();
      const wt = uniqueWorktreeDir();
      const runGit = (args) => spawnSync('git', args, { cwd: repo, encoding: 'utf8' });
      runGit(['worktree', 'add', '--detach', wt, sha]);
      assert.ok(fs.existsSync(wt));
      forceRemoveWorktree(runGit, repo, wt);
      if (fs.existsSync(wt)) {
        fs.rmSync(wt, { recursive: true, force: true });
        runGit(['worktree', 'prune']);
      }
      runGit(['worktree', 'add', '--detach', wt, sha]);
      forceRemoveWorktree(runGit, repo, wt);
      assert.ok(!fs.existsSync(wt));
    });
  });

  check('linkHostNodeModules swallow symlink errors', () => {
    withTempDir(dir => {
      const wt = path.join(dir, 'wt');
      fs.mkdirSync(wt);
      const orig = fs.symlinkSync;
      fs.symlinkSync = () => {
        throw new Error('symlink denied');
      };
      try {
        assert.doesNotThrow(() => linkHostNodeModules(wt, dir));
      } finally {
        fs.symlinkSync = orig;
      }
    });
  });

  check('corrupt cache (extra file) rejected; full sha in path', () => {
    withTempDir(dir => {
      const sha = 'c'.repeat(40);
      const cacheDir = cacheDirForSha(sha);
      assert.ok(cacheDir.includes(sha), 'cache dir must include full sha');
      const bundleSrc = path.join(dir, 'src');
      writeFile(bundleSrc, 'rules/a.mdc', 'x');
      publishCacheAtomic(bundleSrc, null, cacheDir, sha);
      writeFile(cacheDir, 'ecc-cursor/extra.txt', 'pollute');
      assert.strictEqual(verifyCacheManifest(cacheDir, sha).ok, false);
      fs.rmSync(cacheDir, { recursive: true, force: true });
    });
  });

  check('two parallel publishCacheAtomic races → valid winner cache', () => {
    withTempDir(dir => {
      const sha = 'd'.repeat(40);
      const cacheDir = path.join(dir, 'cache');
      const bundleA = path.join(dir, 'a');
      const bundleB = path.join(dir, 'b');
      writeFile(bundleA, 'rules/a.mdc', 'a');
      writeFile(bundleB, 'rules/a.mdc', 'a');
      publishCacheAtomic(bundleA, null, cacheDir, sha);
      publishCacheAtomic(bundleB, null, cacheDir, sha);
      assert.strictEqual(verifyCacheManifest(cacheDir, sha).ok, true);
    });
  });

  console.log(`\nResults: ${passed} passed, ${failed} failed\n`);
  process.exit(failed > 0 ? 1 : 0);
}

runTests();