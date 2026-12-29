/**
 * In-memory unit tests for scripts/lib/cursor-plugin/mutate.js.
 * Run: node tests/cursor-plugin/mutate-lib.test.js
 */

'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const { generateMutants, OPS, collect, same, push, hexAt, atomEnd, opAt, classEnd } = require('../../scripts/lib/cursor-plugin/mutate');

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
  ['call-drop', 's.trim().replace(a, b).filter(x).slice(1);\n', [1],
    ['DEL ".filter(x)"', 'DEL ".replace(a, b)"', 'DEL ".trim()"']],
  ['logic', 'const y = c ?? d;\nconst z = p ? q : r;\n', [1, 2],
    ['c', 'q', 'r']],
  ['wrap', 'function yamlQuote(s){return s;}\nfunction stripLeadingBom(t){return t;}\nfunction other(v){return v;}\nconst a = yamlQuote(x);\nconst b = stripLeadingBom(y);\nconst c = other(z);\n', [1, 2, 3, 4, 5, 6],
    ['x', 'y']],
  ['wrap', 'const yamlQuote = (s) => s;\nconst a = yamlQuote(x);\n', [1, 2],
    ['x']],
  ['msg', "throw new Error('pre: body (tail)');\n", [1],
    ["'body (tail)'", "'pre: body'", "'x'"]],
  ['opt', 'parse(x, { schema: 1, strict: true });\n', [1],
    ['{ schema: 1 }', '{ strict: true }']],
  ['stmt', 'function f(){\nwhile (a) continue;\nreturn a + b;\nthrow e;\ni++;\nn += 1;\n}\n', [2, 3, 4, 5, 6],
    ['2', 'DEL "++"', 'DEL "continue;"', 'DEL "throw e;"', 'return;']],
  ['subst', 'const s = `a-${b}-c|${d}e${f}`;\n', [1],
    ['DEL "${f}"', 'DEL "-${b}"', 'DEL "|${d}"']],
  ['subst', 'const s = `a-${ b }`;\n', [1],
    ['DEL "-${ b }"']],
  ['subst', 'const s = `pre ${`inner ${x}` } tail`;\n', [1],
    ['DEL " ${`inner ${x}` }"', 'DEL " ${x}"']],
  ['subst', 'const s = `a-${`b-${c}`}-d`;\n', [1],
    ['DEL "-${`b-${c}`}"', 'DEL "-${c}"']],
  ['subst', 'const s = `${"}"}`;\n', [1],
    ['DEL "${\\"}\\"}"']],
  ['subst', 'const s = `${x /*}*/}`;\n', [1],
    ['DEL "${x /*}*/}"']],
  ['subst', 'const s = `${x // }\n}`;\n', [1, 2],
    ['DEL "${x // }\\n}"']],
  ['subst', 'const s = `${/}/.source}`;\n', [1],
    ['DEL "${/}/.source}"']],
  ['subst', 'const s = `${(() => { for (const x of /}/) return x; })()}`;\n', [1],
    ['DEL "${(() => { for (const x of /}/) return x; })()}"']],
  ['subst', 'const s = `${(() => { for (let [a, b = 1] of /}/) return a; })()}`;\n', [1],
    ['DEL "${(() => { for (let [a, b = 1] of /}/) return a; })()}"']],
  ['subst', 'const s = `${(() => { for (of / 2;;) {} })()}`;\n', [1],
    ['DEL "${(() => { for (of / 2;;) {} })()}"']],
  ['subst', 'const s = `${(() => { for (let of = 1; of / 2;) {} })()}`;\n', [1],
    ['DEL "${(() => { for (let of = 1; of / 2;) {} })()}"']],
  ['subst', 'const s = `${x.of / 2}`;\n', [1],
    ['DEL "${x.of / 2}"']],
  ['subst', 'const s = `${x.in / 2}`;\n', [1],
    ['DEL "${x.in / 2}"']],
  ['subst', 'const s = `${x.return / 2}`;\n', [1],
    ['DEL "${x.return / 2}"']],
  ['subst', 'const s = `${(x?.of) / 2}`;\n', [1],
    ['DEL "${(x?.of) / 2}"']],
  ['subst', 'const s = `${x?.of / 2}`;\n', [1],
    ['DEL "${x?.of / 2}"']],
  ['subst', 'const s = `${`/`}`; const t = `${y?.of / 2}`;\n', [1],
    ['DEL "${`/`}"', 'DEL "${y?.of / 2}"']],
  ['subst', 'const s = `${`//`}`; const t = `${y?.of / 2}`;\n', [1],
    ['DEL "${`//`}"', 'DEL "${y?.of / 2}"']],
  ['subst', 'const s = `${`/*`}`; const t = `${y?.of / 2}`;\n', [1],
    ['DEL "${`/*`}"', 'DEL "${y?.of / 2}"']],
  ['subst', 'const s = `${`"`}`; const t = `${y?.of / 2}`;\n', [1],
    ['DEL "${`\\"`}"', 'DEL "${y?.of / 2}"']],
  ['subst', 'const s = `${`\'`}`; const t = `${y?.of / 2}`;\n', [1],
    ['DEL "${`\'`}"', 'DEL "${y?.of / 2}"']],
  ['subst', 'const s = `${`hello ?.of world`}`; const t = `${y?.of / 2}`;\n', [1],
    ['DEL "${`hello ?.of world`}"', 'DEL "${y?.of / 2}"']],
  ['subst', 'const s = `${x?.in / 2}`;\n', [1],
    ['DEL "${x?.in / 2}"']],
  ['subst', 'const s = `${x?.return / 2}`;\n', [1],
    ['DEL "${x?.return / 2}"']],
  ['subst', 'class C { #in = 1; m() { return `${this.#in / 2}`; } }\n', [1],
    ['DEL "${this.#in / 2}"']],
  ['subst', 'class C { #return = 1; m() { return `${this.#return / 2}`; } }\n', [1],
    ['DEL "${this.#return / 2}"']],
  ['subst', 'class C { #await = 1; m() { return `${this.#await / 2}`; } }\n', [1],
    ['DEL "${this.#await / 2}"']],
  ['subst', 'const s = `${of / 2}`;\n', [1],
    ['DEL "${of / 2}"']],
  ['subst', 'const s = `${n++ / 2}`;\n', [1],
    ['DEL "${n++ / 2}"']],
  ['subst', 'const s = `${n-- / 2}`;\n', [1],
    ['DEL "${n-- / 2}"']],
  ['subst', 'const s = `${++n / 2}`;\n', [1],
    ['DEL "${++n / 2}"']],
  ['subst', 'async function f(){ return `${await /}/.source}`; }\n', [1],
    ['DEL "${await /}/.source}"']],
  ['subst', 'const s = `${n + /}/.source}`;\n', [1],
    ['DEL "${n + /}/.source}"']],
  ['subst', 'const s = `${a == /}/.source}`;\n', [1],
    ['DEL "${a == /}/.source}"']],
  ['subst', 'const s = `${(/}/.source)}`;\n', [1],
    ['DEL "${(/}/.source)}"']],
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

