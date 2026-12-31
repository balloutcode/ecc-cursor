'use strict';

const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('child_process');
const fs = require('fs');
const path = require('path');
const phaseCheck = require('../../scripts/lib/cursor-plugin/phase-checks/agents-commands');
const { inspectPlugin, AGENT_KEYS, COMMAND_KEYS } = require('../../scripts/lib/cursor-plugin/agents-commands');
const C = require('../../scripts/lib/cursor-plugin/commands');
const S = require('../../scripts/lib/cursor-plugin/skills');
const { loadPhaseProfile } = require('../../scripts/lib/cursor-plugin/verify');

const REPO_ROOT = path.resolve(__dirname, '..', '..');
const BUNDLE_REL = ['build', 'cursor-plugin', 'ecc-cursor'];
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


function validAgent(name, extra) {
  const more = extra ? `${extra}\n` : '';
  return `---\nname: ${name}\ndescription: reviews code\nmodel: inherit\n${more}---\n\n# ${name}\n`;
}


function validCommand(name, extra, body) {
  const more = extra ? `${extra}\n` : '';
  return `---\nname: ${name}\ndescription: does work\n${more}---\n\n${body || `# ${name}\n`}`;
}


function validSkill(name) {
  return `---\nname: ${name}\ndescription: skill\n---\n\n# ${name}\n`;
}


function withBundle(spec, fn) {
  const dir = fs.mkdtempSync(path.join('/tmp', 'ecc-ac-'));
  temps.push(dir);
  const bundle = path.join(dir, ...BUNDLE_REL);
  fs.mkdirSync(path.join(bundle, 'agents'), { recursive: true });
  fs.mkdirSync(path.join(bundle, 'commands'), { recursive: true });
  fs.mkdirSync(path.join(bundle, 'skills', 'demo'), { recursive: true });
  fs.writeFileSync(path.join(bundle, 'skills', 'demo', 'SKILL.md'), validSkill('demo'));
  const agents = spec.agents || { 'ecc-demo': validAgent('ecc-demo') };
  const commands = spec.commands || { notes: validCommand('notes') };
  for (const [name, body] of Object.entries(agents)) {
    const dest = path.join(bundle, 'agents', name.endsWith('.md') ? name : `${name}.md`);
    if (body && typeof body === 'object' && body.dir) fs.mkdirSync(dest, { recursive: true });
    else fs.writeFileSync(dest, body);
  }
  for (const [name, body] of Object.entries(commands)) {
    const dest = path.join(bundle, 'commands', name.endsWith('.md') ? name : `${name}.md`);
    if (body && typeof body === 'object' && body.dir) fs.mkdirSync(dest, { recursive: true });
    else fs.writeFileSync(dest, body);
  }
  if (spec.mutate) spec.mutate(dir, bundle);
  return fn(dir, bundle);
}


function expectFail(spec, re) {
  withBundle(spec, dir => {
    const outcome = phaseCheck.run({ repoRoot: dir });
    assert.equal(outcome.ok, false, outcome.details);
    assert.match(String(outcome.details), re);
  });
}


function inspectExact(spec, expected) {
  withBundle(spec, (_dir, bundle) => {
    const result = inspectPlugin(bundle);
    assert.ok(result.failures.includes(expected), `missing ${JSON.stringify(expected)}; got ${result.failures.join(' | ')}`);
  });
}


function runExact(spec, expected) {
  withBundle(spec, dir => {
    const outcome = phaseCheck.run({ repoRoot: dir });
    assert.equal(outcome.ok, false);
    assert.equal(outcome.details, expected);
  });
}


function failuresOf(spec) {
  return withBundle(spec, (_dir, bundle) => inspectPlugin(bundle).failures);
}


t('phase profile lists agents-commands checks and allow masks', () => {
  const profile = loadPhaseProfile('agents-commands');
  assert.equal(profile.id, 'agents-commands');
  assert.deepEqual(profile.checks.map(c => c.id), [
    'review-ledger', 'rules-frontmatter', 'skills-frontmatter', 'agents-commands',
  ]);
  assert.equal(profile.bundleDiff.mode, 'allow');
  assert.ok(profile.bundleDiff.paths.includes('agents/ecc-mle-reviewer.md'));
  assert.ok(profile.bundleDiff.paths.includes('commands/ecc-plan.md'));
  assert.ok(profile.bundleDiff.paths.includes('commands/plan.md'));
});


t('builtin slash names include the four documented commands', () => {
  for (const name of ['subscribe', 'side', 'in-cloud', 'agent-review']) {
    assert.equal(S.BUILTIN_SLASH_COMMANDS.has(name), true, name);
    assert.equal(S.collidesWithBuiltinSlashCommand(name.toUpperCase()), true, name);
  }
  assert.equal(C.pluginCommandName('plan', new Set()), 'ecc-plan');
  assert.equal(C.pluginCommandName('learn', new Set()), 'ecc-learn');
  assert.equal(C.pluginCommandName('memory', new Set()), 'ecc-memory');
  assert.equal(C.pluginCommandName('sessions', new Set()), 'ecc-sessions');
  assert.equal(C.pluginCommandName('plan-canvas', new Set(['plan-canvas'])), 'ecc-plan-canvas');
  assert.equal(C.pluginCommandName('ecc-guide', new Set(['ecc-guide'])), 'ecc-ecc-guide');
  assert.deepEqual(C.commandRenames(['plan', 'tdd'], new Set()), { plan: 'ecc-plan' });
  const slash = C.createBuiltinSlashRewriter({ plan: 'ecc-plan', memory: 'ecc-memory', learn: 'ecc-learn' });
  assert.equal(slash('Use /plan after /plan-prd').content, 'Use /ecc-plan after /plan-prd');
  assert.equal(slash('path <ECC_AGENT_DATA_HOME>/memory/ and https://learn.microsoft.com').content,
    'path <ECC_AGENT_DATA_HOME>/memory/ and https://learn.microsoft.com');
  assert.equal(C.createBuiltinSlashRewriter({ plan: 'ecc-plan' })('see /plan.md').content, 'see /plan.md');
  assert.equal(C.createBuiltinSlashRewriter({ plan: 'ecc-plan' })('use /plan.').content, 'use /ecc-plan.');
});


