/**
 * Bundle gate: .claude/ may remain only on the category-(a) allowlist
 * in cursor-plugin/maps/claude-bundle-allowlist.json.
 *
 * Run with: node tests/cursor-plugin/claude-paths.test.js
 * (picked up by tests/run-all.js; ECC_TEST_ONLY=cursor-plugin selects it)
 */

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const { scanClaudeBundle, walkBundleFiles, lineHasMarker } = require('../../scripts/lib/cursor-plugin/claude-bundle-scan');

const REPO_ROOT = path.resolve(__dirname, '..', '..');
const OUT_ROOT = path.join(REPO_ROOT, 'build', 'cursor-plugin', 'ecc-cursor');
const REPORT_PATH = path.join(REPO_ROOT, 'build', 'cursor-plugin', 'report.json');
const ALLOWLIST_PATH = path.join(REPO_ROOT, 'cursor-plugin', 'maps', 'claude-bundle-allowlist.json');

function runNode(args) {
  return spawnSync(process.execPath, args, {
    encoding: 'utf8',
    cwd: REPO_ROOT,
    timeout: 120000,
  });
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

function runTests() {
  console.log('\n=== Testing cursor-plugin .claude/ allowlist ===\n');
  let passed = 0;
  let failed = 0;
  const t = (name, fn) => (test(name, fn) ? passed++ : failed++);

  t('build.js exits 0', () => {
    const result = runNode([path.join('scripts', 'cursor-plugin', 'build.js')]);
    assert.strictEqual(result.status, 0, `build failed:\n${result.stderr}\n${result.stdout}`);
    assert.ok(!/WARN:/.test(result.stdout), `build warned:\n${result.stdout}`);
  });

  const allowlist = JSON.parse(fs.readFileSync(ALLOWLIST_PATH, 'utf8'));
  const report = JSON.parse(fs.readFileSync(REPORT_PATH, 'utf8'));
  const scan = scanClaudeBundle(OUT_ROOT, allowlist);

  t('build report has no warnings and no hooks', () => {
    assert.deepStrictEqual(report.warnings, []);
    assert.strictEqual(report.counts.hooks.entries, 0);
    assert.strictEqual(report.counts.hooks.events, 0);
  });

  t('bundle scan matches the allowlist by file, substring, and count', () => {
    assert.deepStrictEqual(scan.warnings, []);
  });

  t('allowlist is only the homunculus migration', () => {
    const paths = [...new Set(allowlist.entries.map(entry => entry.path))].sort();
    assert.deepStrictEqual(paths, [
      'skills/continuous-learning-v2/SKILL.md',
      'skills/continuous-learning-v2/scripts/instinct-cli.py',
      'skills/continuous-learning-v2/scripts/migrate-homunculus.sh',
    ]);
    for (const entry of allowlist.entries) {
      assert.ok(entry.path.startsWith('skills/continuous-learning-v2/'), entry.path);
      assert.ok(entry.contains.includes('.claude'), `${entry.path} ${entry.contains}`);
      assert.strictEqual(typeof entry.count, 'number');
    }
  });

  t('marker catches .claude before brace, quote, eol, .json, and a claude CLI', () => {
    assert.strictEqual(lineHasMarker('use ~/.claude}'), true);
    assert.strictEqual(lineHasMarker('say ".claude"'), true);
    assert.strictEqual(lineHasMarker('home is ~/.claude'), true);
    assert.strictEqual(lineHasMarker('file ~/.claude.json'), true);
    assert.strictEqual(lineHasMarker('claude -p "hi"'), true);
    assert.strictEqual(lineHasMarker('Claude Code docs'), false);
  });

  t('an allowlisted path does not hide a second Claude path on the same line', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ecc-claude-scan-'));
    const rel = 'skills/continuous-learning-v2/SKILL.md';
    const file = path.join(root, rel);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const line = 'read ~/.claude/homunculus and also ~/.claude/settings.json';
    fs.writeFileSync(file, `${line}\n`, 'utf8');
    const result = scanClaudeBundle(root, {
      entries: [{ path: rel, contains: '~/.claude/homunculus', count: 1, reason: 'migration' }],
    });
    assert.ok(result.warnings.some(warning => warning.includes(rel)), result.warnings.join('\n'));
    fs.rmSync(root, { recursive: true, force: true });
  });

  t('bundled resolver defaults to .cursor/ecc without Cursor or Claude env', () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ecc-cursor-home-'));
    const projectDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ecc-cursor-proj-'));
    const bundled = path.join(OUT_ROOT, 'scripts', 'lib', 'agent-data-home.js');
    const script = [
      'const path = require("path");',
      `for (const key of ${JSON.stringify(['CURSOR_VERSION', 'CURSOR_PROJECT_DIR', 'ECC_AGENT_DATA_HOME', 'CLAUDE_CONFIG_DIR', 'CLAUDE_PROJECT_DIR'])}) delete process.env[key];`,
      `process.env.HOME = ${JSON.stringify(home)};`,
      `process.env.USERPROFILE = ${JSON.stringify(home)};`,
      `const resolved = require(${JSON.stringify(bundled)}).resolveAgentDataHome({ projectDir: ${JSON.stringify(projectDir)} });`,
      'if (!resolved.endsWith(path.join(".cursor", "ecc"))) { console.error(resolved); process.exit(1); }',
      'console.log(resolved);',
    ].join('\n');
    const result = spawnSync(process.execPath, ['-e', script], { encoding: 'utf8', cwd: projectDir });
    assert.strictEqual(result.status, 0, `${result.stderr}\n${result.stdout}`);
    assert.ok(result.stdout.trim().endsWith(`${path.sep}.cursor${path.sep}ecc`));
  });

  t('bytecode caches are not shipped', () => {
    const bundled = walkBundleFiles(OUT_ROOT).map(file => path.relative(OUT_ROOT, file).split(path.sep).join('/'));
    assert.ok(bundled.length > 0, 'bundle walk saw no files');
    assert.ok(!bundled.some(rel => rel.includes('__pycache__') || rel.endsWith('.pyc')));
  });

  t('consumer-plugin-install passes for ~/.cursor/plugins/local/ecc-cursor', () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ecc-plugin-home-'));
    const pluginJson = path.join(home, '.cursor', 'plugins', 'local', 'ecc-cursor', '.cursor-plugin', 'plugin.json');
    fs.mkdirSync(path.dirname(pluginJson), { recursive: true });
    fs.writeFileSync(pluginJson, '{"name":"ecc-cursor"}\n');
    const projectDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ecc-plugin-proj-'));
    const bundled = path.join(OUT_ROOT, 'scripts', 'harness-audit.js');
    const script = [
      `process.env.HOME = ${JSON.stringify(home)};`,
      `process.env.USERPROFILE = ${JSON.stringify(home)};`,
      `const audit = require(${JSON.stringify(bundled)});`,
      `const hit = audit.findPluginInstall(${JSON.stringify(projectDir)});`,
      `if (!hit || !hit.endsWith(${JSON.stringify(path.join('.cursor-plugin', 'plugin.json'))})) { console.error(hit); process.exit(1); }`,
      `const report = audit.buildReport('repo', { rootDir: ${JSON.stringify(projectDir)}, targetMode: 'consumer' });`,
      'const check = report.checks.find(item => item.id === "consumer-plugin-install");',
      'if (!check || !check.pass) { console.error(JSON.stringify(check)); process.exit(2); }',
      'if (!String(check.path).includes(".cursor/plugins/local/ecc-cursor")) { console.error(check.path); process.exit(3); }',
      'const mcp = report.checks.find(item => item.id === "consumer-project-config");',
      'if (!mcp || mcp.path !== ".cursor/mcp.json") { console.error(mcp && mcp.path); process.exit(4); }',
    ].join('\n');
    const result = spawnSync(process.execPath, ['-e', script], { encoding: 'utf8' });
    assert.strictEqual(result.status, 0, `${result.stderr}\n${result.stdout}`);
    const audit = fs.readFileSync(bundled, 'utf8');
    assert.ok(audit.includes("'.cursor-plugin', 'plugin.json'") || audit.includes('.cursor-plugin/plugin.json'));
    assert.ok(!audit.includes('.claude'));
  });

  t('project package-manager and plan examples were retargeted', () => {
    const pm = fs.readFileSync(path.join(OUT_ROOT, 'scripts', 'lib', 'package-manager.js'), 'utf8');
    assert.ok(pm.includes("path.join(projectDir, '.cursor', 'ecc', 'package-manager.json')"));
    assert.ok(pm.includes("path.join(projectDir, '.cursor', 'ecc')"));
    assert.ok(pm.includes('Project-specific config (in .cursor/ecc/package-manager.json)'));
    assert.ok(pm.includes("message += '  - Or add to ' + getConfigPath()"), 'selection prompt does not print getConfigPath()');
    assert.ok(pm.includes('getConfigPath'), 'getConfigPath is not exported or called');
    assert.ok(!pm.includes('~/.claude/package-manager.json'), 'global message still hardcodes ~/.claude/package-manager.json');
    const setup = fs.readFileSync(path.join(OUT_ROOT, 'scripts', 'setup-package-manager.js'), 'utf8');
    assert.ok(setup.includes('saves to .cursor/ecc/package-manager.json'));
    assert.ok(setup.includes('Saved to: .cursor/ecc/package-manager.json'));
    assert.ok(setup.includes('Saved to: ${getConfigPath()}'), 'global Saved to does not print getConfigPath()');
    assert.ok(!setup.includes('~/.claude/'), 'setup-package-manager still names ~/.claude/');
    assert.ok(setup.includes('Project package manager and agent data home'), 'setup title was not retargeted');
    const plan = fs.readFileSync(path.join(OUT_ROOT, 'scripts', 'plan-canvas.js'), 'utf8');
    assert.ok(plan.includes('.ecc/plans/feature.plan.md'));
    assert.ok(!plan.includes('.claude/plans/'));
  });

  console.log(`\n=== ${passed} passed, ${failed} failed ===\n`);
  process.exit(failed > 0 ? 1 : 0);
}

runTests();