test('template messages, parse error, unclosed unicode atom, and division subst', () => {
  assert.deepStrictEqual(shown(mutants("fail(`pre: body (tail)`);\n", [1]), 'msg').sort(),
    ["'x'", '`body (tail)`', '`pre: body`'].sort());
  assert.deepStrictEqual(shown(mutants('throw new Error(`pre: body (tail)`);\n', [1]), 'msg').sort(),
    ["'x'", '`body (tail)`', '`pre: body`'].sort());
  assert.deepStrictEqual(shown(mutants('const o = { details: `pre: body (tail)` };\n', [1]), 'msg').sort(),
    ["'x'", '`body (tail)`', '`pre: body`'].sort());
  assert.throws(() => generateMutants('@@@\n', { lines: [1], file: 't.js' }), /mutate: parse error/);
  assert.deepStrictEqual(shown(mutants('const r = /[\\u{41]/;\n', [1]), 'regex').sort(),
    ['/[{41]/', '/[\\u41]/', '/[\\u{1]/', '/[\\u{4]/'].sort());
  assert.deepStrictEqual(shown(mutants('const s = `${a / b}`;\n', [1]), 'subst'),
    ['DEL "${a / b}"']);
  assert.ok(Array.isArray(mutants('const a = x ? .5 : 1;\n', [1])));
  assert.deepStrictEqual(shown(mutants('const s = `${a?.[0]}`;\n', [1]), 'subst'),
    ['DEL "${a?.[0]}"']);
  assert.deepStrictEqual(shown(mutants('const s = `${a?.(1)}`;\n', [1]), 'subst'),
    ['DEL "${a?.(1)}"']);
});

test('each operator replacement list', () => {
  for (let i = 0; i < CASES.length; i += 1) {
    const row = CASES[i];
    const got = shown(mutants(row[1], row[2]), row[0]);
    assert.deepStrictEqual(got, row[3].slice().sort(), row[0] + ' ' + JSON.stringify(got));
  }
});

