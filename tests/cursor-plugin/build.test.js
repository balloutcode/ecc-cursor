/**
 * Phase-1 tests for the ecc-cursor build skeleton.
 *
 * Run with: node tests/cursor-plugin/build.test.js
 * (picked up by tests/run-all.js; ECC_TEST_ONLY=cursor-plugin selects it)
 */

const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const { relativeRequireGaps, collectHooks, packageCommandPaths } = require('../../scripts/cursor-plugin/build');
const { generateHooksJson } = require('../../scripts/cursor-plugin/generate-hooks');
const { authorKeyErrors, hookEntryKeyErrors, HOOK_ENTRY_KEYS } = require('../../scripts/cursor-plugin/validate');
const { MCP_ALLOWLIST, loadPluginMcpCatalog, selectPluginMcpServers } = require('../../scripts/lib/cursor-plugin/mcp');

const REPO_ROOT = path.resolve(__dirname, '..', '..');
const OUT_ROOT = path.join(REPO_ROOT, 'build', 'cursor-plugin', 'everything-grok-build');
const REPORT_PATH = path.join(REPO_ROOT, 'build', 'cursor-plugin', 'report.json');
const RUN_JS = path.join(REPO_ROOT, 'cursor-plugin', 'hooks-src', 'run.js');

function runNode(args, options = {}) {
  return spawnSync(process.execPath, args, {
    encoding: 'utf8',
    cwd: options.cwd || REPO_ROOT,
    env: { ...process.env, ...(options.env || {}) },
    input: options.input,
    timeout: options.timeout || 120000,
  });
}

function hashTree(root) {
  const hash = crypto.createHash('sha256');
  const walk = dir => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const full = path.join(dir, e.name);
      if (e.isDirectory()) walk(full);
      else if (e.isFile()) {
        hash.update(path.relative(root, full).replace(/\\/g, '/'));
        hash.update('\0');
        hash.update(fs.readFileSync(full));
        hash.update('\0');
      }
    }
  };
  walk(root);
  return hash.digest('hex');
}

function listRel(root, filter) {
  const out = [];
  const walk = dir => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const full = path.join(dir, e.name);
      if (e.isDirectory()) walk(full);
      else if (e.isFile()) {
        const rel = path.relative(root, full).replace(/\\/g, '/');
        if (!filter || filter(rel)) out.push(rel);
      }
    }
  };
  if (fs.existsSync(root)) walk(root);
  return out;
}

// Test helper (repo style)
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

