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
const { spawnSync, spawn } = require('child_process');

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
  rmDirQuiet,
  forceRemoveWorktree,
  matchAllowPattern,
  maskCoversParent,
  walkBundleTree,
  entriesHashFromMap,
  snapshotHeadBundle,
  linkHostNodeModules,
  validateBundleDiffConfig,
  formatBuildFailure,
  pruneOrphanBundleTempDirs,
  pruneOrphanBundleWorktreeRegistrations,
  resolveBaseSha,
  isProcessAlive,
} = require('../../scripts/lib/cursor-plugin/bundle-diff');
const {
  loadPhaseProfile,
  PhaseLoadError,
} = require('../../scripts/lib/cursor-plugin/verify');
const { runGit: runGitDefault } = require('../../scripts/lib/cursor-plugin/git-paths');

const REPO_ROOT = path.resolve(__dirname, '..', '..');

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

function withStderr(fn) {
  const lines = [];
  const orig = console.error;
  console.error = (...args) => {
    lines.push(args.map(a => String(a)).join(' '));
  };
  try {
    return { code: fn(), text: lines.join('\n') };
  } finally {
    console.error = orig;
  }
}

function headSnapDirs() {
  return fs.readdirSync('/tmp').filter(n => n.startsWith('ecc-bundle-head-'));
}

function gitIn(repo, args) {
  const r = runGitDefault(args, repo);
  if (r.status !== 0) {
    throw new Error(`git ${args.join(' ')}: ${(r.stderr || r.stdout || '').trim()}`);
  }
  return (r.stdout || '').trim();
}

function initTestRepo(dir) {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'README'), 'init\n');
  gitIn(dir, ['init', '-b', 'main']);
  gitIn(dir, ['add', 'README']);
  gitIn(dir, ['commit', '-m', 'init']);
}

function findWorktreeLockedFile(repoRoot, wtPath) {
  const gitDir = path.join(repoRoot, '.git');
  const ids = fs.readdirSync(path.join(gitDir, 'worktrees'));
  const wtGit = path.join(wtPath, '.git');
  for (const id of ids) {
    const admin = path.join(gitDir, 'worktrees', id);
    const gitdirFile = path.join(admin, 'gitdir');
    if (!fs.existsSync(gitdirFile)) continue;
    if (fs.readFileSync(gitdirFile, 'utf8').trim() === wtGit) {
      return path.join(admin, 'locked');
    }
  }
  return null;
}

function writeFile(dir, rel, body) {
  const abs = path.join(dir, rel);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  if (Buffer.isBuffer(body)) fs.writeFileSync(abs, body);
  else fs.writeFileSync(abs, body, 'utf8');
}