t('valid fixture bundle passes', () => {
  withBundle({}, dir => {
    const outcome = phaseCheck.run({ repoRoot: dir });
    assert.equal(outcome.ok, true, outcome.details);
    assert.match(outcome.details, /agents=1 commands=1 skills=1/);
  });
});


t('run rejects empty repoRoot', () => {
  assert.throws(() => phaseCheck.run({ repoRoot: '' }), /non-empty string/);
});


t('inspectPlugin fails closed on empty or whitespace pluginRoot', () => {
  for (const root of ['', '   ', null, undefined, 12]) {
    const result = inspectPlugin(root);
    assert.deepEqual(result.counts, { agents: 0, commands: 0, skills: 0 });
    assert.deepEqual(result.failures, ['plugin root must be a non-empty path']);
  }
});


t('missing plugin root fails', () => {
  const dir = fs.mkdtempSync(path.join('/tmp', 'ecc-ac-'));
  temps.push(dir);
  const outcome = phaseCheck.run({ repoRoot: dir });
  assert.equal(outcome.ok, false);
  assert.match(outcome.details, /no built plugin/);
});


t('chmod 000 agent and command fail closed', () => {
  if (process.getuid && process.getuid() === 0) return;
  withBundle({}, (dir, bundle) => {
    const agent = path.join(bundle, 'agents', 'ecc-demo.md');
    fs.chmodSync(agent, 0);
    try {
      const outcome = phaseCheck.run({ repoRoot: dir });
      assert.equal(outcome.ok, false);
      assert.match(outcome.details, /unreadable/);
    } finally {
      fs.chmodSync(agent, 0o644);
    }
  });
  withBundle({}, (dir, bundle) => {
    const cmd = path.join(bundle, 'commands', 'notes.md');
    fs.chmodSync(cmd, 0);
    try {
      const outcome = phaseCheck.run({ repoRoot: dir });
      assert.equal(outcome.ok, false);
      assert.match(outcome.details, /unreadable/);
    } finally {
      fs.chmodSync(cmd, 0o644);
    }
  });
});


t('symlink variants in agents and commands fail', () => {
  withBundle({}, (dir, bundle) => {
    fs.symlinkSync('missing.md', path.join(bundle, 'agents', 'ecc-broken.md'));
    const outcome = phaseCheck.run({ repoRoot: dir });
    assert.equal(outcome.ok, false);
    assert.match(outcome.details, /symlink/);
  });
  withBundle({}, (dir, bundle) => {
    fs.mkdirSync(path.join(bundle, 'commands', 'nested'));
    fs.symlinkSync('../notes.md', path.join(bundle, 'commands', 'nested', 'alias.md'));
    const outcome = phaseCheck.run({ repoRoot: dir });
    assert.equal(outcome.ok, false);
    assert.match(outcome.details, /symlink|not a file/);
  });
  withBundle({}, (dir, bundle) => {
    fs.symlinkSync(path.join(bundle, 'agents'), path.join(bundle, 'commands', 'dirlink.md'));
    const outcome = phaseCheck.run({ repoRoot: dir });
    assert.equal(outcome.ok, false);
    assert.match(outcome.details, /symlink/);
  });
  withBundle({}, (dir, bundle) => {
    fs.symlinkSync('loop-b.md', path.join(bundle, 'agents', 'loop-a.md'));
    fs.symlinkSync('loop-a.md', path.join(bundle, 'agents', 'loop-b.md'));
    const outcome = phaseCheck.run({ repoRoot: dir });
    assert.equal(outcome.ok, false);
    assert.match(outcome.details, /symlink/);
  });
});


t('directory named foo.md fails', () => {
  expectFail({ agents: { 'ecc-demo': validAgent('ecc-demo'), 'ecc-dir.md': { dir: true } } }, /not a file/);
  expectFail({ commands: { notes: validCommand('notes'), 'dir.md': { dir: true } } }, /not a file/);
});


t('CRLF, CR, BOM, and NUL fail closed', () => {
  expectFail({ agents: { 'ecc-demo': validAgent('ecc-demo').replace(/\n/g, '\r\n') } }, /CR line ending/);
  expectFail({ commands: { notes: validCommand('notes').replace(/\n/g, '\r') } }, /CR line ending/);
  expectFail({
    mutate: (_d, bundle) => {
      fs.writeFileSync(path.join(bundle, 'agents', 'ecc-demo.md'), Buffer.concat([
        Buffer.from([0xEF, 0xBB, 0xBF]),
        Buffer.from(validAgent('ecc-demo')),
      ]));
    },
  }, /BOM/);
  expectFail({
    mutate: (_d, bundle) => {
      fs.writeFileSync(path.join(bundle, 'commands', 'notes.md'), Buffer.from('---\nname: notes\ndescription: x\0y\n---\n'));
    },
  }, /NUL/);
});


