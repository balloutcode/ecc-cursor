'use strict';

const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const phaseCheck = require('../../scripts/lib/cursor-plugin/phase-checks/agents-commands');
const { inspectPlugin, AGENT_KEYS, COMMAND_KEYS } = require('../../scripts/lib/cursor-plugin/agents-commands');
const ledgerCheck = require('../../scripts/lib/cursor-plugin/phase-checks/review-ledger');
const nesting = require('../../scripts/lib/cursor-plugin/agent-nesting');
const C = require('../../scripts/lib/cursor-plugin/commands');
const S = require('../../scripts/lib/cursor-plugin/skills');
const { loadPhaseProfile } = require('../../scripts/lib/cursor-plugin/verify');
const { pluginRootFromArgv, inspectFailureFor } = require('../../scripts/cursor-plugin/validate');
const links = require('../../scripts/cursor-plugin/check-links');
const { commandRenamedAway, scanTokenRefs } = links;

const REPO_ROOT = path.resolve(__dirname, '..', '..');
const VALIDATE_JS = path.join(REPO_ROOT, 'scripts', 'cursor-plugin', 'validate.js');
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

t('broken ecc refs and nesting fail', () => {
  expectFail({
    commands: { notes: validCommand('notes', '', 'Launch `ecc-missing-agent` now.\n') },
  }, /broken subagent reference 'ecc-missing-agent'/);
  expectFail({
    agents: { 'ecc-demo': `${validAgent('ecc-demo')}Use \`ecc-other\` next.\n` },
  }, /nested subagent spawn/);
  const rewritten = nesting.rewriteNestedAgentSpawns(`${validAgent('ecc-demo')}Use \`ecc-other\` next.\n`);
  assert.match(rewritten, /parent agent/);
  assert.equal(nesting.findNestedSpawns(rewritten).length, 0);
  assert.equal(nesting.findNestedSpawns(`${validAgent('ecc-demo')}## Recommended tools\n\nuse ecc-other\n`).length, 0);
  const descriptive = `${validAgent('ecc-demo')}- **After you run**: \`ecc-code-explorer\` will use your specs.\n`;
  assert.equal(nesting.findNestedSpawns(descriptive).length, 0);
  assert.equal(nesting.rewriteNestedAgentSpawns(descriptive), descriptive);
  assert.equal(nesting.isSpawnInstruction('Use `ecc-other` next.'), true);
  assert.equal(nesting.isSpawnInstruction('After you run: `ecc-code-explorer` will use your specs.'), false);
});

t('plugin tokens and built agent refs are allowed', () => {
  withBundle({
    commands: { notes: validCommand('notes', '', 'See ecc-cursor and `ecc-demo`.\n') },
  }, dir => {
    const outcome = phaseCheck.run({ repoRoot: dir });
    assert.equal(outcome.ok, true, outcome.details);
  });
});

t('validate CLI missing --root value exits 1', () => {
  assert.throws(() => pluginRootFromArgv(['--root']), /Missing --root value/);
  assert.throws(() => pluginRootFromArgv(['--root=']), /Missing --root value/);
  const r = spawnSync(process.execPath, [VALIDATE_JS, '--root'], { encoding: 'utf8', cwd: REPO_ROOT });
  assert.equal(r.status, 1);
  assert.match(`${r.stdout}${r.stderr}`, /Missing --root value/);
});

t('review-ledger micro-gate accepts the repo ledger and mutants', () => {
  const t0 = Date.now();
  const outcome = ledgerCheck.run({ repoRoot: REPO_ROOT });
  assert.equal(outcome.ok, true, outcome.details);
  assert.ok(Date.now() - t0 < 200, `micro-gate ${Date.now() - t0}ms`);
});

function writeMiniLedger(dir, closedBy) {
  fs.mkdirSync(path.join(dir, 'cursor-plugin', 'maps'), { recursive: true });
  const entry = {
    id: 'P53-1',
    branch: 'b',
    phase: 'agents-commands',
    stage: 'review',
    round: 1,
    reviewer: 'grok',
    class: 'bug',
    severity: 'low',
    status: closedBy ? 'closed' : 'rejected',
    closedBy: closedBy || null,
    text: 'fixture',
  };
  fs.writeFileSync(path.join(dir, 'cursor-plugin', 'maps', 'review-ledger.json'), JSON.stringify({
    version: 1,
    comment: 'fixture',
    reviews: [{
      id: 'R1', branch: 'b', phase: 'agents-commands', stage: 'review', round: 1, reviewer: 'grok', verdict: 'findings',
    }],
    entries: [entry],
  }));
}

