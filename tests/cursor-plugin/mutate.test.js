/**
 * Mutation catalogue and mutate.js CLI.
 * Run: node tests/cursor-plugin/mutate.test.js
 */

'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { spawn, spawnSync } = require('child_process');
const { generateMutants, OPS, collect, same, push, hexAt, atomEnd, opAt, classEnd } = require('../../scripts/lib/cursor-plugin/mutate');
const { TIMEOUT_MS, syntaxCode, classifyRun, blankProof } = require('../../scripts/cursor-plugin/mutate');

const REPO = path.resolve(__dirname, '..', '..');
const CLI = path.join(REPO, 'scripts', 'cursor-plugin', 'mutate.js');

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
  ['call-drop', 's.trim().replace(a, b).filter(x).slice(1);\n', [1],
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
  ['subst', 'const s = `a-${ b }`;\n', [1],
    ['DEL "-${ b }"']],
  ['subst', 'const s = `pre ${`inner ${x}` } tail`;\n', [1],
    ['DEL " ${`inner ${x}` }"', 'DEL " ${x}"']],
  ['subst', 'const s = `a-${`b-${c}`}-d`;\n', [1],
    ['DEL "-${`b-${c}`}"', 'DEL "-${c}"']],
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
  ['cond', 'if (!a && b === c) x;\nwhile (d < e) y;\nconst z = p ? q : r;\nconst u = j <= k || m >= n;\nif (a > b) x;\nif (a !== b) x;\ndo x; while (ready);\nfor (; ready; ) x;\n', [1, 2, 3, 4, 5, 6, 7, 8],
    ['!', '!(!a && b === c)', '!(a !== b)', '!(a > b)', '!(d < e)', '!(p)', '!(ready)', '!(ready)', '!==', '!a', '&&', '<', '<=', '===', '>', '>=', 'DEL "!"', 'b === c', 'false', 'false', 'false', 'false', 'false', 'false', 'false', 'j <= k', 'm >= n', 'true', 'true', 'true', 'true', 'true', 'true', 'true', '||']],
  ['regex', String.raw`const r = /[\\\u0000-\u001F\u2028\u2029"]/g;` + '\n', [1], [
    String.raw`/[\\\u0000-\u001F\u2028"]/g`,
    String.raw`/[\\\u0000-\u001F\u2028\u2029"]/`,
    String.raw`/[\\\u0000-\u001F\u2028\u2029]/g`,
    String.raw`/[\\\u0000-\u001F\u2029"]/g`,
    String.raw`/[\\\u2028\u2029"]/g`,
    String.raw`/[\u0000-\u001F\u2028\u2029"]/g`,
  ]],
  ['regex', String.raw`const r = /[\x00-\x1F]/;` + '\n', [1], ['/[]/']],
  ['regex', String.raw`const r = /[\x0a-\x0f]/;` + '\n', [1], ['/[]/']],
  ['regex', String.raw`const r = /[\u004A]/;` + '\n', [1], ['/[]/']],
  ['regex', String.raw`const r = /[\u{0000}-\u{001F}]/u;` + '\n', [1], [String.raw`/[\u{0000}-\u{001F}]/`, '/[]/u']],
  ['regex', 'const r = /[/]/u;\n', [1], ['/[/]/', '/[]/u']],
];

const NEG = [
  ['regex', 'const s = "[a-z]";\n', [1]],
  ['call-drop', 's.slice(1);\n', [1]],
  ['cond', 'const x = a + b;\n', [1]],
  ['logic', 'const y = c + d;\n', [1]],
  ['wrap', 'function other(v){return v;}\nconst c = other(z);\n', [1, 2]],
  ['msg', "console.log('pre: body (tail)');\n", [1]],
  ['opt', 'parse(x, 1);\n', [1]],
  ['stmt', 'function f(){ return; }\n', [1]],
  ['subst', 'const s = `abc`;\n', [1]],
  ['order', 'arr.map(fn);\n', [1]],
  ['hasown', 'if (o.hasOwnProperty(k)) x;\n', [1]],
  ['default', 'function f(p, q) { return p; }\n', [1]],
  ['eq', 'if (a == b) x;\n', [1]],
  ['coerce', "const a = Number(x).padEnd(2, '0');\n", [1]],
  ['literal', 'const n = "1";\nconst t = null;\n', [1, 2]],
];

