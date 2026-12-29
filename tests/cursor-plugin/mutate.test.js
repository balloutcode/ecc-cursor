/**
 * Mutation runner CLI, snapshots, timeouts, and temp isolation.
 * Run: node tests/cursor-plugin/mutate.test.js
 */

'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, spawnSync } = require('child_process');
const { TIMEOUT_MS, syntaxCode, classifyRun, blankProof } = require('../../scripts/cursor-plugin/mutate');

const REPO = path.resolve(__dirname, '..', '..');
const CLI = path.join(REPO, 'scripts', 'cursor-plugin', 'mutate.js');
const PARENT_TMP = os.tmpdir();
const TEST_TMP = fs.mkdtempSync(path.join('/tmp', 'ecc-mutate-test-'));
process.env.TMPDIR = TEST_TMP;

function cleanupTestTmp() {
  try { fs.rmSync(TEST_TMP, { recursive: true, force: true }); } catch (err) { /* already gone */ }
}

let passed = 0;
let failed = 0;
let afterFns = [];

function after(fn) {
  afterFns.push(fn);
}

let fastDone = 0;

function test(name, fn) {
  if (fastDone) return;
  afterFns = [];
  let error = null;
  try {
    fn();
    passed += 1;
    console.log('  PASS: ' + name);
  } catch (err) {
    error = err;
    failed += 1;
    console.log('  FAIL: ' + name);
    console.log(err && err.stack ? err.stack : err);
  } finally {
    const fns = afterFns;
    afterFns = [];
    for (let i = fns.length - 1; i >= 0; i -= 1) {
      try { fns[i](); } catch (err) { console.log('after: ' + err.message); }
    }
  }
  if (error) {
    cleanupTestTmp();
    process.exit(1);
  }
}

test('cli helpers stay live', () => {
  assert.strictEqual(blankProof(''), 1);
  assert.strictEqual(blankProof(' \t\r\n'), 1);
  assert.strictEqual(blankProof('x'), 0);
  assert.strictEqual(blankProof(null), 1);
  assert.strictEqual(syntaxCode(null), 1);
  assert.strictEqual(syntaxCode(undefined), 1);
  assert.strictEqual(syntaxCode(1), 1);
  assert.strictEqual(syntaxCode(2), 2);
  assert.deepStrictEqual(classifyRun({ error: { code: 'ETIMEDOUT' }, signal: 'SIGTERM', status: null }), { status: 'KILLED', code: 124 });
  assert.deepStrictEqual(classifyRun({ status: null, signal: 'SIGKILL' }), { status: 'SURVIVED', code: 'null' });
  assert.deepStrictEqual(classifyRun({ status: null, signal: null, error: { code: 'ENOENT' } }), { status: 'SURVIVED', code: 'null' });
  assert.deepStrictEqual(classifyRun({ status: 0 }), { status: 'SURVIVED', code: 0 });
  assert.deepStrictEqual(classifyRun({ status: 1 }), { status: 'KILLED', code: 1 });
  const cli = require('../../scripts/cursor-plugin/mutate');
  assert.strictEqual(typeof cli.main, 'function');
});

test('default timeout is 20000', () => {
  assert.strictEqual(TIMEOUT_MS, 20000);
  if (process.env.ECC_MUTATE_FAST === '1') fastDone = 1;
});

function git(dir, args) {
  const r = spawnSync('git', ['-c', 'commit.gpgsign=false', '-c', 'core.fsmonitor=false', '-c', 'user.email=t@example.com', '-c', 'user.name=tester'].concat(args), {
    cwd: dir,
    encoding: 'utf8',
  });
  if (r.status !== 0) throw new Error((r.stderr || r.stdout || 'git failed') + ' ' + args.join(' '));
  return r;
}

const repoDirs = [];

function forgetRepo(dir) {
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch (err) { /* already gone */ }
}

function withRepo(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ecc-mutate-repo-'));
  repoDirs.push(dir);
  after(() => forgetRepo(dir));
  try {
    return fn(dir);
  } finally {
    forgetRepo(dir);
  }
}

process.on('SIGTERM', () => {
  for (let i = 0; i < repoDirs.length; i += 1) forgetRepo(repoDirs[i]);
  cleanupTestTmp();
  process.exit(1);
});

function toolBin(skip) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ecc-mutate-bin-'));
  after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const names = ['git', 'setsid', 'true', 'diff'];
  for (let i = 0; i < names.length; i += 1) {
    if (skip.indexOf(names[i]) >= 0) continue;
    const found = spawnSync('which', [names[i]], { encoding: 'utf8' });
    if (found.status !== 0) continue;
    fs.symlinkSync(found.stdout.trim(), path.join(dir, names[i]));
  }
  return dir;
}