t('prototype keys and bad frontmatter fail', () => {
  expectFail({
    agents: { 'ecc-demo': '---\nname: ecc-demo\ndescription: x\nmodel: inherit\n__proto__: {a: 1}\n---\n\n# x\n' },
  }, /unsupported frontmatter key|invalid YAML|__proto__/);
  expectFail({ agents: { 'ecc-demo': '# no frontmatter\n' } }, /missing or empty YAML/);
  expectFail({ agents: { 'ecc-demo': '---\n---\n\n# x\n' } }, /missing or empty YAML/);
  expectFail({ agents: { 'ecc-demo': '---\nname: [\n---\n\n# x\n' } }, /invalid YAML/);
  expectFail({ commands: { notes: '---\nname: notes\ndescription: x\nfoo: 1\n---\n\n# x\n' } }, /unsupported frontmatter key/);
});


t('wrong agent types and names fail', () => {
  expectFail({ agents: { 'ecc-demo': validAgent('ecc-demo').replace('model: inherit', 'model: gpt-5') } }, /model must be 'inherit'/);
  expectFail({ agents: { 'ecc-demo': validAgent('ecc-demo', 'readonly: "true"') } }, /readonly must be a boolean/);
  expectFail({ agents: { 'ecc-demo': validAgent('ecc-demo', 'is_background: 1') } }, /is_background must be a boolean/);
  expectFail({ agents: { 'ECC-DEMO': validAgent('ECC-DEMO') } }, /lowercase kebab-case/);
  expectFail({ agents: { 'ecc-demo': validAgent('ecc-other') } }, /!= filename/);
  expectFail({ agents: { 'ecc-demo': validAgent('ecc-demo', 'tools: Read') } }, /unsupported frontmatter key/);
  expectFail({
    agents: { 'ecc-demo': '---\nname: ecc-demo\ndescription: reviews # code\nmodel: inherit\n---\n\n# x\n' },
  }, /unquoted YAML #/);
});


t('builtin command collisions fail including new names', () => {
  for (const name of ['subscribe', 'side', 'in-cloud', 'agent-review', 'Subscribe', 'PLAN']) {
    const stem = name;
    expectFail({
      commands: { [stem]: validCommand(stem) },
    }, /collides with built-in slash command|lowercase kebab-case/);
  }
  expectFail({ commands: { plan: validCommand('plan') } }, /collides with built-in slash command 'plan'/);
});


t('skill and command cross collision fails', () => {
  expectFail({
    commands: { demo: validCommand('demo') },
  }, /collides with skill 'demo'/);
});


t('built-in skill name collides', () => {
  expectFail({
    mutate: (_d, bundle) => {
      fs.mkdirSync(path.join(bundle, 'skills', 'subscribe'));
      fs.writeFileSync(path.join(bundle, 'skills', 'subscribe', 'SKILL.md'), validSkill('subscribe'));
    },
  }, /collides with built-in slash command 'subscribe'/);
});


t('command description and name are required', () => {
  expectFail({ commands: { notes: '---\nname: notes\n---\n\n# notes\n' } }, /description must be a non-empty string/);
  expectFail({ commands: { notes: validCommand('other') } }, /!= filename/);
  expectFail({ agents: { 'ecc-demo': '---\nname: ecc-demo\ndescription: ""\nmodel: inherit\n---\n\n# x\n' } }, /description must be a non-empty string/);
});


t('plugin root and skills dir fail closed', () => {
  const dir = fs.mkdtempSync(path.join('/tmp', 'ecc-ac-'));
  temps.push(dir);
  fs.mkdirSync(path.join(dir, 'build', 'cursor-plugin'), { recursive: true });
  fs.writeFileSync(path.join(dir, ...BUNDLE_REL), 'not-a-dir');
  const fileRoot = phaseCheck.run({ repoRoot: dir });
  assert.equal(fileRoot.ok, false);
  assert.match(fileRoot.details, /no built plugin/);

  withBundle({
    mutate: (_d, bundle) => {
      fs.rmSync(path.join(bundle, 'skills'), { recursive: true, force: true });
      fs.symlinkSync(path.join(bundle, 'agents'), path.join(bundle, 'skills'));
    },
  }, root => {
    const outcome = phaseCheck.run({ repoRoot: root });
    assert.equal(outcome.ok, false);
    assert.match(outcome.details, /skills: symlink/);
  });
});


t('plugin tokens and built agent refs are allowed', () => {
  withBundle({
    commands: { notes: validCommand('notes', '', 'See ecc-cursor and `ecc-demo`.\n') },
  }, dir => {
    const outcome = phaseCheck.run({ repoRoot: dir });
    assert.equal(outcome.ok, true, outcome.details);
  });
});


t('builtin slash rewriter leaves non-command slashes alone', () => {
  const identity = C.createBuiltinSlashRewriter({});
  assert.equal(identity('Use /plan').content, 'Use /plan');
  const slash = C.createBuiltinSlashRewriter({ sessions: 'ecc-sessions', learn: 'ecc-learn' });
  assert.equal(slash('Open `/ecc-sessions` then /learn-eval').content, 'Open `/ecc-sessions` then /learn-eval');
  assert.equal(slash('Run /sessions and /learn now').content, 'Run /ecc-sessions and /ecc-learn now');
});


t('inspectPlugin reports exact directory and file failures', () => {
  inspectExact({
    mutate: (_d, bundle) => fs.rmSync(path.join(bundle, 'agents'), { recursive: true, force: true }),
  }, 'agents/: unreadable (ENOENT)');
  inspectExact({
    mutate: (_d, bundle) => {
      fs.rmSync(path.join(bundle, 'commands'), { recursive: true, force: true });
      fs.writeFileSync(path.join(bundle, 'commands'), 'nope');
    },
  }, 'commands/: not a directory');
  inspectExact({
    mutate: (_d, bundle) => {
      fs.rmSync(path.join(bundle, 'agents'), { recursive: true, force: true });
      fs.symlinkSync(path.join(bundle, 'commands'), path.join(bundle, 'agents'));
    },
  }, 'agents: symlink');
  inspectExact({
    mutate: (_d, bundle) => fs.writeFileSync(path.join(bundle, 'agents', 'notes.txt'), 'x'),
  }, 'agents/notes.txt: unexpected entry');
  inspectExact({
    agents: { 'ecc-demo': validAgent('ecc-demo'), 'ecc-dir.md': { dir: true } },
  }, 'agents/ecc-dir.md: not a file');
  inspectExact({
    mutate: (_d, bundle) => fs.symlinkSync('missing.md', path.join(bundle, 'commands', 'alias.md')),
  }, 'commands/alias.md: symlink');
});


t('inspectPlugin reports exact content and frontmatter failures', () => {
  inspectExact({
    mutate: (_d, bundle) => {
      fs.writeFileSync(path.join(bundle, 'agents', 'ecc-demo.md'), Buffer.concat([
        Buffer.from([0xEF, 0xBB, 0xBF]),
        Buffer.from(validAgent('ecc-demo')),
      ]));
    },
  }, 'agents/ecc-demo.md: BOM');
  inspectExact({
    mutate: (_d, bundle) => {
      fs.writeFileSync(path.join(bundle, 'agents', 'ecc-demo.md'), Buffer.concat([
        Buffer.from([0xEF, 0xBB, 0xBE]),
        Buffer.from(validAgent('ecc-demo')),
      ]));
    },
  }, 'agents/ecc-demo.md: missing or empty YAML frontmatter');
  inspectExact({
    mutate: (_d, bundle) => {
      fs.writeFileSync(path.join(bundle, 'commands', 'notes.md'), Buffer.from('---\nname: notes\ndescription: x\0y\n---\n'));
    },
  }, 'commands/notes.md: NUL byte');
  inspectExact({
    agents: { 'ecc-demo': validAgent('ecc-demo').replace(/\n/g, '\r\n') },
  }, 'agents/ecc-demo.md: CR line ending');
  inspectExact({ agents: { 'ecc-demo': '# no frontmatter\n' } }, 'agents/ecc-demo.md: missing or empty YAML frontmatter');
  inspectExact({ agents: { 'ecc-demo': '---\n---\n\n# x\n' } }, 'agents/ecc-demo.md: missing or empty YAML frontmatter');
  inspectExact({ agents: { 'ecc-demo': '---\nname: [\n---\n\n# x\n' } }, 'agents/ecc-demo.md: invalid YAML frontmatter');
  inspectExact({ agents: { 'ecc-demo': '---\n- just a list\n---\n\n# x\n' } }, 'agents/ecc-demo.md: frontmatter must be a mapping');
  inspectExact({
    agents: { 'ecc-demo': '---\nname: ecc-demo\ndescription: reviews # code\nmodel: inherit\n---\n\n# x\n' },
  }, "agents/ecc-demo.md: unquoted YAML # in 'description'");
  inspectExact({
    agents: { 'ecc-demo': '---\nname: ecc-demo\ndescription: x\nmodel: inherit\nconstructor: 1\n---\n\n# x\n' },
  }, "agents/ecc-demo.md: unsupported frontmatter key 'constructor'");
  inspectExact({
    agents: { 'ecc-demo': '---\nname: ecc-demo\ndescription: x\nmodel: inherit\nprototype: 1\n---\n\n# x\n' },
  }, "agents/ecc-demo.md: unsupported frontmatter key 'prototype'");
  inspectExact({
    agents: { 'ecc-demo': '---\nname: ecc-demo\ndescription: x\nmodel: inherit\n__proto__: {a: 1}\n---\n\n# x\n' },
  }, "agents/ecc-demo.md: unsupported frontmatter key '__proto__'");
  inspectExact({
    agents: { 'ecc-demo': '---\nname: [\nconstructor: 1\n---\n\n# x\n' },
  }, "agents/ecc-demo.md: unsupported frontmatter key 'constructor'");
  inspectExact({
    agents: { 'ecc-demo': '---\nname: [\nprototype: 1\n---\n\n# x\n' },
  }, "agents/ecc-demo.md: unsupported frontmatter key 'prototype'");
  inspectExact({
    agents: { 'ecc-demo': '---\nname: [\n__proto__: 1\n---\n\n# x\n' },
  }, "agents/ecc-demo.md: unsupported frontmatter key '__proto__'");
  inspectExact({
    commands: { notes: '---\nname: notes\ndescription: x\nfoo: 1\n---\n\n# x\n' },
  }, "commands/notes.md: unsupported frontmatter key 'foo'");
});


t('inspectPlugin reports exact agent and command field failures', () => {
  inspectExact({ agents: { 'ECC-DEMO': validAgent('ECC-DEMO') } }, 'agents/ECC-DEMO.md: filename must be lowercase kebab-case');
  inspectExact({ agents: { ecc_demo: validAgent('ecc_demo') } }, 'agents/ecc_demo.md: filename must be lowercase kebab-case');
  inspectExact({ agents: { planner: validAgent('planner') } }, 'agents/planner.md: agent name without ecc- prefix');
  inspectExact({
    agents: { 'ecc-demo': '---\nname: 1\ndescription: x\nmodel: inherit\n---\n\n# x\n' },
  }, 'agents/ecc-demo.md: name must be a non-empty string');
  inspectExact({
    agents: { 'ecc-demo': '---\nname: ecc-demo\ndescription: 1\nmodel: inherit\n---\n\n# x\n' },
  }, 'agents/ecc-demo.md: description must be a non-empty string');
  inspectExact({
    agents: { 'ecc-demo': validAgent('ecc-demo').replace('model: inherit', 'model: gpt-5') },
  }, "agents/ecc-demo.md: model must be 'inherit'");
  inspectExact({
    agents: { 'ecc-demo': validAgent('ecc-demo', 'readonly: "true"') },
  }, 'agents/ecc-demo.md: readonly must be a boolean');
  inspectExact({
    agents: { 'ecc-demo': validAgent('ecc-demo', 'is_background: 1') },
  }, 'agents/ecc-demo.md: is_background must be a boolean');
  inspectExact({
    agents: { 'ecc-demo': validAgent('ecc-other') },
  }, "agents/ecc-demo.md: name 'ecc-other' != filename 'ecc-demo'");
  inspectExact({
    commands: { notes: '---\ndescription: does work\n---\n\n# notes\n' },
  }, 'commands/notes.md: name must be a non-empty string');
  inspectExact({
    commands: { PLAN: validCommand('PLAN') },
  }, 'commands/PLAN.md: filename must be lowercase kebab-case');
  inspectExact({
    commands: { subscribe: validCommand('subscribe') },
  }, "commands/subscribe.md: collides with built-in slash command 'subscribe'");
  inspectExact({
    commands: { demo: validCommand('demo') },
  }, "commands/demo.md: collides with skill 'demo'");
  inspectExact({
    commands: { notes: validCommand('notes', '', 'Launch `ecc-missing-agent` now.\n') },
  }, "commands/notes.md: broken subagent reference 'ecc-missing-agent'");
  inspectExact({
    agents: { 'ecc-demo': `${validAgent('ecc-demo')}Use \`ecc-other\` next.\n` },
  }, 'agents/ecc-demo.md: nested subagent spawn: Use `ecc-other` next.');
});


t('inspectPlugin accepts booleans, plugin tokens, skills, and commands', () => {
  withBundle({
    agents: { 'ecc-demo': validAgent('ecc-demo', 'readonly: true\nis_background: false') },
    commands: {
      notes: validCommand('notes', '', 'See ecc-cursor, ecc-agentshield, ecc-agent-data, `ecc-demo`, demo, notes, and ECC-MISSING.\n'),
    },
    mutate: (_d, bundle) => {
      fs.writeFileSync(path.join(bundle, 'skills', 'README.txt'), 'ignore');
    },
  }, (_d, bundle) => {
    const result = inspectPlugin(bundle);
    assert.deepEqual(result.failures, []);
    assert.deepEqual(result.counts, { agents: 1, commands: 1, skills: 1 });
  });
});


t('skills directory failures are exact', () => {
  inspectExact({
    mutate: (_d, bundle) => fs.rmSync(path.join(bundle, 'skills'), { recursive: true, force: true }),
  }, 'skills/: unreadable (ENOENT)');
  inspectExact({
    mutate: (_d, bundle) => {
      fs.rmSync(path.join(bundle, 'skills'), { recursive: true, force: true });
      fs.writeFileSync(path.join(bundle, 'skills'), 'nope');
    },
  }, 'skills/: not a directory');
  inspectExact({
    mutate: (_d, bundle) => {
      fs.rmSync(path.join(bundle, 'skills'), { recursive: true, force: true });
      fs.symlinkSync(path.join(bundle, 'agents'), path.join(bundle, 'skills'));
    },
  }, 'skills: symlink');
  inspectExact({
    mutate: (_d, bundle) => {
      fs.mkdirSync(path.join(bundle, 'skills', 'subscribe'));
      fs.writeFileSync(path.join(bundle, 'skills', 'subscribe', 'SKILL.md'), validSkill('subscribe'));
    },
  }, "skills/subscribe: collides with built-in slash command 'subscribe'");
  inspectExact({
    mutate: (_d, bundle) => fs.symlinkSync('demo', path.join(bundle, 'skills', 'alias')),
  }, 'skills/alias: symlink');
});


t('chmod 000 directories fail closed with exact codes', () => {
  if (process.getuid && process.getuid() === 0) return;
  withBundle({
    mutate: (_d, bundle) => fs.chmodSync(path.join(bundle, 'agents'), 0),
  }, (_d, bundle) => {
    try {
      const result = inspectPlugin(bundle);
      assert.ok(result.failures.includes('agents/: unreadable (EACCES)'), result.failures.join(' | '));
    } finally {
      fs.chmodSync(path.join(bundle, 'agents'), 0o755);
    }
  });
  withBundle({
    mutate: (_d, bundle) => fs.chmodSync(path.join(bundle, 'skills'), 0),
  }, (_d, bundle) => {
    try {
      const result = inspectPlugin(bundle);
      assert.ok(result.failures.includes('skills/: unreadable (EACCES)'), result.failures.join(' | '));
    } finally {
      fs.chmodSync(path.join(bundle, 'skills'), 0o755);
    }
  });
});


t('phase check exact success and structural failures', () => {
  withBundle({}, dir => {
    const outcome = phaseCheck.run({ repoRoot: dir });
    assert.equal(outcome.ok, true);
    assert.equal(outcome.details, 'agents=1 commands=1 skills=1 collisions=0 refs=0 nesting=0');
  });
  assert.throws(() => phaseCheck.run(null), /non-empty string/);
  assert.throws(() => phaseCheck.run({}), /non-empty string/);
  assert.throws(() => phaseCheck.run({ repoRoot: 1 }), /non-empty string/);
  runExact({
    mutate: (_d, bundle) => {
      for (const name of fs.readdirSync(path.join(bundle, 'agents'))) {
        fs.rmSync(path.join(bundle, 'agents', name));
      }
    },
  }, 'no built agents under build/cursor-plugin/ecc-cursor/agents');
  runExact({
    mutate: (_d, bundle) => {
      for (const name of fs.readdirSync(path.join(bundle, 'commands'))) {
        fs.rmSync(path.join(bundle, 'commands', name));
      }
    },
  }, 'no built commands under build/cursor-plugin/ecc-cursor/commands');
  const dir = fs.mkdtempSync(path.join('/tmp', 'ecc-ac-'));
  temps.push(dir);
  fs.mkdirSync(path.join(dir, 'build', 'cursor-plugin'), { recursive: true });
  fs.symlinkSync(path.join(dir, 'missing'), path.join(dir, ...BUNDLE_REL));
  const linked = phaseCheck.run({ repoRoot: dir });
  assert.equal(linked.ok, false);
  assert.equal(linked.details, 'symlink in plugin bundle: .');
});


t('phase check reports unreadable plugin root', () => {
  if (process.getuid && process.getuid() === 0) return;
  const dir = fs.mkdtempSync(path.join('/tmp', 'ecc-ac-'));
  temps.push(dir);
  const parent = path.join(dir, 'build', 'cursor-plugin');
  fs.mkdirSync(path.join(parent, 'ecc-cursor'), { recursive: true });
  fs.chmodSync(parent, 0);
  try {
    const outcome = phaseCheck.run({ repoRoot: dir });
    assert.equal(outcome.ok, false);
    assert.match(outcome.details, /^plugin root unreadable:/);
  } finally {
    fs.chmodSync(parent, 0o755);
  }
});


t('mutation edges: stubbed lstat and read failures', () => {
  withBundle({}, (_dir, bundle) => {
    const target = path.join(bundle, 'agents', 'ecc-demo.md');
    const origLstat = fs.lstatSync;
    const origRead = fs.readFileSync;
    fs.lstatSync = (p, ...rest) => {
      if (p === target) {
        const err = new Error('lstat boom');
        throw err;
      }
      return origLstat(p, ...rest);
    };
    try {
      const result = inspectPlugin(bundle);
      assert.ok(result.failures.includes('agents/ecc-demo.md: unreadable (lstat boom)'), result.failures.join(' | '));
    } finally {
      fs.lstatSync = origLstat;
    }
    fs.readFileSync = (p, ...rest) => {
      if (p === target) {
        const err = new Error('read boom');
        err.code = 'EIO';
        throw err;
      }
      return origRead(p, ...rest);
    };
    try {
      const result = inspectPlugin(bundle);
      assert.ok(result.failures.includes('agents/ecc-demo.md: unreadable (EIO)'), result.failures.join(' | '));
    } finally {
      fs.readFileSync = origRead;
    }
    fs.readFileSync = (p, ...rest) => {
      if (p === target) {
        return {
          length: 2, 0: 0xEF, 1: 0xBB, 2: 0xBF,
          includes: () => false,
          toString: () => validAgent('ecc-demo'),
        };
      }
      return origRead(p, ...rest);
    };
    try {
      const result = inspectPlugin(bundle);
      assert.equal(result.failures.some(msg => msg.endsWith(': BOM')), false, result.failures.join(' | '));
    } finally {
      fs.readFileSync = origRead;
    }
  });
});


t('mutation kill: refs, schema, fifo, order, and exact failures', () => {
  assert.equal(AGENT_KEYS.has('model'), true);
  assert.equal(COMMAND_KEYS.has('description'), true);
  withBundle({
    commands: { notes: validCommand('notes', '', 'See ecc-.\n') },
  }, (_d, bundle) => {
    assert.deepEqual(inspectPlugin(bundle).failures, []);
  });
  assert.deepEqual(failuresOf({
    agents: { 'ecc-demo': '---\nname: 012\ndescription: x\nmodel: inherit\n---\n\n# x\n' },
  }), [
    "agents/ecc-demo.md: name '012' != filename 'ecc-demo'",
    'agents/ecc-demo.md: agent name without ecc- prefix',
  ]);
  inspectExact({
    agents: { 'ecc-demo': validAgent('ecc-demo', 'readonly: 0') },
  }, 'agents/ecc-demo.md: readonly must be a boolean');
  inspectExact({
    agents: { 'ecc-demo': validAgent('ecc-demo', 'is_background: 0') },
  }, 'agents/ecc-demo.md: is_background must be a boolean');
  inspectExact({
    agents: { 'ecc-demo': '---\nname: ecc-demo\ndescription: x\nmodel: inherit\n"constructor": 1\n---\n\n# x\n' },
  }, "agents/ecc-demo.md: unsupported frontmatter key 'constructor'");
  withBundle({
    agents: { 'ecc-demo': '---\nname: ecc-demo\ndescription: "mentions __proto__: later"\nmodel: inherit\n---\n\n# x\n' },
  }, (_d, bundle) => {
    assert.deepEqual(inspectPlugin(bundle).failures, []);
  });
  inspectExact({
    agents: { 'ecc-demo': '---\ntrue\n---\n\n# x\n' },
  }, 'agents/ecc-demo.md: frontmatter must be a mapping');
  inspectExact({
    commands: { notes: '---\nname: notes\ndescription: x\nfoo: 1\n---\n\n# notes\n' },
  }, "commands/notes.md: unsupported frontmatter key 'foo'");
  assert.deepEqual(failuresOf({
    commands: { notes: '---\nname: notes\nfoo: 1\n---\n\n# notes\n' },
  }), ["commands/notes.md: unsupported frontmatter key 'foo'"]);
  inspectExact({
    commands: { notes: '# no frontmatter\n' },
  }, 'commands/notes.md: missing or empty YAML frontmatter');
  withBundle({
    mutate: (_d, bundle) => {
      fs.mkdirSync(path.join(bundle, 'skills', 'ecc-guide'));
      fs.writeFileSync(path.join(bundle, 'skills', 'ecc-guide', 'SKILL.md'), validSkill('ecc-guide'));
    },
    commands: {
      notes: validCommand('notes', '', 'See ecc-guide and ecc-peer.\n'),
      'ecc-peer': validCommand('ecc-peer'),
    },
  }, (_d, bundle) => {
    assert.deepEqual(inspectPlugin(bundle).failures, []);
  });
  withBundle({
    mutate: (_d, bundle) => {
      fs.writeFileSync(path.join(bundle, 'agents', 'z.txt'), 'z');
      fs.writeFileSync(path.join(bundle, 'agents', 'a.txt'), 'a');
      const orig = fs.readdirSync;
      fs.readdirSync = (p, ...rest) => {
        const names = orig(p, ...rest);
        if (String(p).endsWith(`${path.sep}agents`)) return ['z.txt', 'ecc-demo.md', 'a.txt'];
        return names;
      };
      try {
        const result = inspectPlugin(bundle);
        assert.equal(result.failures[0], 'agents/a.txt: unexpected entry');
      } finally {
        fs.readdirSync = orig;
      }
    },
  }, () => {});
  withBundle({
    mutate: (_d, bundle) => {
      const { execFileSync } = require('child_process');
      execFileSync('mkfifo', [path.join(bundle, 'agents', 'ecc-pipe.md')]);
    },
  }, (_d, bundle) => {
    assert.deepEqual(inspectPlugin(bundle).failures, ['agents/ecc-pipe.md: unexpected entry']);
  });
  assert.deepEqual(failuresOf({
    mutate: (_d, bundle) => fs.symlinkSync('missing.md', path.join(bundle, 'commands', 'alias.md')),
  }), ['commands/alias.md: symlink']);
  assert.deepEqual(failuresOf({
    agents: { 'ecc-demo': validAgent('ecc-demo'), 'ecc-dir.md': { dir: true } },
  }), ['agents/ecc-dir.md: not a file']);
  assert.deepEqual(failuresOf({
    mutate: (_d, bundle) => fs.writeFileSync(path.join(bundle, 'agents', 'notes.txt'), 'x'),
  }), ['agents/notes.txt: unexpected entry']);
  withBundle({
    mutate: (_d, bundle) => {
      fs.writeFileSync(path.join(bundle, 'agents', 'ecc-demo.md'), Buffer.concat([
        Buffer.from([0x01, 0xBB, 0xBF]),
        Buffer.from(validAgent('ecc-demo').slice(3)),
      ]));
    },
  }, (_d, bundle) => {
    assert.equal(inspectPlugin(bundle).failures.some(msg => msg.endsWith(': BOM')), false);
  });
  withBundle({
    mutate: (_d, bundle) => {
      fs.writeFileSync(path.join(bundle, 'agents', 'ecc-demo.md'), Buffer.concat([
        Buffer.from([0xEF, 0x01, 0xBF]),
        Buffer.from(validAgent('ecc-demo').slice(3)),
      ]));
    },
  }, (_d, bundle) => {
    assert.equal(inspectPlugin(bundle).failures.some(msg => msg.endsWith(': BOM')), false);
  });
  withBundle({
    mutate: (_d, bundle) => {
      const raw = Buffer.from(validAgent('ecc-demo'));
      raw[2] = 0xBF;
      fs.writeFileSync(path.join(bundle, 'agents', 'ecc-demo.md'), raw);
    },
  }, (_d, bundle) => {
    assert.equal(inspectPlugin(bundle).failures.some(msg => msg.endsWith(': BOM')), false);
  });
});


t('phase check unreadable root includes the error message', () => {
  if (process.getuid && process.getuid() === 0) return;
  const dir = fs.mkdtempSync(path.join('/tmp', 'ecc-ac-'));
  temps.push(dir);
  const parent = path.join(dir, 'build', 'cursor-plugin');
  fs.mkdirSync(path.join(parent, 'ecc-cursor'), { recursive: true });
  fs.chmodSync(parent, 0);
  try {
    const outcome = phaseCheck.run({ repoRoot: dir });
    assert.equal(outcome.ok, false);
    assert.match(outcome.details, /^plugin root unreadable: .+/);
  } finally {
    fs.chmodSync(parent, 0o755);
  }
});


t('YAML array model inherit fails validation', () => {
  expectFail({
    agents: { 'ecc-demo': validAgent('ecc-demo').replace('model: inherit', 'model: [inherit]') },
  }, /model must be 'inherit'/);
  inspectExact({
    agents: { 'ecc-demo': validAgent('ecc-demo').replace('model: inherit', 'model: [inherit]') },
  }, "agents/ecc-demo.md: model must be 'inherit'");
});


t('non-token ecc fragments are not broken subagent refs', () => {
  withBundle({
    commands: { notes: validCommand('notes', '', 'See ecc-A and ecc-_ and ecc-Planner.\n') },
    agents: { 'ecc-demo': `${validAgent('ecc-demo')}See ecc-A and ecc-_ and ecc-Planner.\n` },
  }, (_d, bundle) => {
    assert.deepEqual(inspectPlugin(bundle).failures, []);
  });
});


t('broken ecc refs in command description and agent body fail', () => {
  inspectExact({
    commands: { notes: '---\nname: notes\ndescription: uses ecc-missing-agent\n---\n\n# notes\n' },
  }, "commands/notes.md: broken subagent reference 'ecc-missing-agent'");
  inspectExact({
    agents: { 'ecc-demo': `${validAgent('ecc-demo')}See ecc-missing-agent in the report.\n` },
  }, "agents/ecc-demo.md: broken subagent reference 'ecc-missing-agent'");
});


t('broken ecc refs in agent description fail', () => {
  inspectExact({
    agents: { 'ecc-demo': '---\nname: ecc-demo\ndescription: uses ecc-missing-agent\nmodel: inherit\n---\n\n# ecc-demo\n' },
  }, "agents/ecc-demo.md: broken subagent reference 'ecc-missing-agent'");
});


t('phase check surfaces agents dir symlink and EACCES before empty counts', () => {
  runExact({
    mutate: (_d, bundle) => {
      fs.rmSync(path.join(bundle, 'agents'), { recursive: true, force: true });
      fs.symlinkSync(path.join(bundle, 'commands'), path.join(bundle, 'agents'));
    },
  }, 'agents: symlink');
  if (process.getuid && process.getuid() === 0) return;
  withBundle({
    mutate: (_d, bundle) => fs.chmodSync(path.join(bundle, 'agents'), 0),
  }, (dir, bundle) => {
    try {
      const outcome = phaseCheck.run({ repoRoot: dir });
      assert.equal(outcome.ok, false);
      assert.equal(outcome.details, 'agents/: unreadable (EACCES)');
    } finally {
      fs.chmodSync(path.join(bundle, 'agents'), 0o755);
    }
  });
});


function seedValidateRoot(bundle) {
  fs.mkdirSync(path.join(bundle, '.cursor-plugin'), { recursive: true });
  fs.mkdirSync(path.join(bundle, 'rules'), { recursive: true });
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
}


t('validate CLI reports leftover $ARGUMENTS in commands', () => {
  withBundle({
    commands: { notes: validCommand('notes', '', '# notes\nUse $ARGUMENTS here.\n') },
    mutate: (_d, bundle) => seedValidateRoot(bundle),
  }, (_d, bundle) => {
    const r = spawnSync(process.execPath, [
      path.join(REPO_ROOT, 'scripts', 'cursor-plugin', 'validate.js'),
      '--root',
      bundle,
    ], { encoding: 'utf8', cwd: REPO_ROOT });
    const text = `${r.stdout}${r.stderr}`;
    assert.equal(r.status, 1, text);
    assert.match(text, / {2}FAIL: command still contains \$ARGUMENTS: commands\/notes\.md/);
  });
});


t('validate CLI chmod 000 agent command and agents dir emit FAIL EACCES', () => {
  if (process.getuid && process.getuid() === 0) return;
  const validateJs = path.join(REPO_ROOT, 'scripts', 'cursor-plugin', 'validate.js');
  const runCli = bundle => spawnSync(process.execPath, [validateJs, '--root', bundle], {
    encoding: 'utf8',
    cwd: REPO_ROOT,
  });
  const assertFailClosed = (r, needle) => {
    const text = `${r.stdout}${r.stderr}`;
    assert.equal(r.status, 1, text);
    assert.match(text, new RegExp(` {2}FAIL: ${needle}`));
    assert.doesNotMatch(text, /^EACCES: permission denied/m);
  };
  withBundle({
    agents: { 'ecc-architect': validAgent('ecc-architect') },
  }, (_d, bundle) => {
    const agent = path.join(bundle, 'agents', 'ecc-architect.md');
    fs.chmodSync(agent, 0);
    try {
      assertFailClosed(runCli(bundle), 'agents/ecc-architect\\.md: unreadable \\(EACCES\\)');
    } finally {
      fs.chmodSync(agent, 0o644);
    }
  });
  withBundle({
    commands: { 'ecc-plan': validCommand('ecc-plan') },
  }, (_d, bundle) => {
    const cmd = path.join(bundle, 'commands', 'ecc-plan.md');
    fs.chmodSync(cmd, 0);
    try {
      assertFailClosed(runCli(bundle), 'commands/ecc-plan\\.md: unreadable \\(EACCES\\)');
    } finally {
      fs.chmodSync(cmd, 0o644);
    }
  });
  withBundle({
    mutate: (_d, bundle) => fs.chmodSync(path.join(bundle, 'agents'), 0),
  }, (_d, bundle) => {
    try {
      assertFailClosed(runCli(bundle), 'agents/: unreadable \\(EACCES\\)');
    } finally {
      fs.chmodSync(path.join(bundle, 'agents'), 0o755);
    }
  });
  withBundle({
    commands: { 'ecc-plan': validCommand('ecc-plan') },
    mutate: (_d, bundle) => fs.chmodSync(path.join(bundle, 'commands'), 0),
  }, (_d, bundle) => {
    try {
      assertFailClosed(runCli(bundle), 'commands/: unreadable \\(EACCES\\)');
    } finally {
      fs.chmodSync(path.join(bundle, 'commands'), 0o755);
    }
  });
  withBundle({
    mutate: (_d, bundle) => {
      seedValidateRoot(bundle);
      fs.writeFileSync(
        path.join(bundle, 'rules', 'ok.mdc'),
        '---\ndescription: "x"\nalwaysApply: true\n---\n\n# ok\n',
      );
      fs.chmodSync(path.join(bundle, 'rules'), 0);
    },
  }, (_d, bundle) => {
    try {
      assertFailClosed(runCli(bundle), 'rules: unreadable \\(EACCES\\)');
    } finally {
      fs.chmodSync(path.join(bundle, 'rules'), 0o755);
    }
  });
  withBundle({
    mutate: (_d, bundle) => {
      seedValidateRoot(bundle);
      fs.mkdirSync(path.join(bundle, 'rules', 'nested'));
      fs.writeFileSync(
        path.join(bundle, 'rules', 'nested', 'n.mdc'),
        '---\ndescription: "x"\nalwaysApply: true\n---\n\n# nested\n',
      );
      fs.chmodSync(path.join(bundle, 'rules', 'nested'), 0);
    },
  }, (_d, bundle) => {
    try {
      assertFailClosed(runCli(bundle), 'rules/nested: unreadable \\(EACCES\\)');
    } finally {
      fs.chmodSync(path.join(bundle, 'rules', 'nested'), 0o755);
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
