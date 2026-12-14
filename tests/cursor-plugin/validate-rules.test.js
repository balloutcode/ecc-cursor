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

  t('globs: [] fails with rule path in message', () => {
    const root = path.join(base, 'empty-globs');
    const rules = path.join(root, 'rules');
    fs.mkdirSync(rules, { recursive: true });
    fs.writeFileSync(
      path.join(rules, 'bad.mdc'),
      '---\ndescription: "x"\nglobs: []\nalwaysApply: false\n---\n\n'
    );
    const fails = [];
    validateRules(root, msg => fails.push(msg));
    assert.ok(fails.some(f => f.includes('rules/bad.mdc')), fails.join(' | '));
    assert.ok(fails.some(f => /globs:/.test(f) && /empty flow array/.test(f)), fails.join(' | '));
  });

  t('globs: ["a", 1] fails with rule path in message', () => {
    const root = path.join(base, 'bad-type');
    const rules = path.join(root, 'rules');
    fs.mkdirSync(rules, { recursive: true });
    fs.writeFileSync(
      path.join(rules, 'bad.mdc'),
      '---\ndescription: "x"\nglobs: ["a", 1]\nalwaysApply: false\n---\n\n'
    );
    const fails = [];
    validateRules(root, msg => fails.push(msg));
    assert.ok(fails.some(f => f.includes('rules/bad.mdc')), fails.join(' | '));
    assert.ok(fails.some(f => /must be strings/.test(f)), fails.join(' | '));
  });

  console.log(`\n=== ${passed} passed, ${failed} failed ===\n`);
  fs.rmSync(base, { recursive: true, force: true });
  process.exit(failed > 0 ? 1 : 0);
}

runTests();