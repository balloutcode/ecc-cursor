'use strict';

const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync, execFileSync } = require('child_process');
const {
  evaluatePreflight,
  evaluatePostflight,
  formatGuardTable,
  parsePorcelainZAllPaths,
  dirtyList,
} = require('../../scripts/lib/cursor-plugin/run-guard');

const CLI = path.resolve(__dirname, '..', '..', 'scripts', 'cursor-plugin', 'run-guard.js');
const temps = [];
let passed = 0;
let failed = 0;

function t(name, fn) {
  test(name, async () => {
    try {
      await fn();
      passed += 1;
    } catch (err) {
      failed += 1;
      throw err;
    }
  });
}

function pre(over = {}) {
  return evaluatePreflight({
    head: 'a'.repeat(40),
    expectHead: 'a'.repeat(40),
    branch: 'feat',
    expectBranch: 'feat',
    detached: false,
    nodeMajor: 22,
    hasNodeModules: true,
    dirtyEntries: [],
    worktreeCount: 1,
    ...over,
  });
}

function post(over = {}) {
  return evaluatePostflight({
    branch: 'feat',
    expectBranch: 'feat',
    detached: false,
    dirtyEntries: [],
    worktreeCount: 1,
    changedFiles: ['scripts/cursor-plugin/run-guard.js'],
    scopeResult: { outOfScope: [] },
    tmpLeftovers: [],
    currentJsonChanged: false,
    allowPhaseChange: false,
    memoryMcpModeOnly: false,
    ...over,
  });
}

function statusOf(result, name) {
  return result.checks.find(c => c.name === name);
}

t('evaluatePreflight all ok', () => {
  const r = pre();
  assert.equal(r.ok, true);
  for (const c of r.checks) assert.equal(c.status, 'ok');
});

t('evaluatePreflight node < 18 fails', () => {
  const r = pre({ nodeMajor: 16 });
  assert.equal(r.ok, false);
  assert.equal(statusOf(r, 'node').status, 'fail');
});

t('evaluatePreflight head mismatch fails', () => {
  const r = pre({ head: 'b'.repeat(40) });
  assert.equal(statusOf(r, 'head').status, 'fail');
});

t('evaluatePreflight detached HEAD fails with checkout hint', () => {
  const r = pre({ detached: true, branch: null });
  assert.equal(statusOf(r, 'branch').status, 'fail');
  assert.match(statusOf(r, 'branch').details, /git checkout -B feat/);
});

t('evaluatePreflight wrong branch fails', () => {
  const r = pre({ branch: 'other' });
  assert.equal(statusOf(r, 'branch').status, 'fail');
});

t('evaluatePreflight missing node_modules fails', () => {
  const r = pre({ hasNodeModules: false });
  assert.equal(statusOf(r, 'node_modules').status, 'fail');
  assert.match(statusOf(r, 'node_modules').details, /environment\.json/);
});

t('evaluatePreflight dirty status fails; build/ ignored', () => {
  assert.equal(statusOf(pre({ dirtyEntries: ['README.md'] }), 'git-status').status, 'fail');
  assert.equal(pre({ dirtyEntries: ['build/out.js'] }).ok, true);
  assert.equal(pre({ dirtyEntries: ['build'] }).ok, true);
});

t('evaluatePreflight keeps filename ab build dirty (not treated as build/)', () => {
  const r = pre({ dirtyEntries: ['ab build'] });
  assert.equal(r.ok, false);
  assert.equal(statusOf(r, 'git-status').status, 'fail');
  assert.match(statusOf(r, 'git-status').details, /ab build/);
});

t('evaluatePreflight treats literal filename build -> build as dirty', () => {
  const r = pre({ dirtyEntries: ['build -> build'] });
  assert.equal(r.ok, false);
  assert.equal(statusOf(r, 'git-status').status, 'fail');
  assert.match(statusOf(r, 'git-status').details, /build -> build/);
});

