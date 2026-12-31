'use strict';

const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const phaseCheck = require('../../scripts/lib/cursor-plugin/phase-checks/agents-commands');
const { inspectPlugin } = require('../../scripts/lib/cursor-plugin/agents-commands');
const ledgerCheck = require('../../scripts/lib/cursor-plugin/phase-checks/review-ledger');
const nesting = require('../../scripts/lib/cursor-plugin/agent-nesting');
const C = require('../../scripts/lib/cursor-plugin/commands');
const { createAgentRefTransform, rewriteDocsLookupAlias } = require('../../scripts/lib/cursor-plugin/agent-refs');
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


t('review-ledger micro-gate accepts the repo ledger and mutants', () => {
  const t0 = Date.now();
  const outcome = ledgerCheck.run({ repoRoot: REPO_ROOT });
  assert.equal(outcome.ok, true, outcome.details);
  assert.ok(Date.now() - t0 < 200, `micro-gate ${Date.now() - t0}ms`);
});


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
  const fmDoc = '---\nname: ecc-demo\ndescription: reviews code\nmodel: inherit\n---\n\n# ecc-demo\nUse `ecc-other` next.\n';
  const fmRewritten = nesting.rewriteNestedAgentSpawns(fmDoc);
  assert.equal(
    fmRewritten,
    '---\nname: ecc-demo\ndescription: reviews code\nmodel: inherit\n---\n\n# ecc-demo\nAsk the parent agent to use `ecc-other` next.\n'
  );
  assert.equal(fmRewritten.endsWith('Ask the parent agent to use `ecc-other` next.\n'), true);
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