function commitPair(dir, baseFiles, headFiles) {
  git(dir, ['init']);
  const names = Object.keys(baseFiles);
  for (let i = 0; i < names.length; i += 1) {
    const file = path.join(dir, names[i]);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, baseFiles[names[i]]);
  }
  git(dir, ['add', '.']);
  git(dir, ['commit', '-m', 'base']);
  const base = git(dir, ['rev-parse', 'HEAD']).stdout.trim();
  const headNames = Object.keys(headFiles);
  for (let i = 0; i < headNames.length; i += 1) {
    fs.writeFileSync(path.join(dir, headNames[i]), headFiles[headNames[i]]);
  }
  git(dir, ['add', '.']);
  git(dir, ['commit', '-m', 'head']);
  return base;
}

function procsIn(dir) {
  const found = [];
  const procs = fs.readdirSync('/proc');
  for (let i = 0; i < procs.length; i += 1) {
    if (procs[i][0] < '1' || procs[i][0] > '9') continue;
    try {
      if (fs.readlinkSync('/proc/' + procs[i] + '/cwd') === dir) found.push(procs[i]);
    } catch (err) { /* process exited */ }
  }
  return found;
}

function runCli(dir, args, env) {
  return spawnSync(process.execPath, [CLI].concat(args), {
    cwd: dir,
    encoding: 'utf8',
    env: Object.assign({}, process.env, env || {}),
  });
}

const NUM_BASE = 'exports.n = 1;\n';
const NUM_HEAD = 'exports.n = 2;\n';
const KILL_TEST = "const test = require('node:test');\nconst assert = require('assert');\ntest('t', () => { assert.strictEqual(require('./a').n, 2); });\n";
const LIVE_TEST = "const test = require('node:test');\nconst assert = require('assert');\ntest('t', () => { assert.strictEqual(typeof require('./a').n, 'number'); });\n";

test('cli --list prints mutants and leaves the file', () => {
  withRepo(dir => {
    const base = commitPair(dir, { 'a.js': NUM_BASE }, { 'a.js': NUM_HEAD });
    const before = fs.readFileSync(path.join(dir, 'a.js'));
    const r = runCli(dir, ['--base', base, '--files', 'a.js', '--list']);
    assert.strictEqual(r.status, 0, r.stderr);
    assert.ok(r.stdout.indexOf('LIST | ') >= 0, r.stdout);
    assert.ok(r.stdout.indexOf('literal:') >= 0, r.stdout);
    assert.ok(r.stdout.indexOf('mutants=') >= 0, r.stdout);
    assert.deepStrictEqual(fs.readFileSync(path.join(dir, 'a.js')), before);
    let liveLiteral = '';
    const listedLines = r.stdout.split('\n');
    for (let i = 0; i < listedLines.length; i += 1) {
      if (listedLines[i].indexOf('LIST | ') === 0 && listedLines[i].indexOf('literal:') >= 0) {
        liveLiteral = listedLines[i].split(' | ')[1];
        break;
      }
    }
    assert.ok(liveLiteral, r.stdout);
    fs.writeFileSync(path.join(dir, 'allow.json'), JSON.stringify([{ id: liveLiteral, proof: 'live literal stays generated when --only regex filters the list' }]) + '\n');
    const only = runCli(dir, ['--base', base, '--files', 'a.js', '--list', '--only', 'regex', '--allow', 'allow.json']);
    assert.strictEqual(only.status, 0, only.stderr);
    assert.ok(only.stdout.indexOf('literal:') < 0, only.stdout);
    assert.ok(only.stdout.indexOf('stale allow:') < 0, only.stdout);
    assert.ok(only.stdout.indexOf('stale allow: ' + liveLiteral) < 0, only.stdout);
    fs.writeFileSync(path.join(dir, 'allow.json'), JSON.stringify([
      { id: liveLiteral, proof: 'live literal stays generated when --only regex filters the list' },
      { id: 'regex:a.js:99:1', proof: 'id is not generated' },
    ]) + '\n');
    const staleOnly = runCli(dir, ['--base', base, '--files', 'a.js', '--list', '--only', 'regex', '--allow', 'allow.json']);
    assert.strictEqual(staleOnly.status, 0, staleOnly.stderr);
    assert.ok(staleOnly.stdout.indexOf('stale allow: regex:a.js:99:1') >= 0, staleOnly.stdout);
    assert.ok(staleOnly.stdout.indexOf('stale allow: ' + liveLiteral) < 0, staleOnly.stdout);
  });
});

