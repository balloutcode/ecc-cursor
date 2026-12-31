/**
 * Phase-5 tests for the ecc-cursor build: command transform and link fail mode.
 *
 * Run with: node tests/cursor-plugin/commands.test.js
 */

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const REPO_ROOT = path.resolve(__dirname, '..', '..');
const OUT_ROOT = path.join(REPO_ROOT, 'build', 'cursor-plugin', 'everything-grok-build');
const REPORT_PATH = path.join(REPO_ROOT, 'build', 'cursor-plugin', 'report.json');
const C = require('../../scripts/lib/cursor-plugin/commands');
const S = require('../../scripts/lib/cursor-plugin/skills');
const R = require('../../scripts/lib/cursor-plugin/rules');
const T = require('../../scripts/lib/cursor-plugin/transforms');
const N = require('../../scripts/lib/cursor-plugin/agent-names');
const { createAgentRefTransform } = require('../../scripts/lib/cursor-plugin/agent-refs');
const { checkLinks } = require('../../scripts/cursor-plugin/check-links');
const { lineHasMarker, stripAllowlisted } = require('../../scripts/lib/cursor-plugin/claude-bundle-scan');

const COLLISIONS = [
  'ecc-guide', 'issue-review', 'learn', 'marketing-campaign', 'memory', 'orch-add-feature', 'orch-build-mvp',
  'orch-change-feature', 'orch-fix-defect', 'orch-refine-code', 'plan', 'plan-canvas', 'security-scan',
  'sessions', 'token-card',
];
const WRAPPER_COMMANDS = ['multi-backend', 'multi-execute', 'multi-frontend', 'multi-plan', 'multi-workflow', 'orch-review', 'santa-loop'];
const BODY_REPLACEMENTS = [...WRAPPER_COMMANDS, 'astra-review', 'auto-update', 'project-init'].sort();
const SHIMS = ['api', 'backend', 'docs', 'e2e', 'eval', 'frontend', 'memory', 'mle', 'research', 'security-audit', 'tdd', 'verify'];

function runNode(args) {
  return spawnSync(process.execPath, args, { encoding: 'utf8', cwd: REPO_ROOT, timeout: 120000 });
}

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

