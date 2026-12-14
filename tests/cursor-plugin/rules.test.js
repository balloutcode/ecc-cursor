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
const OUT_ROOT = path.join(REPO_ROOT, 'build', 'cursor-plugin', 'ecc-cursor');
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

  // 4. native .cursor/rules copies are used verbatim (frontmatter match)
  t('native .cursor/rules copies are used except excluded common-performance and hook rules', () => {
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
    for (const [name, absPath] of native) {
      if (excludedFlats.has(name)) {
        assert.ok(!fs.existsSync(path.join(OUT_ROOT, 'rules', `${name}.mdc`)), `excluded native rule shipped: ${name}`);
        continue;
      }
      const builtPath = path.join(OUT_ROOT, 'rules', `${name}.mdc`);
      assert.ok(fs.existsSync(builtPath), `native rule missing in build: ${name}`);
      const nativeFm = T.splitFrontmatter(fs.readFileSync(absPath, 'utf8')).frontmatter;
      const builtFm = T.splitFrontmatter(fs.readFileSync(builtPath, 'utf8')).frontmatter;
      assert.strictEqual(builtFm, nativeFm, `frontmatter of ${name} differs from native copy`);
    }
  });

  // 5. alwaysApply: true exactly on the 10 common rules (PLAN.md section 2)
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
      const name = `ecc-context-${id}`;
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

  // 10. parseGlobsField (phase 5.1 — parser only; emit still uses parsePathsList)
  const expectedTriple = ['**/*.ts', '**/*.tsx', '**/*.js', '**/*.jsx'];
  const blockFm = [
    'description: x',
    'globs:',
    '  - "**/*.ts"',
    "  - '**/*.tsx'",
    '  - "**/*.js"',
    '  - "**/*.jsx"',
    'alwaysApply: false',
  ].join('\n');
  const flowFm = 'description: x\nglobs: ["**/*.ts", "**/*.tsx", "**/*.js", "**/*.jsx"]\nalwaysApply: false';
  const csvFm = 'description: x\nglobs: **/*.ts, **/*.tsx, **/*.js, **/*.jsx\nalwaysApply: false';

  t('parseGlobsField: block, flow, and comma forms yield the same list', () => {
    assert.deepStrictEqual(R.parseGlobsField(blockFm), expectedTriple);
    assert.deepStrictEqual(R.parseGlobsField(flowFm), expectedTriple);
    assert.deepStrictEqual(R.parseGlobsField(csvFm), expectedTriple);
  });

  t('parseGlobsField: custom key paths', () => {
    const fm = 'paths:\n  - a\n  - b';
    assert.deepStrictEqual(R.parseGlobsField(fm, 'paths'), ['a', 'b']);
  });

  t('parseGlobsField: absent key returns null', () => {
    assert.strictEqual(R.parseGlobsField(null), null);
    assert.strictEqual(R.parseGlobsField(''), null);
    assert.strictEqual(R.parseGlobsField('description: only'), null);
    assert.strictEqual(R.parseGlobsField('globsX: a'), null);
    assert.strictEqual(R.parseGlobsField('meta:\n  globs: a'), null);
  });

  t('parseGlobsField: YAML block stops before next top-level field', () => {
    const fm = ['globs:', '  - a', 'alwaysApply: false', 'description: tail'].join('\n');
    assert.deepStrictEqual(R.parseGlobsField(fm), ['a']);
    const sibling = ['globs:', '  - a', 'foo: bar', '  - b'].join('\n');
    assert.deepStrictEqual(R.parseGlobsField(sibling), ['a']);
  });

  t('parseGlobsField: error cases mention the key name', () => {
    const expectKey = (fm, key, re) => {
      assert.throws(() => R.parseGlobsField(fm, key), err => {
        assert.ok(err instanceof Error);
        assert.ok(re.test(err.message), err.message);
        assert.ok(err.message.includes(key), err.message);
        return true;
      });
    };
    expectKey('globs:\nalwaysApply: false', 'globs', /empty value/);
    expectKey('globs: ""', 'globs', /empty value/);
    expectKey('globs: []', 'globs', /empty flow array/);
    expectKey('globs:\n  - ""', 'globs', /empty block list element/);
    expectKey('globs: a,,b', 'globs', /empty comma-separated/);
    expectKey('globs: ["a", ""]', 'globs', /empty flow array element/);
    expectKey('globs: [1, "a"]', 'globs', /must be strings/);
    expectKey('globs: [true]', 'globs', /must be strings/);
    expectKey('globs: "a", "b"', 'globs', /globs:/);
    expectKey('globs: "a,,b"', 'globs', /empty comma-separated/);
    expectKey("globs: 'a,,b'", 'globs', /empty comma-separated/);
    expectKey('globs: [', 'globs', /globs:/);
    expectKey('globs: ["a", "b"', 'globs', /globs:/);
    expectKey('globs: ["a" "b"]', 'globs', /globs:/);
    expectKey('globs: ["a"] extra', 'globs', /globs:/);
    expectKey('globs: ["a",] extra', 'globs', /globs:/);
    expectKey('globs: [**/*.{ts,tsx}, **/*.js]', 'globs', /globs:/);
    expectKey('globs:\n  - a\n  junk', 'globs', /globs:/);
    expectKey('globs: null', 'globs', /invalid glob scalar/);
    expectKey('globs: ~', 'globs', /invalid glob scalar/);
    expectKey('globs: true', 'globs', /invalid glob scalar/);
    expectKey('globs: 123', 'globs', /invalid glob scalar/);
    expectKey('globs: {a: b}', 'globs', /globs:/);
    expectKey('globs: [[a]]', 'globs', /globs:/);
  });

  t('parseGlobsField: R1 regression quotes, comments, block blank lines', () => {
    assert.deepStrictEqual(R.parseGlobsField('globs: "a # b"'), ['a # b']);
    assert.deepStrictEqual(R.parseGlobsField('globs: ["a\\"b"]'), ['a"b']);
    assert.deepStrictEqual(R.parseGlobsField("globs: 'a''b'"), ["a'b"]);
    assert.deepStrictEqual(R.parseGlobsField('globs: a#b, c'), ['a#b', 'c']);
    const blankBetween = ['globs:', '  - a', '', '  - b'].join('\n');
    assert.deepStrictEqual(R.parseGlobsField(blankBetween), ['a', 'b']);
    assert.deepStrictEqual(R.parseGlobsField('globs: ["a",]'), ['a']);
    assert.throws(() => R.parseGlobsField('globs: "a", "b"'), /globs:/);
  });

  t('parseGlobsField: quoted string null is a valid glob literal', () => {
    assert.deepStrictEqual(R.parseGlobsField('globs: "null"'), ['null']);
  });

  t('parseGlobsField: CRLF and brace commas in csv globs', () => {
    const crlf = 'globs: a, b\r\nalwaysApply: false';
    assert.deepStrictEqual(R.parseGlobsField(crlf), ['a', 'b']);
    const brace = 'globs: **/*.{ts,tsx}, **/*.js';
    assert.deepStrictEqual(R.parseGlobsField(brace), ['**/*.{ts,tsx}', '**/*.js']);
  });

  t('parseGlobsField: inline comment and tab-indented block', () => {
    const comment = 'globs: a, b # trailing';
    assert.deepStrictEqual(R.parseGlobsField(comment), ['a', 'b']);
    const tabBlock = 'globs:\n\t- x\n\t- y';
    assert.deepStrictEqual(R.parseGlobsField(tabBlock), ['x', 'y']);
  });

  t('parseGlobsField: proof old parsePathsList misses flow globs', () => {
    const fm = 'globs: ["**/*.ts", "**/*.tsx"]';
    assert.deepStrictEqual(
      R.parsePathsList(fm.replace(/^globs:/m, 'paths:')),
      []
    );
    assert.deepStrictEqual(R.parseGlobsField(fm), ['**/*.ts', '**/*.tsx']);
  });

  t('parseGlobsField: built rules dir required for corpus test', () => {
    if (!fs.existsSync(path.join(OUT_ROOT, 'rules'))) {
      throw new Error('run build first: missing build/cursor-plugin/ecc-cursor/rules');
    }
  });

  t('parseGlobsField: all 91 built rules with globs parse non-empty', () => {
    const dir = path.join(OUT_ROOT, 'rules');
    assert.ok(fs.existsSync(dir), 'run build first');
    let count = 0;
    for (const f of fs.readdirSync(dir).filter(x => x.endsWith('.mdc')).sort()) {
      const fm = T.splitFrontmatter(fs.readFileSync(path.join(dir, f), 'utf8')).frontmatter;
      if (!/^globs:/m.test(fm)) continue;
      const globs = R.parseGlobsField(fm);
      assert.ok(Array.isArray(globs) && globs.length > 0, `${f}: empty globs parse`);
      for (const g of globs) assert.strictEqual(typeof g, 'string', `${f}: non-string glob`);
      count += 1;
    }
    assert.strictEqual(count, 91);
  });

  t('parseGlobsField: every native .cursor/rules file with globs parses non-empty', () => {
    const native = R.listNativeRules(REPO_ROOT);
    for (const [name, absPath] of native) {
      const fm = T.splitFrontmatter(fs.readFileSync(absPath, 'utf8')).frontmatter;
      if (!/^globs:/m.test(fm)) continue;
      const globs = R.parseGlobsField(fm);
      assert.ok(globs && globs.length > 0, `native ${name}`);
    }
  });

  t('parseGlobsField: body globs line is ignored when parsing frontmatter only', () => {
    const fmOnly = 'globs: ["**/*.ts"]\nalwaysApply: false';
    const body = '\n\n# Note\nglobs: ["should-not-parse"]\n';
    assert.deepStrictEqual(R.parseGlobsField(fmOnly), ['**/*.ts']);
    assert.strictEqual(R.parseGlobsField(T.splitFrontmatter(`---\n${fmOnly}\n---${body}`).frontmatter).length, 1);
  });

  t('parseGlobsField: large flow array (10k) completes', () => {
    const inner = Array.from({ length: 10000 }, (_, i) => `"g${i}"`).join(', ');
    const fm = `globs: [${inner}]`;
    const start = Date.now();
    const out = R.parseGlobsField(fm);
    assert.strictEqual(out.length, 10000);
    assert.ok(Date.now() - start < 5000, 'parse took too long');
  });

  t('parseGlobsField: adversarial yaml tags and BOM', () => {
    const yaml = require('js-yaml');
    assert.throws(() => R.parseGlobsField('globs: !!js/function "function(){}"'), /invalid glob scalar/);
    assert.throws(() => R.parseGlobsField('globs: &anchor a'), /invalid glob scalar/);
    assert.throws(() => R.parseGlobsField('globs: *alias'), /invalid glob scalar/);
    const bom = `\uFEFFglobs: ["x"]`;
    assert.deepStrictEqual(R.parseGlobsField(bom), ['x']);
    const mb = `"${'x'.repeat(1024 * 1024)}"`;
    const big = `globs: [${mb}]`;
    const one = R.parseGlobsField(big);
    assert.strictEqual(one.length, 1);
    assert.strictEqual(one[0].length, 1024 * 1024);
    assert.throws(() => R.parseGlobsField('globs: !!str a'), /invalid glob scalar/);
  });

  t('parseGlobsField: matches js-yaml reference on source and built rules', () => {
    const yaml = require('js-yaml');
    const YAML_SCHEMA = yaml.JSON_SCHEMA;

    function referenceGlobs(frontmatter, key = 'globs') {
      if (frontmatter == null || frontmatter === '') return null;
      const text = frontmatter.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');
      const lines = text.split('\n');
      let keyIdx = -1;
      let afterColon = '';
      for (let i = 0; i < lines.length; i += 1) {
        const m = lines[i].match(new RegExp(`^${key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}:(.*)$`));
        if (m) {
          keyIdx = i;
          afterColon = m[1];
          break;
        }
      }
      if (keyIdx === -1) return null;
      const rest = afterColon.trim();
      const useYaml = rest === '' || rest.startsWith('[') || rest.startsWith('"') || rest.startsWith("'");
      const splitComma = scalar => {
        const parts = [];
        let buf = '';
        let depth = 0;
        for (let i = 0; i < scalar.length; i += 1) {
          const c = scalar[i];
          if (c === '{') depth += 1;
          else if (c === '}') depth -= 1;
          else if (c === ',' && depth === 0) {
            parts.push(buf.trim());
            buf = '';
            continue;
          }
          buf += c;
        }
        parts.push(buf.trim());
        return parts;
      };
      if (useYaml) {
        const fragment = [];
        for (let j = keyIdx; j < lines.length; j += 1) {
          const line = lines[j];
          if (j > keyIdx && line.trim() !== '' && !/^[\s]/.test(line)) break;
          fragment.push(line.replace(/\t/g, '  '));
        }
        const doc = yaml.load(fragment.join('\n'), { schema: YAML_SCHEMA });
        const value = doc[key];
        if (typeof value === 'string') return splitComma(value);
        if (Array.isArray(value)) return value.map(String);
        throw new Error('ref: bad yaml value');
      }
      const scalar = (() => {
        const idx = rest.indexOf(' #');
        return (idx === -1 ? rest : rest.slice(0, idx)).trimEnd();
      })();
      return splitComma(scalar);
    }

    const files = [];
    const nativeDir = path.join(REPO_ROOT, '.cursor', 'rules');
    if (fs.existsSync(nativeDir)) {
      for (const f of fs.readdirSync(nativeDir).filter(x => x.endsWith('.md'))) {
        files.push(path.join(nativeDir, f));
      }
    }
    const rulesRoot = path.join(REPO_ROOT, 'rules');
    const walk = dir => {
      for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, e.name);
        if (e.isDirectory()) walk(full);
        else if (e.isFile() && e.name.endsWith('.md')) files.push(full);
      }
    };
    walk(rulesRoot);

    let srcCount = 0;
    for (const abs of files) {
      const fm = T.splitFrontmatter(fs.readFileSync(abs, 'utf8')).frontmatter;
      if (!fm || !/^globs:/m.test(fm)) continue;
      srcCount += 1;
      assert.deepStrictEqual(R.parseGlobsField(fm), referenceGlobs(fm), abs);
    }
    assert.ok(srcCount > 0, 'expected source rules with globs');

    const builtDir = path.join(OUT_ROOT, 'rules');
    assert.ok(fs.existsSync(builtDir), 'run build first');
    let builtCount = 0;
    for (const f of fs.readdirSync(builtDir).filter(x => x.endsWith('.mdc')).sort()) {
      const fm = T.splitFrontmatter(fs.readFileSync(path.join(builtDir, f), 'utf8')).frontmatter;
      if (!/^globs:/m.test(fm)) continue;
      builtCount += 1;
      assert.deepStrictEqual(R.parseGlobsField(fm), referenceGlobs(fm), `built ${f}`);
    }
    assert.strictEqual(builtCount, 91);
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