test('cli killed, survived exit 1, allowed, empty proof, stale allow', () => {
  withRepo(dir => {
    const base = commitPair(dir, { 'a.js': NUM_BASE, 'a.test.js': KILL_TEST }, { 'a.js': NUM_HEAD });
    const killed = runCli(dir, ['--base', base, '--files', 'a.js', '--tests', 'a.test.js']);
    assert.strictEqual(killed.status, 0, killed.stdout + killed.stderr);
    assert.ok(killed.stdout.indexOf('KILLED | ') >= 0, killed.stdout);
    assert.strictEqual(fs.readFileSync(path.join(dir, 'a.js'), 'utf8'), NUM_HEAD);
    const listed = runCli(dir, ['--base', base, '--files', 'a.js', '--list']);
    let id = '';
    const listedLines = listed.stdout.split('\n');
    for (let i = 0; i < listedLines.length; i += 1) {
      if (listedLines[i].indexOf('LIST | ') === 0) {
        id = listedLines[i].split(' | ')[1];
        break;
      }
    }
    fs.writeFileSync(path.join(dir, 'a.test.js'), LIVE_TEST);
    git(dir, ['add', 'a.test.js']);
    git(dir, ['commit', '-m', 'live']);
    const lived = runCli(dir, ['--base', base, '--files', 'a.js', '--tests', 'a.test.js']);
    assert.strictEqual(lived.status, 1, lived.stdout);
    assert.ok(lived.stdout.indexOf('SURVIVED | ') >= 0, lived.stdout);
    assert.strictEqual(fs.readFileSync(path.join(dir, 'a.js'), 'utf8'), NUM_HEAD);
    fs.writeFileSync(path.join(dir, 'allow.json'), JSON.stringify([{ id, proof: 'n+1 is not this case' }]) + '\n');
    const allowed = runCli(dir, ['--base', base, '--files', 'a.js', '--tests', 'a.test.js', '--allow', 'allow.json']);
    assert.strictEqual(allowed.status, 0, allowed.stdout + allowed.stderr);
    assert.ok(allowed.stdout.indexOf('ALLOWED | ' + id) >= 0, allowed.stdout);
    assert.ok(allowed.stdout.indexOf('SURVIVED | ') < 0, allowed.stdout);
    fs.writeFileSync(path.join(dir, 'allow.json'), JSON.stringify([{ id, proof: '' }]) + '\n');
    const empty = runCli(dir, ['--base', base, '--files', 'a.js', '--tests', 'a.test.js', '--allow', 'allow.json']);
    assert.strictEqual(empty.status, 2, empty.stdout + empty.stderr);
    assert.ok((empty.stderr || '').indexOf('proof') >= 0, empty.stderr);
    fs.writeFileSync(path.join(dir, 'allow.json'), JSON.stringify([{ id: 'nope:a.js:1:1', proof: 'id is not generated' }]) + '\n');
    fs.writeFileSync(path.join(dir, 'a.test.js'), KILL_TEST);
    git(dir, ['add', 'a.test.js']);
    git(dir, ['commit', '-m', 'kill again']);
    const stale = runCli(dir, ['--base', base, '--files', 'a.js', '--tests', 'a.test.js', '--allow', 'allow.json']);
    assert.strictEqual(stale.status, 0, stale.stdout + stale.stderr);
    assert.ok(stale.stdout.indexOf('stale allow: nope:a.js:1:1') >= 0, stale.stdout);
  });
});