async function runTests() {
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

  check('maskCoversParent conservative cases', () => {
    const { maskCoversParent } = require('../../scripts/lib/cursor-plugin/bundle-diff');
    assert.throws(
      () => assertAllowMasksNarrow(['rules/*'], ['rules/foo/**'], 'c'),
      /not covered/
    );
    assert.throws(
      () => assertAllowMasksNarrow(['*'], ['rules/**'], 'c'),
      /not covered/
    );
    assert.throws(
      () => assertAllowMasksNarrow(['rule*'], ['rules/**'], 'c'),
      /not covered/
    );
    assert.throws(
      () => assertAllowMasksNarrow(['rules/*.md'], ['rules/foo/bar.md'], 'c'),
      /not covered/
    );
    assert.throws(
      () => assertAllowMasksNarrow(['skills/foo/**'], ['skills/**'], 'c'),
      /not covered/
    );
    assert.doesNotThrow(() => assertAllowMasksNarrow(['rules/**'], ['rules/foo/**'], 'c'));
    assert.doesNotThrow(() => assertAllowMasksNarrow(['rules/**'], ['rules/**'], 'c'));
    assert.strictEqual(maskCoversParent('rules/**', 'rules/foo/**'), true);
    assert.strictEqual(maskCoversParent('rules/*', 'rules/foo/**'), false);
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
      const snap = snapshotHeadBundle(live, { expectedFileCount: 1 });
      assert.strictEqual(snap.ok, true);
      writeFile(live, 'a.txt', 'two');
      fs.rmSync(path.join(live, 'a.txt'));
      const map = walkBundleTree(snap.bundleRoot);
      assert.ok(map.has('a.txt'));
      assert.strictEqual(map.size, 1);
      snap.cleanup();
    });
  });

  check('snapshot file count mismatch → parallel build message not false diff', () => {
    withTempDir(dir => {
      const live = path.join(dir, 'live');
      writeFile(live, 'a.txt', 'one');
      const snap = snapshotHeadBundle(live, { expectedFileCount: 2 });
      assert.strictEqual(snap.ok, false);
      assert.match(snap.details, /parallel build/);
      const step = runBundleDiffStep({
        base: 'abc',
        buildOk: true,
        headSnapshotError: snap.details,
        headBundleRoot: null,
        ensureBaseFn: () => ({ ok: true, bundleRoot: '/x', sha: 'a' }),
      });
      assert.strictEqual(step.ok, false);
      assert.match(step.details, /parallel build/);
    });
  });

  check('child process snapshot cleanup leaves no ecc-bundle-head dirs', () => {
    const lib = path.join(__dirname, '../../scripts/lib/cursor-plugin/bundle-diff.js');
    const src = fs.mkdtempSync(path.join(os.tmpdir(), 'ecc-snap-src-'));
    fs.writeFileSync(path.join(src, 'a.txt'), 'one');
    const before = new Set(headSnapDirs());
    let child;
    try {
      child = spawnSync(process.execPath, [
        '-e',
        `const fs=require('fs');
         const {snapshotHeadBundle}=require(${JSON.stringify(lib)});
         const s=snapshotHeadBundle(${JSON.stringify(src)},{expectedFileCount:1});
         if(!s.ok||!s.destRoot){process.stderr.write(String(s.details||'no snap')); process.exit(2);}
         if(!fs.existsSync(s.bundleRoot)){process.stderr.write('missing bundle'); process.exit(3);}
         process.stdout.write(s.destRoot+'\\n');
         s.cleanup();
         if(fs.existsSync(s.destRoot)){process.stderr.write('cleanup failed'); process.exit(4);}
         process.exit(0);`,
      ], { encoding: 'utf8' });
    } finally {
      fs.rmSync(src, { recursive: true, force: true });
    }
    assert.strictEqual(child.status, 0, `status ${child.status} stderr=${child.stderr} stdout=${child.stdout}`);
    const dest = (child.stdout || '').trim();
    assert.ok(dest.includes('ecc-bundle-head-'), dest);
    assert.ok(!fs.existsSync(dest), dest);
    const leaked = headSnapDirs().filter(n => !before.has(n));
    assert.strictEqual(leaked.length, 0, `leaked: ${leaked.join(', ')}`);
  });

  check('runBundleDiffCli cleans head snapshot on failure (no process.exit)', () => {
    const { runBundleDiffCli } = require('../../scripts/cursor-plugin/bundle-diff');
    const destRoot = `/tmp/ecc-bundle-head-${process.pid}-clifail`;
    const reportPath = path.join(os.tmpdir(), `ecc-cli-report-${process.pid}.json`);
    fs.rmSync(destRoot, { recursive: true, force: true });
    fs.writeFileSync(reportPath, JSON.stringify({ counts: { files: 1 } }));
    let created = false;
    try {
      const captured = withStderr(() => runBundleDiffCli(
        ['node', 'bundle-diff.js', '--base', 'HEAD'],
        {
          pruneOrphanBundleTempDirs: () => [],
          spawnNodeBuild: () => ({ status: 0, stdout: '', stderr: '' }),
          reportPath,
          snapshotHeadBundle() {
            created = true;
            fs.mkdirSync(destRoot, { recursive: true });
            return {
              ok: true,
              bundleRoot: destRoot,
              destRoot,
              cleanup() {
                fs.rmSync(destRoot, { recursive: true, force: true });
              },
            };
          },
          ensureBaseBundle: () => ({ ok: false, error: 'base build exploded' }),
        }
      ));
      assert.strictEqual(created, true, 'failure must happen after snapshotHeadBundle');
      assert.strictEqual(captured.code, 1);
      assert.ok(captured.text.includes('build failed'), captured.text);
      assert.ok(!captured.text.includes('    at '), captured.text);
      assert.ok(!fs.existsSync(destRoot), `head snapshot still present: ${destRoot}`);
    } finally {
      fs.rmSync(destRoot, { recursive: true, force: true });
      fs.rmSync(reportPath, { force: true });
    }
  });

  check('runBundleDiffCli rejects empty --base with one line', () => {
    const { runBundleDiffCli } = require('../../scripts/cursor-plugin/bundle-diff');
    const argvs = [
      ['node', 'bundle-diff.js', '--base', ''],
      ['node', 'bundle-diff.js', '--base='],
      ['node', 'bundle-diff.js', '--base'],
    ];
    for (const argv of argvs) {
      const captured = withStderr(() => runBundleDiffCli(argv, {
        pruneOrphanBundleTempDirs: () => [],
        spawnNodeBuild() { throw new Error('spawn should not run'); },
      }));
      assert.strictEqual(captured.code, 1, argv.join(' '));
      assert.strictEqual(captured.text.trim(), 'base ref is empty', captured.text);
      assert.strictEqual(
        captured.text.split(/\n/).filter(line => line.trim()).length,
        1,
        captured.text
      );
    }
  });

  check('runBundleDiffCli ignores prune errors and still reports the base ref', () => {
    const { runBundleDiffCli } = require('../../scripts/cursor-plugin/bundle-diff');
    let pruned = false;
    const captured = withStderr(() => runBundleDiffCli(
      ['node', 'bundle-diff.js', '--base', 'nosuchref-prune-boom'],
      {
        pruneOrphanBundleTempDirs() {
          pruned = true;
          throw new Error('PRUNE_BOOM');
        },
      }
    ));
    assert.strictEqual(pruned, true);
    assert.strictEqual(captured.code, 1);
    assert.strictEqual(captured.text.trim(), 'base ref not found: nosuchref-prune-boom');
    assert.ok(!captured.text.includes('PRUNE_BOOM'), captured.text);
  });

  check('runBundleDiffCli removes a dead-pid orphan head dir at start', () => {
    const { runBundleDiffCli } = require('../../scripts/cursor-plugin/bundle-diff');
    const full = '/tmp/ecc-bundle-head-2147483646-cli-orphan';
    fs.rmSync(full, { recursive: true, force: true });
    fs.mkdirSync(full, { recursive: true });
    try {
      const captured = withStderr(() => runBundleDiffCli(
        ['node', 'bundle-diff.js', '--base', 'nosuchref-orphan-cli']
      ));
      assert.strictEqual(captured.code, 1);
      assert.strictEqual(captured.text.trim(), 'base ref not found: nosuchref-orphan-cli');
      assert.ok(!fs.existsSync(full), 'orphan head dir removed');
    } finally {
      fs.rmSync(full, { recursive: true, force: true });
    }
  });

  check('resolveBaseSha returns one-line error for missing ref', () => {
    const res = resolveBaseSha('nosuchref', REPO_ROOT);
    assert.strictEqual(res.ok, false);
    assert.strictEqual(res.error, 'base ref not found: nosuchref');
  });

  check('resolveBaseSha uses rev-parse --verify --end-of-options ref^{commit}', () => {
    let seen = null;
    const sha = 'ab'.repeat(20);
    const res = resolveBaseSha('HEAD', REPO_ROOT, (args) => {
      seen = args;
      return { status: 0, stdout: `${sha}\n`, stderr: '' };
    });
    assert.deepStrictEqual(seen, [
      'rev-parse', '--verify', '--end-of-options', 'HEAD^{commit}',
    ]);
    assert.strictEqual(res.ok, true);
    assert.strictEqual(res.sha, sha);
  });

  check('forceRemoveWorktree falls back when git worktree remove returns non-zero', () => {
    withTempDir(repo => {
      const wt = path.join(repo, 'wt');
      fs.mkdirSync(wt);
      fs.writeFileSync(path.join(wt, 'keep.txt'), 'x');
      const calls = [];
      const runGit = (args) => {
        calls.push(args.join(' '));
        if (args[0] === 'worktree' && args[1] === 'remove') {
          return { status: 1, stdout: '', stderr: 'remove failed' };
        }
        return { status: 0, stdout: '', stderr: '' };
      };
      assert.ok(fs.existsSync(wt));
      forceRemoveWorktree(runGit, repo, wt);
      assert.ok(calls.some(c => c.includes('worktree remove')));
      assert.ok(calls.filter(c => c.includes('worktree prune')).length >= 2);
      assert.ok(!fs.existsSync(wt));
    });
  });

  check('linkHostNodeModules swallow symlink errors', () => {
    withTempDir(dir => {
      const wt = path.join(dir, 'wt');
      fs.mkdirSync(wt);
      fs.mkdirSync(path.join(dir, 'node_modules'));
      let symlinkCalled = false;
      const orig = fs.symlinkSync;
      fs.symlinkSync = (...args) => {
        symlinkCalled = true;
        throw new Error('symlink denied');
      };
      try {
        assert.doesNotThrow(() => linkHostNodeModules(wt, dir));
        assert.strictEqual(symlinkCalled, true, 'must reach symlinkSync');
      } finally {
        fs.symlinkSync = orig;
      }
    });
  });

  check('corrupt cache same file count → republish replaces invalid winner', () => {
    withTempDir(dir => {
      const sha = 'e'.repeat(40);
      const cacheDir = path.join(dir, 'cache');
      const bundleV1 = path.join(dir, 'v1');
      const bundleV2 = path.join(dir, 'v2');
      writeFile(bundleV1, 'rules/a.mdc', 'v1');
      publishCacheAtomic(bundleV1, null, cacheDir, sha);
      writeFile(path.join(cacheDir, 'ecc-cursor'), 'rules/a.mdc', 'tampered');
      assert.strictEqual(verifyCacheManifest(cacheDir, sha).ok, false);
      writeFile(bundleV2, 'rules/a.mdc', 'v1-restored');
      publishCacheAtomic(bundleV2, null, cacheDir, sha);
      assert.strictEqual(verifyCacheManifest(cacheDir, sha).ok, true);
      rmDirQuiet(cacheDir);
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

  check('formatBuildFailure keeps ENOTEMPTY line and drops the node stack', () => {
    const stderr = [
      'node:fs:1241',
      '  throw err;',
      '  ^',
      "Error: ENOTEMPTY: directory not empty, rm '/tmp/ecc'",
      '    at Object.rmSync (node:fs:1241:18)',
      '    at build (/repo/scripts/cursor-plugin/build.js:1012:6)',
    ].join('\n');
    const msg = formatBuildFailure(stderr);
    assert.ok(msg.includes('build failed'), msg);
    assert.ok(msg.includes('parallel'), msg);
    assert.ok(msg.includes('ENOTEMPTY'), msg);
    assert.ok(!msg.includes('    at '), msg);
    const err = new Error("ENOTEMPTY: directory not empty, rm '/tmp/ecc'");
    err.stack = `${err.message}\n    at Object.rmSync (node:fs:1:1)`;
    const fromErr = formatBuildFailure(err);
    assert.ok(fromErr.includes('build failed') && fromErr.includes('parallel'), fromErr);
    assert.ok(!fromErr.includes('    at '), fromErr);
  });

  check('mergeBundleDiff none → allow throws widens', () => {
    assert.throws(
      () => mergeBundleDiff(
        { mode: 'none' },
        { mode: 'allow', paths: ['rules/**'] },
        'child'
      ),
      /widens/
    );
  });

  check('snapshot cpSync throw → parallel build message and dest removed', () => {
    withTempDir(dir => {
      const live = path.join(dir, 'live');
      writeFile(live, 'a.txt', 'one');
      const destRoot = path.join(dir, 'snap-out');
      const snap = snapshotHeadBundle(live, {
        destRoot,
        expectedFileCount: 1,
        cpSync() {
          const err = new Error('ENOTEMPTY: directory not empty');
          err.code = 'ENOTEMPTY';
          throw err;
        },
      });
      assert.strictEqual(snap.ok, false);
      assert.match(snap.details, /parallel build/);
      assert.ok(!fs.existsSync(destRoot));
    });
  });

  check('snapshot live change during cpSync → parallel build message and dest removed', () => {
    withTempDir(dir => {
      const live = path.join(dir, 'live');
      writeFile(live, 'a.txt', 'one');
      const destRoot = path.join(dir, 'snap-out');
      const snap = snapshotHeadBundle(live, {
        destRoot,
        expectedFileCount: 1,
        cpSync(src, dest, opts) {
          fs.cpSync(src, dest, opts);
          fs.writeFileSync(path.join(src, 'a.txt'), 'changed-after-copy');
        },
      });
      assert.strictEqual(snap.ok, false);
      assert.match(snap.details, /parallel build/);
      assert.ok(!fs.existsSync(destRoot));
    });
  });

  check('CLI build throw ENOTEMPTY exits 1 without stack or snapshot', () => {
    const { runBundleDiffCli } = require('../../scripts/cursor-plugin/bundle-diff');
    const before = headSnapDirs();
    let snapped = false;
    const err = new Error("ENOTEMPTY: directory not empty, rm '/tmp/bundle'");
    err.code = 'ENOTEMPTY';
    err.stack = `${err.message}\n    at Object.rmSync (node:fs:1012:6)\n    at build (build.js:1012:3)`;
    const captured = withStderr(() => runBundleDiffCli(
      ['node', 'bundle-diff.js', '--base', '9f25e3f2'],
      {
        spawnNodeBuild() { throw err; },
        snapshotHeadBundle() { snapped = true; return { ok: true, cleanup() {} }; },
      }
    ));
    assert.strictEqual(captured.code, 1);
    assert.ok(captured.text.includes('build failed'), captured.text);
    assert.ok(captured.text.includes('parallel'), captured.text);
    assert.ok(!captured.text.includes('    at '), captured.text);
    assert.strictEqual(snapped, false);
    const leaked = headSnapDirs().filter(n => !before.includes(n));
    assert.strictEqual(leaked.length, 0, leaked.join(', '));
  });

  check('CLI build non-zero exits 1 without stack or snapshot', () => {
    const { runBundleDiffCli } = require('../../scripts/cursor-plugin/bundle-diff');
    const before = headSnapDirs();
    let snapped = false;
    const stderr = [
      'node:fs:1241',
      "Error: ENOTEMPTY: directory not empty, rm '/tmp/bundle'",
      '    at Object.rmSync (node:fs:1241:18)',
      '    at build (/repo/scripts/cursor-plugin/build.js:1012:6)',
    ].join('\n');
    const captured = withStderr(() => runBundleDiffCli(
      ['node', 'bundle-diff.js', '--base', '9f25e3f2'],
      {
        spawnNodeBuild: () => ({ status: 1, stdout: '', stderr }),
        snapshotHeadBundle() { snapped = true; return { ok: true, cleanup() {} }; },
      }
    ));
    assert.strictEqual(captured.code, 1);
    assert.ok(captured.text.includes('build failed'), captured.text);
    assert.ok(captured.text.includes('parallel'), captured.text);
    assert.ok(!captured.text.includes('    at '), captured.text);
    assert.strictEqual(snapped, false);
    const leaked = headSnapDirs().filter(n => !before.includes(n));
    assert.strictEqual(leaked.length, 0, leaked.join(', '));
  });

  check('CLI missing or invalid report.json fails before snapshot', () => {
    const { runBundleDiffCli } = require('../../scripts/cursor-plugin/bundle-diff');
    withTempDir(dir => {
      const argv = ['node', 'bundle-diff.js', '--base', '9f25e3f2'];
      const spawnNodeBuild = () => ({ status: 0, stdout: '', stderr: '' });
      let snapped = false;
      const snapshotHeadBundle = () => {
        snapped = true;
        return { ok: true, cleanup() {} };
      };
      const missing = withStderr(() => runBundleDiffCli(argv, {
        spawnNodeBuild,
        snapshotHeadBundle,
        reportPath: path.join(dir, 'missing-report.json'),
      }));
      assert.strictEqual(missing.code, 1);
      assert.ok(missing.text.includes('build failed'), missing.text);
      assert.ok(/report\.json/.test(missing.text), missing.text);
      assert.ok(/file count/.test(missing.text), missing.text);
      assert.ok(!missing.text.includes('    at '), missing.text);
      assert.strictEqual(snapped, false);

      const badPath = path.join(dir, 'report.json');
      fs.writeFileSync(badPath, '{not json');
      const invalid = withStderr(() => runBundleDiffCli(argv, {
        spawnNodeBuild,
        snapshotHeadBundle,
        reportPath: badPath,
      }));
      assert.strictEqual(invalid.code, 1);
      assert.ok(/invalid JSON/.test(invalid.text), invalid.text);
      assert.ok(!invalid.text.includes('    at '), invalid.text);
      assert.strictEqual(snapped, false);

      fs.writeFileSync(badPath, JSON.stringify({ counts: {} }));
      const noCount = withStderr(() => runBundleDiffCli(argv, {
        spawnNodeBuild,
        snapshotHeadBundle,
        reportPath: badPath,
      }));
      assert.strictEqual(noCount.code, 1);
      assert.ok(/counts\.files/.test(noCount.text), noCount.text);
      assert.strictEqual(snapped, false);
    });
  });

  check('publishCacheAtomic ENOENT on trash rename → reuse valid peer cache', () => {
    withTempDir(dir => {
      const sha = 'd'.repeat(40);
      const cacheDir = path.join(dir, 'cache');
      const bundleA = path.join(dir, 'a');
      const bundleB = path.join(dir, 'b');
      writeFile(bundleA, 'rules/a.mdc', 'peer');
      writeFile(bundleB, 'rules/a.mdc', 'peer');
      publishCacheAtomic(bundleA, null, cacheDir, sha);
      fs.writeFileSync(path.join(cacheDir, 'ecc-cursor', 'rules/a.mdc'), 'tampered');
      assert.strictEqual(verifyCacheManifest(cacheDir, sha).ok, false);
      let trashRenames = 0;
      const origRename = fs.renameSync;
      fs.renameSync = (from, to) => {
        if (String(to).includes('.trash-')) {
          trashRenames += 1;
          if (trashRenames === 1) {
            const saved = fs.renameSync;
            fs.renameSync = origRename;
            publishCacheAtomic(bundleA, null, cacheDir, sha);
            fs.renameSync = saved;
            const err = new Error('ENOENT rename trash');
            err.code = 'ENOENT';
            throw err;
          }
        }
        return origRename(from, to);
      };
      try {
        publishCacheAtomic(bundleB, null, cacheDir, sha);
        assert.strictEqual(verifyCacheManifest(cacheDir, sha).ok, true);
      } finally {
        fs.renameSync = origRename;
      }
    });
  });

  check('ensureBaseBundle base build failure is one line via formatBuildFailure', () => {
    const stderr = [
      "Error: boom",
      '    at Object.rmSync (node:fs:1:1)',
    ].join('\n');
    const wtDir = path.join(os.tmpdir(), `ecc-bundle-base-test-${process.pid}`);
    rmDirQuiet(wtDir);
    const res = ensureBaseBundle('deadbeef', {
      repoRoot: path.join(__dirname, '..', '..'),
      worktreeDir: wtDir,
      cacheDir: path.join(os.tmpdir(), `ecc-bundle-cache-${'f'.repeat(40)}-test`),
      runGit(args) {
        const cmd = args.join(' ');
        if (cmd.includes('rev-parse')) {
          return { status: 0, stdout: `${'f'.repeat(40)}\n`, stderr: '' };
        }
        if (cmd.includes('worktree add')) {
          fs.mkdirSync(wtDir, { recursive: true });
          return { status: 0, stdout: '', stderr: '' };
        }
        if (cmd.includes('worktree')) {
          return { status: 0, stdout: '', stderr: '' };
        }
        return { status: 0, stdout: '', stderr: '' };
      },
      spawnNode() {
        return { status: 1, stdout: '', stderr };
      },
    });
    rmDirQuiet(wtDir);
    assert.strictEqual(res.ok, false);
    assert.ok(res.error.includes('build failed'), res.error);
    assert.ok(!res.error.includes('    at '), res.error);
  });

  check('pruneOrphanBundleTempDirs unlinks base symlink without removing live worktree', () => {
    if (process.platform === 'win32') {
      console.log('  SKIP: symlink base temp (Windows)');
      return;
    }
    const deadPid = 2147483646;
    withTempDir(tmpRoot => {
      const repo = path.join(tmpRoot, 'repo');
      initTestRepo(repo);
      const liveWt = path.join(tmpRoot, 'live-wt');
      gitIn(repo, ['worktree', 'add', liveWt]);
      const evil = path.join(tmpRoot, `ecc-bundle-base-${deadPid}-evil`);
      fs.symlinkSync(liveWt, evil, 'dir');
      const runGit = args => runGitDefault(args, repo);
      pruneOrphanBundleTempDirs({ tmpRoot, repoRoot: repo, runGit });
      assert.ok(fs.existsSync(liveWt), 'live worktree dir');
      assert.ok(gitIn(repo, ['worktree', 'list']).includes(liveWt));
      assert.ok(!fs.existsSync(evil));
      gitIn(repo, ['worktree', 'remove', '-f', liveWt]);
    });
  });

  check('pruneOrphanBundleTempDirs unlinks head symlink without deleting target', () => {
    if (process.platform === 'win32') {
      console.log('  SKIP: symlink head temp (Windows)');
      return;
    }
    const deadPid = 2147483646;
    withTempDir(tmpRoot => {
      const target = path.join(tmpRoot, 'head-target');
      fs.mkdirSync(target);
      fs.writeFileSync(path.join(target, 'keep.txt'), 'x');
      const link = path.join(tmpRoot, `ecc-bundle-head-${deadPid}-link`);
      fs.symlinkSync(target, link, 'dir');
      const repo = path.join(tmpRoot, 'repo');
      initTestRepo(repo);
      pruneOrphanBundleTempDirs({
        tmpRoot,
        repoRoot: repo,
        runGit: args => runGitDefault(args, repo),
      });
      assert.ok(fs.existsSync(path.join(target, 'keep.txt')));
      assert.ok(!fs.existsSync(link));
    });
  });

  check('pruneOrphanBundleWorktreeRegistrations parses -z worktree path with embedded newline', () => {
    const deadPid = 2147483646;
    const tmpRoot = '/tmp';
    const evilPath = `${tmpRoot}/ecc-bundle-base-${deadPid}-zz\nTAIL`;
    const stdout = `worktree ${evilPath}\0HEAD ${'a'.repeat(40)}\0\0`;
    let removedPath = null;
    const runGit = (args) => {
      const cmd = args.join(' ');
      if (cmd.includes('worktree list') && cmd.includes('-z')) {
        return { status: 0, stdout, stderr: '' };
      }
      if (args[0] === 'worktree' && args[1] === 'remove') {
        removedPath = args[args.length - 1];
        return { status: 0, stdout: '', stderr: '' };
      }
      if (args[0] === 'worktree' && args[1] === 'prune') {
        return { status: 0, stdout: '', stderr: '' };
      }
      return { status: 0, stdout: '', stderr: '' };
    };
    pruneOrphanBundleWorktreeRegistrations(runGit, REPO_ROOT, tmpRoot);
    assert.strictEqual(removedPath, evilPath);
  });

  check('pruneOrphanBundleWorktreeRegistrations matches tmpRoot with a trailing slash', () => {
    const deadPid = 2147483646;
    const evilPath = `/tmp/ecc-bundle-base-${deadPid}-trail`;
    const stdout = `worktree ${evilPath}\0HEAD ${'a'.repeat(40)}\0\0`;
    let removedPath = null;
    const runGit = (args) => {
      if (args[0] === 'worktree' && args[1] === 'list') {
        return { status: 0, stdout, stderr: '' };
      }
      if (args[0] === 'worktree' && args[1] === 'remove') {
        removedPath = args[args.length - 1];
        return { status: 0, stdout: '', stderr: '' };
      }
      return { status: 0, stdout: '', stderr: '' };
    };
    pruneOrphanBundleWorktreeRegistrations(runGit, REPO_ROOT, '/tmp/');
    assert.strictEqual(removedPath, evilPath);
  });

  check('pruneOrphanBundleTempDirs removes dead-pid worktree when path has spaces', () => {
    const deadPid = 2147483646;
    withTempDir(tmpRoot => {
      const repo = path.join(tmpRoot, 'repo');
      initTestRepo(repo);
      const wtPath = path.join(tmpRoot, `ecc-bundle-base-${deadPid}-has space`);
      gitIn(repo, ['worktree', 'add', '--detach', wtPath]);
      fs.rmSync(wtPath, { recursive: true, force: true });
      const runGit = args => runGitDefault(args, repo);
      pruneOrphanBundleTempDirs({ tmpRoot, repoRoot: repo, runGit });
      const list = gitIn(repo, ['worktree', 'list']);
      assert.ok(!list.includes(wtPath), list);
    });
  });

  check('pruneOrphanBundleTempDirs removes initializing-locked worktree when dir is gone', () => {
    const deadPid = 2147483646;
    withTempDir(tmpRoot => {
      const repo = path.join(tmpRoot, 'repo');
      initTestRepo(repo);
      const wtPath = path.join(tmpRoot, `ecc-bundle-base-${deadPid}-stale`);
      gitIn(repo, ['worktree', 'add', wtPath]);
      const locked = findWorktreeLockedFile(repo, wtPath);
      assert.ok(locked, 'worktree admin locked file');
      fs.writeFileSync(locked, 'initializing\n');
      fs.rmSync(wtPath, { recursive: true, force: true });
      const runGit = args => runGitDefault(args, repo);
      pruneOrphanBundleTempDirs({ tmpRoot, repoRoot: repo, runGit });
      const list = gitIn(repo, ['worktree', 'list']);
      assert.ok(!list.includes(wtPath), list);
    });
  });

  check('pruneOrphanBundleTempDirs keeps live-pid base worktree on disk and in git worktree list', () => {
    withTempDir(tmpRoot => {
      const repo = path.join(tmpRoot, 'repo');
      initTestRepo(repo);
      const deadPid = 2147483646;
      const deadWt = path.join(tmpRoot, `ecc-bundle-base-${deadPid}-gone`);
      const liveWt = path.join(tmpRoot, `ecc-bundle-base-${process.pid}-keep`);
      gitIn(repo, ['worktree', 'add', deadWt]);
      gitIn(repo, ['worktree', 'add', liveWt]);
      fs.rmSync(deadWt, { recursive: true, force: true });
      const runGit = args => runGitDefault(args, repo);
      pruneOrphanBundleTempDirs({ tmpRoot, repoRoot: repo, runGit });
      const list = gitIn(repo, ['worktree', 'list']);
      assert.ok(!list.includes(deadWt), list);
      assert.ok(fs.existsSync(liveWt));
      assert.ok(list.includes(liveWt), list);
      gitIn(repo, ['worktree', 'remove', '-f', liveWt]);
    });
  });

  check('pruneOrphanBundleTempDirs skips base name when lstat races ENOENT', () => {
    const deadPid = 2147483646;
    withTempDir(tmpRoot => {
      const baseName = `ecc-bundle-base-${deadPid}-gone`;
      const full = path.join(tmpRoot, baseName);
      fs.writeFileSync(full, 'placeholder');
      let worktreeRemoveCalls = 0;
      const runGit = (args) => {
        if (args[0] === 'worktree' && args[1] === 'remove') worktreeRemoveCalls += 1;
        return { status: 0, stdout: '', stderr: '' };
      };
      const err = new Error(`ENOENT ${full}`);
      err.code = 'ENOENT';
      const removed = pruneOrphanBundleTempDirs({
        tmpRoot,
        repoRoot: tmpRoot,
        runGit,
        lstat: (p) => {
          if (p === full) throw err;
          return fs.lstatSync(p);
        },
      });
      assert.strictEqual(worktreeRemoveCalls, 0);
      assert.ok(!removed.includes(full), 'missing base path must not be reported removed');
      assert.ok(
        fs.existsSync(full),
        'placeholder must remain when lstat races ENOENT (skip, not forceRemoveWorktree)',
      );
    });
  });

  check('pruneOrphanBundleTempDirs skips head name when lstat races ENOENT', () => {
    const deadPid = 2147483646;
    withTempDir(tmpRoot => {
      const headName = `ecc-bundle-head-${deadPid}-gone`;
      const full = path.join(tmpRoot, headName);
      fs.writeFileSync(full, 'placeholder');
      const err = new Error(`ENOENT ${full}`);
      err.code = 'ENOENT';
      const removed = pruneOrphanBundleTempDirs({
        tmpRoot,
        repoRoot: tmpRoot,
        runGit: () => ({ status: 0, stdout: '', stderr: '' }),
        lstat: (p) => {
          if (p === full) throw err;
          return fs.lstatSync(p);
        },
      });
      assert.ok(!removed.includes(full), 'missing head path must not be reported removed');
      assert.ok(fs.existsSync(full), 'placeholder must remain when head lstat races ENOENT');
    });
  });

  check('pruneOrphanBundleTempDirs ignores ENOENT while unlinking a symlink', () => {
    if (process.platform === 'win32') {
      console.log('  SKIP: symlink ENOENT race (Windows)');
      return;
    }
    const deadPid = 2147483646;
    withTempDir(tmpRoot => {
      const target = path.join(tmpRoot, 'target');
      fs.mkdirSync(target);
      const headLink = path.join(tmpRoot, `ecc-bundle-head-${deadPid}-race`);
      const baseLink = path.join(tmpRoot, `ecc-bundle-base-${deadPid}-race`);
      const wtLink = path.join(tmpRoot, `ecc-bundle-base-${deadPid}-wtlink`);
      fs.symlinkSync(target, headLink);
      fs.symlinkSync(target, baseLink);
      fs.symlinkSync(target, wtLink);
      const orig = fs.unlinkSync;
      let unlinks = 0;
      fs.unlinkSync = (p) => {
        unlinks += 1;
        const err = new Error(`ENOENT: ${p}`);
        err.code = 'ENOENT';
        throw err;
      };
      const runGit = () => ({ status: 0, stdout: '', stderr: '' });
      try {
        assert.doesNotThrow(() => pruneOrphanBundleTempDirs({
          tmpRoot,
          repoRoot: tmpRoot,
          runGit,
        }));
        assert.doesNotThrow(() => forceRemoveWorktree(runGit, tmpRoot, wtLink));
      } finally {
        fs.unlinkSync = orig;
      }
      assert.ok(unlinks >= 3, `unlinkSync calls: ${unlinks}`);
    });
  });

  check('isProcessAlive treats non-ESRCH and out-of-range pids as live', () => {
    const origKill = process.kill;
    const throwCode = (code) => {
      const err = new Error(code);
      err.code = code;
      throw err;
    };
    try {
      process.kill = () => throwCode('ESRCH');
      assert.strictEqual(isProcessAlive(2147483648), true);
      assert.strictEqual(isProcessAlive(123456), false);
      process.kill = () => throwCode('EINVAL');
      assert.strictEqual(isProcessAlive(123456), true);
      process.kill = () => throwCode('EPERM');
      assert.strictEqual(isProcessAlive(123456), true);
    } finally {
      process.kill = origKill;
    }
    assert.strictEqual(isProcessAlive(2147483648), true);
    withTempDir(tmpRoot => {
      const headDir = path.join(tmpRoot, 'ecc-bundle-head-2147483648-outofrange');
      fs.mkdirSync(headDir);
      const removed = pruneOrphanBundleTempDirs({
        tmpRoot,
        repoRoot: tmpRoot,
        runGit: () => ({ status: 0, stdout: '', stderr: '' }),
      });
      assert.ok(!removed.includes(headDir));
      assert.ok(fs.existsSync(headDir));
    });
  });

  check('pruneOrphanBundleTempDirs removes dead pid only', () => {
    withTempDir(tmpRoot => {
      const deadPid = 2147483646;
      assert.strictEqual(isProcessAlive(deadPid), false);
      const headDir = path.join(tmpRoot, `ecc-bundle-head-${deadPid}-deadbeef`);
      const liveDir = path.join(tmpRoot, `ecc-bundle-head-${process.pid}-cafe`);
      fs.mkdirSync(headDir);
      fs.mkdirSync(liveDir);
      fs.writeFileSync(path.join(headDir, 'marker'), 'x');
      fs.writeFileSync(path.join(liveDir, 'marker'), 'y');
      const runGit = () => ({ status: 0, stdout: '', stderr: '' });
      const removed = pruneOrphanBundleTempDirs({ tmpRoot, repoRoot: tmpRoot, runGit });
      assert.ok(removed.some(p => p === headDir));
      assert.ok(!fs.existsSync(headDir));
      assert.ok(fs.existsSync(liveDir));
      rmDirQuiet(liveDir);
    });
  });

  if (await testAsync('two parallel publishCacheAtomic races (spawn) → valid winner cache', () => new Promise((resolve, reject) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ecc-bundle-diff-race-'));
    const sha = 'd'.repeat(40);
    const cacheDir = path.join(dir, 'cache');
    const bundleA = path.join(dir, 'a');
    const bundleB = path.join(dir, 'b');
    writeFile(bundleA, 'rules/a.mdc', 'race');
    writeFile(bundleB, 'rules/a.mdc', 'race');
    const lib = require.resolve('../../scripts/lib/cursor-plugin/bundle-diff');
    const childJs = `
      const { publishCacheAtomic } = require(${JSON.stringify(lib)});
      publishCacheAtomic(process.argv[1], null, process.argv[2], process.argv[3]);
    `;
    const runChild = (bundle) => spawn(process.execPath, ['-e', childJs, bundle, cacheDir, sha], {
      stdio: 'pipe',
    });
    const c1 = runChild(bundleA);
    const c2 = runChild(bundleB);
    let closed = 0;
    let exitErr = null;
    const finish = (err) => {
      fs.rmSync(dir, { recursive: true, force: true });
      if (err) reject(err);
      else resolve();
    };
    const done = () => {
      closed += 1;
      if (closed < 2) return;
      if (exitErr) finish(exitErr);
      else {
        try {
          assert.strictEqual(verifyCacheManifest(cacheDir, sha).ok, true);
          finish(null);
        } catch (e) {
          finish(e);
        }
      }
    };
    c1.on('exit', (code) => {
      if (code !== 0) exitErr = new Error(`child1 exit ${code}`);
      done();
    });
    c2.on('exit', (code) => {
      if (code !== 0) exitErr = new Error(`child2 exit ${code}`);
      done();
    });
  }))) passed += 1;
  else failed += 1;

  console.log(`\nResults: ${passed} passed, ${failed} failed\n`);
  process.exit(failed > 0 ? 1 : 0);
}

runTests();
