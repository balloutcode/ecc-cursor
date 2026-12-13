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
const {
  envWithoutGitConfigOverrides,
  parsePorcelainZAllPaths,
} = require('../../scripts/lib/cursor-plugin/git-paths');
const { GIT_STATUS_TIMEOUT_MS } = require('../../scripts/cursor-plugin/dev-hooks/post-tool');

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

function git(repo, ...args) {
  const result = spawnSync('git', args, {
    cwd: repo,
    encoding: 'utf8',
    env: envWithoutGitConfigOverrides(),
  });
  if (result.status !== 0) {
    throw new Error(`git ${args.join(' ')}: ${result.stderr || result.stdout}`);
  }
  return result;
}

function initTempRepo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ecc-hook-git-'));
  git(dir, 'init', '-q');
  git(dir, 'config', 'user.email', 'ecc-hook@test.local');
  git(dir, 'config', 'user.name', 'ecc-hook');
  return dir;
}

function clearHookState(repoRoot) {
  try {
    fs.rmSync(stateFilePath(repoRoot), { force: true });
  } catch {
    /* ignore */
  }
}

function runHookCli(repoRoot, envExtra = {}, stdin = '', clearState = true) {
  if (clearState) clearHookState(repoRoot);
  return spawnSync(process.execPath, [HOOK], {
    cwd: repoRoot,
    input: stdin,
    encoding: 'utf8',
    env: { ...envWithoutGitConfigOverrides(), ...envExtra },
  });
}

function hookStdout(repoRoot, envExtra) {
  return runHookCli(repoRoot, envExtra).stdout.trim();
}