test('timeout and kill -9 restore the mutated file', () => {
  withRepo(dir => {
    const src = 'let i = 0;\nfunction run() {\n  while (i < 1) i += 1;\n  return i;\n}\nmodule.exports = { run };\n';
    const baseSrc = src.replace('i < 1', 'i < 0');
    const base = commitPair(dir, {
      'a.js': baseSrc,
      'a.test.js': "const test = require('node:test');\nconst assert = require('assert');\ntest('t', () => { assert.strictEqual(require('./a').run(), 1); });\n",
    }, { 'a.js': src });
    const started = Date.now();
    const r = runCli(dir, ['--base', base, '--files', 'a.js', '--tests', 'a.test.js'], { ECC_MUTATE_TIMEOUT_MS: '400' });
    assert.ok(Date.now() - started < 8000, String(Date.now() - started));
    assert.strictEqual(r.status, 0, r.stdout + r.stderr);
    assert.ok(r.stdout.indexOf('KILLED | ') >= 0, r.stdout);
    assert.strictEqual(fs.readFileSync(path.join(dir, 'a.js'), 'utf8'), src);
    assert.deepStrictEqual(procsIn(dir), []);
  });
  withRepo(dir => {
    const base = commitPair(dir, {
      'a.js': NUM_BASE,
      'a.test.js': "const test = require('node:test');\nconst assert = require('assert');\ntest('t', () => { const n = require('./a').n; if (n !== 2) { const end = Date.now() + 20000; while (Date.now() < end) {} } assert.strictEqual(n, 2); });\n",
    }, { 'a.js': NUM_HEAD });
    const child = spawn(process.execPath, [CLI, '--base', base, '--files', 'a.js', '--tests', 'a.test.js'], {
      cwd: dir,
      stdio: 'ignore',
      env: Object.assign({}, process.env),
    });
    after(() => { try { process.kill(child.pid, 'SIGKILL'); } catch (err) { /* already gone */ } });
    let killed = 0;
    const deadline = Date.now() + 8000;
    while (Date.now() < deadline && !killed) {
      spawnSync('sleep', ['0.05']);
      const now = fs.readFileSync(path.join(dir, 'a.js'), 'utf8');
      if (now === NUM_HEAD) continue;
      const procs = fs.readdirSync('/proc');
      for (let i = 0; i < procs.length; i += 1) {
        if (procs[i][0] < '1' || procs[i][0] > '9') continue;
        let cmd;
        try { cmd = fs.readFileSync('/proc/' + procs[i] + '/cmdline'); } catch (err) { continue; }
        const parts = String(cmd).split('\0');
        if (parts.indexOf('--test') >= 0 && parts.indexOf('a.test.js') >= 0) {
          let group = Number(procs[i]);
          try {
            const stat = fs.readFileSync('/proc/' + procs[i] + '/stat', 'utf8');
            const rest = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
            group = Number(rest[2]) || group;
          } catch (err) { /* fall back to the pid */ }
          try { process.kill(-group, 'SIGKILL'); }
          catch (err) { process.kill(Number(procs[i]), 'SIGKILL'); }
          killed = 1;
        }
      }
    }
    const waitUntil = Date.now() + 8000;
    let state = 'R';
    while (Date.now() < waitUntil && state !== 'Z' && state !== '') {
      spawnSync('sleep', ['0.05']);
      try {
        const stat = fs.readFileSync('/proc/' + child.pid + '/stat', 'utf8');
        state = stat.slice(stat.lastIndexOf(')') + 2, stat.lastIndexOf(')') + 3);
      } catch (err) {
        state = '';
      }
    }
    assert.strictEqual(killed, 1);
    assert.ok(state === 'Z' || state === '', state);
    assert.strictEqual(fs.readFileSync(path.join(dir, 'a.js'), 'utf8'), NUM_HEAD);
    assert.deepStrictEqual(procsIn(dir), []);
  });
});

test('tree not restored and build snapshot is put back', () => {
  withRepo(dir => {
    const base = commitPair(dir, {
      'a.js': NUM_BASE,
      'b.js': 'exports.b = 1;\n',
      'a.test.js': "const fs = require('fs');\nconst test = require('node:test');\ntest('d', () => { fs.appendFileSync('b.js', '\\n//x\\n'); });\n",
    }, { 'a.js': NUM_HEAD });
    const r = runCli(dir, ['--base', base, '--files', 'a.js', '--tests', 'a.test.js']);
    assert.strictEqual(r.status, 2, r.stdout + r.stderr);
    assert.ok((r.stderr || '').indexOf('mutate: tree not restored') >= 0, r.stderr);
    assert.strictEqual(fs.readFileSync(path.join(dir, 'a.js'), 'utf8'), NUM_HEAD);
  });
  withRepo(dir => {
    fs.mkdirSync(path.join(dir, 'build'), { recursive: true });
    const base = commitPair(dir, {
      'a.js': NUM_BASE,
      'a.test.js': "const fs = require('fs');\nconst test = require('node:test');\ntest('b', () => { fs.writeFileSync('build/a.txt', 'dirty'); });\n",
    }, { 'a.js': NUM_HEAD });
    fs.mkdirSync(path.join(dir, 'build'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'build', 'a.txt'), 'clean');
    const r = runCli(dir, ['--base', base, '--files', 'a.js', '--tests', 'a.test.js']);
    assert.strictEqual(fs.readFileSync(path.join(dir, 'build', 'a.txt'), 'utf8'), 'clean', r.stdout + r.stderr);
    assert.strictEqual(fs.readFileSync(path.join(dir, 'a.js'), 'utf8'), NUM_HEAD);
  });
});

