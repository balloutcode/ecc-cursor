'use strict';

const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('child_process');
const fs = require('fs');
const path = require('path');

const { validateRules, validateSkills } = require('../../scripts/cursor-plugin/validate');

const REPO_ROOT = path.resolve(__dirname, '..', '..');
const VALIDATE_JS = path.join(REPO_ROOT, 'scripts', 'cursor-plugin', 'validate.js');
const BUNDLE_REL = ['build', 'cursor-plugin', 'everything-grok-build'];
const temps = [];
let passed = 0;
let failed = 0;
const started = Date.now();

function t(name, fn) {
  test(name, async () => {
    try {
      await fn();
      passed += 1;
    } catch (err) {
      failed += 1;
      throw err;
    }
  });
}

function validAgent(name) {
  return `---\nname: ${name}\ndescription: reviews code\nmodel: inherit\n---\n\n# ${name}\n`;
}

function validCommand(name) {
  return `---\nname: ${name}\ndescription: does work\n---\n\n# ${name}\n`;
}

function validSkill(name) {
  return `---\nname: ${name}\ndescription: skill\n---\n\n# ${name}\n`;
}

function validRule(title) {
  return `---\ndescription: "x"\nalwaysApply: true\n---\n\n# ${title}\n`;
}

function withBundle(fn) {
  const dir = fs.mkdtempSync(path.join('/tmp', 'ecc-ve-'));
  temps.push(dir);
  const bundle = path.join(dir, ...BUNDLE_REL);
  fs.mkdirSync(path.join(bundle, '.cursor-plugin'), { recursive: true });
  fs.mkdirSync(path.join(bundle, 'agents'), { recursive: true });
  fs.mkdirSync(path.join(bundle, 'commands'), { recursive: true });
  fs.mkdirSync(path.join(bundle, 'skills', 'demo'), { recursive: true });
  fs.mkdirSync(path.join(bundle, 'rules', 'nested'), { recursive: true });
  fs.writeFileSync(path.join(bundle, '.cursor-plugin', 'plugin.json'), JSON.stringify({
    name: 'ecc-cursor',
    author: { name: 'ECC' },
    rules: 'rules',
    agents: 'agents',
    skills: 'skills',
    commands: 'commands',
  }));
  fs.writeFileSync(path.join(bundle, 'README.md'), '# ecc\n');
  fs.writeFileSync(path.join(bundle, 'LICENSE'), 'MIT\n');
  fs.writeFileSync(path.join(bundle, 'agents', 'ecc-architect.md'), validAgent('ecc-architect'));
  fs.writeFileSync(path.join(bundle, 'commands', 'ecc-plan.md'), validCommand('ecc-plan'));
  fs.writeFileSync(path.join(bundle, 'skills', 'demo', 'SKILL.md'), validSkill('demo'));
  fs.writeFileSync(path.join(bundle, 'rules', 'ok.mdc'), validRule('ok'));
  fs.writeFileSync(path.join(bundle, 'rules', 'nested', 'n.mdc'), validRule('nested'));
  return fn(bundle);
}

function runCli(bundle) {
  return spawnSync(process.execPath, [VALIDATE_JS, '--root', bundle], {
    encoding: 'utf8',
    cwd: REPO_ROOT,
  });
}

function assertFailClosed(r, needle) {
  const text = `${r.stdout}${r.stderr}`;
  assert.equal(r.status, 1, text);
  assert.match(text, new RegExp(` {2}FAIL: ${needle}`));
  assert.doesNotMatch(text, /^EACCES: permission denied/m);
}

function chmodCase(rel, restore, needle) {
  withBundle(bundle => {
    const target = path.join(bundle, ...rel);
    fs.chmodSync(target, 0);
    try {
      assertFailClosed(runCli(bundle), needle);
    } finally {
      fs.chmodSync(target, restore);
    }
  });
}

t('validate CLI chmod 000 files and dirs emit structured FAIL EACCES', () => {
  if (process.getuid && process.getuid() === 0) return;
  chmodCase(['agents', 'ecc-architect.md'], 0o644, 'agents/ecc-architect\\.md: unreadable \\(EACCES\\)');
  chmodCase(['commands', 'ecc-plan.md'], 0o644, 'commands/ecc-plan\\.md: unreadable \\(EACCES\\)');
  chmodCase(['rules', 'ok.mdc'], 0o644, 'rules/ok\\.mdc: unreadable \\(EACCES\\)');
  chmodCase(['rules', 'nested', 'n.mdc'], 0o644, 'rules/nested/n\\.mdc: unreadable \\(EACCES\\)');
  chmodCase(['agents'], 0o755, 'agents/: unreadable \\(EACCES\\)');
  chmodCase(['commands'], 0o755, 'commands/: unreadable \\(EACCES\\)');
  chmodCase(['rules'], 0o755, 'rules: unreadable \\(EACCES\\)');
  chmodCase(['rules', 'nested'], 0o755, 'rules/nested: unreadable \\(EACCES\\)');
  chmodCase(['skills'], 0o755, 'skills/: unreadable \\(EACCES\\)');
  chmodCase(['skills', 'demo'], 0o755, 'skills/demo: unreadable \\(EACCES\\)');
  withBundle(bundle => {
    const skills = path.join(bundle, 'skills');
    fs.chmodSync(skills, 0);
    try {
      const text = `${runCli(bundle).stdout}${runCli(bundle).stderr}`;
      assert.match(text, /skills 0/);
    } finally {
      fs.chmodSync(skills, 0o755);
    }
  });
});