function shellBodies(content, langRe) {
  const lines = content.split('\n');
  const bodies = [];
  let fence = null;
  let body = [];
  for (const line of lines) {
    const opened = line.match(/^(\s*)(`{3,}|~{3,})(.*)$/);
    if (!fence && opened) {
      const lang = opened[3].trim().split(/\s+/)[0] || '';
      fence = { marker: opened[2], lang };
      body = [];
      continue;
    }
    if (fence && line.trim().length >= fence.marker.length && new RegExp(`^\\${fence.marker[0]}{${fence.marker.length},}$`).test(line.trim())) {
      if (langRe.test(fence.lang)) bodies.push(body.join('\n'));
      fence = null;
      body = [];
      continue;
    }
    if (fence) body.push(line);
  }
  return bodies;
}

/** True when every `<placeholder>` sits inside exactly one quote pair, including inside `$(...)`. */
function argumentQuotedOnce(fenceText, only) {
  let quote = null;
  const subst = [];
  for (let i = 0; i < fenceText.length; i += 1) {
    const ch = fenceText[i];
    const prev = i > 0 ? fenceText[i - 1] : '';
    if (quote === null && ch === '#' && (i === 0 || prev === '\n' || /\s/.test(prev))) {
      const nl = fenceText.indexOf('\n', i);
      i = (nl < 0 ? fenceText.length : nl) - 1;
      continue;
    }
    if (quote !== "'" && ch === '$' && fenceText[i + 1] === '(' && fenceText[i + 2] !== '(') {
      subst.push(quote);
      quote = null;
      i += 1;
      continue;
    }
    if (quote === null && ch === ')' && subst.length > 0) {
      quote = subst.pop();
      continue;
    }
    if ((ch === '"' || ch === "'") && prev !== '\\') {
      if (quote === ch) quote = null;
      else if (quote === null) quote = ch;
      continue;
    }
    const placeholder = fenceText.slice(i).match(/^<[^<>\s]+>/);
    if (!placeholder) continue;
    if (only && placeholder[0] !== only) {
      i += placeholder[0].length - 1;
      continue;
    }
    if (quote !== '"' && quote !== "'") return false;
    const closer = fenceText.indexOf(quote, i + placeholder[0].length);
    const opener = fenceText.lastIndexOf(quote, i);
    if (opener < 0 || closer < 0) return false;
    i += placeholder[0].length - 1;
  }
  return true;
}

function walkMd(root) {
  const out = [];
  const walk = dir => {
    if (!fs.existsSync(dir)) return;
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, e.name);
      if (e.isDirectory()) walk(full);
      else if (e.isFile() && e.name.endsWith('.md')) out.push(full);
    }
  };
  walk(root);
  return out;
}

function makeTransform(skillNames) {
  const names = skillNames || new Set(COLLISIONS);
  const renames = {};
  for (const stem of names) renames[stem] = C.pluginCommandName(stem, names);
  const namespaces = R.listRuleNamespaces(REPO_ROOT);
  return C.createCommandTransform({
    repoRoot: REPO_ROOT,
    pathMap: S.loadPathMap(REPO_ROOT),
    builtSkills: names,
    ruleRefs: R.createRuleRefTransform(namespaces),
    agentRefs: createAgentRefTransform(N.loadAgentNameMap(REPO_ROOT)),
    renames,
  });
}

function runTests() {
  console.log('\n=== Testing cursor-plugin commands transform (phase 5) ===\n');
  let passed = 0;
  let failed = 0;
  const t = (name, fn) => (test(name, fn) ? passed++ : failed++);

  t('plugin command names: skill collisions gain an ecc- prefix', () => {
    const skills = new Set(['plan-canvas', 'ecc-guide', 'tdd']);
    assert.strictEqual(C.pluginCommandName('plan', skills), 'ecc-plan');
    assert.strictEqual(C.pluginCommandName('learn', skills), 'ecc-learn');
    assert.strictEqual(C.pluginCommandName('memory', skills), 'ecc-memory');
    assert.strictEqual(C.pluginCommandName('sessions', skills), 'ecc-sessions');
    assert.strictEqual(C.pluginCommandName('plan-canvas', skills), 'ecc-plan-canvas');
    assert.strictEqual(C.pluginCommandName('ecc-guide', skills), 'ecc-ecc-guide');
    assert.strictEqual(C.pluginCommandName('tdd', new Set()), 'tdd');
  });

  t('$ARGUMENTS becomes an Arguments block; argument-hint folds into description', () => {
    const tr = makeTransform(new Set());
    const src = [
      '---',
      'description: Review the change',
      'argument-hint: "[pr-number | blank]"',
      'model: opus',
      '---',
      '# Review',
      '',
      'Scope: $ARGUMENTS',
      '',
    ].join('\n');
    const once = tr(src, { commandName: 'code-review', pluginName: 'code-review' });
    const twice = tr(once.content, { commandName: 'code-review', pluginName: 'code-review' });
    assert.strictEqual(twice.content, once.content, 'command transform is not idempotent');
    assert.ok(!once.content.includes('$ARGUMENTS'), 'token survived');
    assert.ok(!once.content.includes('argument-hint:'), 'argument-hint survived');
    assert.ok(!/model:\s*["']?opus/.test(once.content), 'model pin survived');
    assert.ok(once.content.includes('name: code-review'), 'name missing');
    assert.ok(once.content.includes('Arguments: [pr-number | blank].'), 'hint not folded');
    assert.ok(once.content.includes('## Arguments'), 'arguments block missing');
    assert.ok(once.content.includes('the text the user wrote after `/code-review`'), 'block wording missing');
    assert.ok(once.content.includes('the text after `/code-review`'), 'inline wording missing');
    assert.strictEqual(once.meta.argumentHintsFolded, 1);
    assert.strictEqual(once.meta.argumentsRewritten, 1);
    const shell = tr([
      '---',
      'description: Run a command',
      '---',
      '# Run',
      '',
      '```bash',
      'node -e "code" "$ARGUMENTS"',
      'cat "$ARGUMENTS"',
      '```',
      '',
      'Input: $ARGUMENTS',
      '',
    ].join('\n'), { commandName: 'sessions', pluginName: 'sessions' });
    const fenced = shell.content.split('```bash\n')[1].split('\n```')[0];
    assert.ok(!fenced.includes('the text after'), 'shell fence kept the prose placeholder');
    assert.ok(argumentQuotedOnce(fenced, '<arguments>'), 'quoted shell argument was not inside one pair of quotes');
    assert.ok(shell.content.includes('the text after `/sessions`'), 'prose argument mention lost the slash form');
    const inline = tr([
      '---',
      'description: Run a command',
      '---',
      '# Run',
      '',
      'Use `$ARGUMENTS` here.',
      '',
      '```bash',
      "# Create an alias for today's session",
      'gh pr view <NUMBER>',
      '```',
      '',
    ].join('\n'), { commandName: 'sessions', pluginName: 'sessions' });
    assert.ok(!inline.content.includes('`the text after `'), 'inline $ARGUMENTS left a nested backtick');
    assert.ok(inline.content.includes('the text after `/sessions`'), 'inline $ARGUMENTS span was not replaced');
    const commented = inline.content.split('```bash\n')[1].split('\n```')[0];
    assert.ok(commented.includes('gh pr view "<NUMBER>"'), 'comment apostrophe hid an unquoted placeholder');
    assert.ok(argumentQuotedOnce(commented), 'comment apostrophe broke quote tracking');
  });

  t('slash collisions inside commands are renamed; prose planner is not', () => {
    const tr = makeTransform(new Set(['plan-canvas']));
    const src = '---\ndescription: Use /plan-canvas after /plan\n---\n\nThe planner notebook stays. Use `planner` for the agent.\n';
    const out = tr(src, { commandName: 'notes', pluginName: 'notes' }).content;
    assert.ok(out.includes('/ecc-plan-canvas'), out);
    assert.ok(out.includes('/plan\n') || out.includes('/plan`') || out.includes('after /plan'), out);
    assert.ok(!out.includes('/plan-canvas'), out);
    assert.ok(out.includes('The planner notebook stays'), out);
    assert.ok(out.includes('`ecc-planner`'), out);
    const again = tr(out, { commandName: 'notes', pluginName: 'notes' }).content;
    assert.strictEqual(again, out, 'slash rewrite is not idempotent');
  });

  let report = null;
  t('build.js exits 0', () => {
    const r = runNode([path.join('scripts', 'cursor-plugin', 'build.js')]);
    assert.strictEqual(r.status, 0, `build failed:\n${r.stderr}\n${r.stdout}`);
    report = JSON.parse(fs.readFileSync(REPORT_PATH, 'utf8'));
  });
  if (!report) {
    console.log(`\n=== ${passed} passed, ${++failed} failed ===\n`);
    process.exit(1);
  }

  t('report: 107 commands, 15 collisions, 12 shims, 10 replaced bodies, 14 argument hints', () => {
    assert.strictEqual(report.phase, 9);
    assert.strictEqual(report.plugin, 'everything-grok-build');
    assert.strictEqual(report.counts.commands.total, 107);
    assert.strictEqual(report.counts.commands.upstream, 95);
    assert.strictEqual(report.counts.commands.overrides, 12);
    assert.deepStrictEqual(report.commands.collisions.map(c => c.from), COLLISIONS);
    assert.deepStrictEqual(report.commands.collisions.map(c => c.to), COLLISIONS.map(name => `ecc-${name}`));
    assert.deepStrictEqual(report.commands.legacyShims, SHIMS);
    assert.deepStrictEqual(report.commands.bodiesReplaced, BODY_REPLACEMENTS);
    assert.strictEqual(report.commands.argumentHintsFolded, 14);
    assert.ok(report.commands.argumentsRewritten > 0, 'no $ARGUMENTS rewrites');
    assert.ok(report.commands.pathRewrites > 0, 'no path rewrites');
    assert.ok(report.commands.agentRefsRenamed > 0, 'no agent refs');
    assert.ok(report.commands.agentRefsStructured > 0, 'no structured agent refs in commands');
    assert.ok(report.skills.agentRefsStructured > 0, 'no structured agent refs in skills');
    const structured = report.rules.renamedAgentRefsStructured
      + report.agents.renamedRefsStructured
      + report.skills.agentRefsStructured
      + report.commands.agentRefsStructured;
    assert.ok(structured > 0, 'structured agent-ref total is 0');
  });

  const commandsDir = path.join(OUT_ROOT, 'commands');
  const builtCommands = new Set(fs.readdirSync(commandsDir).filter(f => f.endsWith('.md')).map(f => f.slice(0, -3)));
  const builtSkills = new Set(fs.readdirSync(path.join(OUT_ROOT, 'skills'), { withFileTypes: true }).filter(d => d.isDirectory()).map(d => d.name));

  t('built commands: name matches file, no Claude command tokens, collisions renamed', () => {
    const { rebrandSegment } = require('../../scripts/lib/cursor-plugin/egb-rebrand');
    for (const name of COLLISIONS) {
      const skill = rebrandSegment(name);
      const command = rebrandSegment(`ecc-${name}`);
      assert.ok(!builtCommands.has(skill) || skill === command, `colliding command kept its skill name: ${name}`);
      assert.ok(builtCommands.has(command), `missing renamed command ${command}`);
      if (!S.collidesWithBuiltinSlashCommand(name)) {
        assert.ok(builtSkills.has(skill), `skill removed while renaming the command: ${name}`);
      }
    }
    for (const file of walkMd(commandsDir)) {
      const content = fs.readFileSync(file, 'utf8');
      const base = path.basename(file, '.md');
      const fm = T.splitFrontmatter(content).frontmatter;
      assert.strictEqual(T.getFrontmatterField(fm, 'name'), base, file);
      assert.ok(T.getFrontmatterField(fm, 'description'), `no description: ${base}`);
      assert.ok(!content.includes('$ARGUMENTS'), `$ARGUMENTS in ${base}`);
      assert.ok(!content.includes('codeagent-wrapper'), `codeagent-wrapper in ${base}`);
      assert.ok(!content.includes('.ccg/prompts'), `.ccg/prompts in ${base}`);
      assert.ok(!content.includes('${CLAUDE_PLUGIN_ROOT}'), `plugin root var in ${base}`);
      assert.ok(!/\bmodel:\s*["']?(?:sonnet|opus|haiku|fable)(?![\w-])/i.test(content), `model pin in ${base}`);
    }
  });

  t('wrapper commands delegate to plugin subagents and do not name Codex or Antigravity', () => {
    for (const name of WRAPPER_COMMANDS) {
      const content = fs.readFileSync(path.join(commandsDir, `${name}.md`), 'utf8');
      assert.ok(content.includes('own environment'), `${name} does not say own environment`);
      assert.ok(/`egb-[a-z0-9-]+`/.test(content), `${name} names no egb- subagent`);
      assert.ok(!/Codex|Antigravity|antigravity/.test(content), `${name} still names an external model CLI`);
    }
  });

  t('legacy shims alias a skill that is in the build', () => {
    for (const name of SHIMS) {
      const pluginName = C.pluginCommandName(name, new Set([...builtSkills].map(s => s.replace(/^egb-/, 'ecc-')).concat([...builtSkills])));
      const builtName = pluginName.replace(/^ecc-/, 'egb-');
      const content = fs.readFileSync(path.join(commandsDir, `${builtName}.md`), 'utf8');
      const tokens = content.split(/[^a-z0-9-]+/).filter(token => builtSkills.has(token));
      assert.ok(tokens.length > 0, `${name} does not name a built skill`);
    }
  });

  t('.claude/ in commands only on the command allowlist', () => {
    const allowlist = S.loadPathMap(REPO_ROOT).commandAllowlist;
    for (const file of walkMd(commandsDir)) {
      const base = path.basename(file, '.md');
      const stem = base.startsWith('egb-') && COLLISIONS.includes(base.slice(4)) ? base.slice(4) : base;
      const lines = fs.readFileSync(file, 'utf8').split(/\n/);
      lines.forEach((line, i) => {
        if (!lineHasMarker(line)) return;
        const entry = allowlist[stem];
        const patterns = entry && entry.patterns ? entry.patterns : [];
        const residual = stripAllowlisted(line, patterns.filter(p => p && p !== '*').map(contains => ({ contains })));
        assert.ok(!lineHasMarker(residual), `.claude outside command allowlist: ${base}:${i + 1}: ${line.trim().slice(0, 120)}`);
      });
    }
    for (const [stem, entry] of Object.entries(allowlist)) {
      const pluginName = COLLISIONS.includes(stem) ? `egb-${stem}` : stem;
      const content = fs.readFileSync(path.join(commandsDir, `${pluginName}.md`), 'utf8');
      for (const pattern of entry.patterns) {
        assert.ok(content.includes(pattern), `command allowlist stale for ${stem}: '${pattern}'`);
      }
    }
  });

  t('every scripts/ reference in built commands exists, including shell vars and _r requires', () => {
    const missing = [];
    const resolveBuilt = rel => {
      const candidates = [rel];
      if (!/\.(?:js|cjs|mjs|py|sh)$/.test(rel)) {
        candidates.push(`${rel}.js`, `${rel}.cjs`, `${rel}.mjs`, `${rel}/index.js`);
      }
      return candidates.find(candidate => fs.existsSync(path.join(OUT_ROOT, candidate))) || null;
    };
    for (const file of walkMd(commandsDir)) {
      const shellVarRe = new RegExp(
        `(?:\\$(EGB_ROOT|PLUGIN_ROOT)|${T.PLUGIN_ROOT_SHELL_PATTERN})\\/(scripts\\/[\\w@+.,~/-]+\\.(?:js|cjs|mjs|py|sh))`,
        'g'
      );
      const concatRe = /require\(\s*_r\s*\+\s*['"]\/(scripts\/[\w@+.,~/-]+)['"]\s*\)/g;
      const plainRe = /(?:^|[\s"'`(=])((?:\.{1,2}\/)?scripts\/[\w@+.,~/-]+\.(?:js|cjs|mjs|py|sh))\b/g;
      const content = fs.readFileSync(file, 'utf8');
      const base = path.basename(file);
      const note = (label, rel) => {
        if (!resolveBuilt(rel)) missing.push(`${label} ${rel} <- ${base}`);
      };
      for (const matched of content.matchAll(shellVarRe)) {
        note(matched[1] ? `$${matched[1]}` : 'plugin-root', matched[2]);
      }
      for (const matched of content.matchAll(concatRe)) note('require(_r)', matched[1]);
      for (const matched of content.matchAll(plainRe)) {
        let rel = matched[1];
        if (rel.startsWith('./')) rel = rel.slice(2);
        if (rel.startsWith('../')) continue;
        note('path', rel);
      }
    }
    assert.deepStrictEqual(missing, []);
    for (const rel of [
      'scripts/lib/session-manager.js',
      'scripts/lib/session-aliases.js',
      'scripts/skills-health.js',
    ]) {
      assert.ok(fs.existsSync(path.join(OUT_ROOT, rel)), `command module missing from build: ${rel}`);
    }
  });

  t('node scripts referenced by built commands are in the build', () => {
    const scriptRe = /(?:^|[\s"'`(=])((?:\.{1,2}\/)?scripts\/[\w@+.,~/-]+\.(?:js|cjs|mjs))\b/g;
    const missing = [];
    for (const file of walkMd(commandsDir)) {
      const content = fs.readFileSync(file, 'utf8');
      let matched;
      while ((matched = scriptRe.exec(content)) !== null) {
        let ref = matched[1];
        if (ref.startsWith('./')) ref = ref.slice(2);
        if (ref.startsWith('../')) continue;
        if (!fs.existsSync(path.join(OUT_ROOT, ref))) missing.push(`${ref} <- ${path.basename(file)}`);
      }
    }
    assert.deepStrictEqual(missing, []);
  });

  t('plan-prd -> plan -> tdd-workflow -> code-review -> pr nodes exist and name real agents', () => {
    const requiredCommands = ['plan-prd', 'egb-plan', 'code-review', 'pr'];
    for (const name of requiredCommands) assert.ok(builtCommands.has(name), `missing command ${name}`);
    assert.ok(builtSkills.has('tdd-workflow'), 'missing tdd-workflow skill');
    const plan = fs.readFileSync(path.join(commandsDir, 'egb-plan.md'), 'utf8');
    const review = fs.readFileSync(path.join(commandsDir, 'code-review.md'), 'utf8');
    const agentsDir = path.join(OUT_ROOT, 'agents');
    assert.ok(plan.includes('egb-planner'), 'plan does not name egb-planner');
    assert.ok(fs.existsSync(path.join(agentsDir, 'egb-planner.md')));
    assert.ok(review.includes('egb-code-reviewer') && review.includes('egb-security-reviewer'));
    assert.ok(fs.existsSync(path.join(agentsDir, 'egb-code-reviewer.md')));
    assert.ok(fs.existsSync(path.join(agentsDir, 'egb-security-reviewer.md')));
    assert.ok(!plan.includes('Codex') && !plan.includes('Antigravity'), 'plan still points at external model CLIs');
    const docs = [
      plan,
      review,
      fs.readFileSync(path.join(commandsDir, 'plan-prd.md'), 'utf8'),
      fs.readFileSync(path.join(commandsDir, 'pr.md'), 'utf8'),
      fs.readFileSync(path.join(OUT_ROOT, 'skills', 'tdd-workflow', 'SKILL.md'), 'utf8'),
    ].join('\n');
    const slashRe = /(?:^|[\s`'"(])\/([a-z][a-z0-9-]{1,40})\b/g;
    const repoCommands = new Set(fs.readdirSync(path.join(REPO_ROOT, 'commands')).filter(f => f.endsWith('.md')).map(f => f.slice(0, -3)));
    const broken = new Set();
    let matched;
    while ((matched = slashRe.exec(docs)) !== null) {
      const name = matched[1];
      if (!repoCommands.has(name)) continue;
      if (builtCommands.has(name) || builtSkills.has(name)) continue;
      broken.add(name);
    }
    assert.deepStrictEqual([...broken], []);
  });

  t('phase-4 bare agent names in skills are rewritten in the structured contexts', () => {
    const prompt = fs.readFileSync(path.join(OUT_ROOT, 'skills', 'prompt-optimizer', 'SKILL.md'), 'utf8');
    const pipeline = fs.readFileSync(path.join(OUT_ROOT, 'skills', 'opensource-pipeline', 'SKILL.md'), 'utf8');
    const brown = fs.readFileSync(path.join(OUT_ROOT, 'skills', 'brownfield-retrospective', 'SKILL.md'), 'utf8');
    const orch = fs.readFileSync(path.join(OUT_ROOT, 'skills', 'orch-add-feature', 'SKILL.md'), 'utf8');
    const orchestrate = fs.readFileSync(path.join(OUT_ROOT, 'skills', 'plan-orchestrate', 'SKILL.md'), 'utf8');
    const tdd = fs.readFileSync(path.join(OUT_ROOT, 'skills', 'tdd-workflow', 'SKILL.md'), 'utf8');
    assert.ok(prompt.includes('egb-planner, egb-tdd-guide, egb-code-reviewer'), 'prompt-optimizer table not rewritten');
    assert.ok(!pipeline.includes('subagent_type='), 'Agent(subagent_type=...) survived');
    assert.ok(!pipeline.includes('Agent('), 'Agent() tool call survived');
    assert.ok(pipeline.includes('egb-opensource-forker'));
    assert.ok(brown.includes('egb-planner (scope the row)'));
    assert.ok(orch.includes('egb-security-reviewer'));
    assert.ok(orchestrate.includes('egb-tdd-guide') && orchestrate.includes('egb-python-reviewer'));
    assert.ok(tdd.includes('Prefer `.egb/tdd/` when the project has no documentation directory of its own.'));
    assert.ok(!tdd.includes('Claude-specific local artifacts, the `.egb/tdd/`'), 'tdd sentence still contradicts itself');
    const spec = fs.readFileSync(path.join(OUT_ROOT, 'agents', 'egb-spec-miner.md'), 'utf8');
    assert.ok(spec.includes('Auto-extracted by spec-miner.'), 'output signature was rewritten');
  });

  t('command path fixes: plugin fallback, project skills, homunculus, agent data home', () => {
    const read = name => fs.readFileSync(path.join(commandsDir, `${name}.md`), 'utf8');
    for (const name of ['evolve', 'instinct-import', 'prune', 'promote', 'projects']) {
      const text = read(name);
      assert.ok(text.includes('The path resolves from `EGB_PLUGIN_ROOT`, otherwise `CURSOR_PLUGIN_ROOT`, otherwise the installed plugin copy.'), `${name} resolver prose missing`);
      assert.ok(text.includes('python3 "$INSTINCT_CLI"'), `${name} does not call the resolved instinct CLI`);
      assert.ok(text.includes("p.join(") && text.includes("'skills/continuous-learning-v2/scripts/instinct-cli.py'"), `${name} does not resolve instinct-cli.py from the plugin root`);
      assert.ok(!text.includes('%USERPROFILE%/.cursor/plugins/local/ecc-cursor'), `${name} still uses an unexpanded USERPROFILE path`);
      assert.ok(!text.includes('%USERPROFILE%/.cursor/plugins/local/everything-grok-build'), `${name} still uses an unexpanded USERPROFILE path`);
      assert.ok(!text.includes('$EGB_PLUGIN_ROOT/skills/continuous-learning-v2/scripts/instinct-cli.py'), `${name} still expands an empty EGB_PLUGIN_ROOT`);
      assert.ok(!text.includes('CLAUDE_PLUGIN_ROOT'), `${name} still names CLAUDE_PLUGIN_ROOT`);
      assert.ok(!text.includes(')")""'), `${name} instinct resolver has a doubled quote`);
    }
    const status = read('instinct-status');
    assert.ok(!status.includes('~/.claude/skills/continuous-learning-v2/'), 'legacy skill warning was kept');
    assert.ok(status.includes('`EGB_PLUGIN_ROOT`'), 'instinct-status prose still says CLAUDE_PLUGIN_ROOT');
    assert.ok(!status.includes('CLAUDE_PLUGIN_ROOT'), 'instinct-status still names CLAUDE_PLUGIN_ROOT');
    assert.ok(status.includes('~/.cursor/egb/homunculus/projects/'), 'instinct-status store was not aligned');
    assert.ok(!status.includes('~/.local/share/ecc-homunculus'), 'instinct-status still uses the XDG store');
    assert.ok(!status.includes('<EGB_DATA_HOME>/homunculus'), 'instincts used an unexplained placeholder');
    for (const name of ['evolve', 'instinct-import', 'promote', 'projects']) {
      const text = read(name);
      assert.ok(text.includes('~/.cursor/egb/homunculus'), `${name} homunculus path not aligned`);
      assert.ok(!text.includes('~/.local/share/ecc-homunculus') && !text.includes('~/.claude/homunculus') && !text.includes('<EGB_DATA_HOME>/homunculus'), `${name} homunculus path still wrong`);
    }
    const learn = read('learn-eval');
    const created = read('skill-create');
    assert.ok(learn.includes('`.cursor/skills/<pattern-name>/SKILL.md` in current project'), 'learn-eval project skills path');
    assert.ok(created.includes('`.cursor/skills/`'), 'skill-create project root');
    assert.ok(!learn.includes('.ecc/skills/') && !created.includes('.ecc/skills/'), 'project skills became .ecc/skills');
    assert.ok(!fs.existsSync(path.join(commandsDir, 'cost-report.md')), 'cost-report is excluded until phase 6');
    assert.ok(!fs.existsSync(path.join(OUT_ROOT, 'scripts', 'hooks', 'cost-tracker.js')), 'cost-tracker.js is excluded until phase 6');
    assert.ok(!fs.existsSync(path.join(OUT_ROOT, 'skills', 'cost-tracking')), 'cost-tracking is excluded until phase 6');
    const quoted = /['"]\.claude['"]/;
    const slashCollision = /(?:^|[\s`"(])\/(?:plan-canvas|egb-guide)(?![\w-])/m;
    for (const file of walkMd(commandsDir)) {
      const text = fs.readFileSync(file, 'utf8');
      const base = path.basename(file);
      assert.ok(!quoted.test(text), `${base} still has a quoted .claude path`);
      assert.ok(!slashCollision.test(text), `${base} still has /plan-canvas or /egb-guide`);
    }
    const cli = path.join(OUT_ROOT, 'skills', 'continuous-learning-v2', 'scripts', 'instinct-cli.py');
    assert.ok(fs.existsSync(cli), 'plugin skill script instinct-cli.py missing');
  });

  const SESSION_HOME_LINE = "if (!(((process.env.EGB_DATA_HOME != null && String(process.env.EGB_DATA_HOME).trim() !== '') ? process.env.EGB_DATA_HOME : process.env.ECC_AGENT_DATA_HOME)||'').trim()) process.env.EGB_DATA_HOME = require(_r + '/scripts/lib/agent-data-home').resolveAgentDataHome();";

  t('review fixes: setup-pm, astra-review, project-init, sessions, observer model', () => {
    const read = name => fs.readFileSync(path.join(commandsDir, `${name}.md`), 'utf8');
    const pm = read('setup-pm');
    assert.ok(pm.includes('**Project config**: `.cursor/egb/package-manager.json`'), 'project package-manager path was not retargeted');
    assert.ok(pm.includes('// .cursor/egb/package-manager.json'), 'project example was not retargeted');
    assert.ok(!pm.includes('.claude/package-manager.json'), 'project package-manager path still says .claude/');
    assert.ok(!pm.includes('.ecc/package-manager.json'), 'project config became .ecc');
    assert.ok(pm.includes('~/.cursor/egb/package-manager.json'), 'Cursor default global path missing');
    assert.ok(pm.includes('EGB_DATA_HOME') && pm.includes('.cursor/egb-agent-data.json') && pm.includes('~/.cursor/egb'), 'global resolution prose missing');
    assert.ok(!pm.includes('~/.claude') && !pm.includes('legacy config directory'), 'setup-pm still names a legacy directory');
    assert.ok(!pm.includes('<EGB_DATA_HOME>'), 'global path is still an angle-bracket placeholder');
    const astra = read('astra-review');
    assert.ok(astra.includes('`egb-code-reviewer`') && astra.includes('`egb-security-reviewer`'), 'astra does not delegate to plugin reviewers');
    assert.ok(astra.includes('--base') && astra.includes('--commit') && astra.includes('--files') && astra.includes('--files-from-commit'), 'astra lost the scope flags');
    for (const banned of ['codex', 'Codex', 'GPT-6-Astra', 'astra-review.js', 'consent-to-openai']) {
      assert.ok(!astra.includes(banned), `astra still contains ${banned}`);
    }
    assert.ok(!/\bmodel:\s*["']?(?:sonnet|opus|haiku|fable)(?![\w-])/i.test(astra), 'astra still has a model pin');
    const init = read('project-init');
    assert.ok(!fs.existsSync(path.join(commandsDir, 'loop-status.md')), 'loop-status should be excluded until a Grok Build transcript source exists');
    assert.ok(!fs.existsSync(path.join(OUT_ROOT, 'scripts', 'loop-status.js')), 'loop-status.js should not be seeded while the command is excluded');
    const commandExclusions = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'cursor-plugin', 'maps', 'exclusions.json'), 'utf8')).commands;
    assert.ok(Object.prototype.hasOwnProperty.call(commandExclusions, 'loop-status'), 'loop-status exclusion missing');
    assert.ok(!fs.existsSync(path.join(commandsDir, 'cost-report.md')), 'cost-report is excluded until phase 6');
    assert.ok(!read('egb-sessions').includes('scripts/hooks/cost-tracker.js'), 'sessions still points at cost-tracker.js');
    assert.ok(fs.existsSync(path.join(OUT_ROOT, 'scripts', 'lib', 'agent-data-home.js')), 'agent-data-home.js is not in the build');
    for (const file of walkMd(commandsDir)) {
      const text = fs.readFileSync(file, 'utf8');
      if (!text.includes('<EGB_DATA_HOME>')) continue;
      assert.ok(text.includes('process.env.EGB_DATA_HOME') && text.includes('~/.cursor/egb'), `${path.basename(file)} has an unexplained agent-data placeholder`);
    }
    assert.ok(init.includes('.cursor/hooks.json'), 'project-init does not read .cursor/hooks.json');
    assert.ok(init.includes('Third-Party Imports'), 'project-init does not name the third-party import switch');
    assert.ok(init.includes('https://docs.grok.com/build/agents-window/reference/third-party-hooks'), 'project-init does not cite third-party hooks');
    assert.ok(!init.includes('only a migration source'), 'project-init still calls settings.local.json migration-only');
    assert.ok(!init.includes('Grok Build has no settings.local.json'), 'project-init still denies settings.local.json');
    assert.ok(!init.includes('Grok Build settings.local.json'), 'project-init glued the product name onto settings.local.json');
    assert.ok(!init.includes('.claude/'), 'project-init still names a .claude/ path');
    assert.ok(!init.includes('.ecc/settings.local.json'), 'project-init rewrote settings.local.json');
    assert.ok(!init.includes('exact dry-run command') && !init.includes('exact apply command'), 'project-init still asks for an installer command');
    for (const banned of ['install-state', 'installer', 'install-plan', 'install-apply', '--target']) {
      assert.ok(!init.includes(banned), `project-init still contains ${banned}`);
    }
    const auto = read('auto-update');
    assert.ok(auto.includes('Customize') && auto.includes('install-local') && auto.includes('Developer: Reload Window'), 'auto-update does not describe the Grok Build update path');
    assert.ok(auto.includes('Grok Build') && !/\bThe Cursor plugin\b/.test(auto), 'auto-update still names Cursor as the product');
    assert.ok(!auto.includes('regenerate') && !auto.includes('install-state'), 'auto-update still regenerates install state');
    for (const banned of ['install-state', 'installer', 'install-plan', 'install-apply', '--target', '--dry-run']) {
      assert.ok(!auto.includes(banned), `auto-update still contains ${banned}`);
    }
    const save = read('save-session');
    assert.ok(save.includes('mkdir -p "$SESSION_DIR"'), 'save-session mkdir is not the resolved directory');
    assert.ok(save.includes("resolveAgentDataHome(),'session-data'"), 'save-session resolver missing');
    assert.ok(save.includes('Create `$SESSION_DIR/'), 'save-session file path is not the resolved directory');
    assert.ok(save.includes('~/.cursor/egb/session-data/'), 'save-session prose default missing');
    assert.ok(save.includes('agent data home (`~/.cursor/egb` by default'), 'save-session does not name ~/.cursor/egb as the agent data home');
    assert.ok(!/agent data home is `~\/\.cursor\/ecc\/session-data/i.test(save), 'save-session still calls session-data the agent data home');
    assert.ok(!save.includes('<EGB_DATA_HOME>'), 'save-session still has an angle-bracket path');
    const sessions = read('egb-sessions');
    assert.ok(sessions.includes(SESSION_HOME_LINE), 'sessions snippets do not default EGB_DATA_HOME');
    assert.ok(sessions.includes('agent data home (`~/.cursor/egb` by default)'), 'sessions does not name ~/.cursor/egb as the agent data home');
    assert.ok(sessions.includes('sessions directory `~/.cursor/egb/session-data/`'), 'sessions does not name the sessions directory');
    assert.ok(!/agent data home is `~\/\.cursor\/ecc\/session-data/i.test(sessions), 'sessions still calls session-data the agent data home');
    assert.ok(!/On Cursor the default/i.test(sessions), 'sessions still names Cursor as the product for the default path');
    assert.ok(sessions.includes('~/.cursor/egb/session-data/'), 'sessions default session-data path missing');
    assert.ok(sessions.includes('~/.cursor/egb/sessions/'), 'sessions legacy path missing');
    assert.ok(sessions.includes('~/.cursor/egb/session-aliases.json'), 'sessions alias path missing');
    assert.ok(!sessions.includes('<EGB_DATA_HOME>'), 'sessions still has an angle-bracket agent data path');
    assert.ok(save.includes('resolveAgentDataHome') && sessions.includes("require(_r + '/scripts/lib/agent-data-home').resolveAgentDataHome()"), 'save-session and sessions do not share resolveAgentDataHome');
    const resume = read('resume-session');
    assert.ok(resume.includes('Check `$SESSION_DIR`'), 'resume-session does not open the resolved directory');
    assert.ok(resume.includes("resolveAgentDataHome(),'session-data'"), 'resume-session resolver missing');
    assert.ok(!resume.includes('<EGB_DATA_HOME>'), 'resume-session still has an angle-bracket path');
    const observer = fs.readFileSync(path.join(OUT_ROOT, 'skills', 'continuous-learning-v2', 'agents', 'observer.md'), 'utf8');
    assert.strictEqual(T.getFrontmatterField(T.splitFrontmatter(observer).frontmatter, 'model'), 'inherit');
    const evolve = read('evolve');
    assert.ok(evolve.includes('model: inherit'), 'evolve agent template lost model: inherit');
    assert.ok(!/\bmodel:\s*["']?sonnet(?![\w-])/i.test(evolve), 'evolve template still says model: sonnet');
  });

  t('EGB_ROOT resolver closes with one quote; sessions _r resolver stays intact', () => {
    const names = ['instinct-status', 'skill-health'];
    for (const name of names) {
      const text = fs.readFileSync(path.join(commandsDir, `${name}.md`), 'utf8');
      assert.ok(!text.includes(')")""'), `${name} still has a doubled closing quote`);
      const lines = text.split('\n').filter(line => line.includes('EGB_ROOT="$(node -e "'));
      assert.ok(lines.length > 0, `${name} has no EGB_ROOT line`);
      for (const line of lines) {
        assert.ok(line.includes('console.log(e)")" &&'), `${name} EGB_ROOT tail: ${line.slice(-40)}`);
      }
    }
    const sessions = fs.readFileSync(path.join(commandsDir, 'egb-sessions.md'), 'utf8');
    assert.ok(!sessions.includes(')")""'), 'sessions.md has a doubled closing quote');
    assert.ok(sessions.includes("const _r = (function(){var p=require('path'),o=require('os');"), 'sessions.md lost the _r resolver');
    assert.ok(sessions.includes("return p.join(h,'.cursor','plugins','local','everything-grok-build');})();"), 'sessions.md _r resolver is incomplete');
    assert.ok(!sessions.includes('EGB_ROOT="$(node -e "'), 'sessions.md was rewritten into the EGB_ROOT form');
  });

  t('shell fences use <arguments>; orch-review delegates to ecc-* reviewers', () => {
    const shellFence = /^( {0,3})(`{3,}|~{3,})(.*)$/;
    const shellLang = /^(?:bash|sh|shell|zsh|powershell|pwsh|ps1)\b/i;
    for (const file of walkMd(commandsDir)) {
      const lines = fs.readFileSync(file, 'utf8').split('\n');
      let fence = null;
      lines.forEach((line, index) => {
        const opened = line.match(shellFence);
        if (!fence && opened) {
          const lang = opened[3].trim().split(/\s+/)[0] || '';
          fence = { marker: opened[2], shell: shellLang.test(lang), lang };
          return;
        }
        if (fence && line.trim() === fence.marker) {
          fence = null;
          return;
        }
        if (fence && fence.shell) {
          assert.ok(!line.includes('the text after'), `${path.basename(file)}:${index + 1} prose placeholder inside a shell fence`);
        }
      });
    }
    for (const file of walkMd(commandsDir)) {
      const text = fs.readFileSync(file, 'utf8');
      for (const body of shellBodies(text, /^(?:bash|sh|shell|zsh)$/i)) {
        assert.ok(argumentQuotedOnce(body), `${path.basename(file)} has an angle placeholder outside one pair of quotes`);
      }
    }
    const sessions = fs.readFileSync(path.join(commandsDir, 'egb-sessions.md'), 'utf8');
    const sessionsFences = shellBodies(sessions, /^(?:bash|sh|shell|zsh)$/i);
    assert.ok(sessionsFences.some(body => body.includes('node -e "') && argumentQuotedOnce(body, '<arguments>')), 'sessions node -e argument is not inside one pair of quotes');
    assert.ok(!sessions.includes('""<arguments>""'), 'sessions argument was quoted twice');
    const reviewCmd = fs.readFileSync(path.join(commandsDir, 'code-review.md'), 'utf8');
    assert.ok(reviewCmd.includes('$(gh pr view "<NUMBER>" --json headRefOid --jq .headRefOid)'), 'code-review NUMBER inside $(...) is not quoted');
    assert.ok(reviewCmd.includes('contents/$file?ref=<head-branch>'), 'code-review file loop lost $file');
    assert.ok(!reviewCmd.includes('FILE?ref=') && !reviewCmd.includes('HEAD_BRANCH'), 'code-review rewrote the PR file URL into literals');
    for (const file of walkMd(commandsDir)) {
      const text = fs.readFileSync(file, 'utf8');
      assert.ok(!text.includes('`the text after `'), `${path.basename(file)} nests backticks around the arguments phrase`);
    }
    const prp = fs.readFileSync(path.join(commandsDir, 'prp-implement.md'), 'utf8');
    assert.ok(prp.includes('cat "<arguments>"'), 'prp-implement cat still quotes prose');
    assert.ok(prp.includes('mv "<arguments>"'), 'prp-implement mv still quotes prose');
    const review = fs.readFileSync(path.join(commandsDir, 'orch-review.md'), 'utf8');
    assert.ok(review.includes('`egb-code-reviewer`'), 'orch-review does not delegate to egb-code-reviewer');
    assert.ok(review.includes('`egb-security-reviewer`'), 'orch-review does not delegate to egb-security-reviewer');
    assert.ok(review.includes('own environment'), 'orch-review reviewers do not get their own environment');
    assert.ok(!review.includes('workflows/'), 'orch-review still points at a workflow file');
    assert.ok(!review.includes('scriptPath'), 'orch-review still calls a Workflow scriptPath');
    const { missingWorkflowTargets } = require('../../scripts/cursor-plugin/check-links');
    const sample = 'scriptPath: "workflows/orch-review.workflow.js"';
    assert.deepStrictEqual(missingWorkflowTargets(sample, new Set()), ['workflows/orch-review.workflow.js']);
    assert.deepStrictEqual(missingWorkflowTargets(sample, new Set(['workflows/orch-review.workflow.js'])), []);
    assert.deepStrictEqual(missingWorkflowTargets('prefer workflows/*.workflow.js', new Set()), ['workflows/*.workflow.js']);
    assert.deepStrictEqual(missingWorkflowTargets('prefer workflows/*.workflow.js', new Set(['workflows/orch-review.workflow.js'])), []);
    assert.ok(review.includes('every non-empty diff'), 'orch-review gates security review on keywords');
    assert.ok(review.includes('never APPROVE'), 'orch-review can approve a review that did not finish');
    assert.ok(review.includes('one argv argument'), 'orch-review does not say how user text is passed');
    assert.ok(review.includes('delegates to plugin subagents directly'), 'orch-review lost the direct-delegation sentence');
    assert.ok(!review.includes('does not provide the Grok Build workflow runtime'), 'orch-review still denies Grok Build workflow runtime');
    assert.ok(!review.includes('Claude Code workflow runtime'), 'orch-review still names Claude Code workflow runtime');
    const argvNote = 'The user text after this command is one argv argument. Do not nest it inside shell quotes.';
    assert.ok(sessions.includes(argvNote), 'sessions does not warn against nesting arguments in shell quotes');
    assert.ok(fs.readFileSync(path.join(commandsDir, 'prp-implement.md'), 'utf8').includes(argvNote), 'prp-implement does not warn against nesting arguments in shell quotes');
    const ownRef = /(?<![\w.-])workflows\/(?:[\w.-]+\.workflow\.js|\*\.workflow\.js)\b/g;
    for (const file of walkMd(path.join(OUT_ROOT))) {
      const text = fs.readFileSync(file, 'utf8');
      for (const match of text.matchAll(ownRef)) {
        assert.ok(fs.existsSync(path.join(OUT_ROOT, match[0])), `${match[0]} missing from the build`);
      }
    }
  });

  t('check-links fail mode exits 0 with no broken targets', () => {
    const { total } = checkLinks();
    assert.strictEqual(total, 0, `broken targets: ${total}`);
    const cli = runNode([path.join('scripts', 'cursor-plugin', 'check-links.js')]);
    assert.strictEqual(cli.status, 0, `check-links failed:\n${cli.stdout}\n${cli.stderr}`);
  });

  t('validate.js and generate-hooks --check exit 0', () => {
    const validate = runNode([path.join('scripts', 'cursor-plugin', 'validate.js')]);
    assert.strictEqual(validate.status, 0, validate.stderr);
    const hooks = runNode([path.join('scripts', 'cursor-plugin', 'generate-hooks.js'), '--check']);
    assert.strictEqual(hooks.status, 0, `generate-hooks --check:\n${hooks.stdout}\n${hooks.stderr}`);
  });

  console.log(`\n=== ${passed} passed, ${failed} failed ===\n`);
  process.exit(failed > 0 ? 1 : 0);
}

runTests();
