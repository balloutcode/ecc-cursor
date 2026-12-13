/**
 * Dev PostToolUse hook (post-tool.js).
 *
 * Run with: node tests/cursor-plugin/dev-hooks.test.js
 */

'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const {
  buildHookMessage,
  stateFilePath,
  loadHookState,
  saveHookState,
  main,
} = require('../../scripts/cursor-plugin/dev-hooks/post-tool');
const { loadScope } = require('../../scripts/lib/cursor-plugin/scope');
const { envWithoutGitConfigOverrides } = require('../../scripts/lib/cursor-plugin/git-paths');

const REPO_ROOT = path.resolve(__dirname, '..', '..');
const HOOK = path.join(REPO_ROOT, 'scripts', 'cursor-plugin', 'dev-hooks', 'post-tool.js');
const SCOPE_PATH = path.join(REPO_ROOT, 'cursor-plugin', 'maps', 'scope.json');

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

function runHook(cwd, stdin = '') {
  return spawnSync(process.execPath, [HOOK], {
    cwd,
    input: stdin,
    encoding: 'utf8',
    env: envWithoutGitConfigOverrides(),
  });
}

function clearHookState(repoRoot) {
  try {
    fs.rmSync(stateFilePath(repoRoot), { force: true });
  } catch {
    /* ignore */
  }
}

function runTests() {
  console.log('\n=== Testing cursor-plugin dev-hooks ===\n');
  let passed = 0;
  let failed = 0;
  const check = (name, fn) => {
    if (test(name, fn)) passed += 1;
    else failed += 1;
  };

  const scope = loadScope(SCOPE_PATH);

  check('buildHookMessage: null on empty paths', () => {
    assert.strictEqual(buildHookMessage([], scope), null);
  });

  check('buildHookMessage: yarn.lock warning', () => {
    const msg = buildHookMessage(['yarn.lock'], scope);
    assert.ok(msg && /yarn\.lock/.test(msg));
  });

  check('buildHookMessage: out-of-scope upstream path', () => {
    const msg = buildHookMessage(['README.md'], scope);
    assert.ok(msg && /Out-of-scope/.test(msg));
    assert.ok(msg.includes('README.md'));
  });

  check('buildHookMessage: build/ output skipped', () => {
    const msg = buildHookMessage(['build/cursor-plugin/report.json'], scope);
    assert.strictEqual(msg, null);
  });

  check('CLI: clean tree → empty stdout', () => {
    clearHookState(REPO_ROOT);
    const result = runHook(REPO_ROOT);
    assert.strictEqual(result.status, 0, result.stderr);
    assert.strictEqual(result.stdout.trim(), '');
  });

  check('CLI: out-of-scope file → JSON additionalContext', () => {
    const outside = path.join(REPO_ROOT, 'ecc-dev-hook-fixture-upstream.txt');
    clearHookState(REPO_ROOT);
    try {
      fs.writeFileSync(outside, 'x\n');
      const first = runHook(REPO_ROOT);
      assert.strictEqual(first.status, 0, first.stderr);
      assert.ok(first.stdout.includes('hookSpecificOutput'), first.stdout);
      assert.ok(first.stdout.includes('additionalContext'), first.stdout);
      assert.ok(first.stdout.includes('ecc-dev-hook-fixture-upstream.txt'), first.stdout);
    } finally {
      fs.rmSync(outside, { force: true });
      clearHookState(REPO_ROOT);
    }
  });

  check('CLI: repeat warning suppressed', () => {
    const outside = path.join(REPO_ROOT, 'ecc-dev-hook-repeat.txt');
    clearHookState(REPO_ROOT);
    try {
      fs.writeFileSync(outside, 'x\n');
      const first = runHook(REPO_ROOT);
      assert.ok(first.stdout.length > 0, 'expected first message');
      const second = runHook(REPO_ROOT);
      assert.strictEqual(second.stdout.trim(), '');
    } finally {
      fs.rmSync(outside, { force: true });
      clearHookState(REPO_ROOT);
    }
  });

  check('CLI: garbage stdin does not crash', () => {
    clearHookState(REPO_ROOT);
    const result = runHook(REPO_ROOT, 'not-json\x00\x1b');
    assert.strictEqual(result.status, 0);
  });

  check('main(): directory without git → 0', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ecc-hook-nogit-'));
    try {
      assert.strictEqual(main(dir), 0);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  check('state helpers round-trip', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ecc-hook-state-'));
    try {
      saveHookState(dir, { lastMessage: 'test' });
      assert.strictEqual(loadHookState(dir).lastMessage, 'test');
      assert.ok(fs.existsSync(stateFilePath(dir)));
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  check('main() returns 0', () => {
    assert.strictEqual(main(REPO_ROOT), 0);
  });

  console.log(`\nResults: ${passed} passed, ${failed} failed\n`);
  process.exit(failed > 0 ? 1 : 0);
}

runTests();