t('review-ledger micro-gate rejects a missing closedBy commit', () => {
  const dir = fs.mkdtempSync(path.join('/tmp', 'ecc-ac-ledger-'));
  temps.push(dir);
  writeMiniLedger(dir, 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa');
  fs.copyFileSync(
    path.join(REPO_ROOT, 'cursor-plugin', 'maps', 'equivalent-mutants.json'),
    path.join(dir, 'cursor-plugin', 'maps', 'equivalent-mutants.json')
  );
  spawnSync('git', ['init'], { cwd: dir });
  const outcome = ledgerCheck.run({ repoRoot: dir });
  assert.equal(outcome.ok, false);
  assert.match(outcome.details, /closedBy commit missing/);
});

t('equivalent-mutants proof line must match id line', () => {
  const dir = fs.mkdtempSync(path.join('/tmp', 'ecc-ac-mut-'));
  temps.push(dir);
  writeMiniLedger(dir, null);
  fs.writeFileSync(path.join(dir, 'cursor-plugin', 'maps', 'equivalent-mutants.json'), JSON.stringify([
    { id: 'cond:scripts/lib/cursor-plugin/mutate.js:30:16:3', proof: 'stale cond 99:16:3 citation' },
  ]));
  const outcome = ledgerCheck.run({ repoRoot: dir });
  assert.equal(outcome.ok, false);
  assert.match(outcome.details, /proof cites cond 99/);
});

t('equivalent-mutants schema rejects unknown fields', () => {
  const err = ledgerCheck.checkEquivalentMutants(REPO_ROOT);
  assert.equal(err, null);
  assert.equal(ledgerCheck.mutantIdLine('cond:scripts/lib/cursor-plugin/skills.js:390:7:4'), 390);
  const dir = fs.mkdtempSync(path.join('/tmp', 'ecc-ac-mut-'));
  temps.push(dir);
  writeMiniLedger(dir, null);
  fs.writeFileSync(path.join(dir, 'cursor-plugin', 'maps', 'equivalent-mutants.json'), JSON.stringify([
    { id: 'cond:scripts/lib/cursor-plugin/mutate.js:30:16:3', proof: 'ok', extra: true },
  ]));
  const outcome = ledgerCheck.run({ repoRoot: dir });
  assert.equal(outcome.ok, false);
  assert.match(outcome.details, /unknown field 'extra'/);
});

t('equivalent-mutants invalid JSON and non-array fail', () => {
  const dir = fs.mkdtempSync(path.join('/tmp', 'ecc-ac-mut-'));
  temps.push(dir);
  writeMiniLedger(dir, null);
  fs.writeFileSync(path.join(dir, 'cursor-plugin', 'maps', 'equivalent-mutants.json'), '{');
  let outcome = ledgerCheck.run({ repoRoot: dir });
  assert.equal(outcome.ok, false);
  assert.match(outcome.details, /invalid JSON/);
  fs.writeFileSync(path.join(dir, 'cursor-plugin', 'maps', 'equivalent-mutants.json'), '{}');
  outcome = ledgerCheck.run({ repoRoot: dir });
  assert.equal(outcome.ok, false);
  assert.match(outcome.details, /must be an array/);
});

t('closedBy must be a 40-hex commit that exists', () => {
  const err = ledgerCheck.checkClosedByShas(REPO_ROOT, {
    entries: [{ closedBy: 'not-a-sha' }],
  });
  assert.match(String(err), /closedBy is not a 40-hex commit/);
  assert.equal(ledgerCheck.checkClosedByShas(REPO_ROOT, { entries: [{ closedBy: null }] }), null);
});

t('builtin slash rewriter leaves non-command slashes alone', () => {
  const identity = C.createBuiltinSlashRewriter({});
  assert.equal(identity('Use /plan').content, 'Use /plan');
  const slash = C.createBuiltinSlashRewriter({ sessions: 'ecc-sessions', learn: 'ecc-learn' });
  assert.equal(slash('Open `/ecc-sessions` then /learn-eval').content, 'Open `/ecc-sessions` then /learn-eval');
  assert.equal(slash('Run /sessions and /learn now').content, 'Run /ecc-sessions and /ecc-learn now');
});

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

t('nesting detector and rewriter exact strings', () => {
  assert.equal(nesting.isSpawnInstruction(''), false);
  assert.equal(nesting.isSpawnInstruction(null), false);
  assert.equal(nesting.isSpawnInstruction('Use `ecc-other` next.'), true);
  assert.equal(nesting.isSpawnInstruction('launch ecc-other'), true);
  assert.equal(nesting.isSpawnInstruction('invoke only ecc-other'), true);
  assert.equal(nesting.isSpawnInstruction('spawn the ecc-other'), true);
  assert.equal(nesting.isSpawnInstruction('run ecc-other'), true);
  assert.equal(nesting.isSpawnInstruction('hand off to `ecc-other`'), true);
  assert.equal(nesting.isSpawnInstruction('escalate to ecc-other'), true);
  assert.equal(nesting.isSpawnInstruction('delegate to ecc-other'), true);
  assert.equal(nesting.isSpawnInstruction('invoke both agents'), true);
  assert.equal(nesting.isSpawnInstruction('both agents should be invoked'), true);
  assert.equal(nesting.isSpawnInstruction('ecc-other should be invoked'), true);
  assert.equal(nesting.isSpawnInstruction('the parent agent should use ecc-other'), false);
  assert.equal(nesting.isSpawnInstruction('ecc-other has been invoked'), false);
  assert.equal(nesting.isSpawnInstruction('After you run: `ecc-code-explorer` will use your specs.'), false);
  assert.equal(
    nesting.rewriteNestedAgentSpawns('Use `ecc-other` next.\n'),
    'Ask the parent agent to use `ecc-other` next.\n'
  );
  assert.equal(
    nesting.rewriteNestedAgentSpawns('- Use `ecc-other` next.\n'),
    '- Ask the parent agent to use `ecc-other` next.\n'
  );
  assert.equal(
    nesting.rewriteNestedAgentSpawns('hand off to `ecc-other`\n'),
    'ask the parent agent to hand off to `ecc-other`\n'
  );
  assert.equal(
    nesting.rewriteNestedAgentSpawns('both agents should be invoked\n'),
    'the parent agent should invoke both agents\n'
  );
  assert.equal(
    nesting.rewriteNestedAgentSpawns('ecc-other should be invoked\n'),
    'ecc-other should be invoked by the parent agent\n'
  );
  const headed = '# Title\n\nUse `ecc-other`\n\n## Recommended tools\n\nuse ecc-other\n\n## Next\n\nlaunch ecc-other\n';
  assert.deepEqual(nesting.findNestedSpawns(headed), ['Use `ecc-other`', 'launch ecc-other']);
  const rewritten = nesting.rewriteNestedAgentSpawns(`${validAgent('ecc-demo')}Use \`ecc-other\` next.\n`);
  assert.match(rewritten, /^---\nname: ecc-demo\n/);
  assert.equal(nesting.findNestedSpawns(rewritten).length, 0);
  assert.equal(nesting.rewriteNestedAgentSpawns(null), '');
});

t('mutation edges: kebab, ecc tokens, bom, yaml, and sort order', () => {
  inspectExact({ commands: { '-bad': validCommand('-bad') } }, 'commands/-bad.md: filename must be lowercase kebab-case');
  inspectExact({ commands: { 'bad-': validCommand('bad-') } }, 'commands/bad-.md: filename must be lowercase kebab-case');
  inspectExact({ commands: { 'ecc-': validCommand('ecc-') } }, 'commands/ecc-.md: filename must be lowercase kebab-case');
  withBundle({ commands: { n1: validCommand('n1'), 'a-1': validCommand('a-1') } }, (_d, bundle) => {
    assert.deepEqual(inspectPlugin(bundle).failures, []);
  });
  inspectExact({
    commands: { notes: validCommand('notes', '', 'See ecc-missing2 and ecc-.\n') },
  }, "commands/notes.md: broken subagent reference 'ecc-missing2'");
  inspectExact({
    commands: { notes: validCommand('notes', '', 'See ecc-demo then ecc-missing-agent.\n') },
  }, "commands/notes.md: broken subagent reference 'ecc-missing-agent'");
  inspectExact({
    mutate: (_d, bundle) => fs.writeFileSync(path.join(bundle, 'agents', 'ecc-demo.md'), Buffer.from([0xEF, 0xBB, 0xBF])),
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
    agents: { 'ecc-demo': '---\n   \n---\n\n# x\n' },
  }, 'agents/ecc-demo.md: missing or empty YAML frontmatter');
  inspectExact({
    agents: { 'ecc-demo': '---\nnull\n---\n\n# x\n' },
  }, 'agents/ecc-demo.md: frontmatter must be a mapping');
  inspectExact({
    agents: { 'ecc-demo': '---\nname: ecc-demo\ndescription: !!binary aGVsbG8=\nmodel: inherit\n---\n\n# x\n' },
  }, 'agents/ecc-demo.md: invalid YAML frontmatter');
  inspectExact({
    agents: { 'ecc-demo': '---\nname: "  "\ndescription: x\nmodel: inherit\n---\n\n# x\n' },
  }, 'agents/ecc-demo.md: name must be a non-empty string');
  inspectExact({
    agents: { 'ecc-demo': '---\nname: ecc-demo\ndescription: "  "\nmodel: inherit\n---\n\n# x\n' },
  }, 'agents/ecc-demo.md: description must be a non-empty string');
  inspectExact({
    agents: { 'ecc-demo': '---\nname: Ecc-demo\ndescription: x\nmodel: inherit\n---\n\n# x\n' },
  }, 'agents/ecc-demo.md: name must be lowercase kebab-case');
  inspectExact({
    commands: { notes: '---\nname: "  "\ndescription: does work\n---\n\n# notes\n' },
  }, 'commands/notes.md: name must be a non-empty string');
  inspectExact({
    commands: { notes: '---\nname: notes\ndescription: "  "\n---\n\n# notes\n' },
  }, 'commands/notes.md: description must be a non-empty string');
  inspectExact({
    commands: { notes: validCommand('other') },
  }, "commands/notes.md: name 'other' != filename 'notes'");
  runExact({
    mutate: (_d, bundle) => {
      fs.writeFileSync(path.join(bundle, 'agents', 'z.txt'), 'z');
      fs.writeFileSync(path.join(bundle, 'agents', 'a.txt'), 'a');
    },
  }, 'agents/a.txt: unexpected entry');
  if (!(process.getuid && process.getuid() === 0)) {
    inspectExact({
      mutate: (_d, bundle) => fs.chmodSync(path.join(bundle, 'agents', 'ecc-demo.md'), 0),
    }, 'agents/ecc-demo.md: unreadable (EACCES)');
    withBundle({
      mutate: (_d, bundle) => fs.chmodSync(path.join(bundle, 'agents', 'ecc-demo.md'), 0),
    }, (_d, bundle) => {
      fs.chmodSync(path.join(bundle, 'agents', 'ecc-demo.md'), 0o644);
    });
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
  });
});