t('mutation edges: nesting case, lists, and missing frontmatter', () => {
  assert.equal(nesting.isSpawnInstruction('USE ecc-other'), true);
  assert.equal(nesting.isSpawnInstruction('Hand Off To ecc-other'), true);
  assert.equal(nesting.isSpawnInstruction('PARENT AGENT use ecc-other'), true);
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


t('command rename helpers and builtin slash rewriter edges', () => {
  assert.deepEqual(C.commandRenames(null, new Set()), {});
  assert.deepEqual(C.commandRenames(['plan', 'notes'], new Set()), { plan: 'ecc-plan' });
  assert.equal(C.pluginCommandName('notes', null), 'notes');
  assert.equal(C.pluginCommandName('plan', null), 'ecc-plan');
  const slash = C.createBuiltinSlashRewriter({ plan: 'ecc-plan', memory: 'ecc-memory', notes: 'ecc-notes' });
  assert.equal(slash('Use /plan and /memory').content, 'Use /ecc-plan and /ecc-memory');
  assert.equal(slash('Use /plan and /memory').count, 2);
  assert.equal(slash('(/plan) `/memory` "/plan"').content, '(/ecc-plan) `/ecc-memory` "/ecc-plan"');
  assert.equal(slash('see /plan-prd and /plan/x and /plan.md').content, 'see /plan-prd and /plan/x and /plan.md');
  assert.equal(C.createBuiltinSlashRewriter({ plan: 'ecc-plan' })('see /plan.md').content, 'see /plan.md');
  assert.equal(C.createBuiltinSlashRewriter({ plan: 'ecc-plan' })('use /plan.').content, 'use /ecc-plan.');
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


t('validate CLI missing --root value exits 1', () => {
  assert.throws(() => pluginRootFromArgv(['--root']), /Missing --root value/);
  assert.throws(() => pluginRootFromArgv(['--root=']), /Missing --root value/);
  const r = spawnSync(process.execPath, [VALIDATE_JS, '--root'], { encoding: 'utf8', cwd: REPO_ROOT });
  assert.equal(r.status, 1);
  assert.match(`${r.stdout}${r.stderr}`, /Missing --root value/);
});


t('find and rewrite skip fences, quoted examples, and recommended tools', () => {
  const fenced = '```\nUse `ecc-other`\n```\n';
  assert.deepEqual(nesting.findNestedSpawns(fenced), []);
  assert.equal(nesting.rewriteNestedAgentSpawns(fenced), fenced);
  const quoted = '- "Next step: run ecc-opensource-sanitizer"\n';
  assert.deepEqual(nesting.findNestedSpawns(quoted), []);
  assert.equal(nesting.rewriteNestedAgentSpawns(quoted), quoted);
  const rec = '## Recommended tools\n\nuse ecc-other\n';
  assert.deepEqual(nesting.findNestedSpawns(rec), []);
  assert.equal(nesting.rewriteNestedAgentSpawns(rec), rec);
  const mixed = '# Title\n\nUse `ecc-other`\n\n## Recommended tools\n\nuse ecc-other\n\n```\nlaunch ecc-other\n```\n\n- "Next step: run ecc-opensource-sanitizer"\n';
  assert.deepEqual(nesting.findNestedSpawns(mixed), ['Use `ecc-other`']);
  const rewritten = nesting.rewriteNestedAgentSpawns(mixed);
  assert.match(rewritten, /Ask the parent agent to use `ecc-other`/);
  assert.match(rewritten, /## Recommended tools\n\nuse ecc-other/);
  assert.match(rewritten, /```\nlaunch ecc-other\n```/);
  assert.match(rewritten, /- "Next step: run ecc-opensource-sanitizer"/);
  assert.equal(nesting.findNestedSpawns(rewritten).length, 0);
});


t('call, ask, and launch-a spawn phrasing rewrites cleanly', () => {
  assert.equal(nesting.isSpawnInstruction('Call ecc-other'), true);
  assert.equal(nesting.isSpawnInstruction('Ask ecc-other to review'), true);
  assert.equal(nesting.isSpawnInstruction('Launch a ecc-other'), true);
  assert.equal(nesting.rewriteNestedAgentSpawns('Call ecc-other\n'), 'Ask the parent agent to call ecc-other\n');
  assert.equal(nesting.rewriteNestedAgentSpawns('Ask ecc-other to review\n'), 'Ask the parent agent to ask ecc-other to review\n');
  assert.equal(nesting.rewriteNestedAgentSpawns('Launch a ecc-other\n'), 'Ask the parent agent to launch a ecc-other\n');
  assert.deepEqual(nesting.findNestedSpawns('Call ecc-other\nAsk ecc-other to review\nLaunch a ecc-other\n'), [
    'Call ecc-other', 'Ask ecc-other to review', 'Launch a ecc-other',
  ]);
});


t('stale documentation-lookup alias rewrites to ecc-docs-lookup', () => {
  const aliased = rewriteDocsLookupAlias('- Use `documentation-lookup` before relying on APIs.\n');
  assert.equal(aliased.content, '- Use `ecc-docs-lookup` before relying on APIs.\n');
  assert.equal(aliased.replacements, 1);
  const rewritten = nesting.rewriteNestedAgentSpawns(aliased.content);
  assert.equal(rewritten, '- Ask the parent agent to use `ecc-docs-lookup` before relying on APIs.\n');
  const untouched = rewriteDocsLookupAlias('plain text\n');
  assert.equal(untouched.content, 'plain text\n');
  assert.equal(untouched.replacements, 0);
  assert.equal(rewriteDocsLookupAlias(null).content, '');
  assert.equal(rewriteDocsLookupAlias(null).replacements, 0);
  assert.equal(rewriteDocsLookupAlias(12).content, '12');
  assert.equal(rewriteDocsLookupAlias(12).replacements, 0);
  assert.equal(typeof createAgentRefTransform, 'function');
});


t('quoted spawn examples need global quote stripping and a bounded class', () => {
  const two = '"run ecc-other" then "use ecc-other"\n';
  assert.deepEqual(nesting.findNestedSpawns(two), []);
  assert.equal(nesting.rewriteNestedAgentSpawns(two), two);
  const mixed = 'See "notes" then Use ecc-other and "more"\n';
  assert.deepEqual(nesting.findNestedSpawns(mixed), ['See "notes" then Use ecc-other and "more"']);
  assert.equal(
    nesting.rewriteNestedAgentSpawns(mixed),
    'See "notes" then ask the parent agent to Use ecc-other and "more"\n'
  );
});


t('parent-agent mention after a spawn is still a nested spawn', () => {
  const spawn = 'Use `ecc-other` so the parent agent can continue.\n';
  assert.equal(nesting.isSpawnInstruction('Use `ecc-other` so the parent agent can continue.'), true);
  assert.deepEqual(nesting.findNestedSpawns(spawn), ['Use `ecc-other` so the parent agent can continue.']);
  assert.equal(
    nesting.rewriteNestedAgentSpawns(spawn),
    'Ask the parent agent to use `ecc-other` so the parent agent can continue.\n'
  );
  assert.equal(nesting.isSpawnInstruction('Ask the parent agent to run `ecc-other`.'), false);
  assert.deepEqual(nesting.findNestedSpawns('Ask the parent agent to run `ecc-other`.\n'), []);
  assert.equal(
    nesting.rewriteNestedAgentSpawns('Ask the parent agent to run `ecc-other`.\n'),
    'Ask the parent agent to run `ecc-other`.\n'
  );
  assert.equal(nesting.isSpawnInstruction('the parent agent should invoke both agents'), false);
  assert.equal(nesting.isSpawnInstruction('ecc-other should be invoked by the parent agent'), false);
  assert.equal(nesting.isSpawnInstruction('ASK THE PARENT AGENT to run `ecc-other`.'), false);
  assert.equal(nesting.isSpawnInstruction('Tell the parent agent to run ecc-other'), false);
  assert.equal(nesting.isSpawnInstruction('Have the parent agent run ecc-other'), false);
  assert.equal(nesting.isSpawnInstruction('Instruct the parent agent to run ecc-other'), false);
  assert.equal(nesting.isSpawnInstruction('Let the parent agent run ecc-other'), false);
  assert.equal(nesting.isSpawnInstruction('Return to the parent agent and run ecc-other'), false);
  assert.equal(nesting.isSpawnInstruction('askthe parent agent to use ecc-other'), true);
  assert.equal(nesting.isSpawnInstruction('ask theparent agent to use ecc-other'), true);
  assert.equal(nesting.isSpawnInstruction('return tothe parent agent and use ecc-other'), true);
  assert.equal(nesting.isSpawnInstruction('return to theparent agent and use ecc-other'), true);
  assert.equal(nesting.isSpawnInstruction('theparent agent should use ecc-other'), true);
});


t('single-quoted spawn examples are ignored and contractions stay intact', () => {
  const quoted = "- 'Next step: run ecc-demo'\n";
  assert.deepEqual(nesting.findNestedSpawns(quoted), []);
  assert.equal(nesting.rewriteNestedAgentSpawns(quoted), quoted);
  const contraction = "Don't wait: Use `ecc-other` because it's faster.\n";
  assert.equal(nesting.isSpawnInstruction("Don't wait: Use `ecc-other` because it's faster."), true);
  assert.deepEqual(nesting.findNestedSpawns(contraction), ["Don't wait: Use `ecc-other` because it's faster."]);
  assert.equal(
    nesting.rewriteNestedAgentSpawns(contraction),
    "Don't wait: ask the parent agent to Use `ecc-other` because it's faster.\n"
  );
  const closed = "Don't wait: Use `ecc-other`, it's fine.\n";
  assert.deepEqual(nesting.findNestedSpawns(closed), ["Don't wait: Use `ecc-other`, it's fine."]);
  const two = "'run ecc-other' then 'use ecc-other'\n";
  assert.deepEqual(nesting.findNestedSpawns(two), []);
  assert.equal(nesting.rewriteNestedAgentSpawns(two), two);
  const mixed = "See 'notes' then Use ecc-other and 'more'\n";
  assert.deepEqual(nesting.findNestedSpawns(mixed), ["See 'notes' then Use ecc-other and 'more'"]);
  assert.deepEqual(nesting.findNestedSpawns("Please 'run ecc-demo'now\n"), ["Please 'run ecc-demo'now"]);
  assert.deepEqual(nesting.findNestedSpawns("Please 'run ecc-demo'2\n"), ["Please 'run ecc-demo'2"]);
  assert.deepEqual(nesting.findNestedSpawns("Please 'run ecc-demo'X\n"), ["Please 'run ecc-demo'X"]);
  assert.deepEqual(nesting.findNestedSpawns("1'Next step: run ecc-demo'\n"), ["1'Next step: run ecc-demo'"]);
  assert.deepEqual(nesting.findNestedSpawns("A'Next step: run ecc-demo'\n"), ["A'Next step: run ecc-demo'"]);
  assert.deepEqual(nesting.findNestedSpawns("a'Next step: run ecc-demo'\n"), ["a'Next step: run ecc-demo'"]);
});


t('quoted agent names are nested spawns and quoted example phrases stay examples', () => {
  assert.equal(nesting.isSpawnInstruction("Use 'ecc-other'"), true);
  assert.equal(nesting.isSpawnInstruction("Launch 'ecc-other' now"), true);
  assert.equal(nesting.isSpawnInstruction('Use "ecc-other"'), true);
  assert.deepEqual(nesting.findNestedSpawns("Use 'ecc-other'\n"), ["Use 'ecc-other'"]);
  assert.deepEqual(nesting.findNestedSpawns("Launch 'ecc-other' now\n"), ["Launch 'ecc-other' now"]);
  assert.deepEqual(nesting.findNestedSpawns('Use "ecc-other"\n'), ['Use "ecc-other"']);
  assert.equal(
    nesting.rewriteNestedAgentSpawns("Use 'ecc-other'\n"),
    "Ask the parent agent to use 'ecc-other'\n"
  );
  assert.equal(
    nesting.rewriteNestedAgentSpawns("Launch 'ecc-other' now\n"),
    "Ask the parent agent to launch 'ecc-other' now\n"
  );
  assert.equal(
    nesting.rewriteNestedAgentSpawns('Use "ecc-other"\n'),
    'Ask the parent agent to use "ecc-other"\n'
  );
  const dq = '"Next step: run ecc-demo"\n';
  const sq = "'Next step: run ecc-demo'\n";
  assert.deepEqual(nesting.findNestedSpawns(dq), []);
  assert.equal(nesting.rewriteNestedAgentSpawns(dq), dq);
  assert.deepEqual(nesting.findNestedSpawns(sq), []);
  assert.equal(nesting.rewriteNestedAgentSpawns(sq), sq);
  const contraction = "Don't wait: Use `ecc-other` because it's faster.\n";
  assert.deepEqual(nesting.findNestedSpawns(contraction), ["Don't wait: Use `ecc-other` because it's faster."]);
});


t('body-leading horizontal rule still scans nested spawns', () => {
  const hr = '---\nname: ecc-demo\ndescription: demo\n---\n---\nUse ecc-other\n---\n';
  assert.deepEqual(nesting.findNestedSpawns(hr), ['Use ecc-other']);
  assert.equal(
    nesting.rewriteNestedAgentSpawns(hr),
    '---\nname: ecc-demo\ndescription: demo\n---\n---\nAsk the parent agent to use ecc-other\n---\n'
  );
  inspectExact({
    agents: { 'ecc-demo': hr },
  }, 'agents/ecc-demo.md: nested subagent spawn: Use ecc-other');
  inspectExact({
    agents: {
      'ecc-demo': '---\nname: ecc-demo\ndescription: demo\nmodel: inherit\n---\n---\nUse ecc-other\n---\n',
    },
  }, 'agents/ecc-demo.md: nested subagent spawn: Use ecc-other');
});


t('double-quoted handoffs, mixed quoted examples, and body-only rewrite', () => {
  assert.equal(nesting.isSpawnInstruction('delegate to "ecc-other"'), true);
  assert.equal(nesting.isSpawnInstruction('hand off to "ecc-other"'), true);
  assert.equal(nesting.isSpawnInstruction('escalate to "ecc-security-reviewer"'), true);
  assert.deepEqual(nesting.findNestedSpawns('delegate to "ecc-other"\n'), ['delegate to "ecc-other"']);
  assert.deepEqual(nesting.findNestedSpawns('hand off to "ecc-other"\n'), ['hand off to "ecc-other"']);
  assert.deepEqual(nesting.findNestedSpawns('escalate to "ecc-security-reviewer"\n'), ['escalate to "ecc-security-reviewer"']);
  assert.equal(
    nesting.rewriteNestedAgentSpawns('delegate to "ecc-other"\n'),
    'ask the parent agent to delegate to "ecc-other"\n'
  );
  assert.equal(
    nesting.rewriteNestedAgentSpawns('hand off to "ecc-other"\n'),
    'ask the parent agent to hand off to "ecc-other"\n'
  );
  assert.equal(
    nesting.rewriteNestedAgentSpawns('escalate to "ecc-security-reviewer"\n'),
    'ask the parent agent to escalate to "ecc-security-reviewer"\n'
  );
  const mixedDq = 'Use ecc-demo and say "Next step: run ecc-other"\n';
  const mixedSq = "Use ecc-demo and say 'Next step: run ecc-other'\n";
  assert.deepEqual(nesting.findNestedSpawns(mixedDq), ['Use ecc-demo and say "Next step: run ecc-other"']);
  assert.equal(
    nesting.rewriteNestedAgentSpawns(mixedDq),
    'Ask the parent agent to use ecc-demo and say "Next step: run ecc-other"\n'
  );
  assert.deepEqual(nesting.findNestedSpawns(mixedSq), ["Use ecc-demo and say 'Next step: run ecc-other'"]);
  assert.equal(
    nesting.rewriteNestedAgentSpawns(mixedSq),
    "Ask the parent agent to use ecc-demo and say 'Next step: run ecc-other'\n"
  );
  const bodyOnly = '---\nUse ecc-other\n---\n\nDo the work.\n';
  assert.deepEqual(nesting.findNestedSpawns(bodyOnly, { hasFrontmatter: false }), ['Use ecc-other']);
  assert.equal(
    nesting.rewriteNestedAgentSpawns(bodyOnly, { hasFrontmatter: false }),
    '---\nAsk the parent agent to use ecc-other\n---\n\nDo the work.\n'
  );
  assert.deepEqual(nesting.findNestedSpawns(bodyOnly), []);
  assert.equal(nesting.rewriteNestedAgentSpawns(bodyOnly), bodyOnly);
  const fmSpawn = '---\nname: ecc-demo\ndescription: Use ecc-other\nmodel: inherit\n---\n\nUse ecc-other\n';
  assert.deepEqual(nesting.findNestedSpawns(fmSpawn, { hasFrontmatter: true }), ['Use ecc-other']);
  assert.equal(
    nesting.rewriteNestedAgentSpawns(fmSpawn, { hasFrontmatter: true }),
    '---\nname: ecc-demo\ndescription: Use ecc-other\nmodel: inherit\n---\n\nAsk the parent agent to use ecc-other\n'
  );
  assert.equal(
    nesting.rewriteNestedAgentSpawns('Use ecc-demo and "run ecc-other" then "use ecc-other"\n'),
    'Ask the parent agent to use ecc-demo and "run ecc-other" then "use ecc-other"\n'
  );
  assert.equal(
    nesting.rewriteNestedAgentSpawns("Use ecc-demo and 'run ecc-other' then 'use ecc-other'\n"),
    "Ask the parent agent to use ecc-demo and 'run ecc-other' then 'use ecc-other'\n"
  );
  assert.equal(
    nesting.rewriteNestedAgentSpawns('Use ecc-demo and "run"\n'),
    'Ask the parent agent to use ecc-demo and "ask the parent agent to run"\n'
  );
  assert.equal(
    nesting.rewriteNestedAgentSpawns("Use ecc-demo and 'run'\n"),
    "Ask the parent agent to use ecc-demo and 'ask the parent agent to run'\n"
  );
  assert.equal(
    nesting.rewriteNestedAgentSpawns("Don't wait: Use ecc-other because it's faster.\n"),
    "Don't wait: ask the parent agent to Use ecc-other because it's faster.\n"
  );
  assert.equal(
    nesting.rewriteNestedAgentSpawns("Use ecc-demo a'Next step: run ecc-other'\n"),
    "Ask the parent agent to use ecc-demo a'Next step: ask the parent agent to run ecc-other'\n"
  );
  assert.equal(
    nesting.rewriteNestedAgentSpawns("Use ecc-demo A'Next step: run ecc-other'\n"),
    "Ask the parent agent to use ecc-demo A'Next step: ask the parent agent to run ecc-other'\n"
  );
  assert.equal(
    nesting.rewriteNestedAgentSpawns("Use ecc-demo 1'Next step: run ecc-other'\n"),
    "Ask the parent agent to use ecc-demo 1'Next step: ask the parent agent to run ecc-other'\n"
  );
  assert.equal(
    nesting.rewriteNestedAgentSpawns("Use ecc-demo 'Next step: run ecc-other'x\n"),
    "Ask the parent agent to use ecc-demo 'Next step: ask the parent agent to run ecc-other'x\n"
  );
  assert.equal(
    nesting.rewriteNestedAgentSpawns("Use ecc-demo 'Next step: run ecc-other'X\n"),
    "Ask the parent agent to use ecc-demo 'Next step: ask the parent agent to run ecc-other'X\n"
  );
  assert.equal(
    nesting.rewriteNestedAgentSpawns("Use ecc-demo 'Next step: run ecc-other'2\n"),
    "Ask the parent agent to use ecc-demo 'Next step: ask the parent agent to run ecc-other'2\n"
  );
  assert.equal(
    nesting.rewriteNestedAgentSpawns("Use ecc-demo 'run ecc-other'now\n"),
    "Ask the parent agent to use ecc-demo 'ask the parent agent to run ecc-other'now\n"
  );
  assert.equal(
    nesting.rewriteNestedAgentSpawns('Use ecc-demo "" and "run ecc-other"\n'),
    'Ask the parent agent to use ecc-demo "" and "run ecc-other"\n'
  );
  assert.equal(
    nesting.rewriteNestedAgentSpawns("Use ecc-demo '' and 'run ecc-other'\n"),
    "Ask the parent agent to use ecc-demo '' and 'run ecc-other'\n"
  );
  assert.equal(
    nesting.rewriteNestedAgentSpawns("Use 'notes here' then run ecc-other and 'more notes'\n"),
    "Ask the parent agent to use 'notes here' then ask the parent agent to run ecc-other and 'more notes'\n"
  );
  assert.equal(
    nesting.rewriteNestedAgentSpawns("'Next step: run ecc-other' and Use ecc-demo\n"),
    "'Next step: run ecc-other' and ask the parent agent to Use ecc-demo\n"
  );
  assert.equal(
    nesting.rewriteNestedAgentSpawns('Use ecc-demo\u0000\u0000\n'),
    'Ask the parent agent to use ecc-demo\u0000\u0000\n'
  );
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
