/**
 * validateRules() negative cases (isolated temp plugin rules tree).
 *
 * Run with: node tests/cursor-plugin/validate-rules.test.js
 */

'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');

const { validateRules } = require('../../scripts/cursor-plugin/validate');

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

  t('globs: [] fails with rule path in message', () => {
    const fails = writeRule('empty-globs', '---\ndescription: "x"\nglobs: []\nalwaysApply: false\n---\n\n');
    assert.ok(fails.some(f => f.includes('rules/bad.mdc')), fails.join(' | '));
    assert.ok(fails.some(f => /globs:/.test(f) && /empty flow array/.test(f)), fails.join(' | '));
  });

  t('globs: ["a", 1] fails with rule path in message', () => {
    const fails = writeRule('bad-type', '---\ndescription: "x"\nglobs: ["a", 1]\nalwaysApply: false\n---\n\n');
    assert.ok(fails.some(f => f.includes('rules/bad.mdc')), fails.join(' | '));
    assert.ok(fails.some(f => /must be strings/.test(f)), fails.join(' | '));
  });

  t('globs:foo and globs:"a" fail with the rule path', () => {
    const samples = [['tight', 'globs:foo'], ['quoted', 'globs:"a"']];
    for (const [id, line] of samples) {
      const fails = writeRule(id, `---\ndescription: "x"\n${line}\nalwaysApply: false\n---\n\n`);
      assert.ok(fails.some(f => f.includes('rules/bad.mdc')), fails.join(' | ') || '(no fails)');
      assert.ok(fails.some(f => /globs field empty or invalid/.test(f)), fails.join(' | '));
    }
  });

  t('space or tab before colon on globs: [] fails when alwaysApply is true', () => {
    const samples = [['space-empty', 'globs : []'], ['tab-empty', 'globs\t: []']];
    for (const [id, line] of samples) {
      const fails = writeRule(id, `---\ndescription: "x"\n${line}\nalwaysApply: true\n---\n\n`);
      assert.ok(fails.some(f => f.includes('rules/bad.mdc')), fails.join(' | ') || '(no fails)');
      assert.ok(fails.some(f => /empty flow array/.test(f)), fails.join(' | '));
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
      assert.ok(fails.some(f => f.includes('rules/bad.mdc') && /no globs/.test(f)), fails.join(' | ') || '(no fails)');
      assert.ok(!fails.some(f => /empty or invalid/.test(f)), fails.join(' | '));
    }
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