t('mutation edges: nesting case, lists, and missing frontmatter', () => {
  assert.equal(nesting.isSpawnInstruction('USE ecc-other'), true);
  assert.equal(nesting.isSpawnInstruction('Hand Off To ecc-other'), true);
  assert.equal(nesting.isSpawnInstruction('PARENT AGENT use ecc-other'), false);
  assert.equal(nesting.isSpawnInstruction('HAS BEEN INVOKED ecc-other'), false);
  assert.equal(nesting.isSpawnInstruction('should be invoked'), false);
  assert.equal(
    nesting.rewriteNestedAgentSpawns('1. Use `ecc-other`\n'),
    '1. Ask the parent agent to use `ecc-other`\n'
  );
  assert.equal(
    nesting.rewriteNestedAgentSpawns('USE `ecc-other`\n'),
    'Ask the parent agent to uSE `ecc-other`\n'
  );
  assert.deepEqual(nesting.findNestedSpawns('Use `ecc-other`\n'), ['Use `ecc-other`']);
  assert.equal(
    nesting.rewriteNestedAgentSpawns('Ask the parent agent to use `ecc-other`\n'),
    'Ask the parent agent to use `ecc-other`\n'
  );
  const rec = '## Recommended Tools\n\nuse ecc-other\n';
  assert.deepEqual(nesting.findNestedSpawns(rec), []);
});