function withTempRepo(fn) {
  const dir = initTempRepo();
  try {
    return fn(dir);
  } finally {
    clearHookState(dir);
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function installSlowGitWrapper(binDir, delayMs) {
  const which = spawnSync('which', ['git'], { encoding: 'utf8' });
  const realGit = (which.stdout || 'git').trim() || 'git';
  const wrapper = path.join(binDir, 'git');
  const body = `#!/usr/bin/env node
'use strict';
const { spawnSync } = require('child_process');
const args = process.argv.slice(2);
let i = 0;
while (i < args.length && args[i] === '-c') i += 2;
const rest = args.slice(i);
if (rest[0] === 'status') {
  const end = Date.now() + ${delayMs};
  while (Date.now() < end) { /* spin */ }
}
const r = spawnSync(${JSON.stringify(realGit)}, args, { stdio: 'inherit' });
process.exit(r.status == null ? 1 : r.status);
`;
  fs.writeFileSync(wrapper, body);
  fs.chmodSync(wrapper, 0o755);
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

  check('buildHookMessage: root package.json warning text', () => {
    const msg = buildHookMessage(['package.json'], scope);
    assert.ok(msg && /Root package\.json is dirty/.test(msg));
    assert.ok(/upstream edits are banned/.test(msg));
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

  check('buildHookMessage: tmp/ path is not skipped', () => {
    const msg = buildHookMessage(['tmp/secret.txt'], scope);
    assert.ok(msg && /tmp\/secret\.txt/.test(msg));
  });

  check('buildHookMessage: rename source out-of-scope is reported', () => {
    const msg = buildHookMessage(
      ['docs/cursor-plugin/SKILL.md', 'skills/tdd/SKILL.md'],
      scope
    );
    assert.ok(msg && /skills\/tdd\/SKILL\.md/.test(msg));
  });

  check('parsePorcelainZAllPaths: R returns dest+source, C returns dest only', () => {
    const renameZ = 'R  docs/cursor-plugin/x.md\0skills/y.md\0';
    assert.deepStrictEqual(parsePorcelainZAllPaths(renameZ), [
      'docs/cursor-plugin/x.md',
      'skills/y.md',
    ]);
    const copyZ = 'C  docs/cursor-plugin/x.md\0skills/y.md\0';
    assert.deepStrictEqual(parsePorcelainZAllPaths(copyZ), ['docs/cursor-plugin/x.md']);
  });

  check('CLI temp repo: clean tree → empty stdout', () => {
    withTempRepo(dir => {
      git(dir, 'commit', '--allow-empty', '-m', 'init');
      const out = hookStdout(dir);
      assert.strictEqual(out, '');
    });
  });

  check('CLI temp repo: README dirty → warn; clean → silent; dirty again → warn', () => {
    withTempRepo(dir => {
      git(dir, 'commit', '--allow-empty', '-m', 'init');
      clearHookState(dir);
      fs.writeFileSync(path.join(dir, 'README.md'), 'x\n');
      const first = runHookCli(dir, {}, '', false).stdout.trim();
      assert.ok(first.includes('README.md'), first);
      fs.rmSync(path.join(dir, 'README.md'));
      const silent = runHookCli(dir, {}, '', false).stdout.trim();
      assert.strictEqual(silent, '');
      fs.writeFileSync(path.join(dir, 'README.md'), 'y\n');
      const again = runHookCli(dir, {}, '', false).stdout.trim();
      assert.ok(again.includes('README.md'), again);
    });
  });

  check('CLI temp repo: repeat same warning suppressed until tree changes', () => {
    withTempRepo(dir => {
      git(dir, 'commit', '--allow-empty', '-m', 'init');
      fs.writeFileSync(path.join(dir, 'README.md'), 'x\n');
      const first = runHookCli(dir);
      assert.ok(first.stdout.length > 0);
      const second = runHookCli(dir, {}, '', false);
      assert.strictEqual(second.stdout.trim(), '');
    });
  });

  check('CLI temp repo: git mv from skills/ to docs/ warns on source path', () => {
    withTempRepo(dir => {
      fs.mkdirSync(path.join(dir, 'skills', 'tdd'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'skills', 'tdd', 'SKILL.md'), '# t\n');
      git(dir, 'add', 'skills/tdd/SKILL.md');
      git(dir, 'commit', '-m', 'skill');
      fs.mkdirSync(path.join(dir, 'docs', 'cursor-plugin'), { recursive: true });
      git(dir, 'mv', 'skills/tdd/SKILL.md', 'docs/cursor-plugin/SKILL.md');
      const out = hookStdout(dir);
      assert.ok(out.includes('skills/tdd/SKILL.md'), out);
    });
  });

  check('CLI temp repo: slow git status still emits warning', () => {
    withTempRepo(dir => {
      const binDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ecc-slow-git-bin-'));
      try {
        installSlowGitWrapper(binDir, 1200);
        git(dir, 'commit', '--allow-empty', '-m', 'init');
        fs.writeFileSync(path.join(dir, 'README.md'), 'slow\n');
        const result = runHookCli(dir, {
          PATH: `${binDir}${path.delimiter}${process.env.PATH || ''}`,
        });
        assert.strictEqual(result.status, 0);
        assert.ok(result.stdout.includes('hookSpecificOutput'), result.stdout);
        assert.ok(result.stdout.includes('README.md'), result.stdout);
      } finally {
        fs.rmSync(binDir, { recursive: true, force: true });
      }
    });
  });

  check('CLI temp repo: git status >3s → silent hook within 5s (timeout)', () => {
    withTempRepo(dir => {
      const binDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ecc-slow-git-bin-'));
      try {
        installSlowGitWrapper(binDir, 4000);
        git(dir, 'commit', '--allow-empty', '-m', 'init');
        fs.writeFileSync(path.join(dir, 'README.md'), 'timeout-case\n');
        clearHookState(dir);
        const started = Date.now();
        const result = runHookCli(dir, {
          PATH: `${binDir}${path.delimiter}${process.env.PATH || ''}`,
        });
        const elapsed = Date.now() - started;
        assert.strictEqual(result.status, 0, result.stderr);
        assert.strictEqual(result.stdout.trim(), '', result.stdout);
        assert.ok(elapsed < 5000, `elapsed ${elapsed}ms (hook timeout ${GIT_STATUS_TIMEOUT_MS}ms)`);
        assert.ok(
          elapsed >= GIT_STATUS_TIMEOUT_MS - 400,
          `expected near git timeout, got ${elapsed}ms`
        );
      } finally {
        fs.rmSync(binDir, { recursive: true, force: true });
      }
    });
  });

  check('CLI temp repo: garbage stdin does not crash', () => {
    withTempRepo(dir => {
      git(dir, 'commit', '--allow-empty', '-m', 'init');
      const result = runHookCli(dir, {}, 'not-json\x00\x1b');
      assert.strictEqual(result.status, 0);
    });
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

  check('main() clears lastMessage when tree becomes clean', () => {
    withTempRepo(dir => {
      git(dir, 'commit', '--allow-empty', '-m', 'init');
      fs.writeFileSync(path.join(dir, 'README.md'), 'x\n');
      assert.ok(main(dir) === 0);
      assert.ok(loadHookState(dir).lastMessage);
      fs.rmSync(path.join(dir, 'README.md'));
      main(dir);
      assert.strictEqual(loadHookState(dir).lastMessage, null);
    });
  });

  console.log(`\nResults: ${passed} passed, ${failed} failed\n`);
  process.exit(failed > 0 ? 1 : 0);
}

runTests();