function runTests() {
  console.log('\n=== Testing cursor-plugin build (phase 1) ===\n');
  let passed = 0;
  let failed = 0;
  const t = (name, fn) => (test(name, fn) ? passed++ : failed++);

  // 1. build runs
  let report = null;
  t('build.js exits 0', () => {
    const r = runNode([path.join('scripts', 'cursor-plugin', 'build.js')]);
    assert.strictEqual(r.status, 0, `build failed:\n${r.stderr}\n${r.stdout}`);
    assert.ok(fs.existsSync(REPORT_PATH), 'report.json missing');
    report = JSON.parse(fs.readFileSync(REPORT_PATH, 'utf8'));
  });
  if (!report) {
    console.log(`\n=== ${passed} passed, ${++failed} failed ===\n`);
    process.exit(1);
  }

  // 2. report counts match phase-1 expectations (PLAN.md section 11)
  t('report counts: rules 99, agents 72, skills 305+3=308, commands 95+12=107', () => {
    assert.strictEqual(report.counts.rules, 99);
    assert.strictEqual(report.counts.agents, 72);
    assert.strictEqual(report.counts.skills, 308);
    assert.deepStrictEqual(report.contextSkills, ['egb-context-dev', 'egb-context-research', 'egb-context-review']);
    assert.strictEqual(report.rules.total, 99);
    assert.strictEqual(report.rules.withNativeFrontmatter, 31);
    assert.strictEqual(report.rules.alwaysApplyTrue, 8);
    assert.strictEqual(report.rules.withGlobs, 91);
    assert.strictEqual(report.counts.commands.upstream, 95);
    assert.strictEqual(report.counts.commands.overrides, 12);
    assert.strictEqual(report.counts.commands.total, 107);
  });

  t('report: scripts closure stays under 200 files, phase 6 hooks ship', () => {
    assert.ok(report.counts.scripts > 0, 'closure empty');
    assert.ok(report.counts.scripts < 200, `closure too big: ${report.counts.scripts}`);
    assert.ok(report.counts.hooks.events > 0, 'phase 6 must ship hook events');
    assert.strictEqual(report.counts.hooks.entries, report.counts.hooks.events);
  });

  t('report: orchestration override recorded, exclusions recorded', () => {
    assert.deepStrictEqual(report.modules.targetOverrides.orchestration.addTargets, ['cursor']);
    for (const s of ['hermes-imports', 'openclaw-persona-forge', 'deepseek-harness-setup', 'config-health', 'dmux-workflows']) {
      assert.ok(report.excluded.skills[s], `missing exclusion reason for ${s}`);
    }
  });

  // 3. excluded content is absent from the build
  t('excluded skills and platform scripts are not in the build', () => {
    const exclusions = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'cursor-plugin', 'maps', 'exclusions.json'), 'utf8'));
    for (const s of Object.keys(exclusions.skills)) {
      assert.ok(!fs.existsSync(path.join(OUT_ROOT, 'skills', s)), `excluded skill present: ${s}`);
    }
    for (const rel of Object.keys(exclusions.scripts)) {
      assert.ok(!fs.existsSync(path.join(OUT_ROOT, rel)), `excluded script present: ${rel}`);
    }
    for (const rel of Object.keys(exclusions.platformDirs)) {
      assert.ok(!fs.existsSync(path.join(OUT_ROOT, rel)), `excluded platform path present: ${rel}`);
    }
    for (const rel of Object.keys(exclusions.rules || {})) {
      const parts = rel.split('/');
      if (parts.length < 3 || parts[0] !== 'rules') continue;
      const flat = `${parts[1]}-${parts.slice(2).join('-').replace(/\.md$/, '')}.mdc`;
      assert.ok(!fs.existsSync(path.join(OUT_ROOT, 'rules', flat)), `excluded rule present: ${flat}`);
    }
    for (const rel of Object.keys(exclusions.files || {})) {
      assert.ok(!fs.existsSync(path.join(OUT_ROOT, rel)), `excluded file present: ${rel}`);
    }
    for (const stem of Object.keys(exclusions.commands || {})) {
      assert.ok(!fs.existsSync(path.join(OUT_ROOT, 'commands', `${stem}.md`)), `excluded command present: ${stem}`);
    }
    const all = listRel(OUT_ROOT);
    for (const rel of all) {
      assert.ok(!/^(\.kiro|\.opencode|\.codex|\.hermes|\.kimi|\.gemini|\.qwen|\.zed|\.trae|\.adal|\.openclaw|\.codebuddy|\.grok-plugin|\.qoder-plugin|\.agents|pi)\//.test(rel), `platform path in build: ${rel}`);
      assert.ok(!/^scripts\/(codex|codex-git-hooks)\//.test(rel), `codex script in build: ${rel}`);
      assert.ok(!/^scripts\/(build-opencode|build-pi-core|grok-install|gemini-adapt-agents|qwen-adapt-agents)\.js$/.test(rel), `platform script in build: ${rel}`);
      assert.ok(!/^scripts\/(install-apply|install-plan|install-guided)\.js$/.test(rel), `installer script in build: ${rel}`);
      assert.ok(!rel.startsWith('scripts/lib/install-targets/'), `install-targets in build: ${rel}`);
    }
    assert.ok(!fs.existsSync(path.join(OUT_ROOT, 'scripts', 'lib', 'install-targets')), 'install-targets directory is in the build');
  });

  t('every bundled relative require resolves inside the build', () => {
    const files = listRel(OUT_ROOT).map(rel => path.join(OUT_ROOT, rel));
    assert.deepStrictEqual(relativeRequireGaps(files), []);
  });

  // 4. manifest validity (plugin checklist)
  t('plugin.json: kebab name, relative existing paths, agents model inherit', () => {
    const manifest = JSON.parse(fs.readFileSync(path.join(OUT_ROOT, '.cursor-plugin', 'plugin.json'), 'utf8'));
    assert.ok(/^[a-z0-9]+(-[a-z0-9]+)*$/.test(manifest.name), `bad name ${manifest.name}`);
    assert.deepStrictEqual(Object.keys(manifest.author).sort(), ['name']);
    assert.strictEqual(manifest.author.name, 'balloutcode');
    assert.strictEqual(Object.prototype.hasOwnProperty.call(manifest.author, 'url'), false);
    assert.strictEqual(manifest.homepage, 'https://github.com/balloutcode/everything-grok-build');
    assert.deepStrictEqual(authorKeyErrors(manifest.author), []);
    assert.deepStrictEqual(authorKeyErrors({ name: 'a', url: 'https://example.com' }), ['author.url']);
    assert.deepStrictEqual(authorKeyErrors({ name: 'a', email: 'a@example.com' }), []);
    assert.deepStrictEqual(authorKeyErrors({ email: 'a@example.com' }), ['author.name']);
    assert.deepStrictEqual(authorKeyErrors({ name: '   ' }), ['author.name']);
    assert.deepStrictEqual(authorKeyErrors({}), ['author.name']);
    assert.deepStrictEqual(authorKeyErrors(null), ['author']);
    assert.deepStrictEqual(authorKeyErrors(undefined), ['author']);
    for (const key of ['rules', 'agents', 'skills', 'commands']) {
      const v = manifest[key];
      assert.ok(typeof v === 'string' && v, `${key} missing`);
      assert.ok(!path.isAbsolute(v) && !v.split(/[\\/]/).includes('..'), `${key} not relative: ${v}`);
      assert.ok(fs.existsSync(path.join(OUT_ROOT, v)), `${key} target missing: ${v}`);
    }
    const agentsDir = path.join(OUT_ROOT, 'agents');
    for (const f of fs.readdirSync(agentsDir).filter(f => f.endsWith('.md'))) {
      const content = fs.readFileSync(path.join(agentsDir, f), 'utf8');
      assert.ok(!/\bmodel:\s*(sonnet|opus|haiku|fable)\b/.test(content), `forbidden model in ${f}`);
      assert.ok(/\bmodel:\s*inherit\b/.test(content) || !/\bmodel:/.test(content), `model not inherit in ${f}`);
    }
  });

  t('validate.js exits 0', () => {
    const r = runNode([path.join('scripts', 'cursor-plugin', 'validate.js')]);
    assert.strictEqual(r.status, 0, `validate failed:\n${r.stderr}\n${r.stdout}`);
  });

  t('empty MCP catalog omits mcp.json and the manifest path', () => {
    assert.deepStrictEqual([...MCP_ALLOWLIST], []);
    const selected = selectPluginMcpServers(loadPluginMcpCatalog(REPO_ROOT), MCP_ALLOWLIST);
    assert.deepStrictEqual(selected.mcpServers, {});
    assert.ok(!fs.existsSync(path.join(OUT_ROOT, 'mcp.json')), 'bundle still contains mcp.json');
    const manifestPath = path.join(OUT_ROOT, '.cursor-plugin', 'plugin.json');
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    assert.strictEqual(Object.prototype.hasOwnProperty.call(manifest, 'mcpServers'), false);
    assert.ok(!fs.readFileSync(manifestPath, 'utf8').includes('mcp.json'), 'manifest still points at mcp.json');
  });

  // 5. determinism
  t('two builds are byte-identical', () => {
    const before = hashTree(OUT_ROOT);
    const reportBefore = fs.readFileSync(REPORT_PATH, 'utf8');
    const r = runNode([path.join('scripts', 'cursor-plugin', 'build.js')]);
    assert.strictEqual(r.status, 0, `second build failed:\n${r.stderr}`);
    assert.strictEqual(hashTree(OUT_ROOT), before, 'build output differs between runs');
    assert.strictEqual(fs.readFileSync(REPORT_PATH, 'utf8'), reportBefore, 'report.json differs between runs');
  });

  // 6. LICENSE in the build
  t('bundled package.json omits excluded files and scripts', () => {
    const pkg = JSON.parse(fs.readFileSync(path.join(OUT_ROOT, 'package.json'), 'utf8'));
    const files = pkg.files || [];
    const banned = [
      'skills/skill-comply/',
      'skills/autonomous-loops/',
      'skills/nanoclaw-repl/',
      'scripts/claw.js',
      'scripts/ci/validate-skill-host-compat.js',
    ];
    for (const entry of banned) {
      assert.ok(!files.includes(entry), `package.json files still lists ${entry}`);
    }
    assert.strictEqual(Object.prototype.hasOwnProperty.call(pkg.scripts, 'claw'), false);
    assert.ok(!Object.keys(pkg.scripts).some(name => name.startsWith('catalog:')), 'catalog scripts still run the upstream catalog');
    if (pkg.scripts.test) assert.ok(!pkg.scripts.test.includes('catalog:check'));
    if (pkg.scripts['test:validators']) assert.ok(!pkg.scripts['test:validators'].includes('catalog:check'));
    if (pkg.scripts.test) assert.ok(!pkg.scripts.test.includes('validate-skill-host-compat.js'));
    if (pkg.scripts['test:validators']) assert.ok(!pkg.scripts['test:validators'].includes('validate-skill-host-compat.js'));
    assert.strictEqual(pkg.main, undefined, 'main still points outside the bundle');
    assert.strictEqual(pkg.types, undefined, 'types still points outside the bundle');
    const bannedPkg = ['.opencode/dist', 'scripts/ecc.js', 'scripts/control-pane.js', 'scripts/install-apply.js', 'scripts/memory-mcp.mjs', 'scripts/orchestrate-codex-worker.sh', 'scripts/build-opencode.js'];
    const pkgText = JSON.stringify(pkg);
    for (const banned of bannedPkg) {
      assert.ok(!pkgText.includes(banned), `package.json still names ${banned}`);
    }
    const livePaths = [];
    const pushPath = value => {
      if (typeof value !== 'string' || /^[a-z][a-z0-9+.-]*:/i.test(value) || value.includes('*')) return;
      const token = value.replace(/^\.\//, '').replace(/\/+$/, '');
      if (token) livePaths.push(token);
    };
    pushPath(pkg.main);
    pushPath(pkg.types);
    const walkPkg = value => {
      if (typeof value === 'string') pushPath(value);
      else if (Array.isArray(value)) value.forEach(walkPkg);
      else if (value && typeof value === 'object') Object.values(value).forEach(walkPkg);
    };
    walkPkg(pkg.exports);
    walkPkg(pkg.bin);
    walkPkg(pkg.files);
    walkPkg(pkg.pi);
    for (const command of Object.values(pkg.scripts || {})) {
      for (const token of packageCommandPaths(command)) livePaths.push(token);
    }
    for (const token of livePaths) {
      assert.ok(fs.existsSync(path.join(OUT_ROOT, token)), `package.json path missing from the bundle: ${token}`);
    }
  });

  t('every package.json files entry exists in the bundle', () => {
    const pkg = JSON.parse(fs.readFileSync(path.join(OUT_ROOT, 'package.json'), 'utf8'));
    const missing = [];
    for (const entry of pkg.files || []) {
      const rel = String(entry).replace(/\\/g, '/').replace(/\/+$/, '');
      if (!fs.existsSync(path.join(OUT_ROOT, rel))) missing.push(entry);
    }
    assert.deepStrictEqual(missing, []);
    for (const banned of ['scripts/config-health.py', 'scripts/gateguard-report.js', 'scripts/hooks/cost-tracker.js']) {
      assert.ok(!(pkg.files || []).includes(banned), `package.json files still lists ${banned}`);
    }
  });

  t('review 8: model list, observer, hooks advice, example, and docker commands', () => {
    const read = rel => fs.readFileSync(path.join(OUT_ROOT, rel), 'utf8');
    const bundle = listRel(OUT_ROOT);
    const cyr = /[А-Яа-яЁё]/;
    const allowedCyr = 'e.g. "Проект"';
    for (const rel of bundle) {
      if (!/\.(md|mdc|js|mjs|cjs|sh|py|json|yml|yaml)$/.test(rel)) continue;
      const text = fs.readFileSync(path.join(OUT_ROOT, rel), 'utf8').split(allowedCyr).join('');
      assert.ok(!cyr.test(text), `cyrillic in ${rel}`);
    }
    for (const rel of [
      'skills/agentic-engineering/SKILL.md',
      'skills/prompt-optimizer/SKILL.md',
      'skills/security-scan/SKILL.md',
      'skills/cost-aware-llm-pipeline/SKILL.md',
    ]) {
      const text = read(rel);
      assert.ok(!text.includes('Documented Grok Build models'), `${rel} still lists a model catalog`);
      assert.ok(text.includes('This plugin does not switch models'), `${rel} does not say the plugin keeps the session model`);
      assert.ok(!text.includes('grok-4.7'), `${rel} still names grok-4.7 as the catalog`);
    }
    const observer = read('skills/continuous-learning-v2/agents/start-observer.sh');
    assert.ok(!observer.includes('observer.enabled'), 'start-observer still mentions observer.enabled');
    assert.ok(!observer.includes('Usage:'), 'start-observer still prints usage');
    assert.ok(!observer.includes('/loop'), 'start-observer names /loop');
    assert.ok(observer.includes('background daemon is not running'), 'start-observer does not say the background daemon is stopped');
    const loop = read('skills/continuous-learning-v2/agents/observer-loop.sh');
    assert.ok(loop.includes('The loop script exits.'), 'observer-loop comment drifted');
    assert.ok(!loop.includes('/loop'), 'observer-loop names /loop');
    const hookify = read('commands/hookify-help.md');
    assert.ok(hookify.includes('`block` is not evaluated by `hooks/adapter-full.js`'), 'hookify dropped the adapter evaluation line');
    assert.ok(hookify.includes('followup_message'), 'hookify dropped followup_message');
    assert.ok(!hookify.includes('no deny for shell or file actions'), 'hookify still denies shell and file actions');
    const docker = read('skills/docker-patterns/SKILL.md');
    assert.ok(docker.includes('not part of this plugin'), 'docker caveat missing');
    assert.ok(!docker.includes('docker/plugin-setup/compose.yaml'), 'docker skill still runs the missing compose file');
    const evalSkill = read('skills/eval-harness/SKILL.md');
    assert.ok(!evalSkill.includes('node scripts/eval-harness.js example'), 'eval skill still runs example');
    const evalCli = read('scripts/eval-harness.js');
    assert.ok(!evalCli.includes('run-example.js'), 'eval cli still spawns the missing example');
    assert.ok(!evalCli.includes('node scripts/eval-harness.js example'), 'eval cli header still lists example');
    const audit = read('scripts/harness-audit.js');
    for (const id of ['tool-hooks-impl-count', 'context-suggest-compact-hook', 'memory-hooks-dir', 'memory-session-hooks']) {
      const block = audit.slice(audit.indexOf(`id: '${id}'`), audit.indexOf(`id: '${id}'`) + 500);
      assert.ok(block.includes('pass: true'), `${id} does not pass`);
      assert.ok(block.includes('points: 0'), `${id} still awards points`);
      assert.ok(block.includes('Plugin hooks ship in hooks/hooks.json.'), `${id} fix drifted`);
      assert.ok(!block.includes('Do not create a hooks file'), `${id} still forbids a hooks file`);
    }
    const route = read('commands/model-route.md');
    assert.ok(!/\bhaiku\b/i.test(route) && !/\bsonnet\b/i.test(route) && !/\bopus\b/i.test(route), 'model-route still names Claude tiers');
    assert.ok(route.includes('does not switch models'), 'model-route does not keep the session model');
    assert.ok(!route.includes('--budget'), 'model-route still offers --budget');
    assert.ok(!/Recommend the best model tier/.test(route), 'model-route still asks for a tier');
    const pins = [];
    const pinRes = [
      /\bmodel:\s*["']?(?:sonnet|opus|haiku|fable)(?![\w-])/i,
      /["']model["']\s*:\s*["'](?:sonnet|opus|haiku|fable)["']/i,
      /--model\s+(?:sonnet|opus|haiku|fable)(?![\w-])/i,
      /\bclaude-(?:sonnet|opus|haiku|fable)[a-z0-9-]*/i,
    ];
    for (const rel of listRel(OUT_ROOT)) {
      const text = fs.readFileSync(path.join(OUT_ROOT, rel), 'utf8');
      if (pinRes.some(re => re.test(text))) pins.push(rel);
    }
    assert.deepStrictEqual(pins, [], `model pins remain: ${pins.join(', ')}`);
    const pkg = JSON.parse(read('package.json'));
    assert.ok(!pkg.scripts || !Object.prototype.hasOwnProperty.call(pkg.scripts, 'welcome'), 'welcome script still calls a missing binary');
    assert.ok(!pkg.scripts || !Object.prototype.hasOwnProperty.call(pkg.scripts, 'lint'), 'lint script still runs without eslint.config');
    const readme = read('README.md');
    assert.ok(!/hooks are executed/i.test(readme), 'README still claims hooks execute');
    assert.ok(!/, hooks and memory/i.test(readme), 'README still lists hooks as shipped');
    const report = JSON.parse(fs.readFileSync(REPORT_PATH, 'utf8'));
    assert.ok(readme.includes(`- ${report.counts.rules} rules`), 'README rules count does not match report.json');
    assert.ok(readme.includes(`- ${report.counts.agents} agents`), 'README agents count does not match report.json');
    assert.ok(readme.includes(`- ${report.counts.skills} skills`), 'README skills count does not match report.json');
    assert.ok(
      readme.includes(`- ${report.counts.commands.total} commands (${report.counts.commands.upstream} upstream + ${report.counts.commands.overrides} legacy shims`),
      'README commands count does not match report.json'
    );
    assert.ok(!/\{\{[A-Z_]+\}\}/.test(readme), 'README still has unsubstituted count placeholders');
    assert.ok(!/`docs\/cursor-plugin\//.test(readme), 'README still uses a bundle-relative docs path');
    assert.ok(readme.includes('https://github.com/balloutcode/ecc-cursor/blob/main/docs/cursor-plugin/VERIFY.md'), 'README lost the VERIFY.md repo URL');
    assert.ok(readme.includes('https://github.com/balloutcode/ecc-cursor'), 'README lost the source repository URL');
    assert.ok(readme.includes('Everything Grok Build'), 'README lost the Everything Grok Build display name');
    assert.ok(readme.includes('Restart Grok Build, or run Developer: Reload Window'), 'README lost the Grok Build reload wording');
    assert.ok(!/fully quit and reopen Cursor/i.test(readme), 'README still tells the user to quit Cursor');
    assert.ok(!/Hooks require node/i.test(readme), 'README still ties Node to hooks');
    assert.ok(!fs.existsSync(path.join(OUT_ROOT, 'scripts', 'cursor-plugin', 'install-local.js')), 'install-local.js must not ship in the plugin bundle');
    const pluginManifest = JSON.parse(read('.cursor-plugin/plugin.json'));
    assert.ok(!/\bhooks and memory\b/i.test(pluginManifest.description || ''), 'plugin description still lists hooks as shipped');
    assert.ok(!(pluginManifest.keywords || []).includes('hooks'), 'plugin keywords still list hooks');
    const memorySkill = audit.slice(audit.indexOf("id: 'memory-learning-skill'"), audit.indexOf("id: 'memory-learning-skill'") + 500);
    assert.ok(memorySkill.includes('points: 0'), 'memory-learning-skill still awards points for skill presence');
    assert.ok(memorySkill.includes('~/.cursor/egb/memory/'), 'memory-learning-skill does not name the CLv2 memory path');
    const modelRouteCheck = audit.slice(audit.indexOf("id: 'cost-model-route-command'"), audit.indexOf("id: 'cost-model-route-command'") + 450);
    assert.ok(modelRouteCheck.includes('keeps the session model'), 'cost-model-route-command description drifted');
    assert.ok(!modelRouteCheck.includes('complexity-aware routing'), 'cost-model-route-command still claims routing');
    assert.ok(audit.includes('...buildGithubChecks(rootDir).map((check) => ({'), 'harness-audit does not zero GitHub checks only in repo mode');
    assert.ok(audit.includes("description: 'GitHub Actions workflows are checked in'"), 'consumer GitHub checks were zeroed in buildGithubChecks');
    assert.ok(!/points: 0,\n\s*scopes: \['repo'\],\n\s*path: '\.github\/workflows\/'/.test(audit), 'buildGithubChecks permanently zeros GitHub workflows');
    const harnessCmd = read('commands/harness-audit.md');
    assert.ok(!/GitHub Integration is always applicable/.test(harnessCmd), 'harness-audit still says GitHub Integration is always applicable');
    assert.ok(!/71\/80/.test(harnessCmd), 'harness-audit example still shows the old 71/80 scorecard');
    const loopStart = read('commands/loop-start.md');
    assert.ok(loopStart.includes('2. Select loop pattern.'), 'loop-start still mentions model tier strategy');
    assert.ok(loopStart.includes('Hook profiles are set with EGB_HOOK_PROFILE'), 'loop-start still omits hook profile guidance');
    const tsStyle = read('rules/typescript-coding-style.mdc');
    assert.ok(tsStyle.includes('Check TypeScript issues manually'), 'typescript-coding-style still points at active hooks');
    assert.ok(!tsStyle.includes('See hooks for automatic detection'), 'typescript-coding-style still claims automatic hook detection');
    const blueprint = read('skills/blueprint/SKILL.md');
    assert.ok(!/model tier assignments/.test(blueprint), 'blueprint example still assigns model tiers');
    assert.ok(!/strongest-model sub-agent/.test(blueprint), 'blueprint still names a strongest-model sub-agent');
    const ck = read('skills/ck/SKILL.md');
    assert.ok(!/in Bash calls/.test(ck), 'ck skill still says Bash calls');
    assert.ok(/in Shell calls/.test(ck), 'ck skill lost Shell calls');
    assert.strictEqual((ck.match(/When the hook is active it injects a compact project brief/g) || []).length, 1, 'ck skill duplicate inject paragraphs');
    const hookifyRules = read('skills/hookify-rules/SKILL.md');
    assert.ok(!/Edit\/Write\/Edit/.test(hookifyRules), 'hookify-rules still has Edit/Write/Edit splice');
    const configGc = read('skills/config-gc/SKILL.md');
    assert.ok(!/file-history/.test(configGc), 'config-gc still names file-history');
    assert.ok(!/shell-snapshots/.test(configGc), 'config-gc still names shell-snapshots');
    const council = read('skills/council-multi-model/SKILL.md');
    assert.ok(council.includes('--host-provider unknown'), 'council example still uses anthropic host');
    assert.ok(!/--host-provider anthropic/.test(council), 'council example still pins anthropic');
    const guardian = read('skills/continuous-learning-v2/agents/session-guardian.sh');
    assert.ok(guardian.includes('exit 0'), 'session-guardian does not exit 0');
    assert.ok(guardian.includes('observation uses plugin hooks'), 'session-guardian lacks the CLv2 observation note');
    assert.ok(!guardian.includes('observer-last-run.log'), 'session-guardian still writes a cooldown log');
    const scan = read('skills/security-scan/SKILL.md');
    assert.ok(!scan.includes('There is no shell allow-list'), 'security-scan still denies an allow-list');
    assert.ok(!scan.includes('Do not add one'), 'security-scan still forbids an allow-list');
    assert.ok(scan.includes('terminalAllowlist'), 'security-scan does not name terminalAllowlist');
    const gc = read('skills/config-gc/SKILL.md');
    assert.ok(!gc.includes('There is no permissions channel'), 'config-gc still says there is no permissions channel');
    assert.ok(gc.includes('terminalAllowlist'), 'config-gc does not name terminalAllowlist');
    const harnessAgent = read('agents/egb-harness-optimizer.md');
    assert.ok(!harnessAgent.includes('tests/run-all.js'), 'harness-optimizer still runs tests/run-all.js');
    assert.ok(harnessAgent.includes('overall_score'), 'harness-optimizer lost overall_score regression definition');
    assert.ok(harnessAgent.includes('scripts.test') || harnessAgent.includes('own test command'), 'harness-optimizer lost project test command guidance');
  });

  t('review #17: token-card sources, blueprint skill-only, cursor harness id, observer stop', () => {
    const read = rel => fs.readFileSync(path.join(OUT_ROOT, rel), 'utf8');
    const tokenCard = read('skills/token-card/SKILL.md');
    assert.ok(
      tokenCard.includes('Token Card (@tokenchit/cli@0.10.0), which reads Codex, Gemini CLI, and OpenCode session logs — not Grok Build logs'),
      'token-card description lost Token Card / real log sources / not Grok Build'
    );
    assert.ok(
      !/description:.*Grok Build, Codex, Gemini CLI, and OpenCode/.test(tokenCard),
      'token-card description still lists Grok Build as a Token Card log source'
    );
    assert.ok(!/\.claude/i.test(tokenCard) && !/Claude Code/i.test(tokenCard), 'token-card still names Claude Code or a .claude path');
    assert.ok(
      tokenCard.includes('| Agents | Grok Build | Token Card: Codex, Gemini CLI, OpenCode (does not read Grok Build logs) |'),
      'token-card Agents row lost Token Card sources / not Grok Build'
    );
    assert.ok(
      !/\| Agents \| Grok Build \| Grok Build, Codex, Gemini CLI, OpenCode \|/.test(tokenCard),
      'token-card Agents row still lists Grok Build as Token Card sources'
    );

    const blueprint = read('skills/blueprint/SKILL.md');
    assert.ok(
      blueprint.includes('This skill is Markdown only — no hooks, no shell scripts, and no executable code of its own'),
      'blueprint zero-runtime claim not scoped to the skill'
    );
    assert.ok(!/entire repository contains only/.test(blueprint), 'blueprint still claims the entire repository is Markdown-only');
    assert.ok(!/no `package\.json`/.test(blueprint), 'blueprint still claims no package.json');

    const contract = read('skills/egb-contribution-review/references/contribution-review-contract.md');
    assert.ok(
      contract.includes('normalized content parity across Claude, Codex, and cursor (the Grok Build surface) with zero drift'),
      'contribution-review contract lost cursor harness id / Grok Build surface wording'
    );
    assert.ok(!/Claude, Codex, and Grok Build surfaces/.test(contract), 'contribution-review contract still uses Grok Build as harness id');

    const validation = read('skills/egb-contribution-review/scripts/contribution_review_validation.py');
    assert.ok(validation.includes('HARNESSES = {"claude", "codex", "cursor"}'), 'contribution_review_validation HARNESSES drifted');
    assert.ok(
      validation.includes('Claude, Codex, and cursor (the Grok Build surface) must retain normalized content identity'),
      'contribution_review_validation message lost cursor harness id / Grok Build surface wording'
    );
    assert.ok(!/Claude, Codex, and Grok Build must retain/.test(validation), 'contribution_review_validation still uses Grok Build as harness id');

    const migrate = read('skills/continuous-learning-v2/scripts/migrate-homunculus.sh');
    assert.ok(
      migrate.includes('Stop the running observer-loop.sh process, then re-run.'),
      'migrate-homunculus does not tell the user to stop observer-loop.sh'
    );
    assert.ok(!/Exit all Grok Build sessions/.test(migrate), 'migrate-homunculus still tells the user to exit Grok Build sessions');
  });

  t('manual quality-gate checks JS/TS and harness event names are not short-circuited', () => {
    const gate = fs.readFileSync(path.join(OUT_ROOT, 'scripts/hooks/quality-gate.js'), 'utf8');
    assert.ok(!gate.includes('already runs'), 'quality-gate still says post-edit-format already runs');
    assert.ok(!gate.includes("['.ts', '.tsx', '.js', '.jsx'].includes(ext)"), 'quality-gate still returns early for JS/TS');
    assert.ok(gate.includes("formatter === 'biome'"), 'quality-gate lost the Biome branch');
    const audit = fs.readFileSync(path.join(OUT_ROOT, 'scripts/harness-audit.js'), 'utf8');
    const block = audit.match(/id: 'consumer-hook-guardrails'[\s\S]*?pass: ([^\n]+)/);
    assert.ok(block, 'consumer-hook-guardrails missing');
    assert.ok(block[1].includes("projectHooks.includes('preToolUse') || projectHooks.includes('beforeSubmitPrompt')"));
    assert.ok(!block[1].includes('fileExists'), 'event-name check is still OR-ed with file existence');
  });

  t('consumer harness-audit fixes never forbid project hooks.json', () => {
    const audit = fs.readFileSync(path.join(OUT_ROOT, 'scripts/harness-audit.js'), 'utf8');
    const start = audit.indexOf('function getConsumerChecks');
    const end = audit.indexOf('function summarizeCategoryScores');
    assert.ok(start >= 0 && end > start, 'getConsumerChecks missing');
    const consumer = audit.slice(start, end);
    assert.ok(!consumer.includes('Do not create a hooks file'), 'consumer mode still forbids creating a hooks file');
    const fixes = [...consumer.matchAll(/fix:\s*'((?:\\'|[^'])*)'/g)].map(match => match[1]);
    assert.ok(fixes.length > 0, 'no consumer fixes found');
    for (const fix of fixes) {
      assert.ok(!fix.includes('Do not create a hooks file'), `consumer fix forbids hooks file: ${fix}`);
    }
    const guardrails = consumer.match(/id: 'consumer-hook-guardrails'[\s\S]*?fix: '([^']+)'/);
    assert.ok(guardrails, 'consumer-hook-guardrails fix missing');
    assert.ok(guardrails[1].includes('.cursor/hooks.json'), 'guardrails fix omits project hooks.json');
    assert.ok(guardrails[1].includes('preToolUse'), 'guardrails fix omits preToolUse');
    assert.ok(guardrails[1].includes('beforeSubmitPrompt'), 'guardrails fix omits beforeSubmitPrompt');
    assert.ok(
      guardrails[1].includes('https://docs.grok.com/build/agents-window/hooks'),
      'guardrails fix lacks docs.grok.com hooks link'
    );
    assert.ok(guardrails[1].includes('hooks/hooks.json'), 'guardrails fix does not name shipped plugin hooks');
    const instructions = consumer.match(/id: 'consumer-instructions'[\s\S]*?pass: ([^\n]+)[\s\S]*?fix: '([^']+)'/);
    assert.ok(instructions, 'consumer-instructions missing');
    assert.ok(instructions[1].includes("fileExists(rootDir, 'AGENTS.md')"), 'instructions pass omits AGENTS.md');
    assert.ok(instructions[1].includes("countFiles(rootDir, '.cursor/rules', '.mdc')"), 'instructions pass omits .cursor/rules/*.mdc');
    assert.ok(!instructions[1].includes(".cursor/ecc"), 'instructions still scores .cursor/ecc as guidance');
    assert.ok(instructions[2].includes('AGENTS.md') && instructions[2].includes('.cursor/rules'), 'instructions fix drifted');
    const projectConfig = consumer.match(/id: 'consumer-project-config'[\s\S]*?path: '([^']+)'[\s\S]*?description: '([^']+)'/);
    assert.ok(projectConfig, 'consumer-project-config missing');
    assert.strictEqual(projectConfig[1], '.cursor/', 'project-config path should be .cursor/');
    assert.ok(/MCP or hook configuration/i.test(projectConfig[2]), 'project-config description still MCP-only');
  });

  t('LICENSE is included', () => {
    assert.ok(fs.existsSync(path.join(OUT_ROOT, 'LICENSE')));
  });

  // 7. phase 6 ships native hooks
  t('phase 6 entries: hooks.json, run.js, catalog, and manifest hooks field', () => {
    const hookMap = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'cursor-plugin', 'maps', 'hook-map.json'), 'utf8'));
    assert.strictEqual(Object.prototype.hasOwnProperty.call(hookMap, 'probes'), false);
    assert.ok(Array.isArray(hookMap.entries) && hookMap.entries.length > 0);
    assert.ok(!fs.existsSync(path.join(REPO_ROOT, 'cursor-plugin', 'hooks-src', 'probe.js')));
    assert.ok(fs.existsSync(RUN_JS), 'run.js stays in hooks-src');

    const manifestPath = path.join(OUT_ROOT, '.cursor-plugin', 'plugin.json');
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    assert.ok(manifest.hooks === './hooks/hooks.json' || manifest.hooks === 'hooks/hooks.json');

    const bundled = listRel(OUT_ROOT);
    assert.ok(bundled.includes('hooks/hooks.json'), 'hooks/hooks.json must be shipped');
    assert.ok(bundled.includes('hooks/run.js'), 'run.js is copied when entries exist');
    assert.ok(bundled.includes('hooks/adapter-full.js'), 'adapter-full.js is copied');
    assert.ok(bundled.includes('hooks/shell-parse.js'), 'shell-parse.js is copied');
    assert.ok(bundled.includes('hooks/catalog.json'), 'catalog.json is copied');
    assert.ok(!bundled.includes('hooks/probe.js'), 'probe.js must not be in the bundle');
    assert.ok(!bundled.some(rel => rel.endsWith('/probe.js') || rel === 'probe.js'));

    const check = runNode([path.join('scripts', 'cursor-plugin', 'generate-hooks.js'), '--check']);
    assert.strictEqual(check.status, 0, `--check failed:\n${check.stderr}\n${check.stdout}`);
  });

  t('empty entries omit hooks json even when hooks-src is absent', () => {
    const absent = path.join(REPO_ROOT, 'cursor-plugin', 'hooks-src-absent');
    const present = path.dirname(RUN_JS);
    assert.strictEqual(fs.existsSync(absent), false);
    assert.strictEqual(fs.existsSync(present), true);
    const maps = [{ version: 1, entries: [] }, {}, { entries: undefined }];
    for (const hookMap of maps) {
      assert.strictEqual(generateHooksJson(hookMap), null);
      for (const dir of [absent, present]) {
        const shipped = collectHooks(hookMap, dir);
        assert.deepStrictEqual(shipped.ops, []);
        assert.strictEqual(shipped.hooksJson, null);
      }
    }
    const formA = 'node -e "require(require(\'path\').join(process.env.CURSOR_PLUGIN_ROOT,\'hooks\',\'{entry}\'))" {event}';
    const nonempty = collectHooks({
      version: 1,
      commandForms: { A: { template: formA } },
      entries: [{ id: 'session:start', event: 'sessionStart', description: 'start' }],
    }, absent);
    assert.deepStrictEqual(nonempty.ops, []);
    assert.strictEqual(JSON.parse(nonempty.hooksJson).version, 1);
  });

  t('generateHooksJson groups non-empty entries into form A commands', () => {
    const formA = 'node -e "require(require(\'path\').join(process.env.CURSOR_PLUGIN_ROOT,\'hooks\',\'{entry}\'))" {event}';
    const doc = generateHooksJson({
      commandForms: { A: { template: formA } },
      entries: [
        { id: 'session:start', event: 'sessionStart', description: 'start session' },
        { id: 'pre:write', event: 'preToolUse', matcher: 'Write', description: 'writes' },
        { id: 'pre:shell', event: 'preToolUse', matcher: 'Shell', description: 'shell' },
      ],
    });
    assert.strictEqual(doc.version, 1);
    assert.deepStrictEqual(Object.keys(doc.hooks), ['preToolUse', 'sessionStart']);
    assert.strictEqual(doc.hooks.sessionStart.length, 1);
    assert.strictEqual(doc.hooks.preToolUse.length, 1);
    assert.strictEqual(
      doc.hooks.sessionStart[0].command,
      'node -e "require(require(\'path\').join(process.env.CURSOR_PLUGIN_ROOT,\'hooks\',\'run.js\'))" sessionStart'
    );
    assert.strictEqual(
      doc.hooks.preToolUse[0].command,
      'node -e "require(require(\'path\').join(process.env.CURSOR_PLUGIN_ROOT,\'hooks\',\'run.js\'))" preToolUse'
    );
    assert.strictEqual(doc.hooks.sessionStart[0].type, 'command');
    assert.strictEqual(Object.prototype.hasOwnProperty.call(doc.hooks.sessionStart[0], 'matcher'), false);
    assert.ok(!doc.hooks.preToolUse[0].command.includes('Write'), 'matcher stays out of the command');
    for (const group of Object.values(doc.hooks)) {
      for (const entry of group) {
        assert.strictEqual(Object.prototype.hasOwnProperty.call(entry, 'event'), false);
        assert.strictEqual(Object.prototype.hasOwnProperty.call(entry, 'description'), false);
        assert.deepStrictEqual(hookEntryKeyErrors(entry), []);
        for (const key of Object.keys(entry)) assert.ok(HOOK_ENTRY_KEYS.has(key), key);
      }
    }
    assert.deepStrictEqual(hookEntryKeyErrors({ command: 'node run.js', event: 'stop', description: 'x' }).sort(), ["disallowed key 'description'", "disallowed key 'event'"]);
    assert.deepStrictEqual(hookEntryKeyErrors({ timeout: 5 }), ['missing command']);
    assert.deepStrictEqual(hookEntryKeyErrors({ command: '   ' }), ['missing command']);
  });

  // 8. run.js event resolution in both argv forms
  t('run.js takes the event as argv.at(-1) in both command forms', () => {
    const run = require(RUN_JS);
    assert.strictEqual(run.resolveEvent(['node', 'sessionStart']), 'sessionStart'); // form A
    assert.strictEqual(run.resolveEvent(['node', 'C:\\p\\hooks\\run.js', 'stop']), 'stop'); // form B
    assert.strictEqual(run.resolveProjectDir({ CURSOR_PROJECT_DIR: 'X:\\proj' }, null, 'C:\\cwd'), 'X:\\proj');
    assert.strictEqual(run.resolveProjectDir({}, { workspace_roots: ['Y:\\ws'] }, 'C:\\cwd'), 'Y:\\ws');
    assert.strictEqual(run.resolveProjectDir({}, { workspace_roots: ['/c:/Users/u/ws'] }, 'C:\\cwd'), 'c:/Users/u/ws');
    assert.strictEqual(run.resolveProjectDir({}, null, 'C:\\cwd'), 'C:\\cwd');

    const formB = runNode([RUN_JS, 'preToolUse'], { input: '{}' });
    assert.strictEqual(formB.status, 0, `run.js form B failed: ${formB.stderr}`);
    const formA = runNode(['-e', `require(${JSON.stringify(RUN_JS.replace(/\\/g, '/'))})`, 'stop'], { input: '{}' });
    assert.strictEqual(formA.status, 0, `run.js form A failed: ${formA.stderr}`);
  });

  console.log(`\n=== ${passed} passed, ${failed} failed ===\n`);
  process.exit(failed > 0 ? 1 : 0);
}

runTests();