test('baseline restores build after 0-mutant, all-allowed, and failing runs', () => {
  const touch = "const fs = require('fs');\nconst test = require('node:test');\ntest('b', () => { fs.mkdirSync('build', { recursive: true }); fs.writeFileSync('build/a.txt', 'dirty'); });\n";
  const failTouch = "const fs = require('fs');\nconst test = require('node:test');\nconst assert = require('assert');\ntest('b', () => { fs.mkdirSync('build', { recursive: true }); fs.writeFileSync('build/a.txt', 'dirty'); assert.fail('baseline'); });\n";
  withRepo(dir => {
    const base = commitPair(dir, {
      'a.js': 'exports.ok = true;\n',
      'a.test.js': touch,
    }, { 'a.js': 'exports.ok = true;\n// added comment\n' });
    fs.mkdirSync(path.join(dir, 'build'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'build', 'a.txt'), 'clean');
    fs.writeFileSync(path.join(dir, 'allow.json'), '[]\n');
    const r = runCli(dir, ['--base', base, '--files', 'a.js', '--tests', 'a.test.js', '--allow', 'allow.json']);
    assert.strictEqual(r.status, 0, r.stdout + r.stderr);
    assert.ok(r.stdout.indexOf('mutants=0') >= 0, r.stdout);
    assert.strictEqual(fs.readFileSync(path.join(dir, 'build', 'a.txt'), 'utf8'), 'clean', r.stdout + r.stderr);
  });
  withRepo(dir => {
    const base = commitPair(dir, {
      'a.js': NUM_BASE,
      'a.test.js': touch,
    }, { 'a.js': NUM_HEAD });
    const listed = runCli(dir, ['--base', base, '--files', 'a.js', '--list']);
    const ids = [];
    const listedLines = listed.stdout.split('\n');
    for (let i = 0; i < listedLines.length; i += 1) {
      if (listedLines[i].indexOf('LIST | ') === 0) ids.push(listedLines[i].split(' | ')[1]);
    }
    assert.ok(ids.length > 0, listed.stdout);
    fs.writeFileSync(path.join(dir, 'allow.json'), JSON.stringify(ids.map(id => ({ id, proof: 'allowlisted so the runner skips the mutant loop body' }))) + '\n');
    fs.mkdirSync(path.join(dir, 'build'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'build', 'a.txt'), 'clean');
    const r = runCli(dir, ['--base', base, '--files', 'a.js', '--tests', 'a.test.js', '--allow', 'allow.json']);
    assert.strictEqual(r.status, 0, r.stdout + r.stderr);
    assert.ok(r.stdout.indexOf('ALLOWED | ') >= 0, r.stdout);
    assert.strictEqual(fs.readFileSync(path.join(dir, 'build', 'a.txt'), 'utf8'), 'clean', r.stdout + r.stderr);
  });
  withRepo(dir => {
    const base = commitPair(dir, {
      'a.js': NUM_BASE,
      'a.test.js': failTouch,
    }, { 'a.js': NUM_HEAD });
    fs.mkdirSync(path.join(dir, 'build'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'build', 'a.txt'), 'clean');
    fs.writeFileSync(path.join(dir, 'allow.json'), '[]\n');
    const r = runCli(dir, ['--base', base, '--files', 'a.js', '--tests', 'a.test.js', '--allow', 'allow.json']);
    assert.strictEqual(r.status, 2, r.stdout + r.stderr);
    assert.ok((r.stderr || '').indexOf('mutate: baseline tests failed') >= 0, r.stderr);
    assert.strictEqual(fs.readFileSync(path.join(dir, 'build', 'a.txt'), 'utf8'), 'clean', r.stdout + r.stderr);
  });
});

test('missing file exits 2', () => {
  const r = spawnSync(process.execPath, [CLI, '--base', 'HEAD', '--files', 'no-such-mutate-file.js', '--list'], {
    cwd: REPO,
    encoding: 'utf8',
    env: Object.assign({}, process.env),
  });
  assert.strictEqual(r.status, 2, r.stdout + r.stderr);
  assert.ok((r.stderr || '').indexOf('no such file: no-such-mutate-file.js') >= 0, r.stderr);
});

test('empty files argument exits 2', () => {
  const r = spawnSync(process.execPath, [CLI, '--base', 'HEAD', '--files', '', '--list'], {
    cwd: REPO,
    encoding: 'utf8',
    env: Object.assign({}, process.env),
  });
  assert.strictEqual(r.status, 2, r.stdout + r.stderr);
  assert.ok((r.stderr || '').indexOf('mutate: --base and --files are required') >= 0, r.stderr);
});

test('unknown operator exits 2', () => {
  withRepo(dir => {
    const base = commitPair(dir, { 'a.js': NUM_BASE }, { 'a.js': NUM_HEAD });
    const r = runCli(dir, ['--base', base, '--files', 'a.js', '--list', '--only', 'nope']);
    assert.strictEqual(r.status, 2, r.stdout + r.stderr);
    assert.ok((r.stderr || '').indexOf('mutate: unknown operator: nope') >= 0, r.stderr);
  });
});

test('empty --only exits 2', () => {
  withRepo(dir => {
    const base = commitPair(dir, { 'a.js': NUM_BASE }, { 'a.js': NUM_HEAD });
    const empty = runCli(dir, ['--base', base, '--files', 'a.js', '--list', '--only', '']);
    assert.strictEqual(empty.status, 2, empty.stdout + empty.stderr);
    assert.ok((empty.stderr || '').indexOf('mutate: --only requires at least one operator') >= 0, empty.stderr);
    const comma = runCli(dir, ['--base', base, '--files', 'a.js', '--list', '--only', ',']);
    assert.strictEqual(comma.status, 2, comma.stdout + comma.stderr);
    assert.ok((comma.stderr || '').indexOf('mutate: --only requires at least one operator') >= 0, comma.stderr);
  });
});