test('nested template text keeps optional-chain fallback on the same line', () => {
  const src = 'const s = `${`hello ?.of world`}`; const t = `${y?.of / 2}`;\n';
  const ms = mutants(src, [1]);
  const subst = shown(ms, 'subst');
  assert.ok(subst.length > 0);
  assert.ok(subst.indexOf('DEL "${`hello ?.of world`}"') >= 0);
  assert.ok(subst.indexOf('DEL "${y?.of / 2}"') >= 0);
  for (let i = 0; i < ms.length; i += 1) {
    const deletedHello = ms[i].op === 'subst' && ms[i].original.indexOf('hello ?.of world') >= 0;
    if (!deletedHello) assert.ok(ms[i].mutatedSource.indexOf('hello ?.of world') >= 0);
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
  const file = path.join(os.tmpdir(), 'ecc-mutate-syntax.js');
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

test('strict equality rejects coercion', () => {
  assert.strictEqual(same(0, '0'), false);
  assert.strictEqual(same(1, 1), true);
  assert.strictEqual(same('!', '!'), true);
  assert.strictEqual(OPS.length, 15);
  assert.strictEqual(typeof collect, 'function');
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
  assert.strictEqual(classEnd('[]]', 0), 1);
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
  assert.deepStrictEqual(opAt('x===', { operator: '===', left: { end: 0 }, right: { start: 1 } }), [0, 0]);
});

function parses(src) {
  require('acorn').parse(src, { ecmaVersion: 'latest' });
}

function assertMutantsParse(src, lines) {
  const ms = mutants(src, lines);
  assert.ok(ms.length > 0, src);
  for (let i = 0; i < ms.length; i += 1) parses(ms[i].mutatedSource);
  return ms;
}

test('parenthesized call, return, and default drop keep valid JS', () => {
  const drops = [
    ['call-drop', 'const x = (a || "").trim();\n', '(a || "")'],
    ['call-drop', 'const x = (a + b).replace(/a/, "b");\n', '(a + b)'],
    ['order', 'const x = (arr || []).sort();\n', '(arr || [])'],
    ['coerce', 'const x = (n + "").padStart(2, "0");\n', '(n + "")'],
    ['call-drop', 'const x = (a)?.trim();\n', '(a)'],
  ];
  for (let i = 0; i < drops.length; i += 1) {
    const row = drops[i];
    const ms = assertMutantsParse(row[1], [1]).filter(m => m.op === row[0]);
    assert.ok(ms.length > 0, row[1]);
    assert.strictEqual(ms[0].mutatedSource, 'const x = ' + row[2] + ';\n');
  }
  const ret = assertMutantsParse('function f(){ return (a + b); }\n', [1]).filter(m => m.op === 'stmt' && m.replacement.indexOf('return') === 0);
  assert.ok(ret.length > 0);
  assert.strictEqual(ret[0].mutatedSource, 'function f(){ return; }\n');
  const bare = mutants('function f(){ return (a + b) }\n', [1]).filter(m => m.op === 'stmt' && m.replacement === 'return');
  assert.ok(bare.length > 0);
  parses(bare[0].mutatedSource);
  assert.strictEqual(bare[0].mutatedSource, 'function f(){ return }\n');
  const defs = assertMutantsParse('function f(p = (1 + 2)) {}\n', [1]).filter(m => m.op === 'default' && m.original.indexOf('=') >= 0);
  assert.ok(defs.length > 0);
  assert.strictEqual(defs[0].mutatedSource, 'function f(p) {}\n');
});

test('ECMAScript empty classes close on the first unescaped bracket', () => {
  assert.strictEqual(classEnd('[]', 0), 1);
  assert.strictEqual(classEnd('[^]', 0), 2);
  assert.strictEqual(classEnd('[]]', 0), 1);
  assert.strictEqual(classEnd('[^]]', 0), 2);
  const plus = shown(mutants('const r = /[^]+/g;\n', [1]), 'regex');
  assert.ok(plus.length > 0, JSON.stringify(plus));
  assert.ok(plus.indexOf('/[]+/g') >= 0, JSON.stringify(plus));
  assert.ok(plus.indexOf('/[^]*/g') >= 0, JSON.stringify(plus));
  assertMutantsParse('const r = /[^]+/g;\n', [1]);
  const nested = shown(mutants('const r = /[^]foo[a-z]/g;\n', [1]), 'regex');
  assert.ok(nested.indexOf('/[]foo[a-z]/g') >= 0, JSON.stringify(nested));
  assert.ok(nested.indexOf('/[^]foo[]/g') >= 0, JSON.stringify(nested));
  assert.ok(nested.indexOf('/[^]foo[a-z]/') >= 0, JSON.stringify(nested));
  assertMutantsParse('const r = /[^]foo[a-z]/g;\n', [1]);
  const empty = shown(mutants('const r = /[]+/g;\n', [1]), 'regex');
  assert.ok(empty.indexOf('/[]*/g') >= 0, JSON.stringify(empty));
  assertMutantsParse('const r = /[]+/g;\n', [1]);
});

test('template substitutions keep regex after control headers and blocks', () => {
  const ifSrc = 'const s = `${(() => { if (a) /}/.test(x); return 1; })()}`;\n';
  assert.deepStrictEqual(shown(mutants(ifSrc, [1]), 'subst'),
    ['DEL "${(() => { if (a) /}/.test(x); return 1; })()}"']);
  const blockSrc = 'const s = `${(() => { { } /}/.test(x); return 1; })()}`;\n';
  assert.deepStrictEqual(shown(mutants(blockSrc, [1]), 'subst'),
    ['DEL "${(() => { { } /}/.test(x); return 1; })()}"']);
  const quoteSrc = 'if (a) /"/; const t = `${y?.of / 2}`;\n';
  assert.deepStrictEqual(shown(mutants(quoteSrc, [1]), 'subst'),
    ['DEL "${y?.of / 2}"']);
});

test('dropCall finds the member dot after strings, regex, and comments', () => {
  const cases = [
    ['const a = "https://example.com".trim();\n', 'const a = "https://example.com";\n'],
    ['const b = s.replace(/https?:\\/\\//, "").trim();\n', 'const b = s.replace(/https?:\\/\\//, "");\n'],
    ['const c = "a.//b".trim();\n', 'const c = "a.//b";\n'],
    ['const e = a /* // */ .trim();\n', 'const e = a /* // */ ;\n'],
  ];
  for (let i = 0; i < cases.length; i += 1) {
    const src = cases[i][0];
    const want = cases[i][1];
    const ms = assertMutantsParse(src, [1]).filter(m => m.op === 'call-drop' && m.original.indexOf('trim') >= 0);
    assert.ok(ms.length > 0, src);
    assert.strictEqual(ms[0].mutatedSource, want, src + ' -> ' + JSON.stringify(ms[0].mutatedSource));
  }
});

test('parenthesized callee drop keeps valid JS', () => {
  const src = 'const d = (a.trim)();\n';
  const ms = mutants(src, [1]).filter(m => m.op === 'call-drop');
  for (let i = 0; i < ms.length; i += 1) parses(ms[i].mutatedSource);
  if (ms.length) {
    assert.strictEqual(ms[0].mutatedSource.indexOf('(a;'), -1, ms[0].mutatedSource);
    parses(ms[0].mutatedSource);
  }
});

test('template object literal keeps division after the closing brace', () => {
  const src = 'const s = `${{ a: 1 } / 2}`; const t = y?.of / 2;\n';
  const subst = shown(mutants(src, [1]), 'subst');
  assert.ok(subst.indexOf('DEL "${{ a: 1 } / 2}"') >= 0, JSON.stringify(subst));
});

test('relaxOptional treats block braces and object braces before slash', () => {
  const blockSrc = '{ } /"/; const t = `${y?.of / 2}`;\n';
  assert.deepStrictEqual(shown(mutants(blockSrc, [1]), 'subst'),
    ['DEL "${y?.of / 2}"']);
  const objectSrc = 'const o = { a: 1 } / 2; const t = `${y?.of / 2}`;\n';
  assert.deepStrictEqual(shown(mutants(objectSrc, [1]), 'subst'),
    ['DEL "${y?.of / 2}"']);
});

test('operator scan skips comments that contain the operator text', () => {
  const block = 'const x = a /* === */ === b;\n';
  const blockEq = mutants(block, [1]).filter(m => m.op === 'eq');
  assert.strictEqual(blockEq.length, 1);
  assert.strictEqual(blockEq[0].mutatedSource, 'const x = a /* === */ == b;\n');
  const blockCond = mutants(block, [1]).filter(m => m.op === 'cond' && m.replacement === '!==');
  assert.strictEqual(blockCond.length, 1);
  assert.strictEqual(blockCond[0].mutatedSource, 'const x = a /* === */ !== b;\n');
  const line = 'const x = a // ===\n=== b;\n';
  const lineEq = mutants(line, [1, 2]).filter(m => m.op === 'eq');
  assert.strictEqual(lineEq.length, 1);
  assert.strictEqual(lineEq[0].mutatedSource, 'const x = a // ===\n== b;\n');
});

console.log('\nPassed: ' + passed + ', Failed: ' + failed);
process.exit(failed === 0 ? 0 : 1);
