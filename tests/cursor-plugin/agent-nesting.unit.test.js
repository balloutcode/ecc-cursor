'use strict';

const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const { inspectPlugin } = require('../../scripts/lib/cursor-plugin/agents-commands');
const nesting = require('../../scripts/lib/cursor-plugin/agent-nesting');
const { createAgentRefTransform, rewriteDocsLookupAlias } = require('../../scripts/lib/cursor-plugin/agent-refs');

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


function inspectExact(spec, expected) {
  withBundle(spec, (_dir, bundle) => {
    const result = inspectPlugin(bundle);
    assert.ok(result.failures.includes(expected), `missing ${JSON.stringify(expected)}; got ${result.failures.join(' | ')}`);
  });
}


t('broken ecc refs and nesting fail', () => {
  withBundle({
    agents: { 'ecc-demo': `${validAgent('ecc-demo')}Use \`ecc-other\` next.\n` },
  }, (_dir, bundle) => {
    const result = inspectPlugin(bundle);
    assert.ok(result.failures.some(msg => /nested subagent spawn/.test(msg)), result.failures.join(' | '));
  });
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
    'both agents should be invoked by the parent agent\n'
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


t('mutation kill: nesting rewrite flags, body scan, and case', () => {
  assert.equal(nesting.isSpawnInstruction('INVOKE BOTH AGENTS'), true);
  assert.equal(nesting.isSpawnInstruction('ecc-other SHOULD BE INVOKED'), true);
  assert.equal(nesting.isSpawnInstruction('Use ecc-other because it has been invoked'), true);
  assert.equal(nesting.isSpawnInstruction('escalate to the reviewer'), false);
  assert.equal(nesting.isSpawnInstruction('HAS BEEN INVOKED Use ecc-other'), true);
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
    'BOTH AGENTS should be invoked by the parent agent\n'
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
    'Ask the parent agent to use `ecc-other` because it has been invoked\n'
  );
  assert.equal(nesting.rewriteNestedAgentSpawns(12), '12');
  assert.deepEqual(nesting.findNestedSpawns(12), []);
  const noFm = nesting.rewriteNestedAgentSpawns('Use `ecc-other`\nplain\n');
  assert.equal(noFm, 'Ask the parent agent to use `ecc-other`\nplain\n');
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
  assert.equal(nesting.isSpawnInstruction('Have the parent agent run ecc-other'), true);
  assert.equal(nesting.isSpawnInstruction('Instruct the parent agent to run ecc-other'), false);
  assert.equal(nesting.isSpawnInstruction('Let the parent agent run ecc-other'), true);
  assert.equal(nesting.isSpawnInstruction('Return to the parent agent and run ecc-other'), true);
  assert.equal(nesting.isSpawnInstruction('Have the parent agent to run ecc-other'), false);
  assert.equal(nesting.isSpawnInstruction('Let the parent agent to run ecc-other'), false);
  assert.equal(nesting.isSpawnInstruction('Return to the parent agent to run ecc-other'), false);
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
    'Ask the parent agent to use ecc-demo and "run"\n'
  );
  assert.equal(
    nesting.rewriteNestedAgentSpawns("Use ecc-demo and 'run'\n"),
    "Ask the parent agent to use ecc-demo and 'run'\n"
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
    "Use 'notes here' then ask the parent agent to run ecc-other and 'more notes'\n"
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


t('backtick and curly-quoted example phrases stay verbatim', () => {
  const mixedBt = 'Use ecc-demo and say `Next step: run ecc-other`\n';
  const mixedCd = 'Use ecc-demo and say “Next step: run ecc-other”\n';
  const mixedCs = 'Use ecc-demo and say ‘Next step: run ecc-other’\n';
  assert.deepEqual(nesting.findNestedSpawns(mixedBt), ['Use ecc-demo and say `Next step: run ecc-other`']);
  assert.equal(
    nesting.rewriteNestedAgentSpawns(mixedBt),
    'Ask the parent agent to use ecc-demo and say `Next step: run ecc-other`\n'
  );
  assert.deepEqual(nesting.findNestedSpawns(mixedCd), ['Use ecc-demo and say “Next step: run ecc-other”']);
  assert.equal(
    nesting.rewriteNestedAgentSpawns(mixedCd),
    'Ask the parent agent to use ecc-demo and say “Next step: run ecc-other”\n'
  );
  assert.deepEqual(nesting.findNestedSpawns(mixedCs), ['Use ecc-demo and say ‘Next step: run ecc-other’']);
  assert.equal(
    nesting.rewriteNestedAgentSpawns(mixedCs),
    'Ask the parent agent to use ecc-demo and say ‘Next step: run ecc-other’\n'
  );
  const onlyBt = '`Next step: run ecc-other`\n';
  const onlyCd = '“Next step: run ecc-other”\n';
  const onlyCs = '‘Next step: run ecc-other’\n';
  assert.deepEqual(nesting.findNestedSpawns(onlyBt), []);
  assert.equal(nesting.rewriteNestedAgentSpawns(onlyBt), onlyBt);
  assert.deepEqual(nesting.findNestedSpawns(onlyCd), []);
  assert.equal(nesting.rewriteNestedAgentSpawns(onlyCd), onlyCd);
  assert.deepEqual(nesting.findNestedSpawns(onlyCs), []);
  assert.equal(nesting.rewriteNestedAgentSpawns(onlyCs), onlyCs);
  assert.equal(
    nesting.rewriteNestedAgentSpawns('Use `ecc-other` next.\n'),
    'Ask the parent agent to use `ecc-other` next.\n'
  );
  assert.equal(
    nesting.rewriteNestedAgentSpawns('Use ecc-demo and say `ecc-other`\n'),
    'Ask the parent agent to use ecc-demo and say `ecc-other`\n'
  );
  assert.equal(nesting.isSpawnInstruction('Use “ecc-other”'), true);
  assert.equal(nesting.isSpawnInstruction('Use ‘ecc-other’'), true);
  assert.equal(nesting.isSpawnInstruction('Launch “ecc-other” now'), true);
  assert.equal(nesting.isSpawnInstruction('delegate to “ecc-other”'), true);
  assert.equal(nesting.isSpawnInstruction('hand off to ‘ecc-other’'), true);
  assert.equal(nesting.isSpawnInstruction('“ecc-other” should be invoked'), true);
  assert.equal(nesting.isSpawnInstruction('‘ecc-other’ should be invoked'), true);
  assert.deepEqual(nesting.findNestedSpawns('Use “ecc-other”\n'), ['Use “ecc-other”']);
  assert.deepEqual(nesting.findNestedSpawns('Use ‘ecc-other’\n'), ['Use ‘ecc-other’']);
  assert.deepEqual(nesting.findNestedSpawns('Launch “ecc-other” now\n'), ['Launch “ecc-other” now']);
  assert.deepEqual(nesting.findNestedSpawns('delegate to “ecc-other”\n'), ['delegate to “ecc-other”']);
  assert.deepEqual(nesting.findNestedSpawns('hand off to ‘ecc-other’\n'), ['hand off to ‘ecc-other’']);
  assert.deepEqual(nesting.findNestedSpawns('“ecc-other” should be invoked\n'), ['“ecc-other” should be invoked']);
  assert.deepEqual(nesting.findNestedSpawns('‘ecc-other’ should be invoked\n'), ['‘ecc-other’ should be invoked']);
  assert.equal(
    nesting.rewriteNestedAgentSpawns('Use “ecc-other”\n'),
    'Ask the parent agent to use “ecc-other”\n'
  );
  assert.equal(
    nesting.rewriteNestedAgentSpawns('Use ‘ecc-other’\n'),
    'Ask the parent agent to use ‘ecc-other’\n'
  );
  assert.equal(
    nesting.rewriteNestedAgentSpawns('Launch “ecc-other” now\n'),
    'Ask the parent agent to launch “ecc-other” now\n'
  );
  assert.equal(
    nesting.rewriteNestedAgentSpawns('delegate to “ecc-other”\n'),
    'ask the parent agent to delegate to “ecc-other”\n'
  );
  assert.equal(
    nesting.rewriteNestedAgentSpawns('hand off to ‘ecc-other’\n'),
    'ask the parent agent to hand off to ‘ecc-other’\n'
  );
  assert.equal(
    nesting.rewriteNestedAgentSpawns('“ecc-other” should be invoked\n'),
    '“ecc-other” should be invoked by the parent agent\n'
  );
  assert.equal(
    nesting.rewriteNestedAgentSpawns('‘ecc-other’ should be invoked\n'),
    '‘ecc-other’ should be invoked by the parent agent\n'
  );
  assert.deepEqual(nesting.findNestedSpawns('Use ecc-other and “notes”\n'), ['Use ecc-other and “notes”']);
  assert.equal(
    nesting.rewriteNestedAgentSpawns('Use ecc-other and “notes”\n'),
    'Ask the parent agent to use ecc-other and “notes”\n'
  );
  assert.deepEqual(nesting.findNestedSpawns('Use ecc-other and ‘notes’\n'), ['Use ecc-other and ‘notes’']);
  assert.equal(
    nesting.rewriteNestedAgentSpawns('Use ecc-other and ‘notes’\n'),
    'Ask the parent agent to use ecc-other and ‘notes’\n'
  );
  const twoBt = '`run ecc-other` then `use ecc-other`\n';
  const twoCd = '“run ecc-other” then “use ecc-other”\n';
  const twoCs = '‘run ecc-other’ then ‘use ecc-other’\n';
  assert.deepEqual(nesting.findNestedSpawns(twoBt), []);
  assert.equal(nesting.rewriteNestedAgentSpawns(twoBt), twoBt);
  assert.deepEqual(nesting.findNestedSpawns(twoCd), []);
  assert.equal(nesting.rewriteNestedAgentSpawns(twoCd), twoCd);
  assert.deepEqual(nesting.findNestedSpawns(twoCs), []);
  assert.equal(nesting.rewriteNestedAgentSpawns(twoCs), twoCs);
  assert.equal(
    nesting.rewriteNestedAgentSpawns('Use ecc-demo and `run ecc-other` then `use ecc-other`\n'),
    'Ask the parent agent to use ecc-demo and `run ecc-other` then `use ecc-other`\n'
  );
  assert.equal(
    nesting.rewriteNestedAgentSpawns('Use ecc-demo and “run ecc-other” then “use ecc-other”\n'),
    'Ask the parent agent to use ecc-demo and “run ecc-other” then “use ecc-other”\n'
  );
  assert.equal(
    nesting.rewriteNestedAgentSpawns('Use ecc-demo and ‘run ecc-other’ then ‘use ecc-other’\n'),
    'Ask the parent agent to use ecc-demo and ‘run ecc-other’ then ‘use ecc-other’\n'
  );
  assert.equal(
    nesting.rewriteNestedAgentSpawns('Use ecc-demo `` and `run ecc-other`\n'),
    'Ask the parent agent to use ecc-demo `` and `run ecc-other`\n'
  );
  assert.equal(
    nesting.rewriteNestedAgentSpawns('Use ecc-demo “” and “run ecc-other”\n'),
    'Ask the parent agent to use ecc-demo “” and “run ecc-other”\n'
  );
  assert.equal(
    nesting.rewriteNestedAgentSpawns('Use ecc-demo ‘’ and ‘run ecc-other’\n'),
    'Ask the parent agent to use ecc-demo ‘’ and ‘run ecc-other’\n'
  );
  assert.deepEqual(nesting.findNestedSpawns('Please ‘run ecc-demo’now\n'), ['Please ‘run ecc-demo’now']);
  assert.deepEqual(nesting.findNestedSpawns('Please ‘run ecc-demo’2\n'), ['Please ‘run ecc-demo’2']);
  assert.deepEqual(nesting.findNestedSpawns('Please ‘run ecc-demo’X\n'), ['Please ‘run ecc-demo’X']);
  assert.deepEqual(nesting.findNestedSpawns('1‘Next step: run ecc-demo’\n'), ['1‘Next step: run ecc-demo’']);
  assert.deepEqual(nesting.findNestedSpawns('A‘Next step: run ecc-demo’\n'), ['A‘Next step: run ecc-demo’']);
  assert.deepEqual(nesting.findNestedSpawns('a‘Next step: run ecc-demo’\n'), ['a‘Next step: run ecc-demo’']);
  assert.equal(
    nesting.rewriteNestedAgentSpawns('Use ecc-demo a‘Next step: run ecc-other’\n'),
    'Ask the parent agent to use ecc-demo a‘Next step: ask the parent agent to run ecc-other’\n'
  );
  assert.equal(
    nesting.rewriteNestedAgentSpawns('Use ecc-demo A‘Next step: run ecc-other’\n'),
    'Ask the parent agent to use ecc-demo A‘Next step: ask the parent agent to run ecc-other’\n'
  );
  assert.equal(
    nesting.rewriteNestedAgentSpawns('Use ecc-demo 1‘Next step: run ecc-other’\n'),
    'Ask the parent agent to use ecc-demo 1‘Next step: ask the parent agent to run ecc-other’\n'
  );
  assert.equal(
    nesting.rewriteNestedAgentSpawns('Use ecc-demo ‘Next step: run ecc-other’x\n'),
    'Ask the parent agent to use ecc-demo ‘Next step: ask the parent agent to run ecc-other’x\n'
  );
  assert.equal(
    nesting.rewriteNestedAgentSpawns('Use ecc-demo ‘Next step: run ecc-other’X\n'),
    'Ask the parent agent to use ecc-demo ‘Next step: ask the parent agent to run ecc-other’X\n'
  );
  assert.equal(
    nesting.rewriteNestedAgentSpawns('Use ecc-demo ‘Next step: run ecc-other’2\n'),
    'Ask the parent agent to use ecc-demo ‘Next step: ask the parent agent to run ecc-other’2\n'
  );
  assert.equal(
    nesting.rewriteNestedAgentSpawns('Use ecc-demo ‘run ecc-other’now\n'),
    'Ask the parent agent to use ecc-demo ‘ask the parent agent to run ecc-other’now\n'
  );
  assert.equal(
    nesting.rewriteNestedAgentSpawns('‘Next step: run ecc-other’ and Use ecc-demo\n'),
    '‘Next step: run ecc-other’ and ask the parent agent to Use ecc-demo\n'
  );
  assert.equal(
    nesting.rewriteNestedAgentSpawns('Use ‘notes here’ then run ecc-other and ‘more notes’\n'),
    'Use ‘notes here’ then ask the parent agent to run ecc-other and ‘more notes’\n'
  );
  const sandBt = '`notes here` Use ecc-demo `more notes`\n';
  const sandCd = '“notes here” Use ecc-demo “more notes”\n';
  const sandCs = '‘notes here’ Use ecc-demo ‘more notes’\n';
  assert.deepEqual(nesting.findNestedSpawns(sandBt), ['`notes here` Use ecc-demo `more notes`']);
  assert.equal(
    nesting.rewriteNestedAgentSpawns(sandBt),
    '`notes here` ask the parent agent to Use ecc-demo `more notes`\n'
  );
  assert.deepEqual(nesting.findNestedSpawns(sandCd), ['“notes here” Use ecc-demo “more notes”']);
  assert.equal(
    nesting.rewriteNestedAgentSpawns(sandCd),
    '“notes here” ask the parent agent to Use ecc-demo “more notes”\n'
  );
  assert.deepEqual(nesting.findNestedSpawns(sandCs), ['‘notes here’ Use ecc-demo ‘more notes’']);
  assert.equal(
    nesting.rewriteNestedAgentSpawns(sandCs),
    '‘notes here’ ask the parent agent to Use ecc-demo ‘more notes’\n'
  );
  assert.deepEqual(nesting.findNestedSpawns('`` and `run ecc-other`\n'), []);
  assert.equal(
    nesting.rewriteNestedAgentSpawns('`` then Use ecc-demo and `run ecc-other`\n'),
    '`` then ask the parent agent to Use ecc-demo and `run ecc-other`\n'
  );
});


t('falsy hasFrontmatter values other than false still strip YAML', () => {
  const bodyOnly = '---\nUse ecc-other\n---\n\nDo the work.\n';
  assert.deepEqual(nesting.findNestedSpawns(bodyOnly, { hasFrontmatter: 0 }), []);
  assert.equal(nesting.rewriteNestedAgentSpawns(bodyOnly, { hasFrontmatter: 0 }), bodyOnly);
  assert.deepEqual(nesting.findNestedSpawns(bodyOnly, { hasFrontmatter: '' }), []);
  assert.equal(nesting.rewriteNestedAgentSpawns(bodyOnly, { hasFrontmatter: '' }), bodyOnly);
});


t('review 9: clause rewrite, parent scope, padded quotes, empty frontmatter', () => {
  const mixedInvoke = 'Use ecc-other and ecc-other should be invoked\n';
  assert.equal(nesting.isSpawnInstruction('Use ecc-other and ecc-other should be invoked'), true);
  assert.deepEqual(nesting.findNestedSpawns(mixedInvoke), ['Use ecc-other and ecc-other should be invoked']);
  const mixedRewritten = nesting.rewriteNestedAgentSpawns(mixedInvoke);
  assert.equal(
    mixedRewritten,
    'Ask the parent agent to use ecc-other and ecc-other should be invoked by the parent agent\n'
  );
  assert.deepEqual(nesting.findNestedSpawns(mixedRewritten), []);

  const laterParent = 'Use ecc-other. Ask the parent agent later.\n';
  assert.equal(nesting.isSpawnInstruction('Use ecc-other. Ask the parent agent later.'), true);
  assert.deepEqual(nesting.findNestedSpawns(laterParent), ['Use ecc-other. Ask the parent agent later.']);
  assert.equal(
    nesting.rewriteNestedAgentSpawns(laterParent),
    'Ask the parent agent to use ecc-other. Ask the parent agent later.\n'
  );
  assert.equal(nesting.isSpawnInstruction('Ask the parent agent to run ecc-other.'), false);
  assert.deepEqual(nesting.findNestedSpawns('Ask the parent agent to run ecc-other.\n'), []);
  assert.equal(
    nesting.rewriteNestedAgentSpawns('Ask the parent agent to run ecc-other.\n'),
    'Ask the parent agent to run ecc-other.\n'
  );

  const padded = 'Use “ecc-other ”\n';
  assert.equal(nesting.isSpawnInstruction('Use “ecc-other ”'), true);
  assert.deepEqual(nesting.findNestedSpawns(padded), ['Use “ecc-other ”']);
  assert.equal(
    nesting.rewriteNestedAgentSpawns(padded),
    'Ask the parent agent to use “ecc-other ”\n'
  );
  const example = '"Next step: run ecc-demo"\n';
  assert.deepEqual(nesting.findNestedSpawns(example), []);
  assert.equal(nesting.rewriteNestedAgentSpawns(example), example);

  const emptyFm = '---\n\n---\nUse ecc-other\n';
  assert.deepEqual(nesting.findNestedSpawns(emptyFm), ['Use ecc-other']);
  assert.equal(
    nesting.rewriteNestedAgentSpawns(emptyFm),
    '---\n\n---\nAsk the parent agent to use ecc-other\n'
  );

  assert.equal(nesting.isSpawnInstruction(12), false);
  for (const mark of ['?', '!', ';']) {
    const line = `Use ecc-other${mark} Ask the parent agent later.`;
    assert.equal(nesting.isSpawnInstruction(line), true);
    assert.deepEqual(nesting.findNestedSpawns(`${line}\n`), [line]);
    assert.equal(
      nesting.rewriteNestedAgentSpawns(`${line}\n`),
      `Ask the parent agent to use ecc-other${mark} Ask the parent agent later.\n`
    );
  }
  assert.deepEqual(nesting.findNestedSpawns('"a run ecc-demo"\n'), []);
  assert.equal(nesting.rewriteNestedAgentSpawns('"a run ecc-demo"\n'), '"a run ecc-demo"\n');
  assert.equal(
    nesting.rewriteNestedAgentSpawns('Use ecc-demo and "a run"\n'),
    'Ask the parent agent to use ecc-demo and "a run"\n'
  );
  assert.equal(
    nesting.rewriteNestedAgentSpawns('Use ecc-demo and "run x"\n'),
    'Ask the parent agent to use ecc-demo and "run x"\n'
  );
  assert.equal(
    nesting.rewriteNestedAgentSpawns('invoke both agents\n'),
    'ask the parent agent to invoke both agents\n'
  );
  assert.equal(
    nesting.rewriteNestedAgentSpawns('hand off to ecc-other and ecc-other should be invoked\n'),
    'ask the parent agent to hand off to ecc-other and ecc-other should be invoked by the parent agent\n'
  );
  const dotted = 'Ask the parent agent to invoke both agents. For a pure `.ts` change, invoke only `ecc-typescript-reviewer`.';
  assert.equal(nesting.isSpawnInstruction(dotted), true);
  assert.deepEqual(nesting.findNestedSpawns(`${dotted}\n`), [dotted]);
  assert.equal(
    nesting.rewriteNestedAgentSpawns(`${dotted}\n`),
    'Ask the parent agent to invoke both agents. For a pure `.ts` change, ask the parent agent to invoke only `ecc-typescript-reviewer`.\n'
  );
  assert.deepEqual(
    nesting.findNestedSpawns(nesting.rewriteNestedAgentSpawns(`${dotted}\n`)),
    []
  );
  assert.equal(
    nesting.isSpawnInstruction('Ask the parent agent to review file.ts and use ecc-other'),
    true
  );
});


t('review 10: per-match parent checks, past tense, and should-be-invoked rewrite', () => {
  assert.equal(nesting.isSpawnInstruction('Use ecc-other because it has been invoked'), true);
  assert.deepEqual(
    nesting.findNestedSpawns('Use ecc-other because it has been invoked\n'),
    ['Use ecc-other because it has been invoked']
  );
  assert.equal(
    nesting.rewriteNestedAgentSpawns('Use ecc-other because it has been invoked\n'),
    'Ask the parent agent to use ecc-other because it has been invoked\n'
  );
  assert.equal(nesting.isSpawnInstruction('Use ecc-other. The reviewer has been invoked.'), true);
  assert.equal(
    nesting.rewriteNestedAgentSpawns('Use ecc-other. The reviewer has been invoked.\n'),
    'Ask the parent agent to use ecc-other. The reviewer has been invoked.\n'
  );
  assert.equal(nesting.isSpawnInstruction('Launch ecc-other; the previous agent has been invoked.'), true);
  assert.equal(
    nesting.rewriteNestedAgentSpawns('Launch ecc-other; the previous agent has been invoked.\n'),
    'Ask the parent agent to launch ecc-other; the previous agent has been invoked.\n'
  );
  assert.equal(nesting.isSpawnInstruction('The reviewer has been invoked.'), false);
  assert.deepEqual(nesting.findNestedSpawns('The reviewer has been invoked.\n'), []);

  const mixedParent = 'Ask the parent agent to review file.ts and use ecc-other\n';
  assert.equal(nesting.isSpawnInstruction('Ask the parent agent to review file.ts and use ecc-other'), true);
  assert.deepEqual(nesting.findNestedSpawns(mixedParent), ['Ask the parent agent to review file.ts and use ecc-other']);
  const mixedParentRewritten = nesting.rewriteNestedAgentSpawns(mixedParent);
  assert.equal(
    mixedParentRewritten,
    'Ask the parent agent to review file.ts and ask the parent agent to use ecc-other\n'
  );
  assert.deepEqual(nesting.findNestedSpawns(mixedParentRewritten), []);
  assert.equal(nesting.isSpawnInstruction('Use ecc-other and Ask the parent agent later'), true);
  assert.equal(
    nesting.rewriteNestedAgentSpawns('Use ecc-other and Ask the parent agent later\n'),
    'Ask the parent agent to use ecc-other and Ask the parent agent later\n'
  );

  const bothAndUse = 'both agents should be invoked and use ecc-other\n';
  const bothAndUseRewritten = nesting.rewriteNestedAgentSpawns(bothAndUse);
  assert.equal(
    bothAndUseRewritten,
    'both agents should be invoked by the parent agent and ask the parent agent to use ecc-other\n'
  );
  assert.deepEqual(nesting.findNestedSpawns(bothAndUseRewritten), []);

  assert.equal(nesting.isSpawnInstruction('Ask the parent agent to run ecc-other.'), false);
  assert.deepEqual(nesting.findNestedSpawns('Ask the parent agent to run ecc-other.\n'), []);
  assert.equal(
    nesting.rewriteNestedAgentSpawns('Ask the parent agent to run ecc-other.\n'),
    'Ask the parent agent to run ecc-other.\n'
  );

  const three = 'Use ecc-a. Use ecc-b. Use ecc-c.\n';
  assert.equal(nesting.isSpawnInstruction('Use ecc-a. Use ecc-b. Use ecc-c.'), true);
  assert.deepEqual(nesting.findNestedSpawns(three), ['Use ecc-a. Use ecc-b. Use ecc-c.']);
  const threeRewritten = nesting.rewriteNestedAgentSpawns(three);
  assert.equal(
    threeRewritten,
    'Ask the parent agent to use ecc-a. ask the parent agent to Use ecc-b. ask the parent agent to Use ecc-c.\n'
  );
  assert.deepEqual(nesting.findNestedSpawns(threeRewritten), []);
});


t('quoted multi-word examples keep both interior slice edges', () => {
  const trailing = 'Use "ecc-other x"\n';
  assert.equal(nesting.isSpawnInstruction('Use "ecc-other x"'), true);
  assert.deepEqual(nesting.findNestedSpawns(trailing), []);
  assert.equal(nesting.rewriteNestedAgentSpawns(trailing), trailing);
  const leading = 'Use "a ecc-other"\n';
  assert.deepEqual(nesting.findNestedSpawns(leading), []);
  assert.equal(nesting.rewriteNestedAgentSpawns(leading), leading);
  const leadToken = '"a run ecc-other"\n';
  assert.equal(nesting.isSpawnInstruction('"a run ecc-other"'), true);
  assert.deepEqual(nesting.findNestedSpawns(leadToken), []);
  assert.equal(nesting.rewriteNestedAgentSpawns(leadToken), leadToken);
  const edge = '"a ecc-other" should be invoked\n';
  assert.equal(nesting.isSpawnInstruction('"a ecc-other" should be invoked'), true);
  assert.deepEqual(nesting.findNestedSpawns(edge), []);
  assert.equal(nesting.rewriteNestedAgentSpawns(edge), edge);
  const trail = '"ecc-other x" should be invoked\n';
  assert.deepEqual(nesting.findNestedSpawns(trail), []);
  assert.equal(nesting.rewriteNestedAgentSpawns(trail), trail);
});


t('mutation kill: parent lead-in spaces, should suffix, and two should-hits', () => {
  assert.equal(nesting.isSpawnInstruction('Ask the parent agentto run ecc-other'), true);
  assert.equal(nesting.isSpawnInstruction('the parent agentshould use ecc-other'), true);
  assert.equal(nesting.isSpawnInstruction('the parent agent shouldalso use ecc-other'), true);
  assert.equal(nesting.isSpawnInstruction('the parent agent should also use ecc-other'), false);
  assert.equal(nesting.isSpawnInstruction('ecc-other should be invoked later by the parent agent'), true);
  assert.equal(nesting.isSpawnInstruction('ecc-other should be invoked bythe parent agent'), true);
  assert.equal(nesting.isSpawnInstruction('ecc-other should be invoked by theparent agent'), true);
  assert.equal(nesting.isSpawnInstruction('ecc-other should be invoked BY THE PARENT AGENT'), false);
  assert.equal(
    nesting.rewriteNestedAgentSpawns('ecc-a should be invoked and ecc-b should be invoked\n'),
    'ecc-a should be invoked by the parent agent and ecc-b should be invoked by the parent agent\n'
  );
  assert.equal(
    nesting.rewriteNestedAgentSpawns('Use ecc-a. Use ecc-b. Use ecc-c.\n'),
    'Ask the parent agent to use ecc-a. ask the parent agent to Use ecc-b. ask the parent agent to Use ecc-c.\n'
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
