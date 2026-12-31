/**
 * validateRules() negative cases (isolated temp plugin rules tree).
 *
 * Run with: node tests/cursor-plugin/validate-rules.test.js
 */

'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const { validateRules } = require('../../scripts/cursor-plugin/validate');
const REPO_ROOT = path.resolve(__dirname, '..', '..');
const VALIDATE_JS = path.join(REPO_ROOT, 'scripts', 'cursor-plugin', 'validate.js');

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
  console.log('\n=== validate-rules (globs negative) ===\n');
  let passed = 0;
  let failed = 0;
  const t = (name, fn) => (test(name, fn) ? passed++ : failed++);

  const base = fs.mkdtempSync(path.join('/tmp', 'ecc-validate-rules-'));

  function writeRule(id, body) {
    const root = path.join(base, id);
    const rules = path.join(root, 'rules');
    fs.mkdirSync(rules, { recursive: true });
    fs.writeFileSync(path.join(rules, 'bad.mdc'), body);
    const fails = [];
    validateRules(root, msg => fails.push(msg));
    return fails;
  }

  t('validate CLI default pluginRoot accepts the built bundle', () => {
    const r = spawnSync(process.execPath, [VALIDATE_JS], { encoding: 'utf8', cwd: REPO_ROOT });
    assert.strictEqual(r.status, 0, `stdout=${r.stdout}\nstderr=${r.stderr}`);
    assert.ok(String(r.stdout).includes('validate OK'), r.stdout);
    assert.ok(String(r.stdout).includes('rules 99'), r.stdout);
    assert.strictEqual(String(r.stderr || ''), '');
    assert.strictEqual(validateRules(), 99);
    assert.throws(() => validateRules(0), TypeError);
  });

  t('validateRules default failFn fails a bundle copy with globs: []', () => {
    const tmp = fs.mkdtempSync(path.join('/tmp', 'ecc-validate-default-fail-'));
    try {
      const bundle = path.join(REPO_ROOT, 'build', 'cursor-plugin', 'everything-grok-build');
      if (fs.existsSync(bundle)) fs.cpSync(bundle, tmp, { recursive: true });
      const rulesDir = path.join(tmp, 'rules');
      fs.mkdirSync(rulesDir, { recursive: true });
      fs.writeFileSync(
        path.join(rulesDir, 'broken.mdc'),
        '---\ndescription: "x"\nglobs: []\nalwaysApply: false\n---\n\n'
      );
      const script = `
        const seen = [];
        const orig = Array.prototype.push;
        Array.prototype.push = function (...items) {
          const out = orig.apply(this, items);
          for (const item of items) {
            if (typeof item === 'string' && item.includes('rules/broken.mdc')) orig.call(seen, item);
          }
          return out;
        };
        const { validateRules } = require(${JSON.stringify(VALIDATE_JS)});
        validateRules(${JSON.stringify(tmp)});
        Array.prototype.push = orig;
        if (seen.length === 0) process.exit(0);
        for (const msg of seen) console.error('  FAIL: ' + msg);
        process.exit(1);
      `;
      const r = spawnSync(process.execPath, ['-e', script], { encoding: 'utf8' });
      const expected = '  FAIL: rule globs field empty or invalid: rules/broken.mdc (globs: empty flow array)';
      assert.notStrictEqual(r.status, 0, `stdout=${r.stdout}\nstderr=${r.stderr}`);
      assert.ok(String(r.stderr).includes(expected), `stdout=${r.stdout}\nstderr=${r.stderr}`);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  t('globs: [] fails with rule path in message', () => {
    const fails = writeRule('empty-globs', '---\ndescription: "x"\nglobs: []\nalwaysApply: false\n---\n\n');
    assert.deepStrictEqual(fails, [
      'rule globs field empty or invalid: rules/bad.mdc (globs: empty flow array)',
    ]);
  });

  t('globs: ["a", 1] fails with rule path in message', () => {
    const fails = writeRule('bad-type', '---\ndescription: "x"\nglobs: ["a", 1]\nalwaysApply: false\n---\n\n');
    assert.deepStrictEqual(fails, [
      'rule globs field empty or invalid: rules/bad.mdc (globs: flow array elements must be strings)',
    ]);
  });

  t('globs:foo and globs:"a" fail with the rule path', () => {
    const samples = [['tight', 'globs:foo'], ['quoted', 'globs:"a"']];
    for (const [id, line] of samples) {
      const fails = writeRule(id, `---\ndescription: "x"\n${line}\nalwaysApply: false\n---\n\n`);
      assert.deepStrictEqual(fails, ['rule globs field empty or invalid: rules/bad.mdc'], id);
    }
  });

  t('space or tab before colon on globs: [] fails when alwaysApply is true', () => {
    const samples = [['space-empty', 'globs : []'], ['tab-empty', 'globs\t: []']];
    for (const [id, line] of samples) {
      const fails = writeRule(id, `---\ndescription: "x"\n${line}\nalwaysApply: true\n---\n\n`);
      assert.deepStrictEqual(fails, [
        'rule globs field empty or invalid: rules/bad.mdc (globs: empty flow array)',
      ], id);
    }
  });

  t('space or tab before colon on a scalar globs value is not an invalid field', () => {
    const samples = [
      ['space-false', 'globs : "a"', 'false'],
      ['tab-false', 'globs\t: "a"', 'false'],
      ['space-true', 'globs : "a"', 'true'],
      ['tab-true', 'globs\t: "a"', 'true'],
    ];
    for (const [id, line, always] of samples) {
      const fails = writeRule(id, `---\ndescription: "x"\n${line}\nalwaysApply: ${always}\n---\n\n`);
      assert.ok(!fails.some(f => /empty or invalid|no globs/.test(f)), `${id}: ${fails.join(' | ')}`);
    }
  });

  t('globsX and indented globs are not a top-level globs field', () => {
    const samples = [['not-key', 'globsX: a'], ['indent', '  globs: a']];
    for (const [id, line] of samples) {
      const fails = writeRule(id, `---\ndescription: "x"\n${line}\nalwaysApply: false\n---\n\n`);
      assert.deepStrictEqual(fails, [
        'rule with alwaysApply: false but no globs: rules/bad.mdc',
      ], id);
    }
    const noGlobs = writeRule('no-globs', '---\ndescription: "x"\nalwaysApply: false\n---\n');
    assert.deepStrictEqual(noGlobs, [
      'rule with alwaysApply: false but no globs: rules/bad.mdc',
    ]);
    const pinned = [
      ['no-fm', '# no frontmatter\n', ['rule without frontmatter: rules/bad.mdc']],
      ['no-desc', '---\nglobs: "a"\nalwaysApply: false\n---\n', ['rule without description: rules/bad.mdc']],
      ['no-aa', '---\ndescription: "x"\nglobs: "a"\n---\n', ['rule without alwaysApply: rules/bad.mdc']],
      ['paths-key', '---\ndescription: "x"\nglobs: "a"\nalwaysApply: false\npaths:\n  - b\n---\n', ['rule still has Claude-style paths: rules/bad.mdc']],
      ['paths-in-description', '---\ndescription: "paths: kept"\nglobs: "a"\nalwaysApply: false\n---\n', []],
      ['claude-ref', '---\ndescription: "x"\nglobs: "a"\nalwaysApply: false\n---\n\nsee `.claude/`\n', ['rule references .claude/: rules/bad.mdc']],
    ];
    for (const [id, body, exact] of pinned) {
      assert.deepStrictEqual(writeRule(id, body), exact, id);
    }
  });

  console.log(`\n=== ${passed} passed, ${failed} failed ===\n`);
  fs.rmSync(base, { recursive: true, force: true });
  process.exit(failed > 0 ? 1 : 0);
}

runTests();