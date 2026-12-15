/**
 * Mutation catalogue and mutate.js CLI.
 * Run: node tests/cursor-plugin/mutate.test.js
 */

'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { spawn, spawnSync } = require('child_process');
const { generateMutants } = require('../../scripts/lib/cursor-plugin/mutate');
const { TIMEOUT_MS } = require('../../scripts/cursor-plugin/mutate');

const REPO = path.resolve(__dirname, '..', '..');
const CLI = path.join(REPO, 'scripts', 'cursor-plugin', 'mutate.js');

let passed = 0;
let failed = 0;
let afterFns = [];

function after(fn) {
  afterFns.push(fn);
}

function test(name, fn) {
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
  if (error) process.exit(1);
}

function shown(ms, op) {
  const out = [];
  for (let i = 0; i < ms.length; i += 1) {
    const m = ms[i];
    let hit = 0;
    for (let j = 0; j < m.ids.length; j += 1) if (m.ids[j].indexOf(op + ':') === 0) hit = 1;
    if (!hit) continue;
    out.push(m.replacement === '' ? 'DEL ' + JSON.stringify(m.original) : m.replacement);
  }
  return out.sort();
}

function mutants(src, lines) {
  return generateMutants(src, { lines, file: 't.js' });
}

const CASES = [
  ['regex', 'const r = /^[ \\t]*[a-z]+\\r?\\n+$/m;\n', [1],
    ['/[ \\t]*[a-z]+\\r?\\n+$/m', '/^[ \\t]*[]+\\r?\\n+$/m', '/^[ \\t]*[a-z]*\\r?\\n+$/m', '/^[ \\t]*[a-z]+\\n+$/m', '/^[ \\t]*[a-z]+\\r?\\n*$/m', '/^[ \\t]*[a-z]+\\r?\\n+$/', '/^[ \\t]*[a-z]+\\r?\\n+/m', '/^[ \\t]+[a-z]+\\r?\\n+$/m', '/^[ ]*[a-z]+\\r?\\n+$/m', '/^[\\t]*[a-z]+\\r?\\n+$/m', '/^[a-z]+\\r?\\n+$/m']],
  ['call-drop', 's.trim().replace(a, b).filter(x);\n', [1],
    ['DEL ".filter(x)"', 'DEL ".replace(a, b)"', 'DEL ".trim()"']],
  ['logic', 'const y = c ?? d;\nconst z = p ? q : r;\n', [1, 2],
    ['c', 'q', 'r']],
  ['wrap', 'function yamlQuote(s){return s;}\nfunction stripLeadingBom(t){return t;}\nfunction other(v){return v;}\nconst a = yamlQuote(x);\nconst b = stripLeadingBom(y);\nconst c = other(z);\n', [1, 2, 3, 4, 5, 6],
    ['x', 'y']],
  ['msg', "throw new Error('pre: body (tail)');\n", [1],
    ["'body (tail)'", "'pre: body'", "'x'"]],
  ['opt', 'parse(x, { schema: 1, strict: true });\n', [1],
    ['{ schema: 1 }', '{ strict: true }']],
  ['stmt', 'function f(){\nwhile (a) continue;\nreturn a + b;\nthrow e;\ni++;\nn += 1;\n}\n', [2, 3, 4, 5, 6],
    ['2', 'DEL "++"', 'DEL "continue;"', 'DEL "throw e;"', 'return']],
  ['subst', 'const s = `a-${b}-c|${d}e${f}`;\n', [1],
    ['DEL "${f}"', 'DEL "-${b}"', 'DEL "|${d}"']],
  ['order', 'arr.sort(fn).reverse();\n', [1],
    ['DEL ".reverse()"', 'DEL ".sort(fn)"']],
  ['hasown', 'if (Object.prototype.hasOwnProperty.call(o, k) && (k in o)) x;\n', [1],
    ["(k || '')", "(k || '')", "(o || '')", "(o || '')", 'o[k]', 'o[k]']],
  ['default', 'function f(p = v, q) { return { k: v, m }; }\n', [1],
    ['() => {}', 'DEL " = v"', 'm: null', 'null', 'null']],
  ['eq', 'if (a === b && c !== d) x;\n', [1],
    ['!=', '==']],
  ['coerce', "const a = String(x).padStart(2, '0');\n", [1],
    ["DEL \".padStart(2, '0')\"", 'x']],
  ['literal', 'const n = 1;\nconst t = true;\nconst f = false;\n', [1, 2, 3],
    ['2', 'false', 'true']],
  ['cond', 'if (!a && b === c) x;\nwhile (d < e) y;\nconst z = p ? q : r;\nconst u = j <= k || m >= n;\n', [1, 2, 3, 4],
    ['!', '!(!a && b === c)', '!(d < e)', '!(p)', '!==', '!a', '&&', '<', '<=', '>', 'DEL "!"', 'b === c', 'false', 'false', 'false', 'j <= k', 'm >= n', 'true', 'true', 'true', '||']],
];