t('evaluatePostflight dirty x -> yarn.lock fails git-status without yarn-lock', () => {
  const r = post({ dirtyEntries: ['x -> yarn.lock'], changedFiles: ['scripts/cursor-plugin/run-guard.js'] });
  assert.equal(statusOf(r, 'git-status').status, 'fail');
  assert.match(statusOf(r, 'git-status').details, /x -> yarn\.lock/);
  assert.equal(statusOf(r, 'yarn-lock').status, 'ok');
});

t('evaluatePreflight extra worktree fails', () => {
  assert.equal(statusOf(pre({ worktreeCount: 2 }), 'worktrees').status, 'fail');
});

t('evaluatePostflight all ok', () => {
  assert.equal(post().ok, true);
});

t('evaluatePostflight detached and wrong branch fail', () => {
  assert.equal(statusOf(post({ detached: true }), 'branch').status, 'fail');
  assert.equal(statusOf(post({ branch: 'other' }), 'branch').status, 'fail');
});

t('evaluatePostflight dirty / worktrees fail', () => {
  assert.equal(statusOf(post({ dirtyEntries: ['x'] }), 'git-status').status, 'fail');
  assert.equal(statusOf(post({ worktreeCount: 0 }), 'worktrees').status, 'fail');
});

t('evaluatePostflight yarn.lock in changedFiles or dirty fails', () => {
  assert.equal(statusOf(post({ changedFiles: ['yarn.lock'] }), 'yarn-lock').status, 'fail');
  assert.equal(statusOf(post({ dirtyEntries: ['yarn.lock'] }), 'yarn-lock').status, 'fail');
  assert.equal(statusOf(post({
    changedFiles: ['yarn.lock', 'docs/cursor-plugin/notes.md'],
  }), 'yarn-lock').status, 'fail');
});

t('evaluatePostflight memory-mcp mode-only fails', () => {
  assert.equal(statusOf(post({ memoryMcpModeOnly: true }), 'memory-mcp-mode').status, 'fail');
});

t('evaluatePostflight out-of-scope fails', () => {
  const r = post({ scopeResult: { outOfScope: ['skills/x.md'] } });
  assert.equal(statusOf(r, 'scope').status, 'fail');
});

t('evaluatePostflight current.json fails unless allowed', () => {
  assert.equal(statusOf(post({ currentJsonChanged: true }), 'current-json').status, 'fail');
  assert.equal(post({ currentJsonChanged: true, allowPhaseChange: true }).ok, true);
});

t('evaluatePostflight tmpLeftovers fail', () => {
  assert.equal(statusOf(post({ tmpLeftovers: ['ecc-guard-junk'] }), 'tmp-hygiene').status, 'fail');
});

t('formatGuardTable PASS and FAIL', () => {
  const ok = formatGuardTable('preflight', pre());
  assert.match(ok, /\| check \| status \| details \|/);
  assert.match(ok, /GUARD: PASS/);
  const bad = formatGuardTable('postflight', post({ worktreeCount: 3 }));
  assert.match(bad, /GUARD: FAIL/);
});