test('each operator replacement list', () => {
  for (let i = 0; i < CASES.length; i += 1) {
    const row = CASES[i];
    const got = shown(mutants(row[1], row[2]), row[0]);
    assert.deepStrictEqual(got, row[3].slice().sort(), row[0] + ' ' + JSON.stringify(got));
  }
});

test('each operator has a negative fixture', () => {
  assert.strictEqual(NEG.length, OPS.length);
  for (let i = 0; i < NEG.length; i += 1) {
    const row = NEG[i];
    const got = shown(mutants(row[1], row[2]), row[0]);
    assert.deepStrictEqual(got, [], row[0] + ' ' + JSON.stringify(got));
  }
  assert.ok(Array.isArray(mutants('for (;;) {}\n', [1])));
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

test('syntax mutant fails node --check', () => {
  const src = 'function f(){ label: while (a) continue label; }\n';
  const all = mutants(src, [1]);
  const file = path.join('/tmp', 'ecc-mutate-syntax.js');
  after(() => fs.rmSync(file, { force: true }));
  const bad = [];
  for (let i = 0; i < all.length; i += 1) {
    fs.writeFileSync(file, all[i].mutatedSource);
    const r = spawnSync(process.execPath, ['--check', file], { encoding: 'utf8' });
    if (r.status !== 0) bad.push(all[i]);
  }
  assert.strictEqual(bad.length, 1);
  assert.strictEqual(bad[0].op, 'stmt');
  assert.notStrictEqual(spawnSync(process.execPath, ['--check', file], { encoding: 'utf8' }).status, 0);
});

test('walk skips null and still visits a leading child', () => {
  assert.doesNotThrow(() => collect('x', null, []));
  const edits = [];
  collect('1', {
    body: [{ type: 'Literal', value: 1, start: 0, end: 1, raw: '1' }],
    type: 'Program',
    start: 0,
    end: 1,
  }, edits);
  let hit = 0;
  for (let i = 0; i < edits.length; i += 1) {
    if (edits[i].op === 'literal' && edits[i].text === '2') hit = 1;
  }
  assert.strictEqual(hit, 1);
  const bare = [];
  collect('1', { foo: { type: 'Literal', value: 1, start: 0, end: 1, raw: '1' } }, bare);
  assert.strictEqual(bare.length, 0);
});

test('walk bound does not read past own keys', () => {
  let saw = 0;
  const marker = { type: 'Identifier', name: 'z', start: 0, end: 1 };
  const body = new Proxy([], {
    get(target, prop, receiver) {
      if (prop === '0') {
        saw += 1;
        return marker;
      }
      return Reflect.get(target, prop, receiver);
    },
  });
  const ast = new Proxy({ type: 'Program', start: 0, end: 1, body }, {
    get(target, prop, receiver) {
      if (prop === 'undefined') {
        saw += 1;
        return marker;
      }
      return Reflect.get(target, prop, receiver);
    },
  });
  collect('z', ast, []);
  assert.strictEqual(saw, 0);
});

test('bang operator without UnaryExpression is not stripped', () => {
  const src = 'const x = a;\n';
  const ast = {
    type: 'Program',
    start: 0,
    end: src.length,
    body: [{
      type: 'ExpressionStatement',
      start: 0,
      end: src.length,
      expression: {
        type: 'BinaryExpression',
        operator: '!',
        start: 10,
        end: 11,
        left: { type: 'Identifier', name: 'a', start: 10, end: 11 },
        right: { type: 'Identifier', name: 'b', start: 12, end: 13 },
      },
    }],
  };
  const edits = [];
  collect(src, ast, edits);
  const dropped = [];
  for (let i = 0; i < edits.length; i += 1) {
    if (edits[i].op === 'cond' && edits[i].text === '' && edits[i].start === 10) dropped.push(edits[i]);
  }
  assert.strictEqual(dropped.length, 0);
});

test('strict equality rejects coercion and exports stay live', () => {
  assert.strictEqual(same(0, '0'), false);
  assert.strictEqual(same(1, 1), true);
  assert.strictEqual(same('!', '!'), true);
  assert.strictEqual(OPS.length, 15);
  assert.strictEqual(typeof collect, 'function');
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

test('for-in is not a hasown mutant and class fields parse', () => {
  const loop = mutants('function f(o){ for (const key in o) return key; }\n', [1]);
  assert.ok(!loop.some(m => m.op === 'hasown'));
  const fields = mutants('class A { x = 1 }\n', [1]);
  assert.ok(fields.some(m => m.op === 'literal' && m.replacement === '2'));
});

test('each separator is eaten beside a substitution', () => {
  const seps = [' ', ',', ';', '|', '/', ':', '-', '_', '.', '\t'];
  for (let i = 0; i < seps.length; i += 1) {
    const sep = seps[i];
    const src = 'const s = `' + sep + '${a}x`;\n';
    const got = shown(mutants(src, [1]), 'subst');
    assert.ok(got.indexOf('DEL ' + JSON.stringify(sep + '${a}')) >= 0, JSON.stringify(sep) + ' ' + JSON.stringify(got));
  }
});

test('push drops an inverted or negative span', () => {
  const edits = [];
  push(edits, 'stmt', -1, 0, '');
  push(edits, 'stmt', 5, 4, 'x');
  assert.strictEqual(edits.length, 0);
  push(edits, 'stmt', 1, 2, 'x');
  assert.strictEqual(edits.length, 1);
  assert.strictEqual(typeof push, 'function');
});

test('hex digits, atoms, and operator spans', () => {
  assert.strictEqual(hexAt('0', 0, 1), 1);
  assert.strictEqual(hexAt('9', 0, 1), 1);
  assert.strictEqual(hexAt('a', 0, 1), 1);
  assert.strictEqual(hexAt('f', 0, 1), 1);
  assert.strictEqual(hexAt('A', 0, 1), 1);
  assert.strictEqual(hexAt('F', 0, 1), 1);
  assert.strictEqual(hexAt('/', 0, 1), 0);
  assert.strictEqual(hexAt(':', 0, 1), 0);
  assert.strictEqual(hexAt('g', 0, 1), 0);
  assert.strictEqual(hexAt('G', 0, 1), 0);
  assert.strictEqual(hexAt('`', 0, 1), 0);
  assert.strictEqual(hexAt('@', 0, 1), 0);
  assert.strictEqual(hexAt('0', 1, 1), 0);
  assert.strictEqual(hexAt('0A', 1, 1), 0);
  assert.strictEqual(hexAt('', 0, 0), 0);
  assert.strictEqual(atomEnd('a', 0, 1), 1);
  assert.strictEqual(atomEnd('\\', 0, 1), 1);
  assert.strictEqual(atomEnd('ab', 2, 2), 2);
  assert.strictEqual(atomEnd('\\u0000', 0, 6), 6);
  assert.strictEqual(atomEnd('\\u000g', 0, 6), 2);
  assert.strictEqual(atomEnd('\\u{a}', 0, 5), 5);
  assert.strictEqual(atomEnd('\\u{', 0, 3), 2);
  assert.strictEqual(atomEnd('\\u{}', 0, 4), 2);
  assert.strictEqual(atomEnd('\\u{g}', 0, 5), 2);
  assert.strictEqual(atomEnd('\\x0A', 0, 4), 4);
  assert.strictEqual(atomEnd('\\x0G', 0, 4), 2);
  assert.strictEqual(atomEnd('\\u12', 0, 4), 2);
  assert.strictEqual(atomEnd('\\n', 0, 2), 2);
  assert.strictEqual(classEnd('[abc]', 0), 4);
  assert.strictEqual(classEnd('[^a]', 0), 3);
  assert.strictEqual(classEnd('[]]', 0), 2);
  assert.strictEqual(classEnd('[a\\]b]', 0), 5);
  assert.strictEqual(classEnd('[abc', 0), -1);
  const src = 'const x = a === b;\n';
  const ms = mutants(src, [1]);
  const eq = ms.filter(m => m.op === 'eq');
  assert.strictEqual(eq.length, 1);
  assert.strictEqual(eq[0].mutatedSource, 'const x = a == b;\n');
  const ast = require('acorn').parse(src, { ecmaVersion: 'latest' });
  const node = ast.body[0].declarations[0].init;
  assert.deepStrictEqual(opAt(src, node), [node.left.end + 1, node.left.end + 4]);
  const missing = { operator: '===', left: { end: 0 }, right: { start: 1 } };
  assert.deepStrictEqual(opAt('x', missing), [0, 0]);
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
  const dir = fs.mkdtempSync(path.join('/tmp', 'ecc-mutate-repo-'));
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
  process.exit(1);
});

function toolBin(skip) {
  const dir = fs.mkdtempSync(path.join('/tmp', 'ecc-mutate-bin-'));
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

test('empty files argument exits 2', () => {
  const r = spawnSync(process.execPath, [CLI, '--base', 'HEAD', '--files', '', '--list'], {
    cwd: REPO,
    encoding: 'utf8',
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

test('missing test file fails the baseline', () => {
  withRepo(dir => {
    const base = commitPair(dir, { 'a.js': NUM_BASE }, { 'a.js': NUM_HEAD });
    const r = runCli(dir, ['--base', base, '--files', 'a.js', '--tests', 'missing.test.js']);
    assert.strictEqual(r.status, 2, r.stdout + r.stderr);
    assert.ok((r.stderr || '').indexOf('mutate: baseline tests failed') >= 0, r.stderr);
    assert.ok(r.stdout.indexOf('KILLED | ') < 0, r.stdout);
    assert.strictEqual(fs.readFileSync(path.join(dir, 'a.js'), 'utf8'), NUM_HEAD);
  });
});

test('tests argument is a comma list', () => {
  withRepo(dir => {
    const base = commitPair(dir, { 'a.js': NUM_BASE, 'a.test.js': KILL_TEST }, { 'a.js': NUM_HEAD });
    const globbed = runCli(dir, ['--base', base, '--files', 'a.js', '--tests', 'zz*.js']);
    assert.strictEqual(globbed.status, 1, globbed.stdout + globbed.stderr);
    assert.ok(globbed.stdout.indexOf('SURVIVED | ') >= 0, globbed.stdout);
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
  const gone = path.join('/tmp', 'ecc-mutate-' + dead + '-gone');
  const keepPid = path.join('/tmp', 'ecc-mutate-' + process.pid + '-keep');
  const huge = path.join('/tmp', 'ecc-mutate-2147483648-huge');
  const idle = fs.mkdtempSync(path.join('/tmp', 'ecc-mutate-repo-'));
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

test('agent rules name the mutation sections', () => {
  const text = fs.readFileSync(path.join(REPO, 'docs', 'cursor-plugin', 'AGENT-RULES.md'), 'utf8');
  assert.ok(text.indexOf('## Mutation runner') >= 0);
  assert.ok(text.indexOf('## Interim report') >= 0);
  assert.ok(text.indexOf('## Agent error catalogue') >= 0);
  assert.ok(text.indexOf('SIGKILL of `mutate.js` itself leaves the mutant in the tree') >= 0);
  assert.ok(text.indexOf('git checkout -- <file>') >= 0);
  assert.ok(text.indexOf('git status') >= 0);
});

console.log('\nPassed: ' + passed + ', Failed: ' + failed);
process.exit(failed === 0 ? 0 : 1);
