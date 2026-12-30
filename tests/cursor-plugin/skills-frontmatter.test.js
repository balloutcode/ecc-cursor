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
const { findBundleSymlinks } = require('../../scripts/cursor-plugin/validate');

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
      assert.strictEqual(outcome.details, 'no built plugin under build/cursor-plugin/ecc-cursor');
    } finally {
      fs.rmSync(missing, { recursive: true, force: true });
    }
    withBundle({}, dir => {
      const outcome = phaseCheck.run({ repoRoot: dir });
      assert.strictEqual(outcome.ok, false);
      assert.strictEqual(outcome.details, 'no built skills under build/cursor-plugin/ecc-cursor/skills');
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
      assert.strictEqual(outcome.details, 'no built skills under build/cursor-plugin/ecc-cursor/skills');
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
      assert.strictEqual(outcome.details, 'no built plugin under build/cursor-plugin/ecc-cursor');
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

  console.log(`\n=== ${passed} passed, ${failed} failed ===\n`);
  process.exit(failed > 0 ? 1 : 0);
}

runTests();
