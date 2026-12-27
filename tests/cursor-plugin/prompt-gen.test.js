/**
 * Prompt generator and linter unit + CLI tests.
 *
 * Run with: node tests/cursor-plugin/prompt-gen.test.js
 *       or: node --test tests/cursor-plugin/prompt-gen.test.js
 */

'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const {
  formatRef,
  generatePrompt,
  lintPrompt,
  extractAtPaths,
} = require('../../scripts/lib/cursor-plugin/prompt-gen');

const REPO_ROOT = path.resolve(__dirname, '..', '..');
const CLI = path.join(REPO_ROOT, 'scripts', 'cursor-plugin', 'prompt-gen.js');
const BASE = '15354ec9fc56feb0ce027b5b0d9bbe7bbfb647e7';

function test(name, fn) {
  try {
    fn();
    console.log(`  PASS: ${name}`);
    return true;
  } catch (err) {
    console.log(`  FAIL: ${name}`);
    console.log(`    Error: ${err.message}`);
    if (err.stack) console.log(`    ${err.stack.split('\n')[1] || ''}`);
    return false;
  }
}

function withTemp(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ecc-h8-'));
  try {
    return fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function git(cwd, args) {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8' });
  if (r.status !== 0) {
    throw new Error(`git ${args.join(' ')} failed: ${r.stderr || r.stdout}`);
  }
  return String(r.stdout || '').trim();
}

function write(file, body) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, body);
}

function miniLedger() {
  return {
    version: 1,
    comment: 'mini',
    reviews: [{
      id: 'R1', branch: 'work', phase: 'harness', stage: 'review',
      round: 1, reviewer: 'g', verdict: 'findings',
    }],
    entries: [{
      id: 'E1', branch: 'work', phase: 'harness', stage: 'review',
      round: 1, reviewer: 'g', class: 'bug', severity: 'low',
      status: 'closed', closedBy: 'a'.repeat(40), text: 'sample finding',
    }],
  };
}

function makeRepo(dir) {
  git(dir, ['init']);
  git(dir, ['config', 'user.email', 'dev@example.com']);
  git(dir, ['config', 'user.name', 'ecc']);
  write(path.join(dir, 'docs', 'cursor-plugin', 'AGENT-RULES.md'), '# rules\n');
  write(path.join(dir, '.cursor', 'environment.json'), '{}\n');
  write(path.join(dir, 'cursor-plugin', 'maps', 'phases', 'current.json'), '{"phase":"harness"}\n');
  write(path.join(dir, 'cursor-plugin', 'maps', 'phases', 'harness.json'), '{"id":"harness"}\n');
  write(
    path.join(dir, 'cursor-plugin', 'maps', 'review-ledger.json'),
    `${JSON.stringify(miniLedger(), null, 2)}\n`
  );
  write(path.join(dir, 'scripts', 'cursor-plugin', 'verify.js'), 'console.log("ok")\n');
  write(path.join(dir, 'README.md'), 'readme\n');
  git(dir, ['add', '.']);
  git(dir, ['commit', '-m', 'init']);
  git(dir, ['branch', '-M', 'work']);
  return {
    dir,
    head: git(dir, ['rev-parse', 'HEAD']),
  };
}

function runCli(args, opts = {}) {
  return spawnSync(process.execPath, [CLI, ...args], {
    cwd: opts.cwd || REPO_ROOT,
    encoding: 'utf8',
    input: opts.input,
  });
}

