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

const REPO_ROOT = path.resolve(__dirname, '..', '..');
const OUT_ROOT = path.join(REPO_ROOT, 'build', 'cursor-plugin', 'ecc-cursor');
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

function walkFiles(root) {
  const out = [];
  const walk = dir => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (entry.name === '__pycache__' || entry.name === 'node_modules') continue;
        walk(full);
      } else if (entry.isFile()) out.push(full);
    }
  };
  walk(root);
  return out;
}

function bundleHits() {
  const hits = [];
  for (const file of walkFiles(OUT_ROOT)) {
    const rel = path.relative(OUT_ROOT, file).split(path.sep).join('/');
    const text = fs.readFileSync(file);
    if (!text.includes(Buffer.from('.claude/'))) continue;
    const lines = text.toString('utf8').split(/\n/);
    lines.forEach((line, index) => {
      if (line.includes('.claude/')) hits.push({ rel, line: index + 1, text: line });
    });
  }
  return hits;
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
  const hits = bundleHits();

  t('every .claude/ line is on the category (a) allowlist', () => {
    const unexpected = [];
    for (const hit of hits) {
      const ok = allowlist.entries.some(entry => entry.path === hit.rel && hit.text.includes(entry.contains));
      if (!ok) unexpected.push(`${hit.rel}:${hit.line}: ${hit.text.trim().slice(0, 160)}`);
    }
    assert.deepStrictEqual(unexpected, []);
  });

  t('allowlist entries are not stale', () => {
    for (const entry of allowlist.entries) {
      assert.strictEqual(typeof entry.path, 'string');
      assert.strictEqual(typeof entry.contains, 'string');
      assert.ok(entry.contains.includes('.claude/'), `${entry.path} contains must include .claude/`);
      const file = path.join(OUT_ROOT, entry.path);
      assert.ok(fs.existsSync(file), `allowlisted file missing: ${entry.path}`);
      const matched = fs.readFileSync(file, 'utf8').split(/\n/).some(line => line.includes('.claude/') && line.includes(entry.contains));
      assert.ok(matched, `allowlist stale for ${entry.path}: '${entry.contains}'`);
    }
  });

  t('bytecode caches are not shipped', () => {
    const bundled = walkFiles(OUT_ROOT).map(file => path.relative(OUT_ROOT, file).split(path.sep).join('/'));
    assert.ok(!bundled.some(rel => rel.includes('__pycache__') || rel.endsWith('.pyc')));
  });

  t('project package-manager and plan examples were retargeted', () => {
    const pm = fs.readFileSync(path.join(OUT_ROOT, 'scripts', 'lib', 'package-manager.js'), 'utf8');
    assert.ok(pm.includes("path.join(projectDir, '.cursor', 'ecc', 'package-manager.json')"));
    assert.ok(pm.includes("path.join(projectDir, '.cursor', 'ecc')"));
    assert.ok(pm.includes('Project-specific config (in .cursor/ecc/package-manager.json)'));
    assert.ok(pm.includes('~/.claude/package-manager.json'), 'global resolver comment was removed');
    const setup = fs.readFileSync(path.join(OUT_ROOT, 'scripts', 'setup-package-manager.js'), 'utf8');
    assert.ok(setup.includes('saves to .cursor/ecc/package-manager.json'));
    assert.ok(setup.includes('Saved to: .cursor/ecc/package-manager.json'));
    const plan = fs.readFileSync(path.join(OUT_ROOT, 'scripts', 'plan-canvas.js'), 'utf8');
    assert.ok(plan.includes('.ecc/plans/feature.plan.md'));
    assert.ok(!plan.includes('.claude/plans/'));
  });

  console.log(`\n=== ${passed} passed, ${failed} failed ===\n`);
  process.exit(failed > 0 ? 1 : 0);
}

runTests();
