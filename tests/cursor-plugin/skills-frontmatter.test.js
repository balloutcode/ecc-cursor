/**
 * Phase-check skills-frontmatter and skills phase profile smoke tests.
 *
 * Run with: node tests/cursor-plugin/skills-frontmatter.test.js
 */

'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');

const { spawnSync } = require('child_process');
const { loadPhaseProfile } = require('../../scripts/lib/cursor-plugin/verify');
const phaseCheck = require('../../scripts/lib/cursor-plugin/phase-checks/skills-frontmatter');
const S = require('../../scripts/lib/cursor-plugin/skills');
const {
  findBundleSymlinks,
  validateSkills,
  validateSkillFrontmatterDoc,
  pluginRootFromArgv,
} = require('../../scripts/cursor-plugin/validate');

const REPO_ROOT = path.resolve(__dirname, '..', '..');
const BUNDLE_REL = ['build', 'cursor-plugin', 'everything-grok-build'];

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

function expectFail(skills, details) {
  withBundle(skills, dir => {
    const outcome = phaseCheck.run({ repoRoot: dir });
    assert.strictEqual(outcome.ok, false, outcome.details);
    assert.strictEqual(outcome.details, details);
  });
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

  t('synthetic: user-invocable false and valid optional fields pass', () => {
    withBundle({
      demo: validSkill('demo', 'user-invocable: false\ndisable-model-invocation: true\npaths:\n  - "**/*.js"\nmetadata:\n  author: ecc'),
    }, dir => {
      const outcome = phaseCheck.run({ repoRoot: dir });
      assert.strictEqual(outcome.ok, true, outcome.details);
      assert.strictEqual(outcome.details, 'skills=1 argumentHint=0 collisions=0 symlinks=0');
    });
  });

  t('synthetic: quoted trailing comment is accepted', () => {
    withBundle({
      demo: '---\nname: demo\ndescription: "does work" # note\n---\n\n# demo\n',
    }, dir => {
      const outcome = phaseCheck.run({ repoRoot: dir });
      assert.strictEqual(outcome.ok, true, outcome.details);
    });
  });

  t('synthetic: single-quoted trailing comment is accepted', () => {
    withBundle({
      demo: "---\nname: demo\ndescription: 'does work' # note\n---\n\n# demo\n",
    }, dir => {
      const outcome = phaseCheck.run({ repoRoot: dir });
      assert.strictEqual(outcome.ok, true, outcome.details);
    });
  });

  t('synthetic: argument-hint YAML comments parse as the scalar value', () => {
    withBundle({
      demo: validSkill('demo', 'argument-hint: foo # comment'),
    }, dir => {
      const outcome = phaseCheck.run({ repoRoot: dir });
      assert.strictEqual(outcome.ok, false);
      assert.strictEqual(outcome.details, "skills/demo/SKILL.md: unquoted YAML # in 'argument-hint'");
    });
    withBundle({
      demo: validSkill('demo', 'argument-hint: "foo" # comment'),
    }, dir => {
      const outcome = phaseCheck.run({ repoRoot: dir });
      assert.strictEqual(outcome.ok, true, outcome.details);
      assert.strictEqual(outcome.details, 'skills=1 argumentHint=1 collisions=0 symlinks=0');
    });
  });

  t('synthetic: disallowed key fails', () => {
    expectFail({
      demo: validSkill('demo', 'license: MIT'),
    }, "skills/demo/SKILL.md: unsupported frontmatter key 'license'");
  });

  t('synthetic: name/dir mismatch fails', () => {
    expectFail({
      demo: validSkill('other'),
    }, "skills/demo/SKILL.md: name 'other' != folder 'demo'");
  });

  t('synthetic: built-in slash-command collisions fail', () => {
    expectFail({
      review: validSkill('review'),
    }, "skills/review/SKILL.md: collides with built-in slash command 'review'");
    expectFail({
      canvas: validSkill('canvas'),
    }, "skills/canvas/SKILL.md: collides with built-in slash command 'canvas'");
    expectFail({
      shell: validSkill('shell'),
    }, "skills/shell/SKILL.md: collides with built-in slash command 'shell'");
    expectFail({
      'create-skill': validSkill('create-skill'),
    }, "skills/create-skill/SKILL.md: collides with built-in slash command 'create-skill'");
    expectFail({
      learn: validSkill('learn'),
    }, "skills/learn/SKILL.md: collides with built-in slash command 'learn'");
    expectFail({
      history: validSkill('history'),
    }, "skills/history/SKILL.md: collides with built-in slash command 'history'");
    expectFail({
      'hooks-trust': validSkill('hooks-trust'),
    }, "skills/hooks-trust/SKILL.md: collides with built-in slash command 'hooks-trust'");
  });

  t('synthetic: uppercase skill folder or name fails', () => {
    expectFail({
      Review: validSkill('Review'),
    }, 'skills/Review/SKILL.md: name must be lowercase');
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

  t('synthetic: broken plugin-root symlink is reported as .', () => {
    const dir = fs.mkdtempSync(path.join('/tmp', 'ecc-skills-fm-rootlink-'));
    try {
      const bundle = path.join(dir, ...BUNDLE_REL);
      fs.mkdirSync(path.dirname(bundle), { recursive: true });
      fs.symlinkSync(path.join(dir, 'missing-target'), bundle);
      assert.deepStrictEqual(findBundleSymlinks(bundle), ['.']);
      const outcome = phaseCheck.run({ repoRoot: dir });
      assert.strictEqual(outcome.ok, false);
      assert.strictEqual(outcome.details, 'symlink in plugin bundle: .');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  t('synthetic: broken nested, directory, deep, and loop symlinks fail without throwing', () => {
    withBundle({
      demo: validSkill('demo'),
    }, (dir, bundle) => {
      fs.symlinkSync('missing.md', path.join(bundle, 'skills', 'demo', 'broken.md'));
      const broken = phaseCheck.run({ repoRoot: dir });
      assert.strictEqual(broken.ok, false);
      assert.strictEqual(broken.details, 'symlink in plugin bundle: skills/demo/broken.md');
    });
    withBundle({
      demo: validSkill('demo'),
    }, (dir, bundle) => {
      fs.mkdirSync(path.join(bundle, 'real-dir'));
      fs.symlinkSync(path.join(bundle, 'real-dir'), path.join(bundle, 'dir-link'));
      const outcome = phaseCheck.run({ repoRoot: dir });
      assert.strictEqual(outcome.ok, false);
      assert.strictEqual(outcome.details, 'symlink in plugin bundle: dir-link');
    });
    withBundle({
      demo: validSkill('demo'),
    }, (dir, bundle) => {
      const nested = path.join(bundle, 'skills', 'demo', 'a', 'b');
      fs.mkdirSync(nested, { recursive: true });
      fs.symlinkSync('SKILL.md', path.join(nested, 'deep.md'));
      const outcome = phaseCheck.run({ repoRoot: dir });
      assert.strictEqual(outcome.ok, false);
      assert.strictEqual(outcome.details, 'symlink in plugin bundle: skills/demo/a/b/deep.md');
    });
    withBundle({
      demo: validSkill('demo'),
    }, (dir, bundle) => {
      fs.symlinkSync('loop-b', path.join(bundle, 'loop-a'));
      fs.symlinkSync('loop-a', path.join(bundle, 'loop-b'));
      const outcome = phaseCheck.run({ repoRoot: dir });
      assert.strictEqual(outcome.ok, false);
      assert.ok(String(outcome.details).startsWith('symlink in plugin bundle: loop-'), outcome.details);
    });
  });

  t('synthetic: invalid argument-hint shapes fail', () => {
    expectFail({
      demo: validSkill('demo', 'argument-hint: [task description]'),
    }, 'skills/demo/SKILL.md: argument-hint must be a string');
    expectFail({
      demo: validSkill('demo', 'argument-hint: [a, b]'),
    }, 'skills/demo/SKILL.md: argument-hint must be a string');
    expectFail({
      demo: validSkill('demo', 'argument-hint: {a: b}'),
    }, 'skills/demo/SKILL.md: argument-hint must be a string');
    expectFail({
      demo: validSkill('demo', 'argument-hint: ""'),
    }, 'skills/demo/SKILL.md: argument-hint must be a non-empty string');
    expectFail({
      demo: validSkill('demo', 'argument-hint: "   "'),
    }, 'skills/demo/SKILL.md: argument-hint must be a non-empty string');
  });

  t('synthetic: invalid optional field types fail', () => {
    expectFail({
      demo: validSkill('demo', 'disable-model-invocation: yes'),
    }, 'skills/demo/SKILL.md: disable-model-invocation must be a boolean');
    expectFail({
      demo: validSkill('demo', 'user-invocable: "false"'),
    }, 'skills/demo/SKILL.md: user-invocable must be a boolean');
    expectFail({
      demo: validSkill('demo', 'paths: []'),
    }, 'skills/demo/SKILL.md: paths must be a non-empty string or a non-empty array of non-empty strings');
    expectFail({
      demo: validSkill('demo', 'metadata: "nope"'),
    }, 'skills/demo/SKILL.md: metadata must be a plain object');
  });

  t('synthetic: unquoted YAML # footgun fails', () => {
    withBundle({
      demo: validSkill('demo', 'argument-hint: use #tag'),
    }, dir => {
      const outcome = phaseCheck.run({ repoRoot: dir });
      assert.strictEqual(outcome.ok, false);
      assert.strictEqual(outcome.details, "skills/demo/SKILL.md: unquoted YAML # in 'argument-hint'");
    });
    expectFail({
      demo: '---\nname: demo\ndescription: fix #123 bug\n---\n\n# demo\n',
    }, "skills/demo/SKILL.md: unquoted YAML # in 'description'");
  });

  t('synthetic: quoted # inside flow collections is accepted; unquoted flow # is rejected', () => {
    withBundle({
      demo: validSkill('demo', 'paths: ["foo #bar"]'),
    }, dir => {
      const outcome = phaseCheck.run({ repoRoot: dir });
      assert.strictEqual(outcome.ok, true, outcome.details);
    });
    withBundle({
      demo: validSkill('demo', "paths: ['foo #bar']"),
    }, dir => {
      const outcome = phaseCheck.run({ repoRoot: dir });
      assert.strictEqual(outcome.ok, true, outcome.details);
    });
    withBundle({
      demo: validSkill('demo', 'metadata: {note: "foo #bar"}'),
    }, dir => {
      const outcome = phaseCheck.run({ repoRoot: dir });
      assert.strictEqual(outcome.ok, true, outcome.details);
    });
    withBundle({
      demo: validSkill('demo', 'paths: [foo #bar]'),
    }, dir => {
      const outcome = phaseCheck.run({ repoRoot: dir });
      assert.strictEqual(outcome.ok, false, outcome.details);
      assert.strictEqual(outcome.details, 'skills/demo/SKILL.md: invalid YAML frontmatter');
    });
    assert.strictEqual(phaseCheck.unquotedHashFootgun('paths: [foo #bar]'), null);
  });

  t('synthetic: nested block scalars, indicator comments, and indented YAML comments pass hash gates', () => {
    const nested = [
      'metadata:\n  note: |-\n    foo #bar',
      'metadata:\n  note: >-\n    foo #bar',
      'metadata:\n  note: |\n    foo #bar',
      'metadata:\n  note: |2\n    foo #bar',
    ];
    for (const fm of nested) {
      assert.strictEqual(phaseCheck.unquotedHashFootgun(fm), null, fm);
      withBundle({
        demo: `---\nname: demo\ndescription: "does work"\n${fm}\n---\n\n# demo\n`,
      }, dir => {
        const outcome = phaseCheck.run({ repoRoot: dir });
        assert.strictEqual(outcome.ok, true, `${fm}: ${outcome.details}`);
      });
    }
    const exited = 'metadata:\n  note: |-\n    foo #bar\n  other: bad #oops';
    assert.strictEqual(phaseCheck.unquotedHashFootgun(exited), 'metadata');
    expectFail({
      demo: `---\nname: demo\ndescription: "does work"\n${exited}\n---\n\n# demo\n`,
    }, "skills/demo/SKILL.md: unquoted YAML # in 'metadata'");

    const indicatorComments = [
      'description: >- # header comment\n  foo #bar stays',
      'description: | # comment\n  foo #bar stays',
      'description: |- # comment\n  foo #bar stays',
      'description: |2- # comment\n  foo #bar stays',
    ];
    for (const fm of indicatorComments) {
      assert.strictEqual(phaseCheck.unquotedHashFootgun(fm), null, fm);
      withBundle({
        demo: `---\nname: demo\n${fm}\n---\n\n# demo\n`,
      }, dir => {
        const outcome = phaseCheck.run({ repoRoot: dir });
        assert.strictEqual(outcome.ok, true, `${fm}: ${outcome.details}`);
      });
    }

    assert.strictEqual(phaseCheck.unquotedHashFootgun('description: >-#x\n  still #hash'), null);
    assert.strictEqual(phaseCheck.unquotedHashFootgun('description: >- #\n  foo #bar stays'), null);
    assert.strictEqual(phaseCheck.unquotedHashFootgun('metadata:\n\tnote: |-\n\t\tfoo #bar'), null);
    assert.strictEqual(phaseCheck.unquotedHashFootgun('metadata:\n note: |-\n  foo #bar\n other: ok'), null);
    assert.strictEqual(phaseCheck.unquotedHashFootgun('metadata:\n  note: |-\n  \n    still #literal\n  other: ok'), null);
    assert.strictEqual(phaseCheck.unquotedHashFootgun('metadata:\n  note: |- # comment\n    foo #bar'), null);
    withBundle({
      demo: '---\nname: demo\ndescription: "does work"\nmetadata:\n  note: |- # comment\n    foo #bar\n---\n\n# demo\n',
    }, dir => {
      const outcome = phaseCheck.run({ repoRoot: dir });
      assert.strictEqual(outcome.ok, true, outcome.details);
    });

    const indentedComments = [
      'paths:\n  # keep hashes\n  - foo',
      'metadata:\n  # keep hashes\n  note: ok',
    ];
    for (const fm of indentedComments) {
      assert.strictEqual(phaseCheck.unquotedHashFootgun(fm), null, fm);
      withBundle({
        demo: `---\nname: demo\ndescription: "does work"\n${fm}\n---\n\n# demo\n`,
      }, dir => {
        const outcome = phaseCheck.run({ repoRoot: dir });
        assert.strictEqual(outcome.ok, true, `${fm}: ${outcome.details}`);
      });
    }
  });

  t('validate.js has no dependency on phase-checks/skills-frontmatter.js', () => {
    const src = fs.readFileSync(path.join(REPO_ROOT, 'scripts', 'cursor-plugin', 'validate.js'), 'utf8');
    assert.ok(!src.includes('phase-checks'), src);
    assert.ok(!src.includes('skills-frontmatter'), src);
    const skillsSrc = fs.readFileSync(path.join(REPO_ROOT, 'scripts', 'lib', 'cursor-plugin', 'skills.js'), 'utf8');
    assert.ok(skillsSrc.includes('function unquotedHashFootgun'), 'unquotedHashFootgun must live in skills.js');
    assert.strictEqual(typeof require('../../scripts/lib/cursor-plugin/skills').unquotedHashFootgun, 'function');
  });

  t('synthetic: indented block-list and block-map unquoted # is rejected; quoted and block scalars pass', () => {
    expectFail({
      demo: validSkill('demo', 'paths:\n  - foo #bar'),
    }, "skills/demo/SKILL.md: unquoted YAML # in 'paths'");
    expectFail({
      demo: validSkill('demo', 'metadata:\n  note: foo #bar'),
    }, "skills/demo/SKILL.md: unquoted YAML # in 'metadata'");
    withBundle({
      demo: validSkill('demo', 'paths:\n  - "foo #bar"'),
    }, dir => {
      const outcome = phaseCheck.run({ repoRoot: dir });
      assert.strictEqual(outcome.ok, true, outcome.details);
    });
    withBundle({
      demo: '---\nname: demo\ndescription: >-\n  foo #bar stays literal\n---\n\n# demo\n',
    }, dir => {
      const outcome = phaseCheck.run({ repoRoot: dir });
      assert.strictEqual(outcome.ok, true, outcome.details);
    });
    assert.strictEqual(phaseCheck.unquotedHashFootgun('paths:\n  - foo #bar'), 'paths');
    assert.strictEqual(phaseCheck.unquotedHashFootgun('metadata:\n  note: foo #bar'), 'metadata');
    assert.strictEqual(phaseCheck.unquotedHashFootgun('paths:\n  - "foo #bar"'), null);
    assert.strictEqual(phaseCheck.unquotedHashFootgun('description: >-\n  foo #bar stays literal'), null);
    assert.strictEqual(phaseCheck.unquotedHashFootgun('description: |\n  foo #bar stays'), null);
    assert.strictEqual(phaseCheck.unquotedHashFootgun('description: >\n  foo #bar stays'), null);
    assert.strictEqual(phaseCheck.unquotedHashFootgun('description: |-\n  foo #bar stays'), null);
    assert.strictEqual(phaseCheck.unquotedHashFootgun('description: |+\n  foo #bar stays'), null);
    assert.strictEqual(phaseCheck.unquotedHashFootgun('description: >+\n  foo #bar stays'), null);
    assert.strictEqual(phaseCheck.unquotedHashFootgun('description: |2\n  foo #bar stays'), null);
    assert.strictEqual(phaseCheck.unquotedHashFootgun('description: >2\n  foo #bar stays'), null);
    assert.strictEqual(phaseCheck.unquotedHashFootgun('description: |2-\n  foo #bar stays'), null);
    assert.strictEqual(phaseCheck.unquotedHashFootgun('description: >-\n  foo #bar stays\nname: demo'), null);
    assert.strictEqual(phaseCheck.unquotedHashFootgun('description: >-\n  foo #bar stays\nargument-hint: use #tag'), 'argument-hint');
    assert.strictEqual(phaseCheck.unquotedHashFootgun('description: |-2\n  foo #bar stays'), null);
    assert.strictEqual(phaseCheck.unquotedHashFootgun('description: |2-\n  foo #bar stays'), null);
    assert.strictEqual(phaseCheck.unquotedHashFootgun('description: >- \n  foo #bar stays'), null);
    assert.strictEqual(phaseCheck.unquotedHashFootgun('description: |-\n  foo #bar stays'), null);
    assert.strictEqual(phaseCheck.unquotedHashFootgun('description: |+\n  foo #bar stays'), null);
    assert.strictEqual(phaseCheck.unquotedHashFootgun('paths:\n\n  - foo #bar'), 'paths');
    assert.strictEqual(phaseCheck.unquotedHashFootgun('paths:\n\t- foo #bar'), null);
    assert.strictEqual(phaseCheck.unquotedHashFootgun('paths:\n  - ok\n  - foo #bar'), 'paths');
    assert.strictEqual(phaseCheck.unquotedHashFootgun('paths:\n  - "foo" # comment'), null);
    assert.strictEqual(phaseCheck.unquotedHashFootgun('metadata:\n  note: "foo" # comment'), null);
    assert.strictEqual(phaseCheck.unquotedHashFootgun('description: >-\n  foo #bar\n???\npaths:\n  - foo #bar'), null);
    assert.strictEqual(phaseCheck.unquotedHashFootgun('  description: fix #123'), 'description');
    assert.strictEqual(phaseCheck.unquotedHashFootgun('paths:\n  -#bar'), null);
    assert.strictEqual(phaseCheck.unquotedHashFootgun('metadata:\n  : foo #bar'), 'metadata');
    assert.strictEqual(phaseCheck.unquotedHashFootgun('description: >-foo\n  still #hash'), null);
    assert.strictEqual(phaseCheck.unquotedHashFootgun('description: x|\n  foo #bar'), 'description');
    assert.strictEqual(phaseCheck.unquotedHashFootgun('description: |2+\n  foo #bar stays'), null);
    assert.strictEqual(phaseCheck.unquotedHashFootgun('description: >2-\n  foo #bar stays'), null);
    assert.strictEqual(phaseCheck.unquotedHashFootgun('metadata:\n  note:"foo #bar"'), 'metadata');
    assert.strictEqual(phaseCheck.unquotedHashFootgun('!description: fix #123'), null);
  });

  t('synthetic: missing plugin, empty tree, missing SKILL.md, missing frontmatter, invalid YAML', () => {
    const missing = fs.mkdtempSync(path.join('/tmp', 'ecc-skills-fm-missing-'));
    try {
      const outcome = phaseCheck.run({ repoRoot: missing });
      assert.strictEqual(outcome.ok, false);
      assert.strictEqual(outcome.details, 'no built plugin under build/cursor-plugin/everything-grok-build');
    } finally {
      fs.rmSync(missing, { recursive: true, force: true });
    }
    withBundle({}, dir => {
      const outcome = phaseCheck.run({ repoRoot: dir });
      assert.strictEqual(outcome.ok, false);
      assert.strictEqual(outcome.details, 'no built skills under build/cursor-plugin/everything-grok-build/skills');
    });
    withBundle({
      demo: validSkill('demo'),
    }, (dir, bundle) => {
      fs.unlinkSync(path.join(bundle, 'skills', 'demo', 'SKILL.md'));
      const outcome = phaseCheck.run({ repoRoot: dir });
      assert.strictEqual(outcome.ok, false);
      assert.strictEqual(outcome.details, 'skills/demo/SKILL.md: missing SKILL.md');
    });
    expectFail({
      demo: '# no frontmatter\n',
    }, 'skills/demo/SKILL.md: missing frontmatter');
    expectFail({
      demo: '---\nname: demo\ndescription: "unterminated\n---\n\n# demo\n',
    }, 'skills/demo/SKILL.md: invalid YAML frontmatter');
    expectFail({
      demo: '---\n- just a list\n---\n\n# demo\n',
    }, 'skills/demo/SKILL.md: frontmatter must be a mapping');
    expectFail({
      demo: '---\n42\n---\n\n# demo\n',
    }, 'skills/demo/SKILL.md: frontmatter must be a mapping');
    expectFail({
      demo: '---\n~\n---\n\n# demo\n',
    }, 'skills/demo/SKILL.md: frontmatter must be a mapping');
    expectFail({
      demo: '---\nnull\n---\n\n# demo\n',
    }, 'skills/demo/SKILL.md: frontmatter must be a mapping');
    expectFail({
      demo: '---\n---\n\n# demo\n',
    }, 'skills/demo/SKILL.md: missing frontmatter');
    expectFail({
      demo: '---\nname: ""\ndescription: "does work"\n---\n\n# demo\n',
    }, 'skills/demo/SKILL.md: name must be a non-empty string');
    expectFail({
      demo: '---\nname: demo\ndescription: "   "\n---\n\n# demo\n',
    }, 'skills/demo/SKILL.md: description must be a non-empty string');
  });

  t('synthetic: UTF-8 BOM before a key does not hide an unquoted YAML #', () => {
    assert.strictEqual(phaseCheck.unquotedHashFootgun('\uFEFFdescription: foo #bar'), 'description');
    assert.strictEqual(phaseCheck.unquotedHashFootgun('name: demo\n\uFEFFdescription: foo #bar'), '\uFEFFdescription');
    expectFail({
      demo: '---\n\uFEFFdescription: foo #bar\nname: demo\n---\n\n# demo\n',
    }, "skills/demo/SKILL.md: unquoted YAML # in 'description'");
  });

  t('synthetic: multiline quoted scalars keep # inside quotes and allow a trailing comment', () => {
    const pass = [
      'description: "foo\n  bar #baz"',
      'description: "foo\n  bar" #c',
      "description: 'foo\n  bar '' #baz'",
    ];
    for (const fm of pass) {
      assert.strictEqual(phaseCheck.unquotedHashFootgun(fm), null, fm);
    }
    withBundle({
      demo: '---\nname: demo\ndescription: "foo\n  bar #baz"\n---\n\n# demo\n',
    }, dir => {
      const outcome = phaseCheck.run({ repoRoot: dir });
      assert.strictEqual(outcome.ok, true, outcome.details);
    });
    withBundle({
      demo: '---\nname: demo\ndescription: "foo\n  bar" #c\n---\n\n# demo\n',
    }, dir => {
      const outcome = phaseCheck.run({ repoRoot: dir });
      assert.strictEqual(outcome.ok, true, outcome.details);
    });
    withBundle({
      demo: "---\nname: demo\ndescription: 'foo\n  bar '' #baz'\n---\n\n# demo\n",
    }, dir => {
      const outcome = phaseCheck.run({ repoRoot: dir });
      assert.strictEqual(outcome.ok, true, outcome.details);
    });
    const after = 'description: "foo\n  bar"\nargument-hint: bad #oops';
    assert.strictEqual(phaseCheck.unquotedHashFootgun(after), 'argument-hint');
    expectFail({
      demo: '---\nname: demo\ndescription: "foo\n  bar"\nargument-hint: bad #oops\n---\n\n# demo\n',
    }, "skills/demo/SKILL.md: unquoted YAML # in 'argument-hint'");
  });

  t('synthetic: block scalars with YAML node properties keep literal #', () => {
    const pass = [
      'description: &x |-\n  foo #bar',
      'description: !!str |-\n  foo #bar',
    ];
    for (const fm of pass) {
      assert.strictEqual(phaseCheck.unquotedHashFootgun(fm), null, fm);
      withBundle({
        demo: `---\nname: demo\n${fm}\n---\n\n# demo\n`,
      }, dir => {
        const outcome = phaseCheck.run({ repoRoot: dir });
        assert.strictEqual(outcome.ok, true, `${fm}: ${outcome.details}`);
      });
    }
  });

  t('synthetic: NBSP before # is not a YAML comment separator', () => {
    assert.strictEqual(phaseCheck.unquotedHashFootgun('description: foo\u00a0#bar'), null);
    withBundle({
      demo: '---\nname: demo\ndescription: foo\u00a0#bar\n---\n\n# demo\n',
    }, dir => {
      const outcome = phaseCheck.run({ repoRoot: dir });
      assert.strictEqual(outcome.ok, true, outcome.details);
    });
  });

  t('synthetic: SKILL.md as a directory fails without throwing EISDIR', () => {
    withBundle({
      demo: validSkill('demo'),
    }, (dir, bundle) => {
      const skillMd = path.join(bundle, 'skills', 'demo', 'SKILL.md');
      fs.unlinkSync(skillMd);
      fs.mkdirSync(skillMd);
      let outcome;
      assert.doesNotThrow(() => {
        outcome = phaseCheck.run({ repoRoot: dir });
      });
      assert.strictEqual(outcome.ok, false, outcome && outcome.details);
      assert.strictEqual(outcome.details, 'skills/demo/SKILL.md: SKILL.md is not a file');
    });
    withBundle({
      demo: validSkill('demo'),
    }, (dir, bundle) => {
      const skillMd = path.join(bundle, 'skills', 'demo', 'SKILL.md');
      const orig = fs.lstatSync;
      fs.lstatSync = function patchedLstat(p, ...rest) {
        if (String(p) === skillMd) {
          const err = new Error('simulated skill lstat failure');
          err.code = 'EIO';
          throw err;
        }
        return orig.call(fs, p, ...rest);
      };
      try {
        const outcome = phaseCheck.run({ repoRoot: dir });
        assert.strictEqual(outcome.ok, false, outcome.details);
        assert.strictEqual(outcome.details, 'skills/demo/SKILL.md: unreadable SKILL.md (EIO)');
      } finally {
        fs.lstatSync = orig;
      }
    });
    withBundle({
      demo: validSkill('demo'),
    }, (dir, bundle) => {
      const skillMd = path.join(bundle, 'skills', 'demo', 'SKILL.md');
      const orig = fs.lstatSync;
      fs.lstatSync = function patchedLstat(p, ...rest) {
        if (String(p) === skillMd) {
          throw new Error('simulated skill lstat failure');
        }
        return orig.call(fs, p, ...rest);
      };
      try {
        const outcome = phaseCheck.run({ repoRoot: dir });
        assert.strictEqual(outcome.ok, false, outcome.details);
        assert.strictEqual(outcome.details, 'skills/demo/SKILL.md: unreadable SKILL.md (simulated skill lstat failure)');
      } finally {
        fs.lstatSync = orig;
      }
    });
  });

  t('unquotedHashFootgun dual-parse oracle helpers', () => {
    assert.strictEqual(phaseCheck.unquotedHashFootgun('description: "does work" # note'), null);
    assert.strictEqual(phaseCheck.unquotedHashFootgun('description: "does work" #note'), null);
    assert.strictEqual(phaseCheck.unquotedHashFootgun('description: "ab"x #y'), null);
    assert.strictEqual(phaseCheck.unquotedHashFootgun('description:#123'), null);
    assert.strictEqual(phaseCheck.unquotedHashFootgun('A#'), null);
    assert.strictEqual(phaseCheck.unquotedHashFootgun('description: fix #123\rstill'), null);
    assert.strictEqual(phaseCheck.unquotedHashFootgun('\rdescription: fix #123'), 'description');
    assert.strictEqual(phaseCheck.unquotedHashFootgun("description: 'does work' # note"), null);
    assert.strictEqual(phaseCheck.unquotedHashFootgun('description: "say \\"hi\\"" # note'), null);
    assert.strictEqual(phaseCheck.unquotedHashFootgun("description: 'it''s fine' # note"), null);
    assert.strictEqual(phaseCheck.unquotedHashFootgun('description: "fix #123"'), null);
    assert.strictEqual(phaseCheck.unquotedHashFootgun('description: "does work"# note'), null);
    assert.strictEqual(phaseCheck.unquotedHashFootgun('description: "does work" oops # note'), null);
    assert.strictEqual(phaseCheck.unquotedHashFootgun('description: fix "quote" #123'), 'description');
    assert.strictEqual(phaseCheck.unquotedHashFootgun('description: "does work" y #z'), null);
    assert.strictEqual(phaseCheck.unquotedHashFootgun('description: fix #123 bug'), 'description');
    assert.strictEqual(phaseCheck.unquotedHashFootgun('paths: ["foo #bar"]'), null);
    assert.strictEqual(phaseCheck.unquotedHashFootgun("paths: ['foo #bar']"), null);
    assert.strictEqual(phaseCheck.unquotedHashFootgun('metadata: {note: "foo #bar"}'), null);
    assert.strictEqual(phaseCheck.unquotedHashFootgun('paths: [foo #bar]'), null);
    assert.strictEqual(phaseCheck.unquotedHashFootgun('paths: ["say \\"hi #x\\""]'), null);
    assert.strictEqual(phaseCheck.unquotedHashFootgun("paths: ['it''s #fine']"), null);
    assert.strictEqual(phaseCheck.unquotedHashFootgun('paths: ["a" #b]'), null);
    assert.strictEqual(phaseCheck.unquotedHashFootgun("paths: ['a' #b]"), null);
    assert.strictEqual(phaseCheck.unquotedHashFootgun('description: see "note"'), null);
    assert.strictEqual(phaseCheck.unquotedHashFootgun('paths: [foo "bar"]'), null);
    assert.strictEqual(phaseCheck.unquotedHashFootgun('description: "does work"'), null);
    assert.strictEqual(phaseCheck.unquotedHashFootgun('description: #leading'), 'description');
    assert.strictEqual(phaseCheck.unquotedHashFootgun('description:fix #123'), null);
    assert.strictEqual(phaseCheck.unquotedHashFootgun('a: fix #123'), 'a');
    assert.strictEqual(phaseCheck.unquotedHashFootgun('Description: fix #123'), 'Description');
    assert.strictEqual(phaseCheck.unquotedHashFootgun('  description: fix #123'), 'description');
    assert.strictEqual(phaseCheck.unquotedHashFootgun('description: "unterminated # still'), null);
    assert.strictEqual(phaseCheck.unquotedHashFootgun('not a key'), null);
    assert.strictEqual(phaseCheck.unquotedHashFootgun('description:'), null);
    assert.strictEqual(phaseCheck.unquotedHashFootgun('description : fix #123'), 'description');
    assert.strictEqual(phaseCheck.unquotedHashFootgun(': fix #123'), '');
    assert.strictEqual(phaseCheck.unquotedHashFootgun('description: "does work" # note\r\nname: demo'), null);
    assert.strictEqual(phaseCheck.unquotedHashFootgun('description: fix #123\r\nname: demo'), 'description');
    assert.strictEqual(phaseCheck.unquotedHashFootgun(123), null);
    assert.strictEqual(phaseCheck.unquotedHashFootgun(null), null);
    assert.strictEqual(phaseCheck.unquotedHashFootgun(['description: fix #123']), null);
    assert.strictEqual(phaseCheck.unquotedHashFootgun('- foo #bar'), null);
    assert.strictEqual(phaseCheck.unquotedHashFootgun('42\n# x #y'), null);
    assert.strictEqual(phaseCheck.skillFrontmatterFailure({ name: 'demo', description: 'does work' }, 'demo', 'skills/demo/SKILL.md'), null);
    assert.strictEqual(phaseCheck.skillFrontmatterFailure(null, 'demo', 'skills/demo/SKILL.md'), 'skills/demo/SKILL.md: frontmatter must be a mapping');
    assert.strictEqual(phaseCheck.skillFrontmatterFailure(undefined, 'demo', 'skills/demo/SKILL.md'), 'skills/demo/SKILL.md: frontmatter must be a mapping');
  });

  t('review-6 F1 F2 F3 hash oracle cases through run()', () => {
    const caught = [
      ['description: Use "widget #1" in the UI', 'description'],
      ['argument-hint: use "foo #bar"', 'argument-hint'],
      ['description : foo #bar', 'description'],
      ['description\t: foo #bar', 'description'],
      ['"description": foo #bar', 'description'],
      ['? description\n: foo #bar', 'description'],
      ['argument-hint : bad #oops', 'argument-hint'],
    ];
    for (const [fm, key] of caught) {
      assert.strictEqual(phaseCheck.unquotedHashFootgun(fm), key, fm);
      const body = key === 'argument-hint'
        ? `---\nname: demo\ndescription: "does work"\n${fm}\n---\n\n# demo\n`
        : `---\nname: demo\n${fm}\n---\n\n# demo\n`;
      expectFail({ demo: body }, `skills/demo/SKILL.md: unquoted YAML # in '${key}'`);
    }
    const passed = [
      'description: "foo #bar"',
      'paths: ["foo\n  bar #baz"]',
      'metadata: {note: "foo\n  bar #baz"}',
      'description: &x "foo\n  bar #baz"',
      'description: !!str "foo\n  bar #baz"',
      'description: C# and F#',
    ];
    for (const fm of passed) {
      assert.strictEqual(phaseCheck.unquotedHashFootgun(fm), null, fm);
      const body = fm.startsWith('description:')
        ? `---\nname: demo\n${fm}\n---\n\n# demo\n`
        : `---\nname: demo\ndescription: "does work"\n${fm}\n---\n\n# demo\n`;
      withBundle({ demo: body }, dir => {
        const outcome = phaseCheck.run({ repoRoot: dir });
        assert.strictEqual(outcome.ok, true, `${fm}: ${outcome.details}`);
      });
    }
  });

  t('review-7 F1 F2 F3 hash sentinel, proto keys, and PUA exhaustion', () => {
    const f1Cases = [
      'name: demo\ndescription: "\\uE000 keep #hash"',
      'name: demo\ndescription: "\\ue000 keep #hash"',
      'name: demo\ndescription: "\\U0000E000 keep #hash"',
      'name: demo\nmetadata:\n  note: "\\uE000"\ndescription: "keep #hash"',
    ];
    for (const fm of f1Cases) {
      assert.strictEqual(phaseCheck.unquotedHashFootgun(fm), null, fm);
      const body = `---\n${fm}\n---\n\n# demo\n`;
      withBundle({ demo: body }, dir => {
        const outcome = phaseCheck.run({ repoRoot: dir });
        assert.strictEqual(outcome.ok, true, `${fm}: ${outcome.details}`);
      });
      const tmp = fs.mkdtempSync(path.join('/tmp', 'ecc-validate-f1-'));
      try {
        fs.mkdirSync(path.join(tmp, 'skills', 'demo'), { recursive: true });
        fs.writeFileSync(path.join(tmp, 'skills', 'demo', 'SKILL.md'), body);
        const failures = [];
        validateSkills(tmp, msg => failures.push(msg));
        assert.deepStrictEqual(failures, [], `${fm}: ${failures.join(' | ')}`);
      } finally {
        fs.rmSync(tmp, { recursive: true, force: true });
      }
    }

    const f2 = 'name: demo\ndescription: "does work"\nmetadata:\n  __proto__: "ok #x"';
    assert.strictEqual(phaseCheck.unquotedHashFootgun(f2), null, f2);
    const f2Body = `---\n${f2}\n---\n\n# demo\n`;
    withBundle({ demo: f2Body }, dir => {
      const outcome = phaseCheck.run({ repoRoot: dir });
      assert.strictEqual(outcome.ok, true, outcome.details);
    });
    const f2Tmp = fs.mkdtempSync(path.join('/tmp', 'ecc-validate-f2-'));
    try {
      fs.mkdirSync(path.join(f2Tmp, 'skills', 'demo'), { recursive: true });
      fs.writeFileSync(path.join(f2Tmp, 'skills', 'demo', 'SKILL.md'), f2Body);
      const failures = [];
      validateSkills(f2Tmp, msg => failures.push(msg));
      assert.deepStrictEqual(failures, []);
    } finally {
      fs.rmSync(f2Tmp, { recursive: true, force: true });
    }

    const filled = Array.from({ length: 256 }, (_, i) => String.fromCharCode(0xE000 + i)).join('');
    const f3 = `name: demo\ndescription: foo #bar\nmetadata:\n  note: "${filled}"`;
    assert.strictEqual(phaseCheck.unquotedHashFootgun(f3), 'description', f3);
    expectFail({
      demo: `---\n${f3}\n---\n\n# demo\n`,
    }, "skills/demo/SKILL.md: unquoted YAML # in 'description'");
    const f3Tmp = fs.mkdtempSync(path.join('/tmp', 'ecc-validate-f3-'));
    try {
      fs.mkdirSync(path.join(f3Tmp, 'skills', 'demo'), { recursive: true });
      fs.writeFileSync(path.join(f3Tmp, 'skills', 'demo', 'SKILL.md'), `---\n${f3}\n---\n\n# demo\n`);
      const failures = [];
      validateSkills(f3Tmp, msg => failures.push(msg));
      assert.ok(failures.some(msg => msg.includes("unquoted YAML # in 'description'")), failures.join(' | '));
    } finally {
      fs.rmSync(f3Tmp, { recursive: true, force: true });
    }
  });

  t('review-8 F1 cyclic YAML aliases do not RangeError the hash oracle', () => {
    const quoted = 'name: demo\ndescription: "does work"\nmetadata: &a\n  k: *a\n  note: "keep #hash"';
    assert.strictEqual(phaseCheck.unquotedHashFootgun(quoted), null, quoted);
    const quotedBody = `---\n${quoted}\n---\n\n# demo\n`;
    withBundle({ demo: quotedBody }, dir => {
      const outcome = phaseCheck.run({ repoRoot: dir });
      assert.strictEqual(outcome.ok, true, `${quoted}: ${outcome.details}`);
    });
    const quotedTmp = fs.mkdtempSync(path.join('/tmp', 'ecc-validate-cycle-quoted-'));
    try {
      fs.mkdirSync(path.join(quotedTmp, 'skills', 'demo'), { recursive: true });
      fs.writeFileSync(path.join(quotedTmp, 'skills', 'demo', 'SKILL.md'), quotedBody);
      const failures = [];
      validateSkills(quotedTmp, msg => failures.push(msg));
      assert.deepStrictEqual(failures, [], `${quoted}: ${failures.join(' | ')}`);
    } finally {
      fs.rmSync(quotedTmp, { recursive: true, force: true });
    }

    const cyclicArray = 'name: demo\ndescription: "keep #hash"\npaths: &a\n  - *a';
    assert.strictEqual(phaseCheck.unquotedHashFootgun(cyclicArray), null, cyclicArray);

    const unquoted = 'name: demo\ndescription: "does work"\nmetadata: &a\n  k: *a\n  note: bad #oops';
    assert.strictEqual(phaseCheck.unquotedHashFootgun(unquoted), 'metadata', unquoted);
  });

  t('unquotedHashFootgun oracle branches: arrays, sentinels, comments, and nested values', () => {
    assert.strictEqual(phaseCheck.unquotedHashFootgun('paths:\n  - keep\n  - foo #bar'), 'paths');
    assert.strictEqual(phaseCheck.unquotedHashFootgun('metadata:\n  a: 1\n  b: foo #bar'), 'metadata');
    assert.strictEqual(phaseCheck.unquotedHashFootgun('description: yes #tag'), 'description');
    assert.strictEqual(phaseCheck.unquotedHashFootgun('disable-model-invocation: true # note'), 'disable-model-invocation');
    assert.strictEqual(phaseCheck.unquotedHashFootgun('description: foo\t#bar'), 'description');
    assert.strictEqual(phaseCheck.unquotedHashFootgun('\uFEFF# comment only\ndescription: foo #bar'), 'description');
    assert.strictEqual(phaseCheck.unquotedHashFootgun('name: "x\uE000y"\ndescription: foo #bar'), 'description');
    assert.strictEqual(phaseCheck.unquotedHashFootgun('description: "keep #hash"\nargument-hint: ok'), null);
    assert.strictEqual(phaseCheck.unquotedHashFootgun('paths: # note\n  - foo'), null);
    assert.strictEqual(phaseCheck.unquotedHashFootgun('description: |\n  foo #bar\nname: demo'), null);
    assert.strictEqual(phaseCheck.unquotedHashFootgun({}), null);
    assert.strictEqual(phaseCheck.unquotedHashFootgun(undefined), null);
    withBundle({
      demo: '---\nname: demo\ndescription: yes #tag\n---\n\n# demo\n',
    }, dir => {
      const outcome = phaseCheck.run({ repoRoot: dir });
      assert.strictEqual(outcome.ok, false, outcome.details);
      assert.strictEqual(outcome.details, "skills/demo/SKILL.md: unquoted YAML # in 'description'");
    });
    withBundle({
      demo: '---\nname: demo\ndescription: "does work"\ndisable-model-invocation: true # note\n---\n\n# demo\n',
    }, dir => {
      const outcome = phaseCheck.run({ repoRoot: dir });
      assert.strictEqual(outcome.ok, false, outcome.details);
      assert.strictEqual(outcome.details, "skills/demo/SKILL.md: unquoted YAML # in 'disable-model-invocation'");
    });
    withBundle({
      demo: '---\nname: demo\ndescription: "does work"\npaths: # note\n  - foo\n---\n\n# demo\n',
    }, dir => {
      const outcome = phaseCheck.run({ repoRoot: dir });
      assert.strictEqual(outcome.ok, true, outcome.details);
    });
  });

  t('synthetic: missing skills dir, plugin root file, sort order, extra type edges', () => {
    const dir = fs.mkdtempSync(path.join('/tmp', 'ecc-skills-fm-noskills-'));
    try {
      const bundle = path.join(dir, ...BUNDLE_REL);
      fs.mkdirSync(bundle, { recursive: true });
      const outcome = phaseCheck.run({ repoRoot: dir });
      assert.strictEqual(outcome.ok, false);
      assert.strictEqual(outcome.details, 'no built skills under build/cursor-plugin/everything-grok-build/skills');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
    const fileRoot = fs.mkdtempSync(path.join('/tmp', 'ecc-skills-fm-fileroot-'));
    try {
      const bundle = path.join(fileRoot, ...BUNDLE_REL);
      fs.mkdirSync(path.dirname(bundle), { recursive: true });
      fs.writeFileSync(bundle, 'not a directory');
      const outcome = phaseCheck.run({ repoRoot: fileRoot });
      assert.strictEqual(outcome.ok, false);
      assert.strictEqual(outcome.details, 'no built plugin under build/cursor-plugin/everything-grok-build');
    } finally {
      fs.rmSync(fileRoot, { recursive: true, force: true });
    }
    withBundle({}, (dir, bundle) => {
      writeSkill(bundle, 'zzz', '---\nname: zzz\ndescription: "   "\n---\n\n# zzz\n');
      writeSkill(bundle, 'aaa', '---\nname: aaa\ndescription: "does work"\nlicense: MIT\n---\n\n# aaa\n');
      const outcome = phaseCheck.run({ repoRoot: dir });
      assert.strictEqual(outcome.ok, false);
      assert.strictEqual(outcome.details, "skills/aaa/SKILL.md: unsupported frontmatter key 'license'");
    });
    expectFail({
      demo: '---\nname: 12\ndescription: "does work"\n---\n\n# demo\n',
    }, 'skills/demo/SKILL.md: name must be a non-empty string');
    expectFail({
      demo: '---\nname: demo\ndescription: 12\n---\n\n# demo\n',
    }, 'skills/demo/SKILL.md: description must be a non-empty string');
    expectFail({
      demo: validSkill('demo', 'paths: ["ok", ""]'),
    }, 'skills/demo/SKILL.md: paths must be a non-empty string or a non-empty array of non-empty strings');
    expectFail({
      demo: validSkill('demo', 'paths: ""'),
    }, 'skills/demo/SKILL.md: paths must be a non-empty string or a non-empty array of non-empty strings');
    expectFail({
      demo: validSkill('demo', 'metadata: [a]'),
    }, 'skills/demo/SKILL.md: metadata must be a plain object');
    withBundle({
      demo: validSkill('demo', 'paths: "**/*.js"'),
    }, dir => {
      const outcome = phaseCheck.run({ repoRoot: dir });
      assert.strictEqual(outcome.ok, true, outcome.details);
    });
    withBundle({
      alpha: validSkill('alpha', 'argument-hint: "[a]"'),
      beta: validSkill('beta', 'argument-hint: "[b]"'),
    }, dir => {
      const outcome = phaseCheck.run({ repoRoot: dir });
      assert.strictEqual(outcome.ok, true, outcome.details);
      assert.strictEqual(outcome.details, 'skills=2 argumentHint=2 collisions=0 symlinks=0');
    });
    withBundle({
      demo: '---\r\nname: demo\r\ndescription: "does work" # note\r\n---\r\n\r\n# demo\r\n',
    }, dir => {
      const outcome = phaseCheck.run({ repoRoot: dir });
      assert.strictEqual(outcome.ok, true, outcome.details);
    });
    expectFail({
      demo: '---\r\nname: demo\r\ndescription: fix #123\r\n---\r\n\r\n# demo\r\n',
    }, "skills/demo/SKILL.md: unquoted YAML # in 'description'");
    withBundle({
      demo: '---\nname: demo\ndescription: 0123\n---\n\n# demo\n',
    }, dir => {
      const outcome = phaseCheck.run({ repoRoot: dir });
      assert.strictEqual(outcome.ok, true, outcome.details);
    });
    withBundle({
      demo: validSkill('demo'),
    }, (dir, bundle) => {
      fs.mkdirSync(path.join(bundle, 'skills', 'gone'));
      const orig = fs.lstatSync;
      fs.lstatSync = function patchedLstat(p, ...rest) {
        if (String(p).endsWith(`${path.sep}gone`) || String(p).endsWith('/gone')) {
          const err = new Error('simulated lstat failure');
          err.code = 'EIO';
          throw err;
        }
        return orig.call(fs, p, ...rest);
      };
      try {
        const outcome = phaseCheck.run({ repoRoot: dir });
        assert.strictEqual(outcome.ok, false, outcome.details);
        assert.strictEqual(outcome.details, 'skills/gone: unreadable entry (EIO)');
      } finally {
        fs.lstatSync = orig;
      }
    });
    withBundle({
      demo: validSkill('demo'),
    }, (dir, bundle) => {
      fs.mkdirSync(path.join(bundle, 'skills', 'gone'));
      const orig = fs.lstatSync;
      fs.lstatSync = function patchedLstat(p, ...rest) {
        if (String(p).endsWith(`${path.sep}gone`) || String(p).endsWith('/gone')) {
          throw new Error('simulated lstat failure');
        }
        return orig.call(fs, p, ...rest);
      };
      try {
        const outcome = phaseCheck.run({ repoRoot: dir });
        assert.strictEqual(outcome.ok, false, outcome.details);
        assert.strictEqual(outcome.details, 'skills/gone: unreadable entry (simulated lstat failure)');
      } finally {
        fs.lstatSync = orig;
      }
    });
    withBundle({
      demo: validSkill('demo'),
    }, (dir, bundle) => {
      fs.writeFileSync(path.join(bundle, 'skills', 'README.md'), 'not a skill dir\n');
      const outcome = phaseCheck.run({ repoRoot: dir });
      assert.strictEqual(outcome.ok, true, outcome.details);
      assert.strictEqual(outcome.details, 'skills=1 argumentHint=0 collisions=0 symlinks=0');
    });
    const denied = fs.mkdtempSync(path.join('/tmp', 'ecc-skills-fm-eacces-'));
    try {
      const bundle = path.join(denied, ...BUNDLE_REL);
      fs.mkdirSync(bundle, { recursive: true });
      fs.chmodSync(path.dirname(bundle), 0);
      const outcome = phaseCheck.run({ repoRoot: denied });
      assert.strictEqual(outcome.ok, false);
      assert.match(outcome.details, /^plugin root unreadable: /);
    } finally {
      try { fs.chmodSync(path.join(denied, 'build', 'cursor-plugin'), 0o755); } catch { /* ignore */ }
      fs.rmSync(denied, { recursive: true, force: true });
    }
  });

  t('mutation: helper predicates, YAML scalars, and hash-oracle internals', () => {
    assert.strictEqual(S.same(0, false), false);
    assert.strictEqual(S.same(1, '1'), false);
    assert.strictEqual(S.same('a', 'a'), true);
    assert.strictEqual(S.notSame(0, false), true);
    assert.strictEqual(S.notSame(1, '1'), true);
    assert.strictEqual(S.notSame('a', 'a'), false);
    assert.strictEqual(S.hasOwn({ a: 1 }, 'a'), true);
    assert.strictEqual(S.hasOwn(Object.create({ a: 1 }), 'a'), false);
    assert.deepStrictEqual(S.sortNames(['b', 'a']), ['a', 'b']);
    assert.strictEqual(S.collidesWithBuiltinSlashCommand('Canvas'), true);
    assert.strictEqual(S.collidesWithBuiltinSlashCommand('not-a-builtin'), false);
    assert.strictEqual(S.collidesWithBuiltinSlashCommand(''), false);
    assert.strictEqual(S.collidesWithBuiltinSlashCommand(null), false);
    assert.strictEqual(S.isLowercaseSkillName('a'), true);
    assert.strictEqual(S.isLowercaseSkillName('Abc'), false);
    assert.strictEqual(S.isLowercaseSkillName(1), false);
    assert.strictEqual(S.isNonEmptyTrimmedString('x'), true);
    assert.strictEqual(S.isNonEmptyTrimmedString('   '), false);
    assert.strictEqual(S.isNonEmptyTrimmedString(1), false);
    assert.strictEqual(S.isValidSkillPaths('x'), true);
    assert.strictEqual(S.isValidSkillPaths('  '), false);
    assert.strictEqual(S.isValidSkillPaths(['a']), true);
    assert.strictEqual(S.isValidSkillPaths([]), false);
    assert.strictEqual(S.isValidSkillPaths(['']), false);
    assert.strictEqual(S.isValidSkillPaths([1]), false);
    assert.strictEqual(S.isValidSkillPaths(null), false);
    assert.strictEqual(S.isPlainObject({}), true);
    assert.strictEqual(S.isPlainObject([]), false);
    assert.strictEqual(S.isPlainObject(null), false);
    assert.strictEqual(S.quoteSkillYamlScalar(1), '"1"');
    assert.strictEqual(S.quoteSkillYamlScalar('a\\b'), '"a\\\\b"');
    assert.strictEqual(S.quoteSkillYamlScalar('a"b'), '"a\\"b"');
    assert.strictEqual(S.quoteSkillYamlScalar('a\nb'), '"a\\nb"');
    assert.strictEqual(S.quoteSkillYamlScalar('a\rb'), '"a\\rb"');
    assert.strictEqual(S.quoteSkillYamlScalar('a\tb'), '"a\\tb"');
    assert.strictEqual(S.quoteSkillYamlScalar('a\u0001b'), '"a\\u0001b"');
    assert.strictEqual(S.quoteSkillYamlScalar('a\u2028b'), '"a\\u2028b"');
    assert.strictEqual(S.quoteSkillYamlScalar('a\u2029b'), '"a\\u2029b"');
    assert.strictEqual(S.unquoteSkillYamlScalar(null), '');
    assert.strictEqual(S.unquoteSkillYamlScalar(undefined), '');
    assert.strictEqual(S.unquoteSkillYamlScalar(''), '');
    assert.strictEqual(S.unquoteSkillYamlScalar('  '), '');
    assert.strictEqual(S.unquoteSkillYamlScalar('"a\\nb"'), 'a\nb');
    assert.strictEqual(S.unquoteSkillYamlScalar("'it''s'"), "it's");
    assert.strictEqual(S.unquoteSkillYamlScalar('12'), '12');
    assert.strictEqual(S.unquoteSkillYamlScalar('[unterminated'), '[unterminated');
    assert.strictEqual(S.unquoteSkillYamlScalar('true'), 'true');
    assert.strictEqual(S.unquoteSkillYamlScalar('True # comment'), 'True');
    assert.strictEqual(S.unquoteSkillYamlScalar('~ # comment'), '~');
    assert.strictEqual(S.unquoteSkillYamlScalar('0x10 # comment'), '0x10');
    assert.strictEqual(S.skillScalarYamlSafe('description', '"ok"', 'ok'), true);
    assert.strictEqual(S.skillScalarYamlSafe('description', 'ok # x', 'ok'), false);
    assert.strictEqual(S.skillScalarYamlSafe('description', "'ok # x'", 'ok # x'), true);
    assert.strictEqual(S.skillScalarYamlSafe('description', 'other', 'ok'), false);
    assert.strictEqual(S.skillScalarYamlSafe('description', '[unterminated', 'x'), false);
    assert.strictEqual(S.skillScalarYamlSafe('description', null, ''), false);
    const kept = S.ensureQuotedSkillScalars('name: demo\ndescription: |\n  block\nargument-hint: ""\n');
    assert.ok(kept.includes('description: |'), kept);
    assert.ok(!kept.includes('argument-hint:'), kept);
    const folded = S.ensureQuotedSkillScalars('description: >\n  block');
    assert.strictEqual(folded, 'description: >\n  block');
    const cont = S.ensureQuotedSkillScalars('description: foo\n  continued');
    assert.strictEqual(cont, 'description: foo\n  continued');
    const tabCont = S.ensureQuotedSkillScalars('description: foo\n\tcontinued');
    assert.strictEqual(tabCont, 'description: foo\n\tcontinued');
    const quoted = S.ensureQuotedSkillScalars('description: wait: here');
    assert.ok(quoted.includes('description: "wait: here"'), quoted);
    const spaced = S.ensureQuotedSkillScalars('name:  demo\ndescription: does work');
    assert.ok(spaced.includes('name:'), spaced);
    const hintKeep = S.ensureQuotedSkillScalars('argument-hint: use me');
    assert.strictEqual(hintKeep, 'argument-hint: "use me"');
    const other = S.ensureQuotedSkillScalars('paths: foo');
    assert.strictEqual(other, 'paths: foo');
    const clean = S.sanitizeFrontmatter('name: demo\ndescription: d\nargument-hint: "  "\n', {});
    assert.ok(clean.dropped.includes('argument-hint'), JSON.stringify(clean));
    const keptHint = S.sanitizeFrontmatter('name: demo\ndescription: d\nargument-hint: use me\n', {});
    assert.ok(keptHint.frontmatter.includes('argument-hint: "use me"'), keptHint.frontmatter);
    const blockHint = S.sanitizeFrontmatter('name: demo\ndescription: d\nargument-hint:\n  use me\n', {});
    assert.ok(blockHint.frontmatter.includes('argument-hint:'), blockHint.frontmatter);
    assert.strictEqual(S.unquotedHashFootgun('description: foo #bar'), 'description');
    assert.strictEqual(S.unquotedHashFootgun('paths:\n  - keep\n  - foo #bar'), 'paths');
    assert.strictEqual(S.unquotedHashFootgun('metadata:\n  a: keep\n  b: foo #bar'), 'metadata');
    assert.strictEqual(S.unquotedHashFootgun('metadata:\n  nest:\n    note: foo #bar'), 'metadata');
    assert.strictEqual(S.unquotedHashFootgun('description: #leading'), 'description');
    assert.strictEqual(S.unquotedHashFootgun('paths: # note\n  - foo'), null);
    assert.strictEqual(S.unquotedHashFootgun('metadata: # note\n  note: ok'), null);
    assert.strictEqual(S.unquotedHashFootgun('\uFEFF  # indented comment\ndescription: foo #bar'), 'description');
    assert.strictEqual(S.unquotedHashFootgun('description: foo #bar\n'), 'description');
    assert.strictEqual(S.unquotedHashFootgun('name: demo'), null);
    assert.strictEqual(S.unquotedHashFootgun('description: foo#bar'), null);
    assert.strictEqual(S.unquotedHashFootgun('# only comment #here'), null);
    assert.strictEqual(S.unquotedHashFootgun('description: "keep"\n# comment #x'), null);
    assert.strictEqual(S.unquotedHashFootgun(['description: foo #bar']), null);
    const filled = Array.from({ length: 256 }, (_, i) => String.fromCharCode(0xE000 + i)).join('');
    assert.strictEqual(S.unquotedHashFootgun(`description: foo #bar\nmetadata:\n  note: "${filled}"`), 'description');
    assert.strictEqual(S.unquotedHashFootgun('name: "x\uE000y"\ndescription: foo #bar'), 'description');
    assert.strictEqual(S.unquotedHashFootgun('metadata:\n  a: 1\n  b:\n    c: foo #bar'), 'metadata');
    assert.strictEqual(S.unquotedHashFootgun('paths:\n  - foo\n  - bar #x'), 'paths');
    assert.strictEqual(S.unquotedHashFootgun('description: yes #tag\nname: demo'), 'description');
    assert.strictEqual(S.unquotedHashFootgun('no-colon #bar'), null);

    assert.strictEqual(S.yamlMapping({ a: 1 }).a, 1);
    assert.strictEqual(S.yamlMapping(null), null);
    assert.strictEqual(S.yamlMapping(['a']), null);
    assert.strictEqual(S.yamlMapping('x'), null);
    assert.deepStrictEqual(S.loadYamlMapping('description: ok'), { description: 'ok' });
    assert.strictEqual(S.loadYamlMapping('- item'), null);
    assert.strictEqual(S.loadYamlMapping('['), null);
    assert.strictEqual(S.pickHashSentinel('plain'), '\uE000');
    assert.strictEqual(S.pickHashSentinel('\uE000'), '\uE001');
    const allButLast = Array.from({ length: 255 }, (_, i) => String.fromCharCode(0xE000 + i)).join('');
    assert.strictEqual(S.pickHashSentinel(allButLast), '\uE0FF');
    const allPua = Array.from({ length: 256 }, (_, i) => String.fromCharCode(0xE000 + i)).join('');
    assert.strictEqual(S.pickHashSentinel(allPua), '__ECC_HASH_0__');
    assert.strictEqual(S.pickHashSentinel(`${allPua}__ECC_HASH_0__`), '__ECC_HASH_1__');
    const escapedPua = S.loadYamlMapping('description: "\\uE000 keep #hash"');
    assert.strictEqual(S.pickHashSentinel('description: "\\uE000 keep #hash"', escapedPua), '\uE001');
    const protoBase = S.loadYamlMapping('metadata:\n  __proto__: "\\uE000"');
    assert.strictEqual(S.pickHashSentinel('metadata:\n  __proto__: "\\uE000"', protoBase), '\uE001');
    const oddsFree = Array.from({ length: 256 }, (_, i) => (i % 2 === 0 ? String.fromCharCode(0xE000 + i) : '')).join('');
    assert.strictEqual(S.pickHashSentinel(oddsFree), '\uE001');
    assert.strictEqual(S.restoreHashSentinel('a\uE000b', '\uE000'), 'a#b');
    assert.deepStrictEqual(S.restoreHashSentinel(['a\uE000', 1], '\uE000'), ['a#', 1]);
    assert.deepStrictEqual(S.restoreHashSentinel({ 'k\uE000': 'v\uE000' }, '\uE000'), { 'k#': 'v#' });
    const protoSrc = S.loadYamlMapping('metadata:\n  __proto__: "ok#x"').metadata;
    const protoRestored = S.restoreHashSentinel(protoSrc, '\uE000');
    assert.ok(Object.hasOwn(protoRestored, '__proto__'));
    assert.strictEqual(Object.getOwnPropertyDescriptor(protoRestored, '__proto__').value, 'ok#x');
    assert.strictEqual(S.restoreHashSentinel(7, '\uE000'), 7);
    assert.strictEqual(S.restoreHashSentinel(null, '\uE000'), null);
    const cyclicArr = ['keep\uE000hash'];
    cyclicArr.push(cyclicArr);
    const restoredArr = S.restoreHashSentinel(cyclicArr, '\uE000');
    assert.strictEqual(restoredArr[0], 'keep#hash');
    assert.strictEqual(restoredArr[1], restoredArr);
    const cyclicObj = { note: 'keep\uE000hash' };
    cyclicObj.k = cyclicObj;
    const restoredObj = S.restoreHashSentinel(cyclicObj, '\uE000');
    assert.strictEqual(restoredObj.note, 'keep#hash');
    assert.strictEqual(restoredObj.k, restoredObj);
    assert.strictEqual(S.deepEqual(1, 1), true);
    assert.strictEqual(S.deepEqual(1, 2), false);
    assert.strictEqual(S.deepEqual(1, '1'), false);
    assert.strictEqual(S.deepEqual(null, null), true);
    assert.strictEqual(S.deepEqual(null, {}), false);
    assert.strictEqual(S.deepEqual({}, null), false);
    assert.strictEqual(S.deepEqual([1], [1]), true);
    assert.strictEqual(S.deepEqual([1], [2]), false);
    assert.strictEqual(S.deepEqual([1], [1, 2]), false);
    assert.strictEqual(S.deepEqual([1], { 0: 1 }), false);
    assert.strictEqual(S.deepEqual({ a: 1 }, { a: 1 }), true);
    assert.strictEqual(S.deepEqual({ a: 1 }, { a: 2 }), false);
    assert.strictEqual(S.deepEqual({ a: 1 }, { b: 1 }), false);
    assert.strictEqual(S.deepEqual({ a: 1, b: 2 }, { a: 1 }), false);
    assert.strictEqual(S.deepEqual({ a: [1] }, { a: [1] }), true);
    const leftCycle = { note: 'keep#hash' };
    leftCycle.k = leftCycle;
    const rightCycle = { note: 'keep#hash' };
    rightCycle.k = rightCycle;
    assert.strictEqual(S.deepEqual(leftCycle, rightCycle), true);
    const leftArr = ['keep#hash'];
    leftArr.push(leftArr);
    const rightArr = ['keep#hash'];
    rightArr.push(rightArr);
    assert.strictEqual(S.deepEqual(leftArr, rightArr), true);
    const mismatchCycle = { note: 'other' };
    mismatchCycle.k = mismatchCycle;
    assert.strictEqual(S.deepEqual(leftCycle, mismatchCycle), false);
    const nullProto = Object.create(null);
    nullProto.a = 1;
    nullProto.__proto__ = 'ok';
    assert.strictEqual(S.deepEqual(nullProto, { a: 1, ['__proto__']: 'ok' }), true);
    assert.strictEqual(S.deepEqual({ a: 1, ['__proto__']: 'ok' }, nullProto), true);
    assert.strictEqual(S.commentOnlyYamlLine('# x'), true);
    assert.strictEqual(S.commentOnlyYamlLine('  # x'), true);
    assert.strictEqual(S.commentOnlyYamlLine('\t# x'), true);
    assert.strictEqual(S.commentOnlyYamlLine('\uFEFF# x'), true);
    assert.strictEqual(S.commentOnlyYamlLine('\uFEFF  # x'), true);
    assert.strictEqual(S.commentOnlyYamlLine('description: x'), false);
    assert.strictEqual(S.commentOnlyYamlLine('x # y'), false);
    assert.strictEqual(S.emptyValueBeforeHash('paths: # note', 7), true);
    assert.strictEqual(S.emptyValueBeforeHash('description: foo #bar', 16), false);
    assert.strictEqual(S.emptyValueBeforeHash('no-colon #bar', 9), false);
    assert.strictEqual(S.collectionRestructured({ paths: ['foo'] }, { paths: 'foo' }), true);
    assert.strictEqual(S.collectionRestructured({ metadata: { a: 1 } }, { metadata: 'a' }), true);
    assert.strictEqual(S.collectionRestructured({ paths: ['foo'] }, { paths: ['foo'] }), false);
    assert.strictEqual(S.collectionRestructured({ description: 'x' }, { description: 'y' }), false);
    assert.strictEqual(S.deepEqual(Object('ab'), 'ab'), false);
    assert.strictEqual(S.deepEqual({ a: undefined }, { b: undefined }), false);
    assert.strictEqual(S.emptyValueBeforeHash(': #', 2), true);
    assert.strictEqual(S.emptyValueBeforeHash('   #', 3), false);
    assert.strictEqual(S.emptyValueBeforeHash('k:x #', 4), false);
    assert.strictEqual(S.collectionRestructured({ paths: ['a'] }, { paths: { 0: 'a' } }), false);
    assert.strictEqual(S.collectionRestructured({ metadata: { tags: ['a'] } }, { metadata: { tags: '# c' } }), true);
    const cycle = { tags: ['a'] };
    cycle.self = cycle;
    const cycleTo = { tags: '# c' };
    cycleTo.self = cycleTo;
    assert.strictEqual(S.collectionRestructured(cycle, cycleTo), true);
    assert.strictEqual(S.quoteSkillYamlScalar('a\\b\\c'), '"a\\\\b\\\\c"');
    assert.strictEqual(S.skillScalarYamlSafe('description', 12, '12'), false);
    assert.strictEqual(S.skillScalarYamlSafe('description', '"ok # x"', 'ok # x'), true);
    assert.strictEqual(S.skillScalarYamlSafe('description', '  "ok # x"', 'ok # x'), true);
    assert.strictEqual(S.skillScalarYamlSafe('description', '', ''), true);
    assert.strictEqual(S.skillScalarYamlSafe('description', '', null), false);
    assert.strictEqual(S.ensureQuotedSkillScalars(12), '12');
    assert.strictEqual(S.ensureQuotedSkillScalars(' description: wait: here'), ' description: wait: here');
    assert.strictEqual(S.ensureQuotedSkillScalars('description:wait: here'), 'description: "wait: here"');
    assert.strictEqual(S.ensureQuotedSkillScalars('argument-hint:'), '');
    assert.strictEqual(S.ensureQuotedSkillScalars('description: wait: here\r'), 'description: wait: here\r');
    assert.strictEqual(S.unquotedHashFootgun('x: 012\ndescription: "ok # inside"'), null);
    assert.strictEqual(S.unquotedHashFootgun('# comment\rdescription: foo #bar'), 'description');
    assert.strictEqual(S.unquotedHashFootgun('{ paths: [a,\r#b\n] }'), null);
    assert.strictEqual(S.unquotedHashFootgun(': #123'), '');
    assert.strictEqual(S.unquotedHashFootgun('name: demo\n? description\n: #123'), 'description');
  });

  t('unquotedHashFootgun accepts legal collection comments and still flags scalar truncation', () => {
    const legal = [
      'name: demo\ndescription: "does work"\nmetadata:\n  tags: # comment\n    - alpha\n    - beta',
      'paths: &p # comment\n  - a',
      'metadata:\n  "a:b": # comment\n    - item',
      "metadata:\n  'a:b': # comment\n    - item",
      'paths: [\n  "a", # comment\n  "b"\n  ]',
      'metadata: {\n  a: 1, # comment\n  b: 2\n  }',
      'paths: !!seq # comment\n  - a',
      'paths:\n  - # comment\n    a',
    ];
    for (const fm of legal) {
      assert.strictEqual(phaseCheck.unquotedHashFootgun(fm), null, fm);
      const body = fm.startsWith('name:')
        ? `---\n${fm}\n---\n\n# demo\n`
        : `---\nname: demo\ndescription: "does work"\n${fm}\n---\n\n# demo\n`;
      withBundle({ demo: body }, dir => {
        const outcome = phaseCheck.run({ repoRoot: dir });
        assert.strictEqual(outcome.ok, true, `${fm}: ${outcome.details}`);
      });
    }
    assert.strictEqual(phaseCheck.unquotedHashFootgun('description: foo #bar'), 'description');
    assert.strictEqual(phaseCheck.unquotedHashFootgun('paths: [a #bar]'), null);
    assert.strictEqual(phaseCheck.unquotedHashFootgun('metadata: { a: foo #bar }'), null);
    assert.strictEqual(phaseCheck.unquotedHashFootgun(': #123'), '');
    assert.strictEqual(phaseCheck.unquotedHashFootgun('name: demo\n? description\n: #123'), 'description');
    assert.strictEqual(phaseCheck.unquotedHashFootgun('metadata:\n  tags:\n    - foo #bar'), 'metadata');
    expectFail({
      demo: '---\nname: demo\ndescription: "does work"\nmetadata:\n  tags:\n    - foo #bar\n---\n\n# demo\n',
    }, "skills/demo/SKILL.md: unquoted YAML # in 'metadata'");
    expectFail({
      demo: '---\nname: demo\ndescription: foo #bar\n---\n\n# demo\n',
    }, "skills/demo/SKILL.md: unquoted YAML # in 'description'");
    withBundle({
      demo: '---\nname: demo\ndescription: "does work"\npaths: [a #bar]\n---\n\n# demo\n',
    }, dir => {
      const outcome = phaseCheck.run({ repoRoot: dir });
      assert.strictEqual(outcome.ok, false, outcome.details);
    });
    withBundle({
      demo: '---\nname: demo\ndescription: "does work"\nmetadata: { a: foo #bar }\n---\n\n# demo\n',
    }, dir => {
      const outcome = phaseCheck.run({ repoRoot: dir });
      assert.strictEqual(outcome.ok, false, outcome.details);
    });
  });

  t('review-10 F1 empty sequence hash items fail the oracle and run(); nested seq comments pass', () => {
    const caught = [
      ['metadata:\n  tags:\n    - #123', 'metadata'],
      ['metadata:\n  tags:\n    - #123 extra', 'metadata'],
      ['paths:\n  - #123', 'paths'],
      ['metadata:\n  tags:\n    - foo #bar', 'metadata'],
    ];
    for (const [fm, key] of caught) {
      assert.strictEqual(phaseCheck.unquotedHashFootgun(fm), key, fm);
    }
    assert.strictEqual(phaseCheck.unquotedHashFootgun('paths:\n  - # comment\n    a'), null);
    expectFail({
      demo: '---\nname: demo\ndescription: "does work"\nmetadata:\n  tags:\n    - #123\n---\n\n# demo\n',
    }, "skills/demo/SKILL.md: unquoted YAML # in 'metadata'");
    expectFail({
      demo: '---\nname: demo\ndescription: "does work"\nmetadata:\n  tags:\n    - #123 extra\n---\n\n# demo\n',
    }, "skills/demo/SKILL.md: unquoted YAML # in 'metadata'");
    withBundle({
      demo: '---\nname: demo\ndescription: "does work"\npaths:\n  - # comment\n    a\n---\n\n# demo\n',
    }, dir => {
      const outcome = phaseCheck.run({ repoRoot: dir });
      assert.strictEqual(outcome.ok, true, outcome.details);
    });
    const tmp = fs.mkdtempSync(path.join('/tmp', 'ecc-validate-f1-seq-'));
    try {
      fs.mkdirSync(path.join(tmp, 'skills', 'demo'), { recursive: true });
      fs.writeFileSync(path.join(tmp, 'skills', 'demo', 'SKILL.md'),
        '---\nname: demo\ndescription: "does work"\nmetadata:\n  tags:\n    - #123\n---\n\n# demo\n');
      const failures = [];
      validateSkills(tmp, msg => failures.push(msg));
      assert.ok(failures.some(msg => msg.includes("unquoted YAML # in 'metadata'")), failures.join(' | '));
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  t('review-11 F1 F2 sibling empty seq hash items and nested comment variants', () => {
    assert.strictEqual(phaseCheck.unquotedHashFootgun('paths:\n  - #123\n  - b'), 'paths');
    assert.strictEqual(phaseCheck.unquotedHashFootgun('paths:\n  - #123\nother: 1'), 'paths');
    assert.strictEqual(phaseCheck.unquotedHashFootgun('paths:\n  - # comment\n    # second comment\n    a'), null);
    assert.strictEqual(phaseCheck.unquotedHashFootgun('paths:\n  - #123\n    # only nested comment'), 'paths');
    assert.strictEqual(phaseCheck.unquotedHashFootgun('paths:\n  - # comment\n\n    a'), null);
    assert.strictEqual(phaseCheck.unquotedHashFootgun('paths:\n  - # comment\n    \n    a'), null);
    const sibling = '---\nname: demo\ndescription: "does work"\nmetadata:\n  tags:\n    - #123\n    - b\n---\n\n# demo\n';
    withBundle({ demo: sibling }, dir => {
      const outcome = phaseCheck.run({ repoRoot: dir });
      assert.strictEqual(outcome.ok, false, outcome.details);
      assert.ok(outcome.details.includes('unquoted YAML #'), outcome.details);
      assert.ok(outcome.details.includes("unquoted YAML # in 'metadata'"), outcome.details);
    });
    const pathsSibling = '---\nname: demo\ndescription: "does work"\npaths:\n  - #123\n  - b\n---\n\n# demo\n';
    const tmp = fs.mkdtempSync(path.join('/tmp', 'ecc-validate-f1-sibling-'));
    try {
      fs.mkdirSync(path.join(tmp, 'skills', 'demo'), { recursive: true });
      fs.writeFileSync(path.join(tmp, 'skills', 'demo', 'SKILL.md'), pathsSibling);
      const failures = [];
      validateSkills(tmp, msg => failures.push(msg));
      assert.ok(failures.some((m) => m.includes("unquoted YAML #")), failures.join(' | '));
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
    const tmpMeta = fs.mkdtempSync(path.join('/tmp', 'ecc-validate-f1-sibling-meta-'));
    try {
      fs.mkdirSync(path.join(tmpMeta, 'skills', 'demo'), { recursive: true });
      fs.writeFileSync(path.join(tmpMeta, 'skills', 'demo', 'SKILL.md'), sibling);
      const failures = [];
      validateSkills(tmpMeta, msg => failures.push(msg));
      assert.ok(failures.some((m) => m.includes("unquoted YAML #")), failures.join(' | '));
    } finally {
      fs.rmSync(tmpMeta, { recursive: true, force: true });
    }
  });

  t('run fails closed when SKILL.md is unreadable', () => {
    if (!(process.getuid && process.getuid() === 0)) {
    withBundle({
      demo: validSkill('demo'),
    }, (dir, bundle) => {
      const md = path.join(bundle, 'skills', 'demo', 'SKILL.md');
      try {
        fs.chmodSync(md, 0);
        const outcome = phaseCheck.run({ repoRoot: dir });
        assert.strictEqual(outcome.ok, false, outcome.details);
        assert.strictEqual(outcome.details, 'skills/demo/SKILL.md: unreadable SKILL.md (EACCES)');
      } finally {
        fs.chmodSync(md, 0o644);
      }
    });
    }
    withBundle({
      demo: validSkill('demo'),
    }, (dir, bundle) => {
      const md = path.join(bundle, 'skills', 'demo', 'SKILL.md');
      const orig = fs.readFileSync;
      fs.readFileSync = function patchedRead(p, ...rest) {
        if (String(p) === md) {
          throw new Error('simulated skill read failure');
        }
        return orig.call(fs, p, ...rest);
      };
      try {
        const outcome = phaseCheck.run({ repoRoot: dir });
        assert.strictEqual(outcome.ok, false, outcome.details);
        assert.strictEqual(outcome.details, 'skills/demo/SKILL.md: unreadable SKILL.md (simulated skill read failure)');
      } finally {
        fs.readFileSync = orig;
      }
    });
  });

  t('mutation: validateSkills, inherited keys, symlink order, and CLI output', () => {
    const protoDoc = Object.create({ 'argument-hint': 1, paths: [], metadata: [], 'disable-model-invocation': 'yes', 'user-invocable': 'no' });
    protoDoc.name = 'demo';
    protoDoc.description = 'does work';
    const inherited = [];
    validateSkillFrontmatterDoc(protoDoc, 'demo', msg => inherited.push(msg));
    assert.deepStrictEqual(inherited, []);

    const failures = [];
    validateSkillFrontmatterDoc({ name: 'demo', description: 'does work', 'argument-hint': 'ok' }, 'demo', msg => failures.push(msg));
    validateSkillFrontmatterDoc({ name: 'demo', description: 'does work', 'disable-model-invocation': true, 'user-invocable': false }, 'demo', msg => failures.push(msg));
    validateSkillFrontmatterDoc({ name: 'demo', description: 'does work', paths: '**/*.js' }, 'demo', msg => failures.push(msg));
    validateSkillFrontmatterDoc({ name: 'demo', description: 'does work', metadata: { a: 1 } }, 'demo', msg => failures.push(msg));
    assert.deepStrictEqual(failures, []);

    const tmp = fs.mkdtempSync(path.join('/tmp', 'ecc-validate-mut-'));
    try {
      fs.mkdirSync(path.join(tmp, 'skills', 'demo'), { recursive: true });
      fs.writeFileSync(path.join(tmp, 'skills', 'demo', 'SKILL.md'), '---\nname: demo\ndescription: "does work"\n---\n\n# demo\n');
      const skillFails = [];
      assert.strictEqual(validateSkills(tmp, msg => skillFails.push(msg)), 1);
      assert.deepStrictEqual(skillFails, []);

      fs.writeFileSync(path.join(tmp, 'skills', 'demo', 'SKILL.md'), '---\nname: demo\ndescription: "does work"\n---\n\n# demo\n');
      const origLstat = fs.lstatSync;
      fs.lstatSync = function patched(p, ...rest) {
        if (String(p).endsWith(`${path.sep}SKILL.md`) || String(p).endsWith('/SKILL.md')) {
          const err = new Error('simulated');
          err.code = 'EACCES';
          throw err;
        }
        return origLstat.call(fs, p, ...rest);
      };
      try {
        const unread = [];
        validateSkills(tmp, msg => unread.push(msg));
        assert.deepStrictEqual(unread, ['skill SKILL.md unreadable: skills/demo (EACCES)']);
      } finally {
        fs.lstatSync = origLstat;
      }
      fs.lstatSync = function patchedNoCode(p, ...rest) {
        if (String(p).endsWith(`${path.sep}SKILL.md`) || String(p).endsWith('/SKILL.md')) {
          throw new Error('no-code');
        }
        return origLstat.call(fs, p, ...rest);
      };
      try {
        const unread = [];
        validateSkills(tmp, msg => unread.push(msg));
        assert.deepStrictEqual(unread, ['skill SKILL.md unreadable: skills/demo (no-code)']);
      } finally {
        fs.lstatSync = origLstat;
      }

      fs.symlinkSync('missing-z', path.join(tmp, 'z-link'));
      fs.symlinkSync('missing-a', path.join(tmp, 'a-link'));
      const ordered = findBundleSymlinks(tmp);
      assert.deepStrictEqual(ordered, ['a-link', 'z-link']);

      const deniedDir = path.join(tmp, 'locked');
      fs.mkdirSync(deniedDir);
      fs.chmodSync(deniedDir, 0);
      try {
        assert.deepStrictEqual(findBundleSymlinks(tmp).includes('locked'), false);
      } finally {
        fs.chmodSync(deniedDir, 0o755);
      }

      const vanish = path.join(tmp, 'vanish.md');
      fs.writeFileSync(vanish, 'x');
      const orig = fs.lstatSync;
      fs.lstatSync = function patchedVanish(p, ...rest) {
        if (String(p).endsWith(`${path.sep}vanish.md`) || String(p).endsWith('/vanish.md')) {
          const err = new Error('gone');
          err.code = 'ENOENT';
          throw err;
        }
        return orig.call(fs, p, ...rest);
      };
      try {
        assert.ok(!findBundleSymlinks(tmp).includes('vanish.md'));
      } finally {
        fs.lstatSync = orig;
      }
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }

    assert.strictEqual(pluginRootFromArgv(['--root', '/tmp/ecc-root-a']), require('path').resolve('/tmp/ecc-root-a'));
    assert.strictEqual(pluginRootFromArgv(['x', '--root=/tmp/ecc-root-b']), require('path').resolve('/tmp/ecc-root-b'));
    assert.throws(() => pluginRootFromArgv(['--root']), /Missing --root value/);

    const ok = spawnSync(process.execPath, [path.join(REPO_ROOT, 'scripts', 'cursor-plugin', 'validate.js')], {
      encoding: 'utf8',
      cwd: REPO_ROOT,
    });
    if (fs.existsSync(path.join(REPO_ROOT, 'build', 'cursor-plugin', 'everything-grok-build', 'README.md'))) {
      assert.strictEqual(ok.status, 0, ok.stderr);
      assert.strictEqual(String(ok.stdout).trim().split('\n')[0], 'everything-grok-build validate: agents 72, commands 107, skills 308, rules 99');
      assert.strictEqual(String(ok.stdout).trim().split('\n').pop(), 'validate OK (0 warning(s))');
    }

    const badRoot = fs.mkdtempSync(path.join('/tmp', 'ecc-validate-cli-fail-'));
    try {
      const ran = spawnSync(process.execPath, [path.join(REPO_ROOT, 'scripts', 'cursor-plugin', 'validate.js'), '--root', badRoot], {
        encoding: 'utf8',
        cwd: REPO_ROOT,
      });
      assert.strictEqual(ran.status, 1, ran.stderr);
      assert.ok(String(ran.stderr).includes('validate FAILED:'), ran.stderr);
      assert.ok(/validate FAILED: \d+ failure\(s\), 0 warning\(s\)/.test(ran.stderr), ran.stderr);
    } finally {
      fs.rmSync(badRoot, { recursive: true, force: true });
    }

    const missingReadme = fs.mkdtempSync(path.join('/tmp', 'ecc-validate-noreadme2-'));
    try {
      const bundle = path.join(REPO_ROOT, 'build', 'cursor-plugin', 'everything-grok-build');
      if (fs.existsSync(path.join(bundle, 'README.md'))) {
        fs.cpSync(bundle, missingReadme, { recursive: true });
        fs.unlinkSync(path.join(missingReadme, 'README.md'));
        const ran = spawnSync(process.execPath, [path.join(REPO_ROOT, 'scripts', 'cursor-plugin', 'validate.js'), '--root', missingReadme], {
          encoding: 'utf8',
          cwd: REPO_ROOT,
        });
        assert.strictEqual(ran.status, 1);
        assert.ok(String(ran.stderr).includes('README.md missing'), ran.stderr);
        assert.ok(String(ran.stdout).includes('everything-grok-build validate: agents '), ran.stdout);
      }
    } finally {
      fs.rmSync(missingReadme, { recursive: true, force: true });
    }
  });

  console.log(`\n=== ${passed} passed, ${failed} failed ===\n`);
  process.exit(failed > 0 ? 1 : 0);
}

runTests();