function runTests() {
  console.log('\n=== Testing prompt-gen ===\n');
  let passed = 0;
  let failed = 0;
  const check = (name, fn) => {
    if (test(name, fn)) passed += 1;
    else failed += 1;
  };

  check('formatRef adds @ only for existing non-glob paths', () => {
    assert.strictEqual(formatRef(REPO_ROOT, 'docs/cursor-plugin/AGENT-RULES.md'), '@docs/cursor-plugin/AGENT-RULES.md');
    assert.strictEqual(formatRef(REPO_ROOT, 'missing/file.js'), 'missing/file.js');
    assert.strictEqual(formatRef(REPO_ROOT, 'scripts/cursor-plugin/*.js'), 'scripts/cursor-plugin/*.js');
  });

  check('extractAtPaths ignores emails and keeps repo paths', () => {
    const paths = extractAtPaths('mail dev@example.com and @docs/cursor-plugin/AGENT-RULES.md\n');
    assert.deepStrictEqual(paths, ['docs/cursor-plugin/AGENT-RULES.md']);
  });

  check('generate all four roles with 40-char SHAs, refs, ledger, constraints', () => {
    withTemp(dir => {
      const repo = makeRepo(dir);
      for (const role of ['fix', 'review', 'final', 'merge']) {
        const r = runCli([
          '--role', role,
          '--repo', dir,
          '--branch', 'work',
          '--base', repo.head,
          '--head', repo.head,
          '--phase', 'harness',
          '--files', 'README.md',
          '--new-files', 'scripts/lib/cursor-plugin/brand-new.js',
        ], { cwd: dir });
        assert.strictEqual(r.status, 0, `${role}: ${r.stderr}`);
        const out = r.stdout;
        assert.ok(out.includes(`HEAD=${repo.head}`), role);
        assert.ok(out.includes(`base=${repo.head}`), role);
        assert.ok(/HEAD=[0-9a-f]{40}/.test(out), role);
        assert.ok(out.includes('@README.md'), role);
        assert.ok(out.includes('@docs/cursor-plugin/AGENT-RULES.md'), role);
        assert.ok(out.includes('scripts/lib/cursor-plugin/brand-new.js'), role);
        assert.ok(!out.includes('@scripts/lib/cursor-plugin/brand-new.js'), role);
        assert.ok(out.includes('entries=1'), role);
        assert.ok(out.includes('reviews=1'), role);
        assert.ok(out.includes('clean=0'), role);
        assert.ok(out.includes('yarn.lock'), role);
        assert.ok(out.includes('install-local.js'), role);
        assert.ok(out.includes('PR'), role);
        if (role === 'review' || role === 'final') {
          assert.ok(/read-only/i.test(out), role);
          assert.ok(out.includes('ECC-NATIVE-A1'), role);
          assert.ok(out.includes('ECC-NATIVE-F1'), role);
          assert.ok(out.includes('ecc-cursor-dev-loop'), role);
          assert.ok(out.includes('node_modules'), role);
          assert.ok(!/commit and push/i.test(out), role);
        }
        if (role === 'merge') {
          assert.ok(out.includes('--no-ff'), role);
          assert.ok(/verify\.js/.test(out), role);
        }
        const lint = lintPrompt(out, { repoRoot: dir });
        assert.ok(lint.ok, `${role} lint: ${JSON.stringify(lint.checks)}`);
      }
    });
  });

  check('CLI --out writes a file', () => {
    withTemp(dir => {
      const repo = makeRepo(dir);
      const outFile = path.join(dir, 'prompt.md');
      const r = runCli([
        '--role', 'review', '--repo', dir, '--branch', 'work',
        '--base', repo.head, '--phase', 'harness', '--out', outFile,
      ], { cwd: dir });
      assert.strictEqual(r.status, 0, r.stderr);
      assert.ok(fs.existsSync(outFile));
      assert.ok(fs.readFileSync(outFile, 'utf8').includes('HEAD='));
    });
  });

  check('generated prompt round-trips through --check PASS', () => {
    const gen = runCli([
      '--role', 'review',
      '--branch', 'cursor-plugin/harness-8-prompt-stats',
      '--base', BASE,
      '--phase', 'harness',
    ]);
    assert.strictEqual(gen.status, 0, gen.stderr);
    const chk = runCli(['--check', '-'], { input: gen.stdout });
    assert.strictEqual(chk.status, 0, chk.stdout + chk.stderr);
    assert.ok(chk.stdout.includes('PROMPT-CHECK: PASS'));
  });

  check('--check fails on missing @ path, glob, short/blob SHA, constraints, counters, role clash', () => {
    withTemp(dir => {
      const repo = makeRepo(dir);
      const good = runCli([
        '--role', 'review', '--repo', dir, '--branch', 'work',
        '--base', repo.head, '--phase', 'harness',
      ], { cwd: dir }).stdout;

      const missing = `${good}\n@missing/file.js\n`;
      const m = runCli(['--check', '-', '--repo', dir], { cwd: dir, input: missing });
      assert.strictEqual(m.status, 1);
      assert.ok(m.stdout.includes('at-paths-exist'));
      assert.ok(m.stdout.includes('PROMPT-CHECK: FAIL'));

      const glob = `${good}\n@scripts/cursor-plugin/*.js\n`;
      const g = runCli(['--check', '-', '--repo', dir], { cwd: dir, input: glob });
      assert.strictEqual(g.status, 1);
      assert.ok(/glob/i.test(g.stdout));

      const email = `${good}\nContact dev@example.com for questions.\n`;
      const e = runCli(['--check', '-', '--repo', dir], { cwd: dir, input: email });
      assert.strictEqual(e.status, 0, e.stdout);

      const short = good.replace(`HEAD=${repo.head}`, 'HEAD=15354ec');
      const s = runCli(['--check', '-', '--repo', dir], { cwd: dir, input: short });
      assert.strictEqual(s.status, 1);
      assert.ok(s.stdout.includes('sha-format'));

      const blobFile = path.join(dir, 'blob.txt');
      fs.writeFileSync(blobFile, 'blob-bytes\n');
      const blob = git(dir, ['hash-object', '-w', blobFile]);
      const blobPrompt = good.replace(`HEAD=${repo.head}`, `HEAD=${blob}`);
      const b = runCli(['--check', '-', '--repo', dir], { cwd: dir, input: blobPrompt });
      assert.strictEqual(b.status, 1);
      assert.ok(b.stdout.includes('sha-format'));

      const noYarn = good.replace(/yarn\.lock/g, 'lockfile');
      const y = runCli(['--check', '-', '--repo', dir], { cwd: dir, input: noYarn });
      assert.strictEqual(y.status, 1);
      assert.ok(y.stdout.includes('hard-constraints'));

      const stale = `${good}\nreviews=1\nreviews=999\n`;
      const c = runCli(['--check', '-', '--repo', dir], { cwd: dir, input: stale });
      assert.strictEqual(c.status, 1);
      assert.ok(c.stdout.includes('ledger-counters'));
      assert.ok(c.stdout.includes('999'));

      const clash = `${good}\nPlease commit and push. Also закоммить и запушь.\n`;
      const k = runCli(['--check', '-', '--repo', dir], { cwd: dir, input: clash });
      assert.strictEqual(k.status, 1);
      assert.ok(k.stdout.includes('role-consistency'));
    });
  });

  check('--check --json and stdin work', () => {
    const gen = runCli([
      '--role', 'final', '--branch', 'work', '--base', BASE, '--phase', 'harness',
    ]);
    assert.strictEqual(gen.status, 0, gen.stderr);
    const chk = runCli(['--check', '-', '--json'], { input: gen.stdout });
    assert.strictEqual(chk.status, 0, chk.stdout + chk.stderr);
    const parsed = JSON.parse(chk.stdout);
    assert.strictEqual(parsed.ok, true);
    assert.strictEqual(parsed.result, 'PASS');
  });

  check('CLI usage errors exit 2 without stack', () => {
    const cases = [
      ['--role', 'fix', '--check', '-'],
      ['--phase', '../scope', '--role', 'review', '--base', BASE],
      ['--role', 'review', '--findings-file', '/tmp/ecc-h8-missing-findings.txt', '--base', BASE],
      ['--role=false'],
      ['--unknown'],
      ['--role'],
      ['--role', 'review', '--out', REPO_ROOT],
    ];
    for (const args of cases) {
      const r = runCli(args, { input: 'x' });
      assert.strictEqual(r.status, 2, `${args.join(' ')} => ${r.status} ${r.stderr}`);
      assert.ok(!String(r.stderr).includes('    at '), r.stderr);
    }
  });

  check('generatePrompt unit includes goal for fix', () => {
    withTemp(dir => {
      const repo = makeRepo(dir);
      const text = generatePrompt({
        role: 'fix',
        repoRoot: dir,
        branch: 'work',
        baseSha: repo.head,
        headSha: repo.head,
        phase: 'harness',
        files: ['README.md'],
        newFiles: [],
        goal: 'Close E1',
        findings: 'E1 sample',
        ledger: miniLedger(),
      });
      assert.ok(text.includes('Close E1'));
      assert.ok(text.includes('E1 sample'));
    });
  });

  check('sources end with a newline', () => {
    const files = [
      CLI,
      path.join(REPO_ROOT, 'scripts', 'lib', 'cursor-plugin', 'prompt-gen.js'),
      __filename,
    ];
    for (const file of files) {
      const raw = fs.readFileSync(file);
      assert.ok(raw.length > 0 && raw[raw.length - 1] === 0x0a, file);
    }
  });

  console.log(`\nPassed: ${passed}, Failed: ${failed}`);
  return failed === 0 ? 0 : 1;
}

if (require.main === module) {
  process.exitCode = runTests();
}

module.exports = { runTests };