t('mutation edges: ledger regex, trim, and second row', () => {
  assert.equal(ledgerCheck.mutantIdLine(12), null);
  assert.equal(ledgerCheck.mutantIdLine('cond:file.js:12:3:'), null);
  assert.equal(ledgerCheck.mutantIdLine('x:12:3'), 12);
  const dir = fs.mkdtempSync(path.join('/tmp', 'ecc-ac-mut-'));
  temps.push(dir);
  writeMiniLedger(dir, null);
  const mut = path.join(dir, 'cursor-plugin', 'maps', 'equivalent-mutants.json');
  fs.writeFileSync(mut, JSON.stringify([
    { id: 'cond:file.js:12:3:4', proof: 'ok' },
    { id: '  ', proof: 'x' },
  ]));
  assert.equal(ledgerCheck.checkEquivalentMutants(dir), 'equivalent-mutants[1] id must be a non-empty string');
  fs.writeFileSync(mut, JSON.stringify([{ id: 'cond:file.js:12:3:4', proof: '   ' }]));
  assert.equal(ledgerCheck.checkEquivalentMutants(dir), 'equivalent-mutants[0] proof must be a non-empty string');
  fs.writeFileSync(mut, JSON.stringify([{ id: 12, proof: 'x' }]));
  assert.equal(ledgerCheck.checkEquivalentMutants(dir), 'equivalent-mutants[0] id must be a non-empty string');
  fs.writeFileSync(mut, JSON.stringify([{ id: 'cond:file.js:12:3:4', proof: 'see xcond 12:3:4' }]));
  assert.equal(ledgerCheck.checkEquivalentMutants(dir), null);
  fs.writeFileSync(mut, JSON.stringify([{ id: 'cond:file.js:12:3:4', proof: 'see cond 12:3:' }]));
  assert.equal(ledgerCheck.checkEquivalentMutants(dir), null);
  assert.equal(ledgerCheck.checkEquivalentMutants(dir), null);
  assert.equal(phaseCheck.inspectPlugin, inspectPlugin);
});