t('validateSkills and validateRules report exact unreadable paths', () => {
  if (process.getuid && process.getuid() === 0) return;
  withBundle(bundle => {
    const skills = path.join(bundle, 'skills');
    fs.chmodSync(skills, 0);
    const fails = [];
    try {
      assert.equal(validateSkills(bundle, msg => fails.push(msg)), 0);
      assert.deepEqual(fails, ['skills/: unreadable (EACCES)']);
    } finally {
      fs.chmodSync(skills, 0o755);
    }
  });
  withBundle(bundle => {
    const demo = path.join(bundle, 'skills', 'demo');
    fs.chmodSync(demo, 0);
    const fails = [];
    try {
      assert.equal(validateSkills(bundle, msg => fails.push(msg)), 1);
      assert.deepEqual(fails, ['skills/demo: unreadable (EACCES)']);
    } finally {
      fs.chmodSync(demo, 0o755);
    }
  });
  withBundle(bundle => {
    const rule = path.join(bundle, 'rules', 'ok.mdc');
    fs.chmodSync(rule, 0);
    const fails = [];
    try {
      validateRules(bundle, msg => fails.push(msg));
      assert.deepEqual(fails, ['rules/ok.mdc: unreadable (EACCES)']);
    } finally {
      fs.chmodSync(rule, 0o644);
    }
  });
  withBundle(bundle => {
    const nested = path.join(bundle, 'rules', 'nested', 'n.mdc');
    fs.chmodSync(nested, 0);
    const fails = [];
    try {
      validateRules(bundle, msg => fails.push(msg));
      assert.deepEqual(fails, ['rules/nested/n.mdc: unreadable (EACCES)']);
    } finally {
      fs.chmodSync(nested, 0o644);
    }
  });
});


t('validateSkills sorts entries and keeps error codes or messages', () => {
  withBundle(bundle => {
    fs.mkdirSync(path.join(bundle, 'skills', 'zeta'));
    fs.mkdirSync(path.join(bundle, 'skills', 'alpha'));
    fs.writeFileSync(path.join(bundle, 'skills', 'zeta', 'SKILL.md'), validSkill('zeta'));
    fs.writeFileSync(path.join(bundle, 'skills', 'alpha', 'SKILL.md'), validSkill('alpha'));
    fs.unlinkSync(path.join(bundle, 'skills', 'zeta', 'SKILL.md'));
    fs.unlinkSync(path.join(bundle, 'skills', 'alpha', 'SKILL.md'));
    const skills = path.join(bundle, 'skills');
    const orig = fs.readdirSync;
    fs.readdirSync = (p, ...rest) => {
      const out = orig(p, ...rest);
      if (p === skills && rest[0] && rest[0].withFileTypes) return out.slice().reverse();
      return out;
    };
    const fails = [];
    try {
      validateSkills(bundle, msg => fails.push(msg));
    } finally {
      fs.readdirSync = orig;
    }
    assert.deepEqual(fails, [
      'skill without SKILL.md: skills/alpha',
      'skill without SKILL.md: skills/zeta',
    ]);
  });
  withBundle(bundle => {
    const skills = path.join(bundle, 'skills');
    const demo = path.join(skills, 'demo');
    const orig = fs.readdirSync;
    fs.readdirSync = (p, ...rest) => {
      if (p === skills) throw new Error('skills-no-code');
      if (p === demo) throw new Error('demo-no-code');
      return orig(p, ...rest);
    };
    const fails = [];
    try {
      assert.equal(validateSkills(bundle, msg => fails.push(msg)), 0);
      assert.deepEqual(fails, ['skills/: unreadable (skills-no-code)']);
    } finally {
      fs.readdirSync = orig;
    }
    fs.readdirSync = (p, ...rest) => {
      if (p === demo) throw new Error('demo-no-code');
      return orig(p, ...rest);
    };
    fails.length = 0;
    try {
      validateSkills(bundle, msg => fails.push(msg));
      assert.deepEqual(fails, ['skills/demo: unreadable (demo-no-code)']);
    } finally {
      fs.readdirSync = orig;
    }
  });
  withBundle(bundle => {
    const rule = path.join(bundle, 'rules', 'ok.mdc');
    const orig = fs.readFileSync;
    fs.readFileSync = (p, ...rest) => {
      if (p === rule) throw new Error('rule-no-code');
      return orig(p, ...rest);
    };
    const fails = [];
    try {
      validateRules(bundle, msg => fails.push(msg));
      assert.deepEqual(fails, ['rules/ok.mdc: unreadable (rule-no-code)']);
    } finally {
      fs.readFileSync = orig;
    }
  });
});

after(() => {
  for (const dir of temps) {
    try { fs.chmodSync(dir, 0o755); } catch { /* ignore */ }
    fs.rmSync(dir, { recursive: true, force: true });
  }
  const elapsed = Date.now() - started;
  console.log(`Passed: ${passed}, Failed: ${failed}`);
  if (elapsed > 3000) {
    console.error(`unit tests exceeded 3s: ${elapsed}ms`);
    process.exitCode = 1;
  }
});
