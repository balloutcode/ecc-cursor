/**
 * Phase-2 tests for the ecc-cursor build: rules transform + context skills.
 *
 * Run with: node tests/cursor-plugin/rules.test.js
 * (picked up by tests/run-all.js; ECC_TEST_ONLY=cursor-plugin selects it)
 */

const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const REPO_ROOT = path.resolve(__dirname, '..', '..');
const OUT_ROOT = path.join(REPO_ROOT, 'build', 'cursor-plugin', 'everything-grok-build');
const T = require('../../scripts/lib/cursor-plugin/transforms');
const R = require('../../scripts/lib/cursor-plugin/rules');

function runNode(args, options = {}) {
  return spawnSync(process.execPath, args, {
    encoding: 'utf8',
    cwd: options.cwd || REPO_ROOT,
    env: { ...process.env, ...(options.env || {}) },
    input: options.input,
    timeout: options.timeout || 120000,
  });
}

function hashTree(root) {
  const hash = crypto.createHash('sha256');
  const walk = dir => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const full = path.join(dir, e.name);
      if (e.isDirectory()) walk(full);
      else if (e.isFile()) {
        hash.update(path.relative(root, full).replace(/\\/g, '/'));
        hash.update('\0');
        hash.update(fs.readFileSync(full));
        hash.update('\0');
      }
    }
  };
  walk(root);
  return hash.digest('hex');
}

function listBuiltRules() {
  const dir = path.join(OUT_ROOT, 'rules');
  return fs.readdirSync(dir).filter(f => f.endsWith('.mdc')).sort();
}

function splitLoaded(scalar) {
  const parts = [];
  let buf = '';
  let depth = 0;
  for (const c of scalar) {
    if (c === '{') depth += 1;
    else if (c === '}') {
      if (depth === 0) throw new Error('oracle unbalanced brace');
      depth -= 1;
    } else if (c === ',' && depth === 0) {
      parts.push(buf.trim());
      buf = '';
      continue;
    }
    buf += c;
  }
  parts.push(buf.trim());
  return parts;
}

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