t('review-ledger helpers cover schema, sha, and proof edges', () => {
  assert.equal(ledgerCheck.mutantIdLine('nope'), null);
  assert.equal(ledgerCheck.mutantIdLine('cond:file.js:12:3'), 12);
  assert.equal(ledgerCheck.mutantIdLine('cond:file.js:12:3:4'), 12);
  const head = spawnSync('git', ['rev-parse', 'HEAD'], { cwd: REPO_ROOT, encoding: 'utf8' }).stdout.trim();
  assert.equal(ledgerCheck.checkClosedByShas(REPO_ROOT, { entries: [{ closedBy: head }, { closedBy: head }] }), null);
  assert.equal(ledgerCheck.checkClosedByShas(REPO_ROOT, { entries: [null, { closedBy: '' }] }), null);
  assert.equal(
    ledgerCheck.checkClosedByShas(REPO_ROOT, { entries: [{ closedBy: 12 }] }),
    'closedBy is not a 40-hex commit: 12'
  );
  assert.equal(
    ledgerCheck.checkClosedByShas(REPO_ROOT, { entries: [{ closedBy: 'A'.repeat(40) }] }),
    `closedBy is not a 40-hex commit: ${'A'.repeat(40)}`
  );
  assert.equal(
    ledgerCheck.checkClosedByShas(REPO_ROOT, { entries: [{ closedBy: `${head}ff` }] }),
    `closedBy is not a 40-hex commit: ${head}ff`
  );
  assert.equal(
    ledgerCheck.checkClosedByShas(REPO_ROOT, { entries: [{ closedBy: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa' }] }),
    'closedBy commit missing: aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'
  );
  assert.equal(ledgerCheck.checkClosedByShas(REPO_ROOT, {}), null);

  const dir = fs.mkdtempSync(path.join('/tmp', 'ecc-ac-mut-'));
  temps.push(dir);
  writeMiniLedger(dir, null);
  assert.equal(
    ledgerCheck.checkEquivalentMutants(dir),
    'equivalent-mutants unreadable: ENOENT'
  );
  const mut = path.join(dir, 'cursor-plugin', 'maps', 'equivalent-mutants.json');
  fs.writeFileSync(mut, '[]');
  assert.equal(ledgerCheck.checkEquivalentMutants(dir), null);
  fs.writeFileSync(mut, JSON.stringify([null]));
  assert.equal(ledgerCheck.checkEquivalentMutants(dir), 'equivalent-mutants[0] must be an object');
  fs.writeFileSync(mut, JSON.stringify([[]]));
  assert.equal(ledgerCheck.checkEquivalentMutants(dir), 'equivalent-mutants[0] must be an object');
  fs.writeFileSync(mut, JSON.stringify([{ id: '', proof: 'x' }]));
  assert.equal(ledgerCheck.checkEquivalentMutants(dir), 'equivalent-mutants[0] id must be a non-empty string');
  fs.writeFileSync(mut, JSON.stringify([{ id: 'cond:file.js:12:3:4', proof: '' }]));
  assert.equal(ledgerCheck.checkEquivalentMutants(dir), 'equivalent-mutants[0] proof must be a non-empty string');
  fs.writeFileSync(mut, JSON.stringify([{ id: 'noline', proof: 'x' }]));
  assert.equal(ledgerCheck.checkEquivalentMutants(dir), 'equivalent-mutants[0] id has no line number');
  fs.writeFileSync(mut, JSON.stringify([{ id: 'cond:file.js:12:3:4', proof: 'see cond 12:3:4 and cond 12:9:1' }]));
  assert.equal(ledgerCheck.checkEquivalentMutants(dir), null);
  fs.writeFileSync(mut, JSON.stringify([{ id: 'cond:file.js:12:3:4', proof: 'see cond 12:3:4 then cond 99:1:1' }]));
  assert.equal(
    ledgerCheck.checkEquivalentMutants(dir),
    'equivalent-mutants[0] proof cites cond 99 but id line is 12'
  );
  if (!(process.getuid && process.getuid() === 0)) {
    fs.writeFileSync(mut, '[]');
    fs.chmodSync(mut, 0);
    try {
      assert.equal(ledgerCheck.checkEquivalentMutants(dir), 'equivalent-mutants unreadable: EACCES');
    } finally {
      fs.chmodSync(mut, 0o644);
    }
  }
});

function failuresOf(spec) {
  return withBundle(spec, (_dir, bundle) => inspectPlugin(bundle).failures);
}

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

t('mutation kill: stubbed errors without codes and skill entry failures', () => {
  withBundle({}, (_dir, bundle) => {
    const agentsDir = path.join(bundle, 'agents');
    const skillsDir = path.join(bundle, 'skills');
    const skillDemo = path.join(skillsDir, 'demo');
    const origLstat = fs.lstatSync;
    const origReaddir = fs.readdirSync;
    fs.lstatSync = (p, ...rest) => {
      if (p === agentsDir || p === skillsDir) throw new Error('no-code');
      return origLstat(p, ...rest);
    };
    try {
      const result = inspectPlugin(bundle);
      assert.ok(result.failures.includes('agents/: unreadable (no-code)'), result.failures.join(' | '));
      assert.ok(result.failures.includes('skills/: unreadable (no-code)'), result.failures.join(' | '));
    } finally {
      fs.lstatSync = origLstat;
    }
    fs.lstatSync = (p, ...rest) => {
      if (p === skillDemo) throw new Error('skill-no-code');
      return origLstat(p, ...rest);
    };
    try {
      const result = inspectPlugin(bundle);
      assert.ok(result.failures.includes('skills/demo: unreadable (skill-no-code)'), result.failures.join(' | '));
    } finally {
      fs.lstatSync = origLstat;
    }
    fs.lstatSync = (p, ...rest) => {
      if (p === skillDemo) {
        const err = new Error('skill boom');
        err.code = 'EIO';
        throw err;
      }
      return origLstat(p, ...rest);
    };
    try {
      assert.doesNotThrow(() => inspectPlugin(bundle));
      const result = inspectPlugin(bundle);
      assert.ok(result.failures.includes('skills/demo: unreadable (EIO)'), result.failures.join(' | '));
    } finally {
      fs.lstatSync = origLstat;
    }
    fs.lstatSync = (p, ...rest) => {
      if (p === path.join(bundle, 'agents', 'ecc-demo.md')) {
        const err = new Error('coded');
        err.code = 'EACCES';
        throw err;
      }
      return origLstat(p, ...rest);
    };
    try {
      const result = inspectPlugin(bundle);
      assert.ok(result.failures.includes('agents/ecc-demo.md: unreadable (EACCES)'), result.failures.join(' | '));
    } finally {
      fs.lstatSync = origLstat;
    }
    fs.readdirSync = (p, ...rest) => {
      if (p === agentsDir || p === skillsDir) throw new Error('readdir-no-code');
      return origReaddir(p, ...rest);
    };
    try {
      const result = inspectPlugin(bundle);
      assert.ok(result.failures.includes('agents/: unreadable (readdir-no-code)'), result.failures.join(' | '));
      assert.ok(result.failures.includes('skills/: unreadable (readdir-no-code)'), result.failures.join(' | '));
    } finally {
      fs.readdirSync = origReaddir;
    }
    const origRead = fs.readFileSync;
    fs.readFileSync = (p, ...rest) => {
      if (p === path.join(bundle, 'agents', 'ecc-demo.md')) throw new Error('read-no-code');
      return origRead(p, ...rest);
    };
    try {
      const result = inspectPlugin(bundle);
      assert.ok(result.failures.includes('agents/ecc-demo.md: unreadable (read-no-code)'), result.failures.join(' | '));
    } finally {
      fs.readFileSync = origRead;
    }
  });
});

t('mutation kill: nesting rewrite flags, body scan, and case', () => {
  assert.equal(nesting.isSpawnInstruction('INVOKE BOTH AGENTS'), true);
  assert.equal(nesting.isSpawnInstruction('ecc-other SHOULD BE INVOKED'), true);
  assert.equal(nesting.isSpawnInstruction('Use ecc-other because it has been invoked'), false);
  assert.equal(nesting.isSpawnInstruction('escalate to the reviewer'), false);
  assert.equal(nesting.isSpawnInstruction('HAS BEEN INVOKED Use ecc-other'), false);
  assert.deepEqual(nesting.findNestedSpawns('# Use `ecc-other`\n'), []);
  assert.deepEqual(
    nesting.findNestedSpawns(`${validAgent('ecc-demo').replace('reviews code', 'Use ecc-other')}Body is clean.\n`),
    []
  );
  assert.deepEqual(nesting.findNestedSpawns('  Use `ecc-other`  \n'), ['Use `ecc-other`']);
  assert.equal(
    nesting.rewriteNestedAgentSpawns('Use ecc-other and launch ecc-other\n'),
    'Ask the parent agent to use ecc-other and ask the parent agent to launch ecc-other\n'
  );
  assert.equal(
    nesting.rewriteNestedAgentSpawns('Hand Off To ecc-other\n'),
    'Ask the parent agent to hand Off To ecc-other\n'
  );
  assert.equal(
    nesting.rewriteNestedAgentSpawns('hand off to ecc-other and delegate to ecc-other\n'),
    'ask the parent agent to hand off to ecc-other and ask the parent agent to delegate to ecc-other\n'
  );
  assert.equal(
    nesting.rewriteNestedAgentSpawns('ecc-other SHOULD BE INVOKED\n'),
    'ecc-other should be invoked by the parent agent\n'
  );
  assert.equal(
    nesting.rewriteNestedAgentSpawns('BOTH AGENTS SHOULD BE INVOKED\n'),
    'the parent agent should invoke both agents\n'
  );
  assert.equal(
    nesting.rewriteNestedAgentSpawns('Please Use `ecc-other`\n'),
    'Please ask the parent agent to Use `ecc-other`\n'
  );
  assert.equal(
    nesting.rewriteNestedAgentSpawns('* Use `ecc-other`\n'),
    '* Ask the parent agent to use `ecc-other`\n'
  );
  assert.equal(
    nesting.rewriteNestedAgentSpawns('. Use `ecc-other`\n'),
    '. ask the parent agent to Use `ecc-other`\n'
  );
  assert.equal(
    nesting.rewriteNestedAgentSpawns('Use `ecc-other` because it has been invoked\n'),
    'Use `ecc-other` because it has been invoked\n'
  );
  assert.equal(nesting.rewriteNestedAgentSpawns(12), '12');
  assert.deepEqual(nesting.findNestedSpawns(12), []);
  const noFm = nesting.rewriteNestedAgentSpawns('Use `ecc-other`\nplain\n');
  assert.equal(noFm, 'Ask the parent agent to use `ecc-other`\nplain\n');
});

t('mutation kill: ledger cwd, regex, row index, and typed fields', () => {
  const head = spawnSync('git', ['rev-parse', 'HEAD'], { cwd: REPO_ROOT, encoding: 'utf8' }).stdout.trim();
  const dir = fs.mkdtempSync(path.join('/tmp', 'ecc-ac-ledger-'));
  temps.push(dir);
  spawnSync('git', ['init'], { cwd: dir });
  assert.equal(
    ledgerCheck.checkClosedByShas(dir, { entries: [{ closedBy: head }] }),
    `closedBy commit missing: ${head}`
  );
  assert.equal(
    ledgerCheck.checkClosedByShas(REPO_ROOT, { entries: [{ closedBy: 0 }] }),
    'closedBy is not a 40-hex commit: 0'
  );
  assert.equal(
    ledgerCheck.checkClosedByShas(REPO_ROOT, { entries: [{ closedBy: [head] }] }),
    `closedBy is not a 40-hex commit: ${head}`
  );
  writeMiniLedger(dir, null);
  const mut = path.join(dir, 'cursor-plugin', 'maps', 'equivalent-mutants.json');
  fs.writeFileSync(mut, JSON.stringify([
    { id: 'cond:file.js:12:3:4', proof: 'ok' },
    { id: 'cond:file.js:12:3:4', proof: 'x', extra: true },
  ]));
  assert.equal(ledgerCheck.checkEquivalentMutants(dir), "equivalent-mutants[1] unknown field 'extra'");
  fs.writeFileSync(mut, JSON.stringify(['nope']));
  assert.equal(ledgerCheck.checkEquivalentMutants(dir), 'equivalent-mutants[0] must be an object');
  fs.writeFileSync(mut, JSON.stringify([{ id: 'cond:file.js:12:3:4', proof: 12 }]));
  assert.equal(ledgerCheck.checkEquivalentMutants(dir), 'equivalent-mutants[0] proof must be a non-empty string');
  fs.writeFileSync(mut, JSON.stringify([{ id: 'cond:file.js:12:3:4', proof: 'cond 99:1:1' }]));
  assert.equal(
    ledgerCheck.checkEquivalentMutants(dir),
    'equivalent-mutants[0] proof cites cond 99 but id line is 12'
  );
  fs.writeFileSync(mut, JSON.stringify([{ id: 'cond:file.js:12:3:4', proof: 'see cond99:1:1' }]));
  assert.equal(ledgerCheck.checkEquivalentMutants(dir), null);
  fs.writeFileSync(mut, JSON.stringify([{ id: 'cond:file.js:12:3:4', proof: 'see cond :1:1' }]));
  assert.equal(ledgerCheck.checkEquivalentMutants(dir), null);
  fs.writeFileSync(mut, JSON.stringify([{ id: 'cond:file.js:12:3:4', proof: 'see cond 99::1' }]));
  assert.equal(ledgerCheck.checkEquivalentMutants(dir), null);
  fs.writeFileSync(mut, JSON.stringify([{ id: 'cond:file.js:12:3:4', proof: 'see cond 99:1:x' }]));
  assert.equal(ledgerCheck.checkEquivalentMutants(dir), null);
  assert.equal(ledgerCheck.mutantIdLine('cond:file.js::3'), null);
  const origRead = fs.readFileSync;
  fs.readFileSync = () => {
    throw new Error('mutants-no-code');
  };
  try {
    assert.equal(ledgerCheck.checkEquivalentMutants(dir), 'equivalent-mutants unreadable: mutants-no-code');
  } finally {
    fs.readFileSync = origRead;
  }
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

t('command rename helpers and builtin slash rewriter edges', () => {
  assert.deepEqual(C.commandRenames(null, new Set()), {});
  assert.deepEqual(C.commandRenames(['plan', 'notes'], new Set()), { plan: 'ecc-plan' });
  assert.equal(C.pluginCommandName('notes', null), 'notes');
  assert.equal(C.pluginCommandName('plan', null), 'ecc-plan');
  const slash = C.createBuiltinSlashRewriter({ plan: 'ecc-plan', memory: 'ecc-memory', notes: 'ecc-notes' });
  assert.equal(slash('Use /plan and /memory').content, 'Use /ecc-plan and /ecc-memory');
  assert.equal(slash('Use /plan and /memory').count, 2);
  assert.equal(slash('(/plan) `/memory` "/plan"').content, '(/ecc-plan) `/ecc-memory` "/ecc-plan"');
  assert.equal(slash('see /plan-prd and /plan/x and /plan.md').content, 'see /plan-prd and /plan/x and /ecc-plan.md');
  assert.equal(slash(null).content, 'null');
  const longer = C.createBuiltinSlashRewriter({ plan: 'ecc-plan', 'plan-prd': 'ecc-plan-prd' });
  assert.equal(longer('Run /plan-prd then /plan').content, 'Run /plan-prd then /ecc-plan');
  const escaped = C.createBuiltinSlashRewriter({ 'a+b': 'ecc-a+b' });
  assert.equal(escaped('Use /a+b now').content, 'Use /a+b now');
  const empty = C.createBuiltinSlashRewriter(null);
  assert.equal(empty('keep / here').content, 'keep / here');
  assert.equal(empty('keep / here').count, 0);
  assert.equal(C.createBuiltinSlashRewriter({})('keep / here').count, 0);
});

t('validate and check-links helpers cover renamed commands and prefixes', () => {
  assert.equal(inspectFailureFor('agents: symlink', ['agents']), true);
  assert.equal(inspectFailureFor('agents/ecc-demo.md: BOM', ['agents']), true);
  assert.equal(inspectFailureFor('commands/notes.md: NUL byte', ['commands', 'skills']), true);
  assert.equal(inspectFailureFor('skills: symlink', ['commands', 'skills']), true);
  assert.equal(inspectFailureFor('agentsx: symlink', ['agents']), false);
  assert.equal(inspectFailureFor('commands', ['commands']), true);
  assert.equal(inspectFailureFor('command', ['commands']), false);
  const ctx = {
    builtSkills: new Set(['plan']),
    builtCommands: new Set(['ecc-plan', 'notes']),
    builtAgents: new Set(['ecc-demo']),
    eccAgentNames: new Set(['ecc-demo']),
    repoSkills: new Set(['plan']),
    repoCommands: new Set(['plan', 'notes', 'missing']),
    add(kind, name) { this.broken.push(`${kind}:${name}`); },
    broken: [],
  };
  assert.equal(commandRenamedAway('plan', ctx), true);
  assert.equal(commandRenamedAway('notes', ctx), false);
  assert.equal(commandRenamedAway('plan', {
    builtCommands: new Set(['plan', 'ecc-plan']),
  }), false);
  scanTokenRefs(new Set(['plan', 'notes', 'missing']), 'commands/notes.md', ctx);
  assert.deepEqual(ctx.broken, ['commands:missing']);
  const skillOnly = {
    builtSkills: new Set(['plan']),
    builtCommands: new Set(['plan', 'ecc-plan']),
    builtAgents: new Set(),
    eccAgentNames: new Set(),
    repoSkills: new Set(),
    repoCommands: new Set(['plan']),
    add(kind, name) { this.broken.push(`${kind}:${name}`); },
    broken: [],
  };
  scanTokenRefs(new Set(['plan']), 'commands/notes.md', skillOnly);
  assert.deepEqual(skillOnly.broken, []);
  const awayOnly = {
    builtSkills: new Set(),
    builtCommands: new Set(['ecc-plan']),
    builtAgents: new Set(),
    eccAgentNames: new Set(),
    repoSkills: new Set(),
    repoCommands: new Set(['plan']),
    add(kind, name) { this.broken.push(`${kind}:${name}`); },
    broken: [],
  };
  scanTokenRefs(new Set(['plan']), 'commands/notes.md', awayOnly);
  assert.deepEqual(awayOnly.broken, []);
  for (const key of ['checkLinks', 'missingWorkflowTargets', 'unresolvedRelativeLinks', 'missingCommandPaths']) {
    assert.equal(typeof links[key], 'function', key);
  }
  withBundle({
    mutate: (_d, bundle) => {
      fs.rmSync(path.join(bundle, 'agents'), { recursive: true, force: true });
      fs.symlinkSync(path.join(bundle, 'commands'), path.join(bundle, 'agents'));
    },
  }, dir => {
    const r = spawnSync(process.execPath, [VALIDATE_JS, '--root', path.join(dir, ...BUNDLE_REL)], {
      encoding: 'utf8',
      cwd: REPO_ROOT,
    });
    const text = `${r.stdout}${r.stderr}`;
    assert.equal(r.status, 1);
    assert.equal(text.split('agents: symlink').length - 1, 1);
    assert.match(r.stdout, /agents \d+/);
    assert.match(r.stdout, /commands \d+/);
  });
  withBundle({
    mutate: (_d, bundle) => fs.symlinkSync('missing.md', path.join(bundle, 'commands', 'alias.md')),
  }, dir => {
    const r = spawnSync(process.execPath, [VALIDATE_JS, '--root', path.join(dir, ...BUNDLE_REL)], {
      encoding: 'utf8',
      cwd: REPO_ROOT,
    });
    const text = `${r.stdout}${r.stderr}`;
    assert.equal(r.status, 1);
    assert.equal(text.split('commands/alias.md: symlink').length - 1, 1);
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