test('missing test file fails the baseline', () => {
  withRepo(dir => {
    const base = commitPair(dir, { 'a.js': NUM_BASE }, { 'a.js': NUM_HEAD });
    const r = runCli(dir, ['--base', base, '--files', 'a.js', '--tests', 'missing.test.js']);
    assert.strictEqual(r.status, 2, r.stdout + r.stderr);
    assert.ok((r.stderr || '').indexOf('mutate: --tests path must be an existing file: missing.test.js') >= 0, r.stderr);
    assert.ok(r.stdout.indexOf('KILLED | ') < 0, r.stdout);
    assert.ok(r.stdout.indexOf('SURVIVED | ') < 0, r.stdout);
    assert.strictEqual(fs.readFileSync(path.join(dir, 'a.js'), 'utf8'), NUM_HEAD);
  });
});

test('tests argument is a comma list', () => {
  withRepo(dir => {
    const base = commitPair(dir, { 'a.js': NUM_BASE, 'a.test.js': KILL_TEST }, { 'a.js': NUM_HEAD });
    const matchGlob = runCli(dir, ['--base', base, '--files', 'a.js', '--tests', '*.test.js']);
    assert.strictEqual(matchGlob.status, 2, matchGlob.stdout + matchGlob.stderr);
    assert.ok((matchGlob.stderr || '').indexOf('mutate: --tests path must be an existing file: *.test.js') >= 0, matchGlob.stderr);
    assert.ok(matchGlob.stdout.indexOf('KILLED | ') < 0, matchGlob.stdout);
    assert.ok(matchGlob.stdout.indexOf('SURVIVED | ') < 0, matchGlob.stdout);
    const missGlob = runCli(dir, ['--base', base, '--files', 'a.js', '--tests', 'zz*.js']);
    assert.strictEqual(missGlob.status, 2, missGlob.stdout + missGlob.stderr);
    assert.ok((missGlob.stderr || '').indexOf('mutate: --tests path must be an existing file: zz*.js') >= 0, missGlob.stderr);
    assert.ok(missGlob.stdout.indexOf('KILLED | ') < 0, missGlob.stdout);
    assert.ok(missGlob.stdout.indexOf('SURVIVED | ') < 0, missGlob.stdout);
    fs.mkdirSync(path.join(dir, 'tdir'));
    const asDir = runCli(dir, ['--base', base, '--files', 'a.js', '--tests', 'tdir']);
    assert.strictEqual(asDir.status, 2, asDir.stdout + asDir.stderr);
    assert.ok(asDir.stdout.indexOf('KILLED | ') < 0, asDir.stdout);
    assert.ok(asDir.stdout.indexOf('SURVIVED | ') < 0, asDir.stdout);
    fs.writeFileSync(path.join(dir, 'empty.test.js'), '');
    const empty = runCli(dir, ['--base', base, '--files', 'a.js', '--tests', 'empty.test.js']);
    assert.strictEqual(empty.status, 2, empty.stdout + empty.stderr);
    assert.ok((empty.stderr || '').indexOf('baseline ran 0 tests') >= 0, empty.stderr);
    assert.ok(empty.stdout.indexOf('KILLED | ') < 0, empty.stdout);
    assert.ok(empty.stdout.indexOf('SURVIVED | ') < 0, empty.stdout);
    fs.writeFileSync(path.join(dir, 'b.test.js'), KILL_TEST);
    git(dir, ['add', 'b.test.js']);
    git(dir, ['commit', '-m', 'b']);
    const both = runCli(dir, ['--base', base, '--files', 'a.js', '--tests', 'a.test.js, b.test.js']);
    assert.strictEqual(both.status, 0, both.stdout + both.stderr);
    assert.ok(both.stdout.indexOf('KILLED | ') >= 0, both.stdout);
  });
});

test('nested runs drop NODE_TEST_CONTEXT', () => {
  withRepo(dir => {
    const body = "const test = require('node:test');\nconst assert = require('assert');\ntest('t', () => { assert.strictEqual(require('./a').n, 2); });\n";
    const base = commitPair(dir, { 'a.js': NUM_BASE, 'a.test.js': body }, { 'a.js': NUM_HEAD });
    const r = runCli(dir, ['--base', base, '--files', 'a.js', '--tests', 'a.test.js'], { NODE_TEST_CONTEXT: 'child-v8' });
    assert.strictEqual(r.status, 0, r.stdout + r.stderr);
    assert.ok(r.stdout.indexOf('KILLED | ') >= 0, r.stdout);
    assert.ok(r.stdout.indexOf('SURVIVED | ') < 0, r.stdout);
  });
});