function git(repo, args) {
  return execFileSync('git', args, { cwd: repo, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
}

function makeRepo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rg7-repo-'));
  temps.push(dir);
  git(dir, ['init']);
  git(dir, ['config', 'user.email', 't@example.com']);
  git(dir, ['config', 'user.name', 't']);
  git(dir, ['config', 'commit.gpgsign', 'false']);
  fs.writeFileSync(path.join(dir, '.gitignore'), 'node_modules/\n');
  fs.writeFileSync(path.join(dir, 'README.md'), 'x\n');
  fs.mkdirSync(path.join(dir, 'node_modules'));
  git(dir, ['add', '.gitignore', 'README.md']);
  git(dir, ['commit', '-m', 'init']);
  git(dir, ['checkout', '-B', 'feat']);
  return dir;
}

function runCli(repo, args, extra = {}) {
  return spawnSync(process.execPath, [CLI, '--repo', repo, ...args], {
    encoding: 'utf8',
    cwd: repo,
    ...extra,
  });
}

t('CLI preflight and postflight succeed on a clean temp repo', () => {
  const repo = makeRepo();
  const head = git(repo, ['rev-parse', 'HEAD']).trim();
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rg7-tmp-'));
  temps.push(tmp);
  const preRun = runCli(repo, ['--mode', 'preflight', '--expect-head', head, '--branch', 'feat']);
  assert.equal(preRun.status, 0, preRun.stdout + preRun.stderr);
  assert.match(preRun.stdout, /GUARD: PASS/);
  const postRun = runCli(repo, ['--mode', 'postflight', '--base', head, '--branch', 'feat', '--tmp-dir', tmp]);
  assert.equal(postRun.status, 0, postRun.stdout + postRun.stderr);
  assert.match(postRun.stdout, /GUARD: PASS/);
});

t('CLI dirty status, wrong branch, tmp junk exit 1', () => {
  const repo = makeRepo();
  const head = git(repo, ['rev-parse', 'HEAD']).trim();
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rg7-tmp-'));
  temps.push(tmp);
  fs.writeFileSync(path.join(repo, 'dirt.txt'), 'nope\n');
  const dirty = runCli(repo, ['--mode', 'preflight', '--branch', 'feat']);
  assert.equal(dirty.status, 1);
  fs.unlinkSync(path.join(repo, 'dirt.txt'));
  const branch = runCli(repo, ['--mode', 'preflight', '--branch', 'other']);
  assert.equal(branch.status, 1);
  fs.writeFileSync(path.join(tmp, 'ecc-guard-junk'), 'x');
  const junk = runCli(repo, ['--mode', 'postflight', '--base', head, '--branch', 'feat', '--tmp-dir', tmp]);
  assert.equal(junk.status, 1);
  assert.match(junk.stdout, /tmp-hygiene/);
});

t('CLI detached HEAD exits 1', () => {
  const repo = makeRepo();
  git(repo, ['checkout', '--detach']);
  const r = runCli(repo, ['--mode', 'preflight', '--branch', 'feat']);
  assert.equal(r.status, 1);
  assert.match(r.stdout, /git checkout -B feat/);
});

t('CLI bad flags and bad --expect-head exit 2', () => {
  const repo = makeRepo();
  assert.equal(runCli(repo, ['--mode', 'nope']).status, 2);
  assert.equal(runCli(repo, ['--mode', 'preflight', '--wat']).status, 2);
  assert.equal(runCli(repo, ['--mode', 'preflight', '--expect-head', 'abc']).status, 2);
  assert.equal(runCli(repo, ['--mode', 'postflight', '--branch', 'feat']).status, 2);
  const missing = spawnSync(process.execPath, [CLI, '--mode', 'preflight', '--repo', path.join(repo, 'no-such')], { encoding: 'utf8' });
  assert.equal(missing.status, 2);
});

function seedAndCommit(repo, files) {
  for (const [rel, body] of Object.entries(files)) {
    const full = path.join(repo, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, body);
  }
  git(repo, ['add', '-A']);
  git(repo, ['commit', '-m', 'seed']);
}

t('CLI rename out-of-scope source into in-scope dest exits 1', () => {
  const repo = makeRepo();
  seedAndCommit(repo, { 'skills/steal.md': 'stolen\n' });
  const base = git(repo, ['rev-parse', 'HEAD']).trim();
  fs.mkdirSync(path.join(repo, 'scripts', 'cursor-plugin'), { recursive: true });
  git(repo, ['mv', 'skills/steal.md', 'scripts/cursor-plugin/steal.md']);
  git(repo, ['commit', '-m', 'rename steal']);
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rg7-tmp-'));
  temps.push(tmp);
  const r = runCli(repo, ['--mode', 'postflight', '--base', base, '--branch', 'feat', '--tmp-dir', tmp]);
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.match(r.stdout, /GUARD: FAIL/);
  assert.match(r.stdout, /scope/);
});

t('CLI rename yarn.lock into docs exits 1', () => {
  const repo = makeRepo();
  seedAndCommit(repo, { 'yarn.lock': '# lock\n' });
  const base = git(repo, ['rev-parse', 'HEAD']).trim();
  fs.mkdirSync(path.join(repo, 'docs', 'cursor-plugin'), { recursive: true });
  git(repo, ['mv', 'yarn.lock', 'docs/cursor-plugin/notes.md']);
  git(repo, ['commit', '-m', 'rename lock']);
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rg7-tmp-'));
  temps.push(tmp);
  const r = runCli(repo, ['--mode', 'postflight', '--base', base, '--branch', 'feat', '--tmp-dir', tmp]);
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.match(r.stdout, /GUARD: FAIL/);
  assert.match(r.stdout, /yarn-lock \| fail/);
});

t('CLI untracked file named ab build exits 1', () => {
  const repo = makeRepo();
  const head = git(repo, ['rev-parse', 'HEAD']).trim();
  fs.writeFileSync(path.join(repo, 'ab build'), 'nope\n');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rg7-tmp-'));
  temps.push(tmp);
  const r = runCli(repo, ['--mode', 'postflight', '--base', head, '--branch', 'feat', '--tmp-dir', tmp]);
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.match(r.stdout, /git-status \| fail/);
  assert.match(r.stdout, /ab build/);
});

t('CLI untracked file named build -> build fails preflight git-status', () => {
  const repo = makeRepo();
  fs.writeFileSync(path.join(repo, 'build -> build'), 'nope\n');
  const r = runCli(repo, ['--mode', 'preflight', '--branch', 'feat']);
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.match(r.stdout, /git-status \| fail/);
  assert.match(r.stdout, /build -> build/);
});

t('CLI staged file named build -> build fails preflight git-status', () => {
  const repo = makeRepo();
  fs.writeFileSync(path.join(repo, 'build -> build'), 'nope\n');
  git(repo, ['add', '--', 'build -> build']);
  const r = runCli(repo, ['--mode', 'preflight', '--branch', 'feat']);
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.match(r.stdout, /git-status \| fail/);
  assert.match(r.stdout, /build -> build/);
});

t('CLI untracked file named x -> yarn.lock fails git-status without yarn-lock', () => {
  const repo = makeRepo();
  const head = git(repo, ['rev-parse', 'HEAD']).trim();
  fs.writeFileSync(path.join(repo, 'x -> yarn.lock'), 'nope\n');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rg7-tmp-'));
  temps.push(tmp);
  const r = runCli(repo, ['--mode', 'postflight', '--base', head, '--branch', 'feat', '--tmp-dir', tmp]);
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.match(r.stdout, /git-status \| fail/);
  assert.match(r.stdout, /x -> yarn\.lock/);
  assert.match(r.stdout, /yarn-lock \| ok/);
  assert.doesNotMatch(r.stdout, /yarn-lock \| fail/);
});

t('CLI missing --tmp-dir and --tmp-dir file exit 2', () => {
  const repo = makeRepo();
  const head = git(repo, ['rev-parse', 'HEAD']).trim();
  const missing = runCli(repo, ['--mode', 'postflight', '--base', head, '--branch', 'feat', '--tmp-dir', path.join(repo, 'no-such-tmp')]);
  assert.equal(missing.status, 2, missing.stdout + missing.stderr);
  assert.match(missing.stderr, /tmp-dir/i);
  const filePath = path.join(repo, 'not-a-dir');
  fs.writeFileSync(filePath, 'x\n');
  const asFile = runCli(repo, ['--mode', 'postflight', '--base', head, '--branch', 'feat', '--tmp-dir', filePath]);
  assert.equal(asFile.status, 2, asFile.stdout + asFile.stderr);
  assert.match(asFile.stderr, /tmp-dir/i);
});

t('CLI preflight --tmp-dir missing or regular file exits 2', () => {
  const repo = makeRepo();
  const missing = runCli(repo, ['--mode', 'preflight', '--branch', 'feat', '--tmp-dir', path.join(repo, 'no-such-tmp')]);
  assert.equal(missing.status, 2, missing.stdout + missing.stderr);
  assert.match(missing.stderr, /tmp-dir/i);
  const filePath = path.join(repo, 'not-a-dir-pre');
  fs.writeFileSync(filePath, 'x\n');
  const asFile = runCli(repo, ['--mode', 'preflight', '--branch', 'feat', '--tmp-dir', filePath]);
  assert.equal(asFile.status, 2, asFile.stdout + asFile.stderr);
  assert.match(asFile.stderr, /tmp-dir/i);
});

t('CLI unreadable --tmp-dir exits 2', () => {
  if (process.platform === 'win32' || (typeof process.getuid === 'function' && process.getuid() === 0)) return;
  const repo = makeRepo();
  const head = git(repo, ['rev-parse', 'HEAD']).trim();
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rg7-noread-'));
  temps.push(tmp);
  try {
    fs.chmodSync(tmp, 0o000);
    let readable = true;
    try { fs.readdirSync(tmp); } catch (err) {
      readable = err.code !== 'EACCES' && err.code !== 'EPERM';
    }
    if (readable) return;
    const post = runCli(repo, ['--mode', 'postflight', '--base', head, '--branch', 'feat', '--tmp-dir', tmp]);
    assert.equal(post.status, 2, post.stdout + post.stderr);
    assert.match(post.stderr, /tmp-dir/i);
    assert.doesNotMatch(post.stderr, /at leftovers/);
    assert.doesNotMatch(post.stderr, /Node\.js v/);
    const pre = runCli(repo, ['--mode', 'preflight', '--branch', 'feat', '--tmp-dir', tmp]);
    assert.equal(pre.status, 2, pre.stdout + pre.stderr);
    assert.match(pre.stderr, /tmp-dir/i);
    assert.doesNotMatch(pre.stderr, /Node\.js v/);
  } finally {
    try { fs.chmodSync(tmp, 0o700); } catch (_) { /* restore before cleanup */ }
  }
});

t('CLI quote filename is not C-quoted and fails git-status', () => {
  const repo = makeRepo();
  const name = 'quote"file.txt';
  fs.writeFileSync(path.join(repo, name), 'nope\n');
  const z = git(repo, ['-c', 'core.quotePath=false', 'status', '--porcelain', '-z', '-uall']);
  assert.ok(z.includes(`${name}\0`) || z.includes(name), z);
  assert.equal(z.includes('quote/"file.txt'), false, z);
  const parsed = parsePorcelainZAllPaths(z);
  assert.ok(parsed.includes(name), parsed.join('|'));
  assert.equal(parsed.some(p => p.includes('quote/"file.txt')), false);
  const r = runCli(repo, ['--mode', 'preflight', '--branch', 'feat']);
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.match(r.stdout, /git-status \| fail/);
  assert.match(r.stdout, /quote"file\.txt/);
  assert.doesNotMatch(r.stdout, /quote\/"file\.txt/);
});

t('parsePorcelainZAllPaths keeps both rename ends from real git -z', () => {
  const repo = makeRepo();
  fs.mkdirSync(path.join(repo, 'build'));
  git(repo, ['mv', 'README.md', 'build/README.md']);
  const z = git(repo, ['status', '--porcelain', '-z', '-uall']);
  assert.match(z, /^R {2}build\/README\.md\0README\.md\0/);
  const parsed = parsePorcelainZAllPaths(z);
  assert.deepEqual(parsed, ['build/README.md', 'README.md']);
  assert.equal(dirtyList(parsed).length > 0, true);
  const r = runCli(repo, ['--mode', 'preflight', '--branch', 'feat']);
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.match(r.stdout, /git-status \| fail/);
  assert.match(r.stdout, /README\.md/);
});

t('CLI --phase ../scope exits 2', () => {
  const repo = makeRepo();
  const head = git(repo, ['rev-parse', 'HEAD']).trim();
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rg7-tmp-'));
  temps.push(tmp);
  const r = runCli(repo, ['--mode', 'postflight', '--base', head, '--branch', 'feat', '--tmp-dir', tmp, '--phase', '../scope']);
  assert.equal(r.status, 2, r.stdout + r.stderr);
  assert.match(r.stderr, /phase/i);
});

t('CLI unstaged chmod +x scripts/memory-mcp.mjs fails memory-mcp-mode', () => {
  const repo = makeRepo();
  seedAndCommit(repo, { 'scripts/memory-mcp.mjs': 'export default 1;\n' });
  const head = git(repo, ['rev-parse', 'HEAD']).trim();
  fs.chmodSync(path.join(repo, 'scripts', 'memory-mcp.mjs'), 0o755);
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rg7-tmp-'));
  temps.push(tmp);
  const r = runCli(repo, ['--mode', 'postflight', '--base', head, '--branch', 'feat', '--tmp-dir', tmp]);
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.match(r.stdout, /memory-mcp-mode \| fail/);
});

t('CLI --allow-phase-change=false exits 2', () => {
  const repo = makeRepo();
  const head = git(repo, ['rev-parse', 'HEAD']).trim();
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rg7-tmp-'));
  temps.push(tmp);
  const r = runCli(repo, ['--mode', 'postflight', '--base', head, '--branch', 'feat', '--tmp-dir', tmp, '--allow-phase-change=false']);
  assert.equal(r.status, 2, r.stdout + r.stderr);
});

t('CLI staged content change plus unstaged chmod is not memory-mcp mode-only', () => {
  const repo = makeRepo();
  seedAndCommit(repo, { 'scripts/memory-mcp.mjs': 'export default 1;\n' });
  const head = git(repo, ['rev-parse', 'HEAD']).trim();
  fs.writeFileSync(path.join(repo, 'scripts', 'memory-mcp.mjs'), 'export default 2;\n');
  git(repo, ['add', 'scripts/memory-mcp.mjs']);
  fs.chmodSync(path.join(repo, 'scripts', 'memory-mcp.mjs'), 0o755);
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rg7-tmp-'));
  temps.push(tmp);
  const r = runCli(repo, ['--mode', 'postflight', '--base', head, '--branch', 'feat', '--tmp-dir', tmp]);
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.match(r.stdout, /memory-mcp-mode \| ok/);
  assert.doesNotMatch(r.stdout, /memory-mcp-mode \| fail/);
});

t('CLI committed git rm of 0-byte scripts/memory-mcp.mjs is not mode-only', () => {
  const repo = makeRepo();
  seedAndCommit(repo, { 'scripts/memory-mcp.mjs': '' });
  const base = git(repo, ['rev-parse', 'HEAD']).trim();
  git(repo, ['rm', 'scripts/memory-mcp.mjs']);
  git(repo, ['commit', '-m', 'rm empty memory-mcp']);
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rg7-tmp-'));
  temps.push(tmp);
  const r = runCli(repo, ['--mode', 'postflight', '--base', base, '--branch', 'feat', '--tmp-dir', tmp]);
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.match(r.stdout, /memory-mcp-mode \| ok/);
  assert.doesNotMatch(r.stdout, /memory-mcp-mode \| fail/);
});

function writePhaseRepo(repo) {
  const maps = path.join(repo, 'cursor-plugin', 'maps');
  fs.mkdirSync(path.join(maps, 'phases'), { recursive: true });
  fs.copyFileSync(
    path.resolve(__dirname, '..', '..', 'cursor-plugin', 'maps', 'scope.json'),
    path.join(maps, 'scope.json'),
  );
}

t('CLI child phase inherits parent extends narrowing', () => {
  const repo = makeRepo();
  writePhaseRepo(repo);
  const phases = path.join(repo, 'cursor-plugin', 'maps', 'phases');
  fs.writeFileSync(path.join(phases, 'parent.json'), JSON.stringify({
    id: 'parent', extends: null, scope: { allowedRoots: ['scripts/cursor-plugin/'] },
  }));
  fs.writeFileSync(path.join(phases, 'child.json'), JSON.stringify({
    id: 'child', extends: 'parent', scope: {},
  }));
  git(repo, ['add', '-A']);
  git(repo, ['commit', '-m', 'phases']);
  const base = git(repo, ['rev-parse', 'HEAD']).trim();
  fs.mkdirSync(path.join(repo, 'docs', 'cursor-plugin'), { recursive: true });
  fs.writeFileSync(path.join(repo, 'docs', 'cursor-plugin', 'notes.md'), 'n\n');
  git(repo, ['add', 'docs/cursor-plugin/notes.md']);
  git(repo, ['commit', '-m', 'docs']);
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rg7-tmp-'));
  temps.push(tmp);
  const r = runCli(repo, ['--mode', 'postflight', '--base', base, '--branch', 'feat', '--tmp-dir', tmp, '--phase', 'child']);
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.match(r.stdout, /scope \| fail/);
});

t('CLI cyclic phase extends exits 2', () => {
  const repo = makeRepo();
  writePhaseRepo(repo);
  const phases = path.join(repo, 'cursor-plugin', 'maps', 'phases');
  fs.writeFileSync(path.join(phases, 'cycle-a.json'), JSON.stringify({
    id: 'cycle-a', extends: 'cycle-b', scope: {},
  }));
  fs.writeFileSync(path.join(phases, 'cycle-b.json'), JSON.stringify({
    id: 'cycle-b', extends: 'cycle-a', scope: {},
  }));
  git(repo, ['add', '-A']);
  git(repo, ['commit', '-m', 'cycle']);
  const head = git(repo, ['rev-parse', 'HEAD']).trim();
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rg7-tmp-'));
  temps.push(tmp);
  const r = runCli(repo, ['--mode', 'postflight', '--base', head, '--branch', 'feat', '--tmp-dir', tmp, '--phase', 'cycle-a']);
  assert.equal(r.status, 2, r.stdout + r.stderr);
  assert.match(r.stderr, /cycle/i);
  assert.doesNotMatch(r.stderr, /at loadPhaseScope/);
});

t('CLI scope-enlarging phase exits 2', () => {
  const repo = makeRepo();
  writePhaseRepo(repo);
  fs.writeFileSync(path.join(repo, 'cursor-plugin', 'maps', 'phases', 'enlarge.json'), JSON.stringify({
    id: 'enlarge', extends: null, scope: { allowedRoots: ['skills/'] },
  }));
  git(repo, ['add', '-A']);
  git(repo, ['commit', '-m', 'enlarge']);
  const head = git(repo, ['rev-parse', 'HEAD']).trim();
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rg7-tmp-'));
  temps.push(tmp);
  const r = runCli(repo, ['--mode', 'postflight', '--base', head, '--branch', 'feat', '--tmp-dir', tmp, '--phase', 'enlarge']);
  assert.equal(r.status, 2, r.stdout + r.stderr);
  assert.match(r.stderr, /enlarges/i);
  assert.doesNotMatch(r.stderr, /at applyScopeNarrowing/);
});

t('CLI empty inline flag values exit 2', () => {
  const repo = makeRepo();
  const head = git(repo, ['rev-parse', 'HEAD']).trim();
  for (const args of [
    ['--mode='],
    ['--mode', 'preflight', '--expect-head='],
    ['--mode', 'preflight', '--branch='],
    ['--mode', 'preflight', '--repo='],
    ['--mode', 'preflight', '--phase='],
    ['--mode', 'postflight', '--base=', '--branch', 'feat'],
    ['--mode', 'postflight', '--base', head, '--tmp-dir='],
  ]) {
    const r = spawnSync(process.execPath, [CLI, ...args], { encoding: 'utf8', cwd: repo });
    assert.equal(r.status, 2, `${args.join(' ')}\n${r.stdout}${r.stderr}`);
    assert.match(r.stderr, /Missing value for/);
  }
});

t('CLI repo path containing newline worktree counts as one worktree', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'rg7-wt-'));
  temps.push(root);
  const repo = path.join(root, 'repo\nworktree extra');
  fs.mkdirSync(repo);
  git(repo, ['init']);
  git(repo, ['config', 'user.email', 't@example.com']);
  git(repo, ['config', 'user.name', 't']);
  git(repo, ['config', 'commit.gpgsign', 'false']);
  fs.writeFileSync(path.join(repo, '.gitignore'), 'node_modules/\n');
  fs.writeFileSync(path.join(repo, 'README.md'), 'x\n');
  fs.mkdirSync(path.join(repo, 'node_modules'));
  git(repo, ['add', '.gitignore', 'README.md']);
  git(repo, ['commit', '-m', 'init']);
  git(repo, ['checkout', '-B', 'feat']);
  const r = runCli(repo, ['--mode', 'preflight', '--branch', 'feat']);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /worktrees \| ok \| count=1/);
});

after(() => {
  for (const dir of temps) fs.rmSync(dir, { recursive: true, force: true });
  console.log(`Passed: ${passed}, Failed: ${failed}`);
});
