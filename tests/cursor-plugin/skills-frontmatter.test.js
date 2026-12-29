/**
 * Phase-check skills-frontmatter and skills phase profile smoke tests.
 *
 * Run with: node tests/cursor-plugin/skills-frontmatter.test.js
 */

'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');

const { loadPhaseProfile } = require('../../scripts/lib/cursor-plugin/verify');
const phaseCheck = require('../../scripts/lib/cursor-plugin/phase-checks/skills-frontmatter');

const REPO_ROOT = path.resolve(__dirname, '..', '..');
const BUNDLE_REL = ['build', 'cursor-plugin', 'ecc-cursor'];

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

function writeSkill(root, dirName, body) {
  const dir = path.join(root, 'skills', dirName);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'SKILL.md'), body);
}

function withBundle(skills, fn) {
  const dir = fs.mkdtempSync(path.join('/tmp', 'ecc-skills-fm-'));
  const bundle = path.join(dir, ...BUNDLE_REL);
  fs.mkdirSync(path.join(bundle, 'skills'), { recursive: true });
  for (const [name, body] of Object.entries(skills)) writeSkill(bundle, name, body);
  try {
    return fn(dir, bundle);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function validSkill(name, extra) {
  const more = extra ? `${extra}\n` : '';
  return `---\nname: ${name}\ndescription: "does work"\n${more}---\n\n# ${name}\n`;
}

function runTests() {
  console.log('\n=== skills-frontmatter phase-check ===\n');
  let passed = 0;
  let failed = 0;
  const t = (name, fn) => (test(name, fn) ? passed++ : failed++);

  t('skills phase profile: no extends, bundle allow skills/**, checks include skills-frontmatter', () => {
    const profile = loadPhaseProfile('skills');
    assert.strictEqual(profile.id, 'skills');
    assert.strictEqual(profile.extends, null);
    assert.strictEqual(profile.bundleDiff.mode, 'allow');
    assert.deepStrictEqual(profile.bundleDiff.paths, ['skills/**']);
    const ids = (profile.checks || []).map(c => c.id);
    assert.ok(ids.includes('review-ledger'));
    assert.ok(ids.includes('rules-frontmatter'));
    assert.ok(ids.includes('skills-frontmatter'));
  });

  t('run rejects a missing, null, empty, or non-string repoRoot', () => {
    const message = 'skills-frontmatter: ctx.repoRoot must be a non-empty string';
    for (const ctx of [{}, { repoRoot: null }, { repoRoot: '' }, { repoRoot: 1 }]) {
      assert.throws(
        () => phaseCheck.run(ctx),
        { name: 'TypeError', message },
        JSON.stringify(ctx)
      );
    }
  });

  t('phase-check passes on live build skills', () => {
    const outcome = phaseCheck.run({ repoRoot: REPO_ROOT });
    assert.strictEqual(outcome.ok, true, outcome.details);
    assert.match(outcome.details, /skills=308/);
    assert.match(outcome.details, /argumentHint=3/);
    assert.match(outcome.details, /collisions=0/);
    assert.match(outcome.details, /symlinks=0/);
  });

  t('synthetic: valid skill with quoted argument-hint passes', () => {
    withBundle({
      demo: validSkill('demo', 'argument-hint: "[task]"'),
    }, dir => {
      const outcome = phaseCheck.run({ repoRoot: dir });
      assert.strictEqual(outcome.ok, true, outcome.details);
      assert.strictEqual(outcome.details, 'skills=1 argumentHint=1 collisions=0 symlinks=0');
    });
  });

  t('synthetic: disallowed key fails', () => {
    withBundle({
      demo: validSkill('demo', 'license: MIT'),
    }, dir => {
      const outcome = phaseCheck.run({ repoRoot: dir });
      assert.strictEqual(outcome.ok, false);
      assert.strictEqual(outcome.details, "skills/demo/SKILL.md: unsupported frontmatter key 'license'");
    });
  });

  t('synthetic: name/dir mismatch fails', () => {
    withBundle({
      demo: validSkill('other'),
    }, dir => {
      const outcome = phaseCheck.run({ repoRoot: dir });
      assert.strictEqual(outcome.ok, false);
      assert.strictEqual(outcome.details, "skills/demo/SKILL.md: name 'other' != folder 'demo'");
    });
  });

  t('synthetic: built-in slash-command collision fails', () => {
    withBundle({
      review: validSkill('review'),
    }, dir => {
      const outcome = phaseCheck.run({ repoRoot: dir });
      assert.strictEqual(outcome.ok, false);
      assert.strictEqual(outcome.details, "skills/review/SKILL.md: collides with built-in slash command 'review'");
    });
  });

  t('synthetic: symlink in the bundle fails with relative path', () => {
    withBundle({
      demo: validSkill('demo'),
    }, (dir, bundle) => {
      fs.symlinkSync('SKILL.md', path.join(bundle, 'skills', 'demo', 'alias.md'));
      const outcome = phaseCheck.run({ repoRoot: dir });
      assert.strictEqual(outcome.ok, false);
      assert.strictEqual(outcome.details, 'symlink in plugin bundle: skills/demo/alias.md');
    });
  });

  t('synthetic: invalid argument-hint (YAML list) fails', () => {
    withBundle({
      demo: validSkill('demo', 'argument-hint: [task description]'),
    }, dir => {
      const outcome = phaseCheck.run({ repoRoot: dir });
      assert.strictEqual(outcome.ok, false);
      assert.strictEqual(outcome.details, 'skills/demo/SKILL.md: argument-hint must be a string');
    });
  });

  t('synthetic: unquoted YAML # footgun fails', () => {
    withBundle({
      demo: validSkill('demo', 'argument-hint: use #tag'),
    }, dir => {
      const outcome = phaseCheck.run({ repoRoot: dir });
      assert.strictEqual(outcome.ok, false);
      assert.ok(/unquoted YAML #/.test(outcome.details), outcome.details);
    });
  });

  t('synthetic: empty skills tree fails', () => {
    withBundle({}, dir => {
      const outcome = phaseCheck.run({ repoRoot: dir });
      assert.strictEqual(outcome.ok, false);
      assert.strictEqual(outcome.details, 'no built skills under build/cursor-plugin/ecc-cursor/skills');
    });
  });

  console.log(`\n=== ${passed} passed, ${failed} failed ===\n`);
  process.exit(failed > 0 ? 1 : 0);
}

runTests();