function runTests() {
  console.log('\n=== Testing cursor-plugin rules + contexts (phase 2) ===\n');
  let passed = 0;
  let failed = 0;
  const t = (name, fn) => (test(name, fn) ? passed++ : failed++);

  // 0. fresh build
  t('build.js exits 0', () => {
    const r = runNode([path.join('scripts', 'cursor-plugin', 'build.js')]);
    assert.strictEqual(r.status, 0, `build failed:\n${r.stderr}\n${r.stdout}`);
  });

  // 1. every built rule has valid Cursor frontmatter
  t('99 rules, all with description + alwaysApply, globs iff not alwaysApply', () => {
    const files = listBuiltRules();
    assert.strictEqual(files.length, 99, `expected 99 rules, got ${files.length}`);
    for (const f of files) {
      const content = fs.readFileSync(path.join(OUT_ROOT, 'rules', f), 'utf8');
      const fm = T.splitFrontmatter(content).frontmatter;
      assert.ok(fm, `${f}: no frontmatter`);
      assert.ok(T.getFrontmatterField(fm, 'description'), `${f}: no description`);
      const alwaysApply = T.getFrontmatterField(fm, 'alwaysApply');
      assert.ok(alwaysApply === 'true' || alwaysApply === 'false', `${f}: bad alwaysApply '${alwaysApply}'`);
      const hasGlobs = /^globs:/m.test(fm);
      if (alwaysApply === 'false') assert.ok(hasGlobs, `${f}: alwaysApply false without globs`);
      if (alwaysApply === 'true') assert.ok(f.startsWith('common-'), `${f}: alwaysApply true outside common`);
    }
  });

  // 2. no Claude-style remnants
  t('no paths:, no .claude/ in built rules', () => {
    for (const f of listBuiltRules()) {
      const content = fs.readFileSync(path.join(OUT_ROOT, 'rules', f), 'utf8');
      assert.ok(!/^paths:/m.test(content), `${f}: still has paths:`);
      assert.ok(!content.includes('.claude/'), `${f}: references .claude/`);
    }
  });

  // 3. flat names are unique (collision would have thrown at build time)
  t('flattened rule names are unique across namespaces', () => {
    const seen = new Map();
    const rulesRoot = path.join(REPO_ROOT, 'rules');
    for (const ns of R.listRuleNamespaces(REPO_ROOT)) {
      const walk = dir => {
        for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
          const full = path.join(dir, e.name);
          if (e.isDirectory()) walk(full);
          else if (e.isFile()) {
            const rel = path.relative(path.join(rulesRoot, ns), full).replace(/\\/g, '/');
            const flat = T.flattenRuleName(ns, rel);
            if (!flat) continue;
            assert.ok(!seen.has(flat), `collision: ${flat} (${ns}/${rel} and ${seen.get(flat)})`);
            seen.set(flat, `${ns}/${rel}`);
          }
        }
      };
      walk(path.join(rulesRoot, ns));
    }
    assert.strictEqual(seen.size, 121);
  });

  // 4. native copies: canonical globs emit; description/alwaysApply values match
  t('native .cursor/rules copies emit canonical globs; values match native', () => {
    const native = R.listNativeRules(REPO_ROOT);
    const exclusions = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'cursor-plugin', 'maps', 'exclusions.json'), 'utf8'));
    const excludedFlats = new Set();
    for (const key of Object.keys(exclusions.rules || {})) {
      const parts = key.split('/');
      if (parts[0] !== 'rules' || parts.length < 3) continue;
      excludedFlats.add(`${parts[1]}-${parts.slice(2).join('-').replace(/\.md$/, '')}`);
    }
    assert.strictEqual(native.size, 39, `expected 39 native rules, found ${native.size}`);
    assert.ok(!fs.existsSync(path.join(OUT_ROOT, 'rules', 'common-performance.mdc')));
    assert.ok(!fs.existsSync(path.join(OUT_ROOT, 'rules', 'common-hooks.mdc')));
    assert.ok(fs.existsSync(path.join(OUT_ROOT, 'rules', 'react-hooks.mdc')), 'react-hooks is React hooks, not harness hooks');

    const yaml = require('js-yaml');
    const fmDoc = fm => yaml.load(fm, { schema: yaml.JSON_SCHEMA });

    for (const [name, absPath] of native) {
      if (excludedFlats.has(name)) {
        assert.ok(!fs.existsSync(path.join(OUT_ROOT, 'rules', `${name}.mdc`)), `excluded native rule shipped: ${name}`);
        continue;
      }
      const builtPath = path.join(OUT_ROOT, 'rules', `${name}.mdc`);
      assert.ok(fs.existsSync(builtPath), `native rule missing in build: ${name}`);
      const nativeFm = T.splitFrontmatter(fs.readFileSync(absPath, 'utf8')).frontmatter;
      const builtFm = T.splitFrontmatter(fs.readFileSync(builtPath, 'utf8')).frontmatter;
      const nativeDoc = fmDoc(nativeFm);
      const builtDoc = fmDoc(builtFm);
      assert.strictEqual(builtDoc.alwaysApply, nativeDoc.alwaysApply, `${name}: alwaysApply mismatch`);
      const expectedDescription = String(nativeDoc.description || '').replace(/\bECC\b/g, 'EGB');
      assert.strictEqual(builtDoc.description, expectedDescription, `${name}: description mismatch`);
      const nativeGlobs = R.parseGlobsField(nativeFm);
      const builtGlobs = R.parseGlobsField(builtFm);
      if (nativeDoc.alwaysApply) {
        assert.strictEqual(builtGlobs, null, `${name}: built must omit globs when alwaysApply true`);
      } else {
        assert.deepStrictEqual(builtGlobs, nativeGlobs, `${name}: globs list mismatch`);
        const canon = R.formatCanonicalGlobsLine(nativeGlobs, name);
        assert.ok(builtFm.includes(canon), `${name}: missing canonical globs line`);
        assert.ok(!/globs:\s*\[/m.test(builtFm), `${name}: flow-array globs in build`);
      }
    }

    const tsBuilt = fs.readFileSync(path.join(OUT_ROOT, 'rules', 'typescript-coding-style.mdc'), 'utf8');
    assert.ok(
      tsBuilt.includes('globs: "**/*.ts,**/*.tsx,**/*.js,**/*.jsx"'),
      'typescript-coding-style must use canonical comma-joined globs'
    );
    assert.ok(!/globs:\s*\[/m.test(tsBuilt), 'typescript-coding-style must not ship flow-array globs');
  });

  t('built rules with globs: round-trip parseGlobsField on all 91', () => {
    let n = 0;
    for (const f of listBuiltRules()) {
      const fm = T.splitFrontmatter(fs.readFileSync(path.join(OUT_ROOT, 'rules', f), 'utf8')).frontmatter;
      if (T.getFrontmatterField(fm, 'alwaysApply') !== 'false') continue;
      const list = R.parseGlobsField(fm);
      assert.ok(list && list.length > 0, `${f}: expected globs`);
      const canon = R.formatCanonicalGlobsLine(list, f);
      assert.ok(fm.includes(canon), `${f}: canonical line missing`);
      assert.deepStrictEqual(R.parseGlobsField(canon), list);
      n += 1;
    }
    assert.strictEqual(n, 91);
  });

  // 5. alwaysApply: true exactly on the 8 common rules (PLAN.md section 2)
  t('alwaysApply: true on exactly the 8 shipped common rules', () => {
    const always = listBuiltRules().filter(f => {
      const fm = T.splitFrontmatter(fs.readFileSync(path.join(OUT_ROOT, 'rules', f), 'utf8')).frontmatter;
      return T.getFrontmatterField(fm, 'alwaysApply') === 'true';
    });
    assert.strictEqual(always.length, 8, `expected 8, got ${always.length}: ${always.join(', ')}`);
    for (const f of always) assert.ok(f.startsWith('common-'), `${f} not a common rule`);
  });

  // 6. rule-internal links are flattened and resolvable
  t('no ../ rule links remain; flat rule links resolve inside the build', () => {
    const built = new Set(listBuiltRules().map(f => f.slice(0, -4)));
    for (const f of listBuiltRules()) {
      const content = fs.readFileSync(path.join(OUT_ROOT, 'rules', f), 'utf8');
      assert.ok(!/\]\(\.\.?\//.test(content.replace(/\]\(\.\.\/skills\//g, '')), `${f}: unresolved relative link`);
      const bareMd = content.match(/\]\(([\w-]+\.md)(#[^)\s]*)?\)/g) || [];
      assert.deepStrictEqual(bareMd, [], `${f}: unresolved bare .md link ${bareMd.join(', ')}`);
      const refs = content.match(/\]\(([\w-]+\.mdc)(#[^)\s]*)?\)/g) || [];
      for (const ref of refs) {
        const inner = ref.slice(2, -1);
        const name = inner.replace(/\.mdc(?:#.*)?$/, '');
        assert.ok(built.has(name), `${f}: link to missing rule ${name}`);
      }
    }
  });

  // 6b. transformRuleBody unit cases for bare same-namespace links
  t('transformRuleBody: bare same-namespace .md (+ anchor) rewrites; foreign and URL stay', () => {
    const siblings = new Set(['testing.md', 'security.md']);
    const rewritten = R.transformRuleBody(
      'See [t](testing.md) and [s](security.md#checklist) and [a](agents.md) and [u](https://example.com/testing.md).',
      'common',
      siblings
    );
    assert.ok(rewritten.includes('](common-testing.mdc)'), `bare sibling: ${rewritten}`);
    assert.ok(rewritten.includes('](common-security.mdc#checklist)'), `bare+anchor: ${rewritten}`);
    assert.ok(rewritten.includes('](agents.md)'), `foreign bare must stay: ${rewritten}`);
    assert.ok(rewritten.includes('](https://example.com/testing.md)'), `URL must stay: ${rewritten}`);
    assert.ok(!rewritten.includes('](testing.md)'), 'bare testing.md must be rewritten');
    assert.ok(!rewritten.includes('](security.md'), 'bare security.md must be rewritten');

    const web = R.transformRuleBody('[p](performance.md)', 'web', new Set(['performance.md', 'testing.md']));
    assert.ok(web.includes('](web-performance.mdc)'), `web bare: ${web}`);

    const dotted = R.transformRuleBody('[t](./testing.md#x)', 'common', siblings);
    assert.ok(dotted.includes('](common-testing.mdc#x)'), `./ with anchor: ${dotted}`);
  });

  // 7. context skills
  t('3 ecc-context-* skills: name == folder, disable-model-invocation', () => {
    for (const id of ['dev', 'research', 'review']) {
      const name = `egb-context-${id}`;
      const file = path.join(OUT_ROOT, 'skills', name, 'SKILL.md');
      assert.ok(fs.existsSync(file), `missing ${name}/SKILL.md`);
      const fm = T.splitFrontmatter(fs.readFileSync(file, 'utf8')).frontmatter;
      assert.ok(fm, `${name}: no frontmatter`);
      assert.strictEqual(T.getFrontmatterField(fm, 'name'), name, `${name}: name != folder`);
      assert.strictEqual(T.getFrontmatterField(fm, 'disable-model-invocation'), 'true', `${name}: not disable-model-invocation`);
      assert.ok(T.getFrontmatterField(fm, 'description'), `${name}: no description`);
    }
  });

  // 8. no rules/<ns>/<file>.md references left in any built markdown
  t('rules/<ns>/<file>.md references are rewritten to flat .mdc everywhere', () => {
    const namespaces = R.listRuleNamespaces(REPO_ROOT);
    const re = new RegExp(`rules\\/(?:${namespaces.join('|')})\\/[\\w-]+\\.md\\b`);
    const walk = dir => {
      for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, e.name);
        if (e.isDirectory()) walk(full);
        else if (e.isFile() && /\.(md|mdc)$/.test(e.name)) {
          const content = fs.readFileSync(full, 'utf8');
          const m = content.match(re);
          assert.ok(!m, `${path.relative(OUT_ROOT, full)}: unrewritten ref ${m && m[0]}`);
        }
      }
    };
    walk(OUT_ROOT);
  });

  // 9. check-links: zero broken rule references against the build
  t('check-links: 0 broken rule targets', () => {
    const { checkLinks } = require('../../scripts/cursor-plugin/check-links');
    const { broken } = checkLinks();
    assert.strictEqual(broken.rules.size, 0, `broken rule refs: ${[...broken.rules.keys()].join(', ')}`);
  });

  // 10. parseGlobsField (parser only; the build above is reused, not repeated)
  function expectOk(fm, expected, key) {
    let got;
    try {
      got = key === undefined ? R.parseGlobsField(fm) : R.parseGlobsField(fm, key);
    } catch (err) {
      assert.fail(`${JSON.stringify(fm)} threw ${err.message}`);
    }
    assert.deepStrictEqual(got, expected, JSON.stringify(fm));
  }
  function expectThrow(fm, re, key) {
    const name = key || 'globs';
    assert.throws(() => (key === undefined ? R.parseGlobsField(fm) : R.parseGlobsField(fm, key)), err => {
      assert.ok(err instanceof Error);
      assert.strictEqual(err.message.includes('\n'), false, err.message);
      assert.ok(err.message.startsWith(`${name}:`), `assert: ${err.message}`);
      assert.match(err.message, re, err.message);
      return true;
    }, JSON.stringify(fm));
  }

  t('parseGlobsField: narrow contract', () => {
    const ok = [
      ['globs:\n  - "**/*.ts"\n  - \'**/*.tsx\'\n  - "**/*.js"\n  - "**/*.jsx"\nalwaysApply: false', ['**/*.ts', '**/*.tsx', '**/*.js', '**/*.jsx']],
      ['globs: ["**/*.ts", "**/*.tsx", "**/*.js", "**/*.jsx"]', ['**/*.ts', '**/*.tsx', '**/*.js', '**/*.jsx']],
      ['globs: **/*.ts, **/*.tsx, **/*.js, **/*.jsx', ['**/*.ts', '**/*.tsx', '**/*.js', '**/*.jsx']],
      ['globs: *.ts', ['*.ts']],
      ['globs: *.ts, *.js', ['*.ts', '*.js']],
      ['globs: **/*.ts', ['**/*.ts']],
      ['globs: *alias', ['*alias']],
      ['globs: a, *.ts', ['a', '*.ts']],
      ['globs: a', ['a']],
      ['globs: -a', ['-a']],
      ['globs: +1', ['+1']],
      ['globs: 01', ['01']],
      ['globs: .5', ['.5']],
      ['globs: a{b}', ['a{b}']],
      ['globs: a#b, c', ['a#b', 'c']],
      ['globs: a #b', ['a']],
      ['globs:\n  - True', ['True']],
      ['globs: a, b # c', ['a', 'b']],
      ['globs: "a # b"', ['a # b']],
      ['globs: "a, b" # c', ['a', 'b']],
      ['globs: "null"', ['null']],
      ['globs: "|"', ['|']],
      ['globs: ["a\\"b"]', ['a"b']],
      ["globs: 'a''b'", ["a'b"]],
      ['globs: ["a",]', ['a']],
      ['globs: ["a, b"]', ['a, b']],
      ['globs: "a, b"', ['a', 'b']],
      ["globs: 'a, b' # c", ['a', 'b']],
      ['globs: **/*.{ts,tsx}, **/*.js', ['**/*.{ts,tsx}', '**/*.js']],
      ['globs: a{b,c},d{e,f}', ['a{b,c}', 'd{e,f}']],
      ['globs:\n  - a\n\n  - b', ['a', 'b']],
      ['globs:\n  - a\n# note\n  - b', ['a', 'b']],
      ['globs:\n  - a\nfoo: bar\n  - b', ['a']],
      ['globs:\n  - a\nfoo: [1, 2', ['a']],
      ['globs: [\n  "a",\n  "b"\n  ]', ['a', 'b']],
      ['globs: [\n# c\n  "a"\n  ]', ['a']],
      ['globs: a, b\r\nalwaysApply: false', ['a', 'b']],
      ['globs:\r  - a\r  - b', ['a', 'b']],
      ['globs: "a\r\n  b"', ['a b']],
      ['\uFEFFglobs: ["x"]', ['x']],
      ['globs: "a\tb"', ['a\tb']],
      ['globs:\n  - "a\tb"', ['a\tb']],
      ['globs: "a\tb, c"', ['a\tb', 'c']],
      ['globs : ["a"]', ['a']], ['globs\t: ["b"]', ['b']], ['globs:  ["a"]', ['a']], ['globs:\ta', ['a']],
      ['globs :\n  - a\n  - b', ['a', 'b']], ['globs\t:\n  - a', ['a']],
      ['globs: a\t# c', ['a']], ['globs: a\t#c', ['a']], ['globs: "a\t#b"', ['a\t#b']],
      ['globs: *.ts\t# see issue #123', ['*.ts']],
      ['globs: a #x\t#y', ['a']],
      ['description: x\nglobs: ["**/*.ts"]\nalwaysApply: false', ['**/*.ts']],
      ['globs:\n  |\n  a\n', ['a']],
      ['globs:\n  |-\n  a\n', ['a']],
      ['globs:\n  >\n  a\n  b\n', ['a b']],
    ];
    for (const [fm, expected] of ok) expectOk(fm, expected);
    expectOk('paths:\n  - a\n  - b', ['a', 'b'], 'paths');
    expectOk('a+b: x', ['x'], 'a+b');
    for (const fm of [null, undefined, '', 'description: only', 'globsX: a', 'meta:\n  globs: ["a"]', '# globs: a', ' globs: a', 'globs:foo', 'globs:foo: bar', 'globs:"a"', 'globs:#foo']) {
      let got;
      try { got = R.parseGlobsField(fm); }
      catch (err) { assert.fail(JSON.stringify(fm) + ' threw ' + err.message); }
      assert.strictEqual(got, null, JSON.stringify(fm));
    }
    const bad = [
      ['globs: # comment', /empty value/],
      ['globs:    # comment', /empty value/],
      ['globs: |', /invalid glob scalar/],
      ['globs: >', /invalid glob scalar/],
      ['globs: &anchor a', /invalid glob scalar/],
      ['globs: !tag a', /invalid glob scalar/],
      ['globs: ? a', /invalid glob scalar/],
      ['globs: - a', /invalid glob scalar/], ['globs: -', /invalid glob scalar/], ['globs: -\ta', /invalid glob scalar/],
      ['globs: a, -', /invalid glob scalar/], ['globs: a,-,b', /invalid glob scalar/], ['globs: a,#b', /invalid glob scalar/],
      ['globs: ]', /invalid glob scalar/],
      ['globs: {a: b}', /invalid glob scalar/],
      ['globs: @foo', /invalid glob scalar/],
      ['globs: `x`', /invalid glob scalar/],
      ['globs: null', /invalid glob scalar/],
      ['globs: NULL', /invalid glob scalar/],
      ['globs: ~', /invalid glob scalar/],
      ['globs: true', /invalid glob scalar/],
      ['globs: TRUE', /invalid glob scalar/],
      ['globs: False', /invalid glob scalar/],
      ['globs: a, TRUE', /invalid glob scalar/],
      ['globs: 123', /invalid glob scalar/],
      ['globs: -1', /invalid glob scalar/], ['globs: 0', /invalid glob scalar/],
      ['globs: 0.5', /invalid glob scalar/], ['globs: 1e+2', /invalid glob scalar/],
      ['globs: 1.5', /invalid glob scalar/],
      ['globs: 1e2', /invalid glob scalar/],
      ['globs: 1E2', /invalid glob scalar/],
      ['globs: 1E-2', /invalid glob scalar/],
      ['globs:\nalwaysApply: false', /empty value/],
      ['globs: ""', /empty value/],
      ['globs: []', /empty flow array/],
      ['globs:\n  []', /empty value/],
      ['globs:\n  - ""', /empty block list element/],
      ['globs: ["a", ""]', /empty flow array element/], ['globs: ["   "]', /empty flow array element/],
      ['globs:\n  - "   "', /empty block list element/], ['globs:\n  - 1', /block list elements must be strings/],
      ['globs: [1, "a"]', /must be strings/],
      ['globs:\n  1', /invalid glob scalar/],
      ['globs: a,,b', /empty comma-separated/],
      ['globs: "a,,b"', /empty comma-separated/],
      ['globs: foo},bar', /unbalanced brace/],
      ['globs: a{b', /unbalanced brace/],
      ['globs:\n  - "a\\nb"', /glob contains newline/],
      ['globs:\n  - "a\\rb"', /glob contains newline/],
      ['globs:\n  |\n  a\n  b\n', /glob contains newline/],
      ['globs: "a\\nb"', /glob contains newline/],
      ['globs: "a\\rb"', /glob contains newline/],
      ['globs: "a\\r\\nb"', /glob contains newline/],
      ['globs: "foo}"', /unbalanced brace/],
      ['globs: "a", "b"', /indentation/],
      ['globs: ["a" "b"]', /missed comma/],
      ['globs: ["a"] extra', /indentation/],
      ['globs: [', /flow collection/],
      ['globs: [**/*.{ts,tsx}, **/*.js]', /missed comma/],
      ['globs:\n  - a\n  junk', /indentation/],
      ['globs:\n\t- x\n\t- y', /tab characters/],
      ['globs: a\nglobs: b', /duplicate key/], ['globs: a\nglobs : b', /duplicate key/],
      ['globs: a\nglobs\t: b', /duplicate key/], ['globs: a\rglobs: b', /duplicate key/],
    ];
    for (const [fm, re] of bad) expectThrow(fm, re);
    for (const [fm, message] of [
      ['0: a{b', '0: unbalanced brace'],
      ['0: "a\\nb"', '0: glob contains newline'],
      ['0:\n  - "a\\nb"', '0: glob contains newline'],
    ]) {
      assert.throws(() => R.parseGlobsField(fm, 0), err => err.message === message, JSON.stringify(fm));
    }
    expectThrow('0:["a"]', /invalid glob scalar/, '0');
    expectThrow('paths: |', /invalid glob scalar/, 'paths');
    expectThrow('paths:\nalwaysApply: false', /empty value/, 'paths');
    const yaml = require('js-yaml');
    const origLoad = yaml.load;
    const arrayDoc = ['z'];
    arrayDoc.globs = ['s'];
    try {
      for (const doc of [null, Object.create({ globs: ['i'] }), arrayDoc, '0']) {
        yaml.load = () => doc;
        expectThrow(doc === '0' ? '0: ["a"]' : 'globs: ["x"]', /invalid glob scalar/, doc === '0' ? '0' : 'globs');
      }
    } finally { yaml.load = origLoad; }
    const tabbed = 'globs: "a\tb"';
    assert.strictEqual(yaml.load(tabbed, { schema: yaml.JSON_SCHEMA }).globs, 'a\tb');
    expectOk(tabbed, ['a\tb']);
    const flowOnly = 'globs: ["**/*.ts", "**/*.tsx"]';
    assert.deepStrictEqual(R.parsePathsList(flowOnly.replace(/^globs:/m, 'paths:')), []);
    expectOk(flowOnly, ['**/*.ts', '**/*.tsx']);
    const fmOnly = 'globs: ["**/*.ts"]\nalwaysApply: false';
    expectOk(T.splitFrontmatter('---\n' + fmOnly + '\n---\n\n# Note\nglobs: ["nope"]\n').frontmatter, ['**/*.ts']);
    assert.strictEqual(R.parseGlobsField('globs: [' + Array.from({ length: 10000 }, (_, i) => '"g' + i + '"').join(', ') + ']').length, 10000);
    const one = R.parseGlobsField('globs: ["' + 'x'.repeat(1024 * 1024) + '"]');
    assert.strictEqual(one.length, 1);
    assert.strictEqual(one[0].length, 1024 * 1024);
  });

  t('parseGlobsField: js-yaml oracle; explicit list only if JSON_SCHEMA cannot load', () => {
    const yaml = require('js-yaml');
    const explicitGlobs = {};
    const files = [];
    const addTree = dir => {
      if (!fs.existsSync(dir)) return;
      for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, ent.name);
        if (ent.isDirectory()) addTree(full);
        else if (/\.(md|mdc)$/.test(ent.name)) files.push(full);
      }
    };
    addTree(path.join(REPO_ROOT, '.cursor', 'rules'));
    addTree(path.join(REPO_ROOT, 'rules'));
    const builtDir = path.join(OUT_ROOT, 'rules');
    assert.ok(fs.existsSync(builtDir), 'run build first');
    for (const name of fs.readdirSync(builtDir).filter(f => f.endsWith('.mdc')).sort()) {
      files.push(path.join(builtDir, name));
    }
    const isBuiltRel = rel => T.toPosix(rel).startsWith('build/');
    assert.strictEqual(isBuiltRel('build\\cursor-plugin\\ecc-cursor\\rules\\x.mdc'), true);
    assert.strictEqual(isBuiltRel('.cursor\\rules\\x.mdc'), false);
    let sourceN = 0;
    let builtN = 0;
    let yamlN = 0;
    let explicitN = 0;
    for (const abs of files) {
      const fm = T.splitFrontmatter(fs.readFileSync(abs, 'utf8')).frontmatter;
      if (!fm || !/^globs:/m.test(fm)) continue;
      const rel = T.toPosix(path.relative(REPO_ROOT, abs));
      if (isBuiltRel(rel)) builtN += 1;
      else sourceN += 1;
      let expected;
      try {
        const value = yaml.load(fm, { schema: yaml.JSON_SCHEMA }).globs;
        expected = typeof value === 'string' ? splitLoaded(value) : value;
        if (!Array.isArray(expected)) throw new Error('oracle type');
        yamlN += 1;
      } catch (err) {
        if (!Object.prototype.hasOwnProperty.call(explicitGlobs, rel)) {
          assert.fail('no explicit globs for ' + rel + ': ' + err.message);
        }
        expected = explicitGlobs[rel];
        explicitN += 1;
      }
      expectOk(fm, expected);
    }
    assert.strictEqual(sourceN, 31);
    assert.strictEqual(builtN, 91);
    assert.strictEqual(yamlN, 122);
    assert.strictEqual(explicitN, 0);
    console.log('parseGlobs oracle files: source=' + sourceN + ' built=' + builtN + ' yaml=' + yamlN + ' explicit=' + explicitN);
  });


  t('loadRuleFrontmatterFields: yaml-true values for description and alwaysApply', () => {
    const label = 'synthetic/native.md';
    assert.strictEqual(
      R.loadRuleFrontmatterFields("description: \"it's\"\nalwaysApply: false", label).description,
      "it's"
    );
    assert.strictEqual(
      R.loadRuleFrontmatterFields('description: "say \\"hi\\""\nalwaysApply: false', label).description,
      'say "hi"'
    );
    assert.strictEqual(
      R.loadRuleFrontmatterFields('description: a # b\nalwaysApply: false', label).description,
      'a'
    );
    const expectNonEmpty = () => {
      const msg = `${label}: description must be a non-empty string`;
      assert.throws(
        () => R.loadRuleFrontmatterFields('description: " "\nalwaysApply: false', label),
        err => err.message === msg
      );
      assert.throws(
        () => R.loadRuleFrontmatterFields('description: 123\nalwaysApply: false', label),
        err => err.message === msg
      );
      assert.throws(
        () => R.loadRuleFrontmatterFields('description: true\nalwaysApply: false', label),
        err => err.message === msg
      );
      assert.throws(
        () => R.loadRuleFrontmatterFields('alwaysApply: false', label),
        err => err.message === msg
      );
    };
    expectNonEmpty();
    assert.throws(
      () => R.loadRuleFrontmatterFields('description: x\nalwaysApply: "false"', label),
      err => err.message === `${label}: alwaysApply must be boolean`
    );
    assert.throws(
      () => R.loadRuleFrontmatterFields('description: x\nalwaysApply: yes', label),
      err => err.message === `${label}: alwaysApply must be boolean`
    );
    assert.throws(
      () => R.loadRuleFrontmatterFields(null, label),
      err => err.message === `${label}: missing description`
    );
    assert.throws(
      () => R.loadRuleFrontmatterFields('  \n\t', label),
      err => err.message === `${label}: missing description`
    );
    assert.throws(
      () => R.loadRuleFrontmatterFields(1, label),
      err => err.message === `${label}: invalid YAML frontmatter`
    );
    assert.throws(
      () => R.loadRuleFrontmatterFields(true, label),
      err => err.message === `${label}: invalid YAML frontmatter`
    );
    assert.throws(
      () => R.loadRuleFrontmatterFields(null),
      err => err.message === 'undefined: missing description'
    );
    assert.throws(
      () => R.loadRuleFrontmatterFields('description: [\n'),
      err => err.message === 'undefined: invalid YAML frontmatter'
    );
    assert.throws(
      () => R.loadRuleFrontmatterFields('123\n'),
      err => err.message === 'undefined: invalid YAML frontmatter'
    );
    assert.throws(
      () => R.loadRuleFrontmatterFields('description: ""\nalwaysApply: false'),
      err => err.message === 'undefined: description must be a non-empty string'
    );
    assert.throws(
      () => R.loadRuleFrontmatterFields('description: x\nalwaysApply: "false"'),
      err => err.message === 'undefined: alwaysApply must be boolean'
    );
  });

  t('transformRule native body keeps internal newlines after frontmatter', () => {
    const cases = [
      ['---\ndescription: x\nglobs: "a"\nalwaysApply: false\n---\nLine1\nLine2\n', 'Line1\nLine2\n'],
      ['---\ndescription: x\nglobs: "a"\nalwaysApply: false\n---\n\nBody\n', 'Body\n'],
      ['---\r\ndescription: x\r\nglobs: "a"\r\nalwaysApply: false\r\n---\r\n\r\nBody', 'Body'],
      ['---\ndescription: x\nglobs: "a"\nalwaysApply: false\n---\n\n\nBody', '\nBody'],
    ];
    for (const [nativeContent, expectedBody] of cases) {
      const out = R.transformRule({
        namespace: 'typescript',
        relFile: 'lines.md',
        content: null,
        nativeContent,
        siblingFiles: new Set(),
      });
      assert.strictEqual(T.splitFrontmatter(out.content).body, expectedBody);
    }
  });

  t('transformRule native: BOM+CRLF and description round-trip via yaml.load', () => {
    const body = '\r\n# Title\r\n';
    const native = `\uFEFF---\r\ndescription: 'it''s'\r\nglobs: "*.ts"\r\nalwaysApply: false\r\n---${body}`;
    const out = R.transformRule({
      namespace: 'common',
      relFile: 'synthetic.md',
      content: null,
      nativeContent: native,
      siblingFiles: new Set(),
    });
    const yaml = require('js-yaml');
    const builtFm = T.splitFrontmatter(out.content).frontmatter;
    const doc = yaml.load(builtFm, { schema: yaml.JSON_SCHEMA });
    assert.strictEqual(out.meta.description, "it's");
    assert.strictEqual(out.meta.source, 'native');
    assert.strictEqual(out.meta.alwaysApply, false);
    assert.strictEqual(out.meta.globs, 1);
    assert.strictEqual(out.meta.agentRefReplacements, 0);
    assert.strictEqual(out.meta.agentRefStructured, 0);
    assert.strictEqual(doc.description, "it's");
    assert.ok(!builtFm.includes("it''s"), 'must not re-escape yaml single-quote style');
    assert.match(out.content, /^---\n/);
  });

  t('transformRule: upstream paths flow-array and comma string become canonical globs', () => {
    const mk = pathsLine => R.transformRule({
      namespace: 'typescript',
      relFile: 'lint.md',
      content: `---\n${pathsLine}\n---\n\n# Lint\n`,
      nativeContent: null,
      siblingFiles: new Set(),
    });
    const flow = mk('paths: ["**/*.ts", "**/*.tsx"]');
    assert.ok(flow.content.includes('globs: "**/*.ts,**/*.tsx"'), flow.content.slice(0, 120));
    const scalar = mk('paths: foo.ts, bar.ts');
    assert.ok(scalar.content.includes('globs: "foo.ts,bar.ts"'), scalar.content);
    const block = mk('paths:\n  - a\n  - b');
    assert.ok(block.content.includes('globs: "a,b"'), block.content);
  });

  t('built rules with globs: list matches independent js-yaml paths/globs on sources', () => {
    assert.ok(fs.existsSync(path.join(OUT_ROOT, 'rules')), 'run build first');
    const yaml = require('js-yaml');
    const exclusions = JSON.parse(
      fs.readFileSync(path.join(REPO_ROOT, 'cursor-plugin', 'maps', 'exclusions.json'), 'utf8')
    );
    const excludedFlats = new Set();
    for (const key of Object.keys(exclusions.rules || {})) {
      const parts = key.split('/');
      if (parts[0] !== 'rules' || parts.length < 3) continue;
      excludedFlats.add(`${parts[1]}-${parts.slice(2).join('-').replace(/\.md$/, '')}`);
    }
    const flatToUpstream = new Map();
    const rulesRoot = path.join(REPO_ROOT, 'rules');
    for (const ns of R.listRuleNamespaces(REPO_ROOT)) {
      const walk = (dir, relPrefix) => {
        for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
          const full = path.join(dir, e.name);
          if (e.isDirectory()) walk(full, relPrefix ? `${relPrefix}/${e.name}` : e.name);
          else if (e.isFile() && e.name.endsWith('.md')) {
            const rel = relPrefix ? `${relPrefix}/${e.name}` : e.name;
            const flat = T.flattenRuleName(ns, rel);
            if (flat) flatToUpstream.set(flat.replace(/\.mdc$/, ''), path.join(rulesRoot, ns, rel));
          }
        }
      };
      walk(path.join(rulesRoot, ns), '');
    }
    const nativeMap = R.listNativeRules(REPO_ROOT);
    let n = 0;
    for (const f of listBuiltRules()) {
      const builtFm = T.splitFrontmatter(fs.readFileSync(path.join(OUT_ROOT, 'rules', f), 'utf8')).frontmatter;
      if (T.getFrontmatterField(builtFm, 'alwaysApply') !== 'false') continue;
      const flat = f.slice(0, -4);
      let sourceFm = null;
      if (nativeMap.has(flat) && !excludedFlats.has(flat)) {
        sourceFm = T.splitFrontmatter(fs.readFileSync(nativeMap.get(flat), 'utf8')).frontmatter;
      } else {
        const upstream = flatToUpstream.get(flat);
        if (upstream && fs.existsSync(upstream)) {
          sourceFm = T.splitFrontmatter(fs.readFileSync(upstream, 'utf8')).frontmatter;
        }
      }
      assert.ok(sourceFm, `${f}: no source frontmatter`);
      const key = /^globs:/m.test(sourceFm) ? 'globs' : 'paths';
      const value = yaml.load(sourceFm, { schema: yaml.JSON_SCHEMA })[key];
      const expected = typeof value === 'string' ? splitLoaded(value) : value;
      const builtList = R.parseGlobsField(builtFm);
      assert.deepStrictEqual(builtList, expected, `${f}: globs list vs source ${key}`);
      n += 1;
    }
    assert.strictEqual(n, 91);
  });

  t('transformRule: alwaysApply true omits globs key in build output', () => {
    const native = '---\ndescription: x\nglobs: "*.ts"\nalwaysApply: true\n---\n\n# B\n';
    const nativeOut = R.transformRule({
      namespace: 'common',
      relFile: 'agents.md',
      content: null,
      nativeContent: native,
      siblingFiles: new Set(),
    });
    const nativeFm = T.splitFrontmatter(nativeOut.content).frontmatter;
    assert.ok(!/^globs:/m.test(nativeFm), 'native alwaysApply true must drop globs');
    assert.strictEqual(nativeOut.meta.globs, null);
    const upstream = '---\npaths:\n  - "**/*.ts"\n---\n\n# Common\n';
    const upOut = R.transformRule({
      namespace: 'common',
      relFile: 'testing.md',
      content: upstream,
      nativeContent: null,
      siblingFiles: new Set(),
    });
    const upFm = T.splitFrontmatter(upOut.content).frontmatter;
    assert.ok(!/^globs:/m.test(upFm), 'common namespace must omit globs (alwaysApply true)');
    assert.strictEqual(upOut.meta.globs, null);
  });

  t('assertGlobCanonElement and formatCanonicalGlobsLine rejections name file label', () => {
    const label = 'typescript/lint.md';
    const cases = [
      ['a\nb', 'glob contains newline'],
      ['a\rb', 'glob contains newline'],
      ['a"b', 'glob cannot be emitted in canonical form: a"b'],
      ['a\\b', 'glob cannot be emitted in canonical form: a\\b'],
      ['a,b', 'glob contains comma outside braces: a,b'],
      ['a{b', 'unbalanced brace in glob: a{b'],
      ['a}b', 'unbalanced brace in glob: a}b'],
      ['ё}b', 'unbalanced brace in glob: ё}b'],
      ['a"ё', 'glob cannot be emitted in canonical form: a"ё'],
    ];
    assert.throws(() => R.assertGlobCanonElement(0), TypeError);
    assert.throws(() => R.assertGlobCanonElement(null), TypeError);
    assert.throws(() => R.formatCanonicalGlobsLine([0]), TypeError);
    for (const [glob, tail] of cases) {
      for (const fileLabel of [label, undefined, '']) {
        const shown = fileLabel || 'rule';
        assert.throws(
          () => R.assertGlobCanonElement(glob, fileLabel),
          err => {
            assert.strictEqual(err.message, `${shown}: ${tail}`);
            return true;
          },
          JSON.stringify({ glob, fileLabel })
        );
      }
    }
    const good = R.formatCanonicalGlobsLine(['**/*.ts', 'a{b,c}'], label);
    assert.strictEqual(good, 'globs: "**/*.ts,a{b,c}"');
    assert.deepStrictEqual(R.parseGlobsField(good), ['**/*.ts', 'a{b,c}']);
  });

  t('buildRuleFrontmatter escapes controls so yaml.load description matches', () => {
    const yaml = require('js-yaml');
    const literal = yaml.load('description: |\n  hello\n  world\n', { schema: yaml.JSON_SCHEMA }).description;
    const folded = yaml.load('description: >\n  hello\n  world\n', { schema: yaml.JSON_SCHEMA }).description;
    assert.strictEqual(literal, 'hello\nworld\n');
    assert.strictEqual(folded, 'hello world\n');
    const label = 'synthetic/rule.md';
    const emit = description => R.buildRuleFrontmatter({
      description, alwaysApply: false, globs: ['*.md'], fileLabel: label,
    });
    const descriptions = [literal, folded, 'emoji 😀 "q" \\ colon: # hash'];
    for (let cp = 0; cp <= 0x1f; cp += 1) descriptions.push(`a${String.fromCharCode(cp)}b`);
    descriptions.push('a\u2028b', 'a\u2029b', 'a\r\nb');
    for (const description of descriptions) {
      const emitted = emit(description);
      const back = yaml.load(emitted, { schema: yaml.JSON_SCHEMA });
      assert.strictEqual(back.description, description, JSON.stringify(description));
      assert.deepStrictEqual(R.parseGlobsField(emitted), ['*.md']);
      const descLine = emitted.split('\n').find(line => line.startsWith('description:'));
      assert.ok(descLine && !/[\u0000-\u001F\u2028\u2029]/.test(descLine), JSON.stringify(descLine));
    }
    assert.ok(emit(literal).includes('description: "hello\\nworld\\n"'));
    assert.ok(emit('a\tb').includes('description: "a\\tb"'));
    assert.ok(emit('a\r\nb').includes('"a\\r\\nb"'));
    assert.ok(emit('bell\u0007').includes('\\u0007'));
    assert.ok(emit('line\u2028sep').includes('\\u2028'));
    assert.ok(emit('say "hi"').includes('description: "say \\"hi\\""'));
    assert.ok(emit('a\\b').includes('description: "a\\\\b"'));
  });

  t('formatCanonicalGlobsLine leading or trailing space fails round-trip with file label', () => {
    const label = 'typescript/lint.md';
    for (const globs of [[' a'], ['a', ' b'], ['a ']]) {
      assert.throws(
        () => R.formatCanonicalGlobsLine(globs, label),
        err => {
          assert.strictEqual(err.message, `${label}: canonical globs failed round-trip`);
          return true;
        },
        JSON.stringify(globs)
      );
    }
  });

  t('formatCanonicalGlobsLine keeps duplicate globs and nullish empty inputs', () => {
    const label = 'ns/rule.md';
    assert.strictEqual(R.formatCanonicalGlobsLine(['a', 'a'], label), 'globs: "a,a"');
    assert.strictEqual(R.formatCanonicalGlobsLine(null), null);
    assert.strictEqual(R.formatCanonicalGlobsLine(undefined), null);
    assert.strictEqual(R.formatCanonicalGlobsLine([]), null);
    const yaml = require('js-yaml');
    const quotedGlobs = [
      ['a\tb', 'globs: "a\\tb"'],
      ['a\u0007b', 'globs: "a\\u0007b"'],
      ['a\u2028b', 'globs: "a\\u2028b"'],
      ['a\u0085b', 'globs: "a\u0085b"'],
      ['a\uFEFFb', 'globs: "a\uFEFFb"'],
    ];
    for (const [glob, line] of quotedGlobs) {
      assert.strictEqual(R.formatCanonicalGlobsLine([glob]), line, JSON.stringify(glob));
      const loaded = yaml.load(line, { schema: yaml.JSON_SCHEMA });
      assert.strictEqual(loaded.globs, glob, JSON.stringify(glob));
    }
    const dupNative = R.transformRule({
      namespace: 'typescript',
      relFile: 'dup.md',
      content: null,
      nativeContent: '---\ndescription: x\nglobs: "*.ts,*.ts"\nalwaysApply: false\n---\n\n# B\n',
      siblingFiles: new Set(),
    });
    assert.strictEqual(dupNative.meta.globs, 2);
    assert.ok(dupNative.content.includes('globs: "*.ts,*.ts"'), dupNative.content.slice(0, 120));
    assert.throws(
      () => R.formatCanonicalGlobsLine([' a']),
      err => err.message === 'rule: canonical globs failed round-trip'
    );
    assert.throws(
      () => R.formatCanonicalGlobsLine(['']),
      err => err.message === 'globs: empty value'
    );
  });

  t('buildRuleFrontmatter rejects empty description and true alwaysApply omits globs line', () => {
    const label = 'common/agents.md';
    assert.throws(
      () => R.buildRuleFrontmatter({ description: '', alwaysApply: false, globs: ['a'], fileLabel: label }),
      err => err.message === `${label}: missing description`
    );
    assert.throws(
      () => R.buildRuleFrontmatter({ description: '', alwaysApply: false, globs: ['a'] }),
      err => err.message === 'rule: missing description'
    );
    const fm = R.buildRuleFrontmatter({
      description: 'x', alwaysApply: true, globs: [], fileLabel: label,
    });
    assert.strictEqual(fm, 'description: "x"\nalwaysApply: true');
    const numeric = R.buildRuleFrontmatter({
      description: 1, alwaysApply: true, globs: [], fileLabel: label,
    });
    assert.strictEqual(numeric, 'description: "1"\nalwaysApply: true');
    assert.ok(!fm.includes('\n\n'));
    assert.ok(!/null/.test(fm));
  });

  t('transformRule upstream without paths and empty globs keep meta.globs null', () => {
    const out = R.transformRule({
      namespace: 'typescript',
      relFile: 'bare.md',
      content: '# Bare title\n\nbody',
      nativeContent: null,
      siblingFiles: new Set(),
    });
    assert.strictEqual(out.meta.alwaysApply, false);
    assert.strictEqual(out.meta.globs, null);
    assert.ok(!/^globs:/m.test(T.splitFrontmatter(out.content).frontmatter));
    const commonBare = R.transformRule({
      namespace: 'common',
      relFile: 'solo.md',
      content: '# Solo\n',
      nativeContent: null,
      siblingFiles: new Set(),
    });
    assert.strictEqual(commonBare.meta.alwaysApply, true);
    assert.strictEqual(commonBare.meta.globs, null);
    const noGlobsFalse = R.transformRule({
      namespace: 'typescript',
      relFile: 'noglobs.md',
      content: null,
      nativeContent: '---\ndescription: x\nalwaysApply: false\n---\n\n# B\n',
      siblingFiles: new Set(),
    });
    assert.strictEqual(noGlobsFalse.meta.globs, null);
  });

  t('loadRuleFrontmatterFields boolean gate and YAML_GLOBS_SCHEMA typing', () => {
    const label = 'ns/file.md';
    assert.throws(
      () => R.loadRuleFrontmatterFields('description: x\nglobs: "*.ts"', label),
      err => err.message === `${label}: alwaysApply must be boolean`
    );
    assert.throws(
      () => R.loadRuleFrontmatterFields('description: x\nalwaysApply: True\nglobs: "*.ts"', label),
      err => err.message === `${label}: alwaysApply must be boolean`
    );
    const dateFm = 'description: 2026-01-01\nalwaysApply: false';
    const loaded = R.loadRuleFrontmatterFields(dateFm, label);
    assert.strictEqual(loaded.description, '2026-01-01');
    assert.strictEqual(typeof loaded.description, 'string');
  });

  t('transformRule emit errors use namespace/file label not rule:', () => {
    const label = 'typescript/t.md';
    const globFm = 'description: x\nglobs: "a\\"b"\nalwaysApply: false';
    assert.throws(
      () => R.transformRule({
        namespace: 'typescript',
        relFile: 't.md',
        content: null,
        nativeContent: `---\n${globFm}\n---\n\n# B\n`,
        siblingFiles: new Set(),
      }),
      err => err.message === `${label}: glob cannot be emitted in canonical form: a"b`
    );
    assert.throws(
      () => R.transformRule({
        namespace: 'typescript',
        relFile: 't.md',
        content: '---\npaths:\n  - a"b\n---\n\n# T\n',
        nativeContent: null,
        siblingFiles: new Set(),
      }),
      err => err.message === `${label}: glob cannot be emitted in canonical form: a"b`
    );
    assert.throws(
      () => R.transformRule({
        namespace: 'typescript',
        relFile: 0,
        content: null,
        nativeContent: '---\ndescription: x\nglobs: "a\\"b"\nalwaysApply: false\n---\n\n# B\n',
        siblingFiles: new Set(),
      }),
      err => err.message.startsWith('typescript/0')
    );
    assert.throws(
      () => R.transformRule({
        namespace: 0,
        relFile: 't.md',
        content: null,
        nativeContent: '---\ndescription: x\nglobs: "a\\"b"\nalwaysApply: false\n---\n\n# B\n',
        siblingFiles: new Set(),
      }),
      err => err.message.startsWith('0/')
    );
    const numericBody = R.transformRule({
      namespace: 't',
      relFile: 'a.md',
      content: 0,
      nativeContent: null,
      siblingFiles: new Set(),
    });
    assert.ok(numericBody.content.endsWith('\n0'), numericBody.content);
  });

  t('loadRuleFrontmatterFields rejects broken YAML and non-mappings', () => {
    const label = 'ns/file.md';
    const expectInvalid = fm => {
      assert.throws(
        () => R.loadRuleFrontmatterFields(fm, label),
        err => err.message === `${label}: invalid YAML frontmatter`
      );
      assert.throws(
        () => R.transformRule({
          namespace: 'ns',
          relFile: 'file.md',
          content: null,
          nativeContent: `---\n${fm}---\n# Body\n`,
          siblingFiles: new Set(),
        }),
        err => err.message === `${label}: invalid YAML frontmatter`
      );
    };
    expectInvalid('description: [\n');
    expectInvalid('null\n');
    expectInvalid('~\n');
    expectInvalid('123\n');
    expectInvalid('- a\n');
    assert.throws(
      () => R.transformRule({
        namespace: 'ns',
        relFile: 'file.md',
        content: null,
        nativeContent: '---\n\n---\n# Body\n',
        siblingFiles: new Set(),
      }),
      err => err.message === `${label}: missing description`
    );
  });

  t('transformRule upstream BOM keeps description and globs', () => {
    const plain = '---\npaths:\n  - "*.ts"\n  - "*.tsx"\n---\n\n# Lint title\n';
    const run = content => R.transformRule({
      namespace: 'typescript',
      relFile: 'lint.md',
      content,
      nativeContent: null,
      siblingFiles: new Set(),
    });
    const base = run(plain);
    assert.strictEqual(base.meta.description, 'Lint title');
    assert.strictEqual(base.meta.source, 'upstream');
    assert.strictEqual(base.meta.alwaysApply, false);
    assert.strictEqual(base.meta.hadFrontmatter, true);
    assert.strictEqual(base.meta.agentRefReplacements, 0);
    assert.strictEqual(base.meta.agentRefStructured, 0);
    assert.strictEqual(base.meta.globs, 2);
    for (const content of [`\uFEFF${plain}`, `\uFEFF${plain.replace(/\n/g, '\r\n')}`]) {
      const out = run(content);
      assert.strictEqual(out.meta.description, base.meta.description);
      assert.strictEqual(out.meta.globs, base.meta.globs);
      assert.ok(out.content.includes('globs: "*.ts,*.tsx"'), out.content.slice(0, 160));
    }
    const noFm = '\uFEFF# Title\n\nBody\n';
    const bare = run(noFm);
    assert.strictEqual(bare.meta.description, 'Title');
    assert.strictEqual(bare.meta.hadFrontmatter, false);
    assert.strictEqual(bare.meta.source, 'upstream');
    const body = T.splitFrontmatter(bare.content).body;
    assert.ok(body.startsWith('# Title'), body.slice(0, 40));
    assert.ok(!body.startsWith('\uFEFF'), 'leading BOM must be stripped from upstream body');
    const bomCrlf = '\uFEFF# Title\r\n\r\nBody\r\n';
    const crlf = run(bomCrlf);
    assert.strictEqual(crlf.meta.description, 'Title');
    assert.ok(!T.splitFrontmatter(crlf.content).body.includes('\uFEFF'));
    const upstreamBodies = [
      ['---\npaths:\n  - a\n---\nLine1\nLine2\n', 'Line1\nLine2\n'],
      ['---\npaths:\n  - a\n---\n\nBody\n', 'Body\n'],
      ['---\r\npaths:\r\n  - a\r\n---\r\n\r\nBody', 'Body'],
      ['---\npaths:\n  - a\n---\n\n\nBody', '\nBody'],
      ['\n# Title\n\nBody\n', '\n# Title\n\nBody\n'],
      ['\r\n# Title\r\n', '\r\n# Title\r\n'],
    ];
    for (const [content, expectedBody] of upstreamBodies) {
      const out = run(content);
      assert.strictEqual(T.splitFrontmatter(out.content).body, expectedBody, JSON.stringify(content));
    }
  });

  t('transformRule preserves interior U+FEFF in description and body', () => {
    const native = '---\ndescription: "a\uFEFFb"\nglobs: "*.ts"\nalwaysApply: false\n---\n\n# H\uFEFF1\n';
    const nativeOut = R.transformRule({
      namespace: 'typescript',
      relFile: 'native.md',
      content: null,
      nativeContent: native,
      siblingFiles: new Set(),
    });
    assert.ok(nativeOut.content.includes('a\uFEFFb'), nativeOut.content.slice(0, 120));
    assert.ok(nativeOut.content.includes('H\uFEFF1'), nativeOut.content);
    const upstream = `# Ti\uFEFFtle\n\npara\n`;
    const upOut = R.transformRule({
      namespace: 'typescript',
      relFile: 'up.md',
      content: upstream,
      nativeContent: null,
      siblingFiles: new Set(),
    });
    assert.strictEqual(upOut.meta.description, 'Ti\uFEFFtle');
    assert.ok(upOut.content.includes('Ti\uFEFFtle'), upOut.content);
  });

  t('transformRule double leading BOM and native without frontmatter after load order', () => {
    const plain = '---\npaths:\n  - a\n---\n\n# T\n';
    const dbl = R.transformRule({
      namespace: 'typescript',
      relFile: 'dbl.md',
      content: `\uFEFF\uFEFF${plain}`,
      nativeContent: null,
      siblingFiles: new Set(),
    });
    assert.strictEqual(dbl.meta.description, 'T');
    const dblBody = T.splitFrontmatter(dbl.content).body;
    assert.ok(dblBody.includes('# T'), dblBody.slice(0, 60));
    assert.throws(
      () => R.transformRule({
        namespace: 'common',
        relFile: 'nb.md',
        content: null,
        nativeContent: `\uFEFF\uFEFF# only\n`,
        siblingFiles: new Set(),
      }),
      err => err.message === 'common/nb.md: missing description'
    );
    assert.throws(
      () => R.transformRule({
        namespace: 'typescript',
        relFile: 'ok.md',
        content: null,
        nativeContent: `\uFEFF\uFEFF---\ndescription: z\nglobs: "a"\nalwaysApply: false\n---\n\n# B\n`,
        siblingFiles: new Set(),
      }),
      err => err.message === 'typescript/ok.md: missing description'
    );
    assert.throws(
      () => R.transformRule({
        namespace: 'typescript',
        relFile: 'nf.md',
        content: null,
        nativeContent: '# no fm\n',
        siblingFiles: new Set(),
      }),
      err => err.message === 'typescript/nf.md: missing description'
    );
    assert.throws(
      () => R.transformRule({
        namespace: 'typescript',
        relFile: 'num.md',
        content: null,
        nativeContent: 1,
        siblingFiles: new Set(),
      }),
      err => err.message === 'typescript/num.md: missing description'
    );
  });

  // 11. determinism
  t('two builds are byte-identical (phase 2)', () => {
    const before = hashTree(OUT_ROOT);
    const r = runNode([path.join('scripts', 'cursor-plugin', 'build.js')]);
    assert.strictEqual(r.status, 0, `second build failed:\n${r.stderr}`);
    assert.strictEqual(hashTree(OUT_ROOT), before, 'build output differs between runs');
  });

  console.log(`\n=== ${passed} passed, ${failed} failed ===\n`);
  process.exit(failed > 0 ? 1 : 0);
}

runTests();
