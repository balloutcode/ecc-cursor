/**
 * Bundle gate: .claude/ may remain only on the category-(a) allowlist
 * in cursor-plugin/maps/claude-bundle-allowlist.json.
 *
 * Run with: node tests/cursor-plugin/claude-paths.test.js
 * (picked up by tests/run-all.js; ECC_TEST_ONLY=cursor-plugin selects it)
 */

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const { scanClaudeBundle, walkBundleFiles } = require('../../scripts/lib/cursor-plugin/claude-bundle-scan');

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

  t('allowlist is the homunculus migration plus the resolver legacy directory', () => {
    const paths = [...new Set(allowlist.entries.map(entry => entry.path))].sort();
    assert.deepStrictEqual(paths, [
      'scripts/lib/agent-data-home.js',
      'skills/continuous-learning-v2/SKILL.md',
      'skills/continuous-learning-v2/scripts/instinct-cli.py',
      'skills/continuous-learning-v2/scripts/migrate-homunculus.sh',
    ]);
    for (const entry of allowlist.entries) {
      assert.ok(entry.contains.includes('homunculus') || entry.contains.includes('.claude'), entry.path);
      assert.strictEqual(typeof entry.count, 'number');
    }
  });

  t('bytecode caches are not shipped', () => {
    const bundled = walkBundleFiles(OUT_ROOT).map(file => path.relative(OUT_ROOT, file).split(path.sep).join('/'));
    assert.ok(bundled.length > 0, 'bundle walk saw no files');
    assert.ok(!bundled.some(rel => rel.includes('__pycache__') || rel.endsWith('.pyc')));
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
    const plan = fs.readFileSync(path.join(OUT_ROOT, 'scripts', 'plan-canvas.js'), 'utf8');
    assert.ok(plan.includes('.ecc/plans/feature.plan.md'));
    assert.ok(!plan.includes('.claude/plans/'));
  });

  console.log(`\n=== ${passed} passed, ${failed} failed ===\n`);
  process.exit(failed > 0 ? 1 : 0);
}

runTests();