test('added line that starts with plus signs is included', () => {
  withRepo(dir => {
    const base = commitPair(dir, { 'a.js': 'exports.n = 1;\n' }, { 'a.js': '++marker;\nexports.n = 1;\n' });
    const r = runCli(dir, ['--base', base, '--files', 'a.js', '--list']);
    assert.strictEqual(r.status, 0, r.stderr);
    assert.ok(r.stdout.indexOf('| stmt |') >= 0, r.stdout);
  });
});

test('missing setsid still runs node', () => {
  withRepo(dir => {
    const marker = "const fs = require('fs');\nconst test = require('node:test');\nconst assert = require('assert');\ntest('t', () => { fs.writeFileSync('ran.txt', 'yes'); assert.strictEqual(typeof require('./a').n, 'number'); });\n";
    const base = commitPair(dir, { 'a.js': NUM_BASE, 'a.test.js': marker }, { 'a.js': NUM_HEAD });
    const r = runCli(dir, ['--base', base, '--files', 'a.js', '--tests', 'a.test.js'], { PATH: toolBin(['setsid']) });
    assert.strictEqual(r.status, 1, r.stdout + r.stderr);
    assert.ok(r.stdout.indexOf('SURVIVED | ') >= 0, r.stdout);
    assert.strictEqual(fs.readFileSync(path.join(dir, 'ran.txt'), 'utf8'), 'yes');
  });
});

test('missing setsid still kills a timed-out child', () => {
  withRepo(dir => {
    const src = 'let i = 0;\nfunction run() {\n  while (i < 1) i += 1;\n  return i;\n}\nmodule.exports = { run };\n';
    const base = commitPair(dir, {
      'a.js': src.replace('i < 1', 'i < 0'),
      'a.test.js': "const test = require('node:test');\nconst assert = require('assert');\ntest('t', () => { assert.strictEqual(require('./a').run(), 1); });\n",
    }, { 'a.js': src });
    const started = Date.now();
    const r = runCli(dir, ['--base', base, '--files', 'a.js', '--tests', 'a.test.js'], {
      PATH: toolBin(['setsid']),
      ECC_MUTATE_TIMEOUT_MS: '400',
    });
    assert.ok(Date.now() - started < 8000, String(Date.now() - started));
    assert.strictEqual(r.status, 0, r.stdout + r.stderr);
    assert.ok(r.stdout.indexOf('exit 124') >= 0, r.stdout);
    assert.strictEqual(fs.readFileSync(path.join(dir, 'a.js'), 'utf8'), src);
    assert.deepStrictEqual(procsIn(dir), []);
  });
});

test('missing diff still compares the build tree', () => {
  withRepo(dir => {
    fs.mkdirSync(path.join(dir, 'build'), { recursive: true });
    const base = commitPair(dir, {
      'a.js': NUM_BASE,
      'a.test.js': "const fs = require('fs');\nconst test = require('node:test');\nconst assert = require('assert');\ntest('b', () => { fs.writeFileSync('build/a.txt', 'dirty'); assert.strictEqual(require('./a').n, 2); });\n",
    }, { 'a.js': NUM_HEAD });
    fs.mkdirSync(path.join(dir, 'build'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'build', 'a.txt'), 'clean');
    const r = runCli(dir, ['--base', base, '--files', 'a.js', '--tests', 'a.test.js'], { PATH: toolBin(['diff']) });
    assert.strictEqual(fs.readFileSync(path.join(dir, 'build', 'a.txt'), 'utf8'), 'clean', r.stdout + r.stderr);
    assert.ok((r.stderr || '').indexOf('tree not restored') < 0, r.stderr);
    assert.ok((r.stderr || '').indexOf('diff not found') < 0, r.stderr);
    assert.strictEqual(r.status, 0, r.stdout + r.stderr);
  });
});

test('dead mutate temp dirs are removed', () => {
  let dead = 0;
  for (let p = 300000; p < 300200; p += 1) {
    try { process.kill(p, 0); }
    catch (err) {
      if (err.code === 'ESRCH') { dead = p; break; }
    }
  }
  assert.ok(dead);
  const root = os.tmpdir();
  const gone = path.join(root, 'ecc-mutate-' + dead + '-gone');
  const keepPid = path.join(root, 'ecc-mutate-' + process.pid + '-keep');
  const huge = path.join(root, 'ecc-mutate-2147483648-huge');
  const idle = fs.mkdtempSync(path.join(root, 'ecc-mutate-repo-'));
  fs.mkdirSync(gone);
  fs.mkdirSync(keepPid);
  fs.mkdirSync(huge);
  after(() => {
    fs.rmSync(keepPid, { recursive: true, force: true });
    fs.rmSync(huge, { recursive: true, force: true });
    fs.rmSync(gone, { recursive: true, force: true });
    forgetRepo(idle);
  });
  withRepo(dir => {
    const base = commitPair(dir, { 'a.js': NUM_BASE }, { 'a.js': NUM_HEAD });
    const r = runCli(dir, ['--base', base, '--files', 'a.js', '--list']);
    assert.strictEqual(r.status, 0, r.stderr);
    assert.strictEqual(fs.existsSync(gone), false);
    assert.strictEqual(fs.existsSync(idle), false);
    assert.strictEqual(fs.existsSync(dir), true);
    assert.strictEqual(fs.existsSync(keepPid), true);
    assert.strictEqual(fs.existsSync(huge), true);
  });
});

