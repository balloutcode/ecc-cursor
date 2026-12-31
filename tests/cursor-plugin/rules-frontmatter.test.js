/**
 * Phase-check rules-frontmatter and rules phase profile smoke tests.
 *
 * Run with: node tests/cursor-plugin/rules-frontmatter.test.js
 */

'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { loadPhaseProfile } = require('../../scripts/lib/cursor-plugin/verify');
const phaseCheck = require('../../scripts/lib/cursor-plugin/phase-checks/rules-frontmatter');

const REPO_ROOT = path.resolve(__dirname, '..', '..');
const RULES_DIR = ['build', 'cursor-plugin', 'everything-grok-build', 'rules'];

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

function withRulesDir(files, fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ecc-rules-fm-'));
  const rulesPath = path.join(dir, ...RULES_DIR);
  fs.mkdirSync(rulesPath, { recursive: true });
  for (const [name, body] of Object.entries(files)) {
    fs.writeFileSync(path.join(rulesPath, name), body);
  }
  try {
    return fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function withRulesOrder(files, order, fn) {
  const real = fs.readdirSync;
  return withRulesDir(files, dir => {
    fs.readdirSync = function (dirPath, opts) {
      const names = real.call(fs, dirPath, opts);
      if (path.basename(dirPath) === 'rules') return order.slice();
      return names;
    };
    try {
      return fn(dir);
    } finally {
      fs.readdirSync = real;
    }
  });
}

function validRule(globsCanon) {
  const globsLine = globsCanon ? `globs: "${globsCanon}"\n` : '';
  return `---\ndescription: "x"\n${globsLine}alwaysApply: ${globsCanon ? 'false' : 'true'}\n---\n\n# body\n`;
}

function runTests() {
  console.log('\n=== rules-frontmatter phase-check ===\n');
  let passed = 0;
  let failed = 0;
  const t = (name, fn) => (test(name, fn) ? passed++ : failed++);

  t('rules phase profile: no extends, bundle allow rules/**, checks include rules-frontmatter', () => {
    const profile = loadPhaseProfile('rules');
    assert.strictEqual(profile.id, 'rules');
    assert.strictEqual(profile.extends, null);
    assert.strictEqual(profile.bundleDiff.mode, 'allow');
    assert.deepStrictEqual(profile.bundleDiff.paths, ['rules/**']);
    const ids = (profile.checks || []).map(c => c.id);
    assert.ok(ids.includes('review-ledger'));
    assert.ok(ids.includes('rules-frontmatter'));
  });

  t('current.json points at rules phase', () => {
    const cur = JSON.parse(fs.readFileSync(
      path.join(REPO_ROOT, 'cursor-plugin', 'maps', 'phases', 'current.json'),
      'utf8'
    ));
    assert.strictEqual(cur.phase, 'rules');
  });

  t('run rejects a missing, null, empty, or non-string repoRoot', () => {
    const message = 'rules-frontmatter: ctx.repoRoot must be a non-empty string';
    for (const ctx of [{}, { repoRoot: null }, { repoRoot: '' }, { repoRoot: 1 }]) {
      assert.throws(
        () => phaseCheck.run(ctx),
        { name: 'TypeError', message },
        JSON.stringify(ctx)
      );
    }
  });

  t('phase-check passes on live build rules', () => {
    const outcome = phaseCheck.run({ repoRoot: REPO_ROOT });
    assert.strictEqual(outcome.ok, true, outcome.details);
    assert.match(outcome.details, /rules=99/);
    assert.match(outcome.details, /globs=91/);
    assert.match(outcome.details, /canonical=91/);
    assert.match(outcome.details, /alwaysApply=8/);
  });

  t('synthetic: flow-array globs fails canonical check', () => {
    withRulesDir({
      'bad.mdc': '---\ndescription: "x"\nglobs: ["a","b"]\nalwaysApply: false\n---\n\n',
    }, dir => {
      const outcome = phaseCheck.run({ repoRoot: dir });
      assert.strictEqual(outcome.ok, false);
      assert.strictEqual(outcome.details, 'bad.mdc: globs line not canonical (expected globs: "a,b")');
    });
  });

  t('synthetic: space after comma in globs line fails', () => {
    withRulesDir({
      'bad.mdc': '---\ndescription: "x"\nglobs: "a, b"\nalwaysApply: false\n---\n\n',
    }, dir => {
      const outcome = phaseCheck.run({ repoRoot: dir });
      assert.strictEqual(outcome.ok, false);
      assert.strictEqual(outcome.details, 'bad.mdc: globs line not canonical (expected globs: "a,b")');
    });
  });

  t('synthetic: globs on alwaysApply true fails', () => {
    withRulesDir({
      'bad.mdc': '---\ndescription: "x"\nglobs: "a"\nalwaysApply: true\n---\n\n',
    }, dir => {
      const outcome = phaseCheck.run({ repoRoot: dir });
      assert.strictEqual(outcome.ok, false);
      assert.strictEqual(outcome.details, 'bad.mdc: alwaysApply true must not include globs');
    });
  });

  t('synthetic: broken YAML fails', () => {
    withRulesDir({
      'bad.mdc': '---\ndescription: [unclosed\nglobs: "a"\nalwaysApply: false\n---\n\n',
    }, dir => {
      const outcome = phaseCheck.run({ repoRoot: dir });
      assert.strictEqual(outcome.ok, false);
      assert.strictEqual(outcome.details, 'bad.mdc: invalid YAML frontmatter');
    });
  });

  t('synthetic: valid canonical passes single-file check', () => {
    withRulesDir({
      'ok.mdc': validRule('**/*.ts'),
      'README.md': 'not a rule {\n',
      'README.mdc.bak': '---\nbroken\n',
      'x.MDC': '!!!\n',
    }, dir => {
      const outcome = phaseCheck.run({ repoRoot: dir });
      assert.strictEqual(outcome.ok, true, outcome.details);
      assert.strictEqual(outcome.details, 'rules=1 globs=1 canonical=1 alwaysApply=0');
    });
    withRulesDir({
      'ok.mdc': '---\ndescription: "x"\n# globs: "b"\nglobs: "a"\nalwaysApply: false\n---\n',
    }, dir => {
      const outcome = phaseCheck.run({ repoRoot: dir });
      assert.strictEqual(outcome.ok, true, outcome.details);
      assert.strictEqual(outcome.details, 'rules=1 globs=1 canonical=1 alwaysApply=0');
    });
    withRulesDir({
      'ok.mdc': '---\ndescription: "x"\nalwaysApply: true\n---\n\n',
    }, dir => {
      const outcome = phaseCheck.run({ repoRoot: dir });
      assert.strictEqual(outcome.ok, true, outcome.details);
      assert.strictEqual(outcome.details, 'rules=1 globs=0 canonical=0 alwaysApply=1');
    });
  });

  t('synthetic: empty rules tree fails (not ok:true)', () => {
    withRulesDir({}, dir => {
      const outcome = phaseCheck.run({ repoRoot: dir });
      assert.strictEqual(outcome.ok, false);
      assert.strictEqual(outcome.details, 'no built rules under build/cursor-plugin/everything-grok-build/rules');
    });
    const bare = fs.mkdtempSync(path.join(os.tmpdir(), 'ecc-rules-fm-bare-'));
    try {
      const outcome = phaseCheck.run({ repoRoot: bare });
      assert.strictEqual(outcome.ok, false);
      assert.strictEqual(outcome.details, 'no built rules under build/cursor-plugin/everything-grok-build/rules');
    } finally {
      fs.rmSync(bare, { recursive: true, force: true });
    }
  });

  t('synthetic: missing frontmatter fails with filename', () => {
    withRulesDir({
      'bad.mdc': '# no frontmatter\n',
    }, dir => {
      const outcome = phaseCheck.run({ repoRoot: dir });
      assert.strictEqual(outcome.ok, false);
      assert.strictEqual(outcome.details, 'bad.mdc: missing frontmatter');
    });
  });

  t('synthetic: frontmatter guard details', () => {
    const rows = [
      ['---\nnull\n---\n', 'bad.mdc: frontmatter must be a mapping'],
      ['---\n123\n---\n', 'bad.mdc: frontmatter must be a mapping'],
      ['---\n- a\n---\n', 'bad.mdc: frontmatter must be a mapping'],
      ['---\ndescription: "x"\nalwaysApply: false\n---\n', 'bad.mdc: alwaysApply false requires globs'],
      ['---\ndescription: ""\nglobs: "a"\nalwaysApply: false\n---\n', 'bad.mdc: description must be a non-empty string'],
      ['---\nalwaysApply: false\nglobs: "a"\n---\n', 'bad.mdc: description must be a non-empty string'],
      ['---\ndescription: "x"\nglobs: "a"\nalwaysApply: "false"\n---\n', 'bad.mdc: alwaysApply must be boolean'],
      ['---\ndescription: "x"\nglobs : "a"\nalwaysApply: false\n---\n', 'bad.mdc: globs line not canonical (expected globs: "a")'],
      ['---\ndescription: "x"\nglobs: ""\nalwaysApply: true\n---\n', 'bad.mdc: alwaysApply true must not include globs'],
      ['---\ndescription: "x"\nglobs: null\nalwaysApply: true\n---\n', 'bad.mdc: alwaysApply true must not include globs'],
      ['---\ndescription: "x"\nglobs: "a"\nalwaysApply: True\n---\n', 'bad.mdc: alwaysApply must be boolean'],
      ['---\ndescription: "x"\nglobs: "*.ts"\n---\n', 'bad.mdc: alwaysApply must be boolean'],
      ['---\ndescription: 123\nglobs: "a"\nalwaysApply: false\n---\n', 'bad.mdc: description must be a non-empty string'],
      ['---\ndescription: {"a": 1}\nglobs: "a"\nalwaysApply: false\n---\n', 'bad.mdc: description must be a non-empty string'],
      ['---\ndescription: "   "\nglobs: "a"\nalwaysApply: false\n---\n', 'bad.mdc: description must be a non-empty string'],
      ['---\ndescription: "x"\nalwaysApply: "false"\n---\n', 'bad.mdc: alwaysApply must be boolean'],
      ['---\ndescription: "x"\nglobs: "a"\nalwaysApply: 0\n---\n', 'bad.mdc: alwaysApply must be boolean'],
      ['---\ndescription: "x"\nglobs: []\nalwaysApply: false\n---\n', 'bad.mdc: globs: empty flow array'],
      ['---\ndescription: "x"\n"globs": "*.ts"\nalwaysApply: false\n---\n', 'bad.mdc: globs must be a non-empty string list'],
      ['---\ndescription: "x"\nglobs: [1]\nalwaysApply: false\n---\n', 'bad.mdc: globs: flow array elements must be strings'],
      ['---\ndescription: "x"\nglobs: "a,,b"\nalwaysApply: false\n---\n', 'bad.mdc: globs: empty comma-separated element'],
      ['---\ndescription: "x"\nglobs:\nalwaysApply: false\n---\n', 'bad.mdc: globs: empty value'],
      ['---\ndescription: "x"\nglobs: x\nalwaysApply: false\n---\n', 'bad.mdc: globs line not canonical (expected globs: "x")'],
      ['---\ndescription: "x"\n# globs: "a"\nglobs: ["a"]\nalwaysApply: false\n---\n', 'bad.mdc: globs line not canonical (expected globs: "a")'],
      ['---\ndescription: "x"\n# globs: "a"\nglobs:  "a"\nalwaysApply: false\n---\n', 'bad.mdc: globs line not canonical (expected globs: "a")'],
      ['---\ndescription: "x"\n#globs: "a"\n  globs: "a"\nalwaysApply: false\n---\n', 'bad.mdc: invalid YAML frontmatter'],
      ['---\ndescription: "x"\nglobs: "a"\nglobs: "b"\nalwaysApply: false\n---\n', 'bad.mdc: invalid YAML frontmatter'],
    ];
    for (const [body, details] of rows) {
      withRulesDir({ 'bad.mdc': body }, dir => {
        let outcome;
        assert.doesNotThrow(() => {
          outcome = phaseCheck.run({ repoRoot: dir });
        }, details);
        assert.strictEqual(outcome.ok, false, details);
        assert.strictEqual(outcome.details, details);
      });
    }
    const ordered = [
      [
        { 'z.mdc': '# z\n', 'a.mdc': '# a\n' },
        ['z.mdc', 'a.mdc'],
        'a.mdc: missing frontmatter',
      ],
      [
        { 'c.mdc': '# c\n', 'a.mdc': '# a\n', 'b.mdc': '# b\n' },
        ['c.mdc', 'a.mdc', 'b.mdc'],
        'a.mdc: missing frontmatter',
      ],
      [
        {
          'a.mdc': '---\ndescription: "x"\nalwaysApply: true\n---\n',
          'b.mdc': '# no\n',
        },
        ['a.mdc', 'b.mdc'],
        'b.mdc: missing frontmatter',
      ],
    ];
    for (const [files, order, details] of ordered) {
      withRulesOrder(files, order, dir => {
        const outcome = phaseCheck.run({ repoRoot: dir });
        assert.strictEqual(outcome.ok, false, details);
        assert.strictEqual(outcome.details, details);
      });
    }
  });

  t('synthetic: description date stays string in phase-check', () => {
    withRulesDir({
      'ok.mdc': '---\ndescription: 2026-01-01\nglobs: "a"\nalwaysApply: false\n---\n\n',
    }, dir => {
      const outcome = phaseCheck.run({ repoRoot: dir });
      assert.strictEqual(outcome.ok, true, outcome.details);
    });
  });

  t('synthetic: flow single glob with comma fails emit (globs: ["a,b"])', () => {
    withRulesDir({
      'bad.mdc': '---\ndescription: "x"\nglobs: ["a,b"]\nalwaysApply: false\n---\n\n',
    }, dir => {
      const outcome = phaseCheck.run({ repoRoot: dir });
      assert.strictEqual(outcome.ok, false);
      assert.strictEqual(
        outcome.details,
        'bad.mdc: rule: glob contains comma outside braces: a,b'
      );
    });
  });

  console.log(`\n=== ${passed} passed, ${failed} failed ===\n`);
  process.exit(failed > 0 ? 1 : 0);
}

runTests();