test('each operator replacement list', () => {
  for (let i = 0; i < CASES.length; i += 1) {
    const row = CASES[i];
    const got = shown(mutants(row[1], row[2]), row[0]);
    assert.deepStrictEqual(got, row[3].slice().sort(), row[0] + ' ' + JSON.stringify(got));
  }
});

test('string, comment, and regex bar do not yield logic mutants', () => {
  const src = 'const s = "a || b"; // a || b\nconst r = /a||b/;\nconst x = a || b;\n';
  assert.deepStrictEqual(mutants(src, [1, 2]), []);
  const live = mutants(src, [3]);
  assert.ok(live.length > 0);
  for (let i = 0; i < live.length; i += 1) assert.strictEqual(live[i].line, 3);
  const division = mutants('const x = a / b;\n', [1]);
  assert.deepStrictEqual(division, []);
});

test('duplicate mutatedSource collapses and ids stay stable', () => {
  const src = 'const x = a || b;\n';
  const once = mutants(src, [1]);
  const twice = mutants(src, [1]);
  assert.deepStrictEqual(once.map(m => m.id), twice.map(m => m.id));
  const hit = once.find(m => m.replacement === 'a');
  assert.ok(hit);
  assert.strictEqual(hit.collapsed, 1);
  assert.strictEqual(hit.ids.length, 2);
  assert.ok(hit.ids.some(id => id.indexOf('logic:') === 0));
  assert.ok(hit.ids.some(id => id.indexOf('cond:') === 0));
});

test('syntax mutant fails node --check and is flagged', () => {
  const src = 'function f(){ label: while (a) continue label; }\n';
  const bad = mutants(src, [1]).filter(m => m.syntax);
  assert.strictEqual(bad.length, 1);
  assert.strictEqual(bad[0].op, 'stmt');
  const file = path.join('/tmp', 'ecc-mutate-syntax.js');
  after(() => fs.rmSync(file, { force: true }));
  fs.writeFileSync(file, bad[0].mutatedSource);
  const r = spawnSync(process.execPath, ['--check', file], { encoding: 'utf8' });
  assert.notStrictEqual(r.status, 0);
});

test('for-in is not a hasown mutant and class fields parse', () => {
  const loop = mutants('function f(o){ for (const key in o) return key; }\n', [1]);
  assert.ok(!loop.some(m => m.op === 'hasown'));
  const fields = mutants('class A { x = 1 }\n', [1]);
  assert.ok(fields.some(m => m.op === 'literal' && m.replacement === '2'));
});

test('default timeout is 20000', () => {
  assert.strictEqual(TIMEOUT_MS, 20000);
});

function git(dir, args) {
  const r = spawnSync('git', ['-c', 'user.email=t@example.com', '-c', 'user.name=tester'].concat(args), {
    cwd: dir,
    encoding: 'utf8',
  });
  if (r.status !== 0) throw new Error((r.stderr || r.stdout || 'git failed') + ' ' + args.join(' '));
  return r;
}

function withRepo(fn) {
  const dir = fs.mkdtempSync(path.join('/tmp', 'ecc-mutate-repo-'));
  after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return fn(dir);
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
const KILL_TEST = "const test = require('node:test');\nconst assert = require('assert');\ntest('t', () => { assert.strictEqual(require('./a').n, 1); });\n";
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
    const only = runCli(dir, ['--base', base, '--files', 'a.js', '--list', '--only', 'regex']);
    assert.strictEqual(only.status, 0, only.stderr);
    assert.ok(only.stdout.indexOf('literal:') < 0, only.stdout);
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
    const id = listed.stdout.split('\n')[0].split(' | ')[1];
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
      'a.test.js': "const test = require('node:test');\ntest('t', () => { const end = Date.now() + 20000; while (Date.now() < end) {} });\n",
    }, { 'a.js': NUM_HEAD });
    const child = spawn(process.execPath, [CLI, '--base', base, '--files', 'a.js', '--tests', 'a.test.js'], {
      cwd: dir,
      stdio: 'ignore',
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

test('missing file exits 2', () => {
  const r = spawnSync(process.execPath, [CLI, '--base', 'HEAD', '--files', 'no-such-mutate-file.js', '--list'], {
    cwd: REPO,
    encoding: 'utf8',
  });
  assert.strictEqual(r.status, 2, r.stdout + r.stderr);
  assert.ok((r.stderr || '').indexOf('no such file: no-such-mutate-file.js') >= 0, r.stderr);
});

console.log('\nPassed: ' + passed + ', Failed: ' + failed);
process.exit(failed === 0 ? 0 : 1);