test('nested CLI with its own TMPDIR leaves parent ecc-mutate pid dirs', () => {
  const marker = path.join(PARENT_TMP, 'ecc-mutate-' + process.pid + '-keep-nested');
  const nestedTmp = fs.mkdtempSync(path.join('/tmp', 'ecc-mutate-test-'));
  fs.mkdirSync(marker);
  after(() => {
    fs.rmSync(marker, { recursive: true, force: true });
    fs.rmSync(nestedTmp, { recursive: true, force: true });
  });
  withRepo(dir => {
    const base = commitPair(dir, { 'a.js': NUM_BASE }, { 'a.js': NUM_HEAD });
    const r = runCli(dir, ['--base', base, '--files', 'a.js', '--list'], { TMPDIR: nestedTmp });
    assert.strictEqual(r.status, 0, r.stderr);
    assert.strictEqual(fs.existsSync(marker), true);
  });
});

test('cli --list spawnSync keeps the mutants summary past 64 KB', () => {
  withRepo(dir => {
    let head = '';
    for (let i = 0; i < 2000; i += 1) head += 'const n' + i + ' = 1;\n';
    const base = commitPair(dir, { 'a.js': 'const n0 = 0;\n' }, { 'a.js': head });
    const r = spawnSync(process.execPath, [CLI, '--base', base, '--files', 'a.js', '--list'], {
      cwd: dir,
      encoding: 'utf8',
      env: Object.assign({}, process.env),
      maxBuffer: 20 * 1024 * 1024,
    });
    assert.strictEqual(r.status, 0, r.stderr);
    assert.ok((r.stdout || '').length > 65536, String((r.stdout || '').length));
    const lines = String(r.stdout || '').split('\n').filter(line => line.length > 0);
    assert.ok(lines.length > 0, r.stdout);
    const last = lines[lines.length - 1];
    assert.ok(last.indexOf('mutants=') === 0, last);
    const listed = lines.filter(line => line.indexOf('LIST | ') === 0);
    const match = /^mutants=(\d+) /.exec(last);
    assert.ok(match, last);
    assert.strictEqual(listed.length, Number(match[1]), last + ' listed=' + listed.length);
  });
});

test('runNode stdin is a character device', () => {
  if (process.platform === 'win32') return;
  withRepo(dir => {
    const body = "const fs = require('fs');\nconst test = require('node:test');\nconst assert = require('assert');\ntest('t', () => {\n  if (process.platform !== 'win32') {\n    let chr = fs.fstatSync(0).isCharacterDevice();\n    if (!chr) {\n      const parent = '/proc/' + process.ppid + '/fd/0';\n      chr = fs.statSync(parent).isCharacterDevice();\n      assert.strictEqual(fs.readlinkSync(parent), '/dev/null');\n    }\n    assert.strictEqual(chr, true);\n  }\n  assert.strictEqual(require('./a').n, 2);\n});\n";
    const base = commitPair(dir, { 'a.js': NUM_BASE, 'a.test.js': body }, { 'a.js': NUM_HEAD });
    const r = runCli(dir, ['--base', base, '--files', 'a.js', '--tests', 'a.test.js']);
    assert.strictEqual(r.status, 0, r.stdout + r.stderr);
    assert.ok(r.stdout.indexOf('KILLED | ') >= 0, r.stdout);
  });
});

test('agent rules name the mutation sections', () => {
  const text = fs.readFileSync(path.join(REPO, 'docs', 'cursor-plugin', 'AGENT-RULES.md'), 'utf8');
  assert.ok(text.indexOf('## Mutation runner') >= 0);
  assert.ok(text.indexOf('## Interim report') >= 0);
  assert.ok(text.indexOf('## Agent error catalogue') >= 0);
  assert.ok(text.indexOf('SIGKILL of `mutate.js` itself leaves the mutant in the tree') >= 0);
  assert.ok(text.indexOf('git checkout -- <file>') >= 0);
  assert.ok(text.indexOf('git status') >= 0);
  assert.ok(text.indexOf('--tests <files>') >= 0);
  assert.ok(text.indexOf('harness-6') >= 0);
});

cleanupTestTmp();
console.log('\nPassed: ' + passed + ', Failed: ' + failed);
process.exit(failed === 0 ? 0 : 1);
