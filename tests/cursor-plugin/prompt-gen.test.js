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
    const url = extractAtPaths('see https://user@host/path and @README.md\n', REPO_ROOT);
    assert.deepStrictEqual(url, ['README.md']);
  });

  check('extractAtPaths reads quoted, bracketed, and spaced @ paths', () => {
    assert.deepStrictEqual(extractAtPaths('"@missing/file.js"'), ['missing/file.js']);
    assert.deepStrictEqual(extractAtPaths("'@missing/file.js'"), ['missing/file.js']);
    assert.deepStrictEqual(extractAtPaths('[@missing/file.js]'), ['missing/file.js']);
    assert.deepStrictEqual(extractAtPaths('(@missing/file.js)'), ['missing/file.js']);
    assert.deepStrictEqual(extractAtPaths('`@missing/file.js`'), ['missing/file.js']);
    assert.deepStrictEqual(extractAtPaths('@missing file.js'), ['missing file.js']);
    assert.deepStrictEqual(extractAtPaths('- @file with spaces.js\n'), ['file with spaces.js']);
    assert.deepStrictEqual(extractAtPaths('`@file with spaces.js`'), ['file with spaces.js']);
    assert.deepStrictEqual(extractAtPaths('`@file"quote.js`'), ['file"quote.js']);
  });

  check('extractAtPaths skips bare scoped npm packages unless they exist', () => {
    assert.deepStrictEqual(extractAtPaths('@scope/pkg and @types/node', REPO_ROOT), []);
    assert.deepStrictEqual(
      extractAtPaths('@missing/file.js @scripts/nonexistent @../outside @scripts/cursor-plugin/*.js', REPO_ROOT),
      ['missing/file.js', 'scripts/nonexistent', '../outside', 'scripts/cursor-plugin/*.js']
    );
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

  check('CLI fix prompt with quoted read-only and Role: review/final still round-trips PASS', () => {
    withTemp(dir => {
      const findings = path.join(dir, 'findings.txt');
      fs.writeFileSync(findings, [
        'Keep the review run read-only.',
        'Role: review',
        'Role: final',
        '',
      ].join('\n'));
      const gen = runCli([
        '--role', 'fix',
        '--findings-file', findings,
        '--branch', 'cursor-plugin/harness-8-prompt-stats',
        '--base', BASE,
        '--phase', 'harness',
      ]);
      assert.strictEqual(gen.status, 0, gen.stderr);
      const chk = runCli(['--check', '-'], { input: gen.stdout });
      assert.strictEqual(chk.status, 0, chk.stdout + chk.stderr);
      assert.ok(chk.stdout.includes('PROMPT-CHECK: PASS'), chk.stdout);
      assert.ok(/role-consistency\s+PASS/.test(chk.stdout), chk.stdout);
    });
  });

  check('CLI fix prompt whose goal mentions read-only still round-trips PASS', () => {
    const gen = runCli([
      '--role', 'fix',
      '--goal', 'Fix the read-only prompt linter',
      '--branch', 'cursor-plugin/harness-8-prompt-stats',
      '--base', BASE,
      '--phase', 'harness',
    ]);
    assert.strictEqual(gen.status, 0, gen.stderr);
    const chk = runCli(['--check', '-'], { input: gen.stdout });
    assert.strictEqual(chk.status, 0, chk.stdout + chk.stderr);
    assert.ok(chk.stdout.includes('PROMPT-CHECK: PASS'), chk.stdout);
  });

  check('manual read-only prompt without Role header still fails role-consistency on git push', () => {
    const manual = [
      'This run is read-only.',
      'Do not edit yarn.lock.',
      'Do not run install-local.js.',
      'Do not open a PR.',
      'git push origin HEAD',
      '',
    ].join('\n');
    const r = runCli(['--check', '-'], { input: manual });
    assert.strictEqual(r.status, 1, r.stdout + r.stderr);
    assert.ok(/role-consistency\s+FAIL/.test(r.stdout), r.stdout);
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
      assert.ok(/at-paths-exist\s+FAIL/.test(m.stdout), m.stdout);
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
      assert.ok(/sha-format\s+FAIL/.test(s.stdout), s.stdout);

      const blobFile = path.join(dir, 'blob.txt');
      fs.writeFileSync(blobFile, 'blob-bytes\n');
      const blob = git(dir, ['hash-object', '-w', blobFile]);
      const blobPrompt = good.replace(`HEAD=${repo.head}`, `HEAD=${blob}`);
      const b = runCli(['--check', '-', '--repo', dir], { cwd: dir, input: blobPrompt });
      assert.strictEqual(b.status, 1);
      assert.ok(/sha-format\s+FAIL/.test(b.stdout), b.stdout);

      const noYarn = good.replace(/yarn\.lock/g, 'lockfile');
      const y = runCli(['--check', '-', '--repo', dir], { cwd: dir, input: noYarn });
      assert.strictEqual(y.status, 1);
      assert.ok(/hard-constraints\s+FAIL/.test(y.stdout), y.stdout);

      const stale = `${good}\nreviews=1\nreviews=999\n`;
      const c = runCli(['--check', '-', '--repo', dir], { cwd: dir, input: stale });
      assert.strictEqual(c.status, 1);
      assert.ok(/ledger-counters\s+FAIL/.test(c.stdout), c.stdout);
      assert.ok(c.stdout.includes('999'));

      const clash = `${good}\nPlease commit and push. Also закоммить и запушь.\n`;
      const k = runCli(['--check', '-', '--repo', dir], { cwd: dir, input: clash });
      assert.strictEqual(k.status, 1);
      assert.ok(/role-consistency\s+FAIL/.test(k.stdout), k.stdout);
    });
  });

  check('round-trip --files keeps spaced and quoted paths in at-paths-exist', () => {
    withTemp(dir => {
      const repo = makeRepo(dir);
      write(path.join(dir, 'file with spaces.js'), 'spaced\n');
      write(path.join(dir, 'file"quote.js'), 'quoted\n');
      for (const file of ['file with spaces.js', 'file"quote.js']) {
        const gen = runCli([
          '--role', 'review', '--repo', dir, '--branch', 'work',
          '--base', repo.head, '--phase', 'harness', '--files', file,
        ], { cwd: dir });
        assert.strictEqual(gen.status, 0, gen.stderr);
        const extracted = extractAtPaths(gen.stdout, dir);
        assert.ok(extracted.includes(file), `${file} not extracted from:\n${gen.stdout}`);
        const chk = runCli(['--check', '-', '--repo', dir], { cwd: dir, input: gen.stdout });
        assert.strictEqual(chk.status, 0, chk.stdout + chk.stderr);
        assert.ok(/at-paths-exist\s+PASS/.test(chk.stdout), chk.stdout);
        assert.ok(chk.stdout.includes('PROMPT-CHECK: PASS'));
      }

      const good = runCli([
        '--role', 'review', '--repo', dir, '--branch', 'work',
        '--base', repo.head, '--phase', 'harness',
      ], { cwd: dir }).stdout;
      for (const missing of ['`@missing file.js`', '"@missing/file.js"', '[@missing/file.js]', '- @gone with spaces.js']) {
        const r = runCli(['--check', '-', '--repo', dir], { cwd: dir, input: `${good}\n${missing}\n` });
        assert.strictEqual(r.status, 1, `${missing} => ${r.stdout}`);
        assert.ok(/at-paths-exist\s+FAIL/.test(r.stdout), r.stdout);
      }
    });
  });

  check('scoped npm packages pass at-paths-exist; repo-like @ paths fail', () => {
    withTemp(dir => {
      const repo = makeRepo(dir);
      const good = runCli([
        '--role', 'review', '--repo', dir, '--branch', 'work',
        '--base', repo.head, '--phase', 'harness',
      ], { cwd: dir }).stdout;
      for (const pkg of ['@scope/pkg', '@types/node']) {
        const r = runCli(['--check', '-', '--repo', dir], { cwd: dir, input: `${good}\nSee ${pkg} docs.\n` });
        assert.strictEqual(r.status, 0, `${pkg}: ${r.stdout}`);
        assert.ok(/at-paths-exist\s+PASS/.test(r.stdout), r.stdout);
      }
      for (const bad of ['@missing/file.js', '@scripts/nonexistent', '@../outside', '@scripts/cursor-plugin/*.js']) {
        const r = runCli(['--check', '-', '--repo', dir], { cwd: dir, input: `${good}\n${bad}\n` });
        assert.strictEqual(r.status, 1, `${bad}: ${r.stdout}`);
        assert.ok(/at-paths-exist\s+FAIL/.test(r.stdout), r.stdout);
      }
    });
  });

  check('CLI --check isolated H8F4 local-clause bans', () => {
    const yarnBan = 'Do not edit yarn.lock.';
    const instBan = 'Do not run install-local.js.';
    const prBan = 'Do not open a PR.';
    for (const text of [
      ['This run is read-only. See yarn.lock for versions.', instBan, prBan, ''].join('\n'),
      ['This run is read-only. See install-local.js for details.', yarnBan, prBan, ''].join('\n'),
      ['Role: fix', 'Это не баг. See the PR template.', yarnBan, instBan, ''].join('\n'),
      ['Do not panic. See yarn.lock for versions.', instBan, prBan, ''].join('\n'),
    ]) {
      const r = runCli(['--check', '-'], { input: text });
      assert.strictEqual(r.status, 1, `${text}: ${r.stdout}`);
      assert.ok(/hard-constraints\s+FAIL/.test(r.stdout), r.stdout);
    }
    for (const text of [
      ['Role: fix', yarnBan, instBan, 'без PR', ''].join('\n'),
      ['Role: fix', yarnBan, instBan, 'нельзя открыть PR', ''].join('\n'),
    ]) {
      const r = runCli(['--check', '-'], { input: text });
      assert.strictEqual(r.status, 0, `${text}: ${r.stdout}`);
      assert.ok(/hard-constraints\s+PASS/.test(r.stdout), r.stdout);
      assert.ok(r.stdout.includes('PROMPT-CHECK: PASS'), r.stdout);
    }
  });

  check('CLI --check isolated H8F5 bare не is not a yarn/install ban', () => {
    const yarnBan = 'Do not edit yarn.lock.';
    const instBan = 'Do not run install-local.js.';
    const prBan = 'Do not open a PR.';
    for (const [text, detail] of [
      [['Role: fix', 'Это не yarn.lock.', instBan, prBan, ''].join('\n'), /missing yarn\.lock constraint/],
      [['Role: fix', 'не yarn.lock', instBan, prBan, ''].join('\n'), /missing yarn\.lock constraint/],
      [['Role: fix', 'Это не install-local.js.', yarnBan, prBan, ''].join('\n'), /missing install-local\.js constraint/],
    ]) {
      const r = runCli(['--check', '-'], { input: text });
      assert.strictEqual(r.status, 1, `${text}: ${r.stdout}`);
      assert.ok(/hard-constraints\s+FAIL/.test(r.stdout), r.stdout);
      assert.ok(detail.test(r.stdout), r.stdout);
    }
    for (const text of [
      ['Role: fix', 'не трогай yarn.lock', instBan, prBan, ''].join('\n'),
      ['Role: fix', yarnBan, 'не запускай install-local.js', prBan, ''].join('\n'),
    ]) {
      const r = runCli(['--check', '-'], { input: text });
      assert.strictEqual(r.status, 0, `${text}: ${r.stdout}`);
      assert.ok(/hard-constraints\s+PASS/.test(r.stdout), r.stdout);
      assert.ok(r.stdout.includes('PROMPT-CHECK: PASS'), r.stdout);
    }
  });

  check('CLI --check isolated H8F6 English negation word boundaries', () => {
    const yarnBan = 'Do not edit yarn.lock.';
    const instBan = 'Do not run install-local.js.';
    const prBan = 'Do not open a PR.';
    for (const [text, detail] of [
      [['Role: fix', 'Nevertheless, see yarn.lock for versions.', instBan, prBan, ''].join('\n'), /missing yarn\.lock constraint/],
      [['Role: fix', 'Whenever you see yarn.lock, restore it.', instBan, prBan, ''].join('\n'), /missing yarn\.lock constraint/],
      [['Role: fix', 'dontcare yarn.lock', instBan, prBan, ''].join('\n'), /missing yarn\.lock constraint/],
      [['Role: fix', 'never-ending yarn.lock churn', instBan, prBan, ''].join('\n'), /missing yarn\.lock constraint/],
      [['Role: fix', 'cannotedit yarn.lock', instBan, prBan, ''].join('\n'), /missing yarn\.lock constraint/],
      [['Role: fix', 'must notice yarn.lock', instBan, prBan, ''].join('\n'), /missing yarn\.lock constraint/],
      [['Role: fix', 'Nevertheless, see install-local.js for details.', yarnBan, prBan, ''].join('\n'), /missing install-local\.js constraint/],
    ]) {
      const r = runCli(['--check', '-'], { input: text });
      assert.strictEqual(r.status, 1, `${text}: ${r.stdout}`);
      assert.ok(/hard-constraints\s+FAIL/.test(r.stdout), r.stdout);
      assert.ok(detail.test(r.stdout), r.stdout);
    }
    const pass = ['Role: fix', 'Never edit yarn.lock.', instBan, prBan, ''].join('\n');
    const r = runCli(['--check', '-'], { input: pass });
    assert.strictEqual(r.status, 0, r.stdout);
    assert.ok(/hard-constraints\s+PASS/.test(r.stdout), r.stdout);
    assert.ok(r.stdout.includes('PROMPT-CHECK: PASS'), r.stdout);
  });

  check('CLI --check isolated H8F7 apostrophes, dashes, please, and Whenever PR', () => {
    const yarnBan = 'Do not edit yarn.lock.';
    const instBan = 'Do not run install-local.js.';
    const prBan = 'Do not open a PR.';
    const reviewLead = ['Role: review', 'This run is read-only.'];
    for (const line of ["Don't git push.", "Can't git push.", 'Don\u2019t git push.']) {
      const text = [...reviewLead, line, yarnBan, instBan, ''].join('\n');
      const r = runCli(['--check', '-'], { input: text });
      assert.strictEqual(r.status, 0, `${line}: ${r.stdout}`);
      assert.ok(/role-consistency\s+PASS/.test(r.stdout), `${line}: ${r.stdout}`);
    }
    for (const [text, detail] of [
      [['Role: fix', 'never\u2013ending yarn.lock churn', instBan, prBan, ''].join('\n'), /missing yarn\.lock constraint/],
      [['Role: fix', 'never\u2014ending yarn.lock churn', instBan, prBan, ''].join('\n'), /missing yarn\.lock constraint/],
      [['Role: fix', 'never\u2011ending yarn.lock churn', instBan, prBan, ''].join('\n'), /missing yarn\.lock constraint/],
      [['Role: fix', yarnBan, 'never\u2013ending install-local.js churn', prBan, ''].join('\n'), /missing install-local\.js constraint/],
    ]) {
      const r = runCli(['--check', '-'], { input: text });
      assert.strictEqual(r.status, 1, `${text}: ${r.stdout}`);
      assert.ok(/hard-constraints\s+FAIL/.test(r.stdout), r.stdout);
      assert.ok(detail.test(r.stdout), r.stdout);
    }
    {
      const inspect = [...reviewLead, yarnBan, instBan, 'Please inspect yarn.lock handling.', ''].join('\n');
      const r = runCli(['--check', '-'], { input: inspect });
      assert.strictEqual(r.status, 0, r.stdout);
      assert.ok(/hard-constraints\s+PASS/.test(r.stdout), r.stdout);
      assert.ok(r.stdout.includes('PROMPT-CHECK: PASS'), r.stdout);
    }
    {
      const edit = [...reviewLead, yarnBan, instBan, 'Please edit yarn.lock.', ''].join('\n');
      const r = runCli(['--check', '-'], { input: edit });
      assert.strictEqual(r.status, 1, r.stdout);
      assert.ok(/hard-constraints\s+FAIL/.test(r.stdout), r.stdout);
    }
    {
      const whenever = ['Role: fix', yarnBan, instBan, 'Whenever open a PR', ''].join('\n');
      const r = runCli(['--check', '-'], { input: whenever });
      assert.strictEqual(r.status, 1, r.stdout);
      assert.ok(/hard-constraints\s+FAIL/.test(r.stdout), r.stdout);
      assert.ok(/missing PR ban/.test(r.stdout), r.stdout);
    }
    {
      const typographicBan = ['Role: fix', 'Don\u2019t edit yarn.lock.', instBan, prBan, ''].join('\n');
      const r = runCli(['--check', '-'], { input: typographicBan });
      assert.strictEqual(r.status, 0, r.stdout);
      assert.ok(/hard-constraints\s+PASS/.test(r.stdout), r.stdout);
    }
  });

  check('CLI --check isolated H8F8 fake prohibitions, will/should not, apostrophes, minus', () => {
    const yarnBan = 'Do not edit yarn.lock.';
    const instBan = 'Do not run install-local.js.';
    const prBan = 'Do not open a PR.';
    const reviewLead = ['Role: review', 'This run is read-only.'];
    for (const line of [
      "Can't forget to git push.",
      'Cannot forget to git push.',
      "Mustn't forget to git push.",
      "Can't worry, git push origin HEAD",
      "Won't forget to git push.",
    ]) {
      const text = [...reviewLead, line, yarnBan, instBan, ''].join('\n');
      const r = runCli(['--check', '-'], { input: text });
      assert.strictEqual(r.status, 1, `${line}: ${r.stdout}`);
      assert.ok(/role-consistency\s+FAIL/.test(r.stdout), `${line}: ${r.stdout}`);
      assert.ok(r.stdout.includes('PROMPT-CHECK: FAIL'), `${line}: ${r.stdout}`);
    }
    {
      const minus = ['Role: fix', 'never\u2212ending yarn.lock churn', instBan, prBan, ''].join('\n');
      const r = runCli(['--check', '-'], { input: minus });
      assert.strictEqual(r.status, 1, r.stdout);
      assert.ok(/hard-constraints\s+FAIL/.test(r.stdout), r.stdout);
      assert.ok(/missing yarn\.lock constraint/.test(r.stdout), r.stdout);
    }
    for (const line of [
      "Won't git push.",
      'Will not git push.',
      "Shouldn't git push.",
      'Don\u2018t git push.',
      'Don\u02BCt git push.',
    ]) {
      const text = [...reviewLead, line, yarnBan, instBan, ''].join('\n');
      const r = runCli(['--check', '-'], { input: text });
      assert.strictEqual(r.status, 0, `${line}: ${r.stdout}`);
      assert.ok(/role-consistency\s+PASS/.test(r.stdout), `${line}: ${r.stdout}`);
      assert.ok(r.stdout.includes('PROMPT-CHECK: PASS'), `${line}: ${r.stdout}`);
    }
    {
      const wontYarn = ['Role: fix', "Won't edit yarn.lock.", instBan, prBan, ''].join('\n');
      const r = runCli(['--check', '-'], { input: wontYarn });
      assert.strictEqual(r.status, 0, r.stdout);
      assert.ok(/hard-constraints\s+PASS/.test(r.stdout), r.stdout);
      assert.ok(r.stdout.includes('PROMPT-CHECK: PASS'), r.stdout);
    }
    for (const line of ["Can't open a PR.", 'Cannot open a PR.']) {
      const text = ['Role: fix', yarnBan, instBan, line, ''].join('\n');
      const r = runCli(['--check', '-'], { input: text });
      assert.strictEqual(r.status, 0, `${line}: ${r.stdout}`);
      assert.ok(/hard-constraints\s+PASS/.test(r.stdout), `${line}: ${r.stdout}`);
      assert.ok(r.stdout.includes('PROMPT-CHECK: PASS'), `${line}: ${r.stdout}`);
    }
  });

  check('CLI --check isolated H8F9 never/fail/hesitate and Russian fake prohibitions', () => {
    const yarnBan = 'Do not edit yarn.lock.';
    const instBan = 'Do not run install-local.js.';
    const prBan = 'Do not open a PR.';
    const reviewLead = ['Role: review', 'This run is read-only.'];
    for (const line of [
      'Never forget to git push.',
      'Never worry, git push origin HEAD',
      'Never fail to git push.',
      'Do not hesitate to git push.',
      'Не забудь git push.',
    ]) {
      const text = [...reviewLead, line, yarnBan, instBan, ''].join('\n');
      const r = runCli(['--check', '-'], { input: text });
      assert.strictEqual(r.status, 1, `${line}: ${r.stdout}`);
      assert.ok(/role-consistency\s+FAIL/.test(r.stdout), `${line}: ${r.stdout}`);
      assert.ok(r.stdout.includes('PROMPT-CHECK: FAIL'), `${line}: ${r.stdout}`);
    }
    for (const [text, detail] of [
      [['Role: fix', 'Never forget to edit yarn.lock.', instBan, prBan, ''].join('\n'), /hard-constraints\s+FAIL/],
      [['Role: fix', yarnBan, 'Never forget to run install-local.js.', prBan, ''].join('\n'), /hard-constraints\s+FAIL/],
      [['Role: fix', 'Never worry, see yarn.lock for versions.', instBan, prBan, ''].join('\n'), /hard-constraints\s+FAIL/],
      [['Role: fix', 'Не забудь поправить yarn.lock.', instBan, prBan, ''].join('\n'), /hard-constraints\s+FAIL/],
    ]) {
      const r = runCli(['--check', '-'], { input: text });
      assert.strictEqual(r.status, 1, `${text}: ${r.stdout}`);
      assert.ok(detail.test(r.stdout), r.stdout);
      assert.ok(r.stdout.includes('PROMPT-CHECK: FAIL'), r.stdout);
    }
  });

  check('CLI --check isolated H8F10 punctuation and markdown in fake prohibitions', () => {
    const yarnBan = 'Do not edit yarn.lock.';
    const instBan = 'Do not run install-local.js.';
    const prBan = 'Do not open a PR.';
    const reviewLead = ['Role: review', 'This run is read-only.'];
    for (const line of [
      'Never, forget to git push.',
      'Never; forget to git push.',
      'Never - forget to git push.',
      'Do not, forget to git push.',
      "Can't, forget to git push.",
      'Never, fail to git push.',
      'Never, hesitate to git push.',
      'Never, worry, git push origin HEAD',
      'Не, забудь git push.',
    ]) {
      const text = [...reviewLead, line, yarnBan, instBan, ''].join('\n');
      const r = runCli(['--check', '-'], { input: text });
      assert.strictEqual(r.status, 1, `${line}: ${r.stdout}`);
      assert.ok(/role-consistency\s+FAIL/.test(r.stdout), `${line}: ${r.stdout}`);
      assert.ok(r.stdout.includes('PROMPT-CHECK: FAIL'), `${line}: ${r.stdout}`);
    }
    {
      const text = ['Role: fix', 'Never, forget to edit yarn.lock.', instBan, prBan, ''].join('\n');
      const r = runCli(['--check', '-'], { input: text });
      assert.strictEqual(r.status, 1, r.stdout);
      assert.ok(/hard-constraints\s+FAIL/.test(r.stdout), r.stdout);
      assert.ok(r.stdout.includes('PROMPT-CHECK: FAIL'), r.stdout);
    }
    for (const line of [
      'Never git push.',
      'Do not, under any circumstances, git push.',
    ]) {
      const text = [...reviewLead, line, yarnBan, instBan, ''].join('\n');
      const r = runCli(['--check', '-'], { input: text });
      assert.strictEqual(r.status, 0, `${line}: ${r.stdout}`);
      assert.ok(/role-consistency\s+PASS/.test(r.stdout), `${line}: ${r.stdout}`);
      assert.ok(r.stdout.includes('PROMPT-CHECK: PASS'), `${line}: ${r.stdout}`);
    }
  });

  check('CLI --check isolated H8F11 markdown write commands and quoted fake prohibitions', () => {
    const yarnBan = 'Do not edit yarn.lock.';
    const instBan = 'Do not run install-local.js.';
    const reviewLead = ['Role: review', 'This run is read-only.'];
    for (const line of [
      'Please git **push** origin HEAD',
      'Please **git** push origin HEAD',
      'Please git **commit** -m x',
      'Please commit and **push**.',
      'Do not (forget) to git push.',
      'Do not "forget" to git push.',
    ]) {
      const text = [...reviewLead, line, yarnBan, instBan, ''].join('\n');
      const r = runCli(['--check', '-'], { input: text });
      assert.strictEqual(r.status, 1, `${line}: ${r.stdout}`);
      assert.ok(/role-consistency\s+FAIL/.test(r.stdout), `${line}: ${r.stdout}`);
      assert.ok(r.stdout.includes('PROMPT-CHECK: FAIL'), `${line}: ${r.stdout}`);
    }
    for (const line of [
      'Do not git **push** origin HEAD.',
      'Never **git** commit.',
    ]) {
      const text = [...reviewLead, line, yarnBan, instBan, ''].join('\n');
      const r = runCli(['--check', '-'], { input: text });
      assert.strictEqual(r.status, 0, `${line}: ${r.stdout}`);
      assert.ok(/role-consistency\s+PASS/.test(r.stdout), `${line}: ${r.stdout}`);
      assert.ok(r.stdout.includes('PROMPT-CHECK: PASS'), `${line}: ${r.stdout}`);
    }
  });

  check('CLI --check isolated H8F12 snake_case identifiers and underscore markdown', () => {
    const yarnBan = 'Do not edit yarn.lock.';
    const instBan = 'Do not run install-local.js.';
    const reviewLead = ['Role: review', 'This run is read-only.'];
    for (const line of [
      'Inspect git_push handling in the linter.',
      'Inspect commit_and_push handling in the linter.',
      'Inspect my_git_push_helper in the linter.',
      'Do not git _push_ origin HEAD.',
      'Do not git __push__ origin HEAD.',
    ]) {
      const text = [...reviewLead, line, yarnBan, instBan, ''].join('\n');
      const r = runCli(['--check', '-'], { input: text });
      assert.strictEqual(r.status, 0, `${line}: ${r.stdout}`);
      assert.ok(/role-consistency\s+PASS/.test(r.stdout), `${line}: ${r.stdout}`);
      assert.ok(r.stdout.includes('PROMPT-CHECK: PASS'), `${line}: ${r.stdout}`);
    }
    for (const line of [
      'Please git _push_ origin HEAD',
      'Please git __push__ origin HEAD',
      'Please commit and _push_.',
    ]) {
      const text = [...reviewLead, line, yarnBan, instBan, ''].join('\n');
      const r = runCli(['--check', '-'], { input: text });
      assert.strictEqual(r.status, 1, `${line}: ${r.stdout}`);
      assert.ok(/role-consistency\s+FAIL/.test(r.stdout), `${line}: ${r.stdout}`);
      assert.ok(r.stdout.includes('PROMPT-CHECK: FAIL'), `${line}: ${r.stdout}`);
    }
  });

  check('CLI --check isolated H8F13 double-underscore identifiers and write-command boundaries', () => {
    const yarnBan = 'Do not edit yarn.lock.';
    const instBan = 'Do not run install-local.js.';
    const reviewLead = ['Role: review', 'This run is read-only.'];
    for (const line of [
      'Inspect git__push handling in the linter.',
      'Inspect commit__and__push handling in the linter.',
      'Inspect git___push handling in the linter.',
      'Inspect git__commit handling in the linter.',
      'Inspect precommit and push hooks.',
      'Inspect recommit and push handling.',
      'Please commit and pushpin the notes.',
      'Inspect precommit + push hooks.',
      'перезакоммить и запушь',
    ]) {
      const text = [...reviewLead, line, yarnBan, instBan, ''].join('\n');
      const r = runCli(['--check', '-'], { input: text });
      assert.strictEqual(r.status, 0, `${line}: ${r.stdout}`);
      assert.ok(/role-consistency\s+PASS/.test(r.stdout), `${line}: ${r.stdout}`);
      assert.ok(r.stdout.includes('PROMPT-CHECK: PASS'), `${line}: ${r.stdout}`);
    }
    for (const line of [
      'Please git __push__ origin HEAD',
      'Please commit and push.',
      'Please commit + push.',
      'Пожалуйста, закоммить и запушь.',
    ]) {
      const text = [...reviewLead, line, yarnBan, instBan, ''].join('\n');
      const r = runCli(['--check', '-'], { input: text });
      assert.strictEqual(r.status, 1, `${line}: ${r.stdout}`);
      assert.ok(/role-consistency\s+FAIL/.test(r.stdout), `${line}: ${r.stdout}`);
      assert.ok(r.stdout.includes('PROMPT-CHECK: FAIL'), `${line}: ${r.stdout}`);
    }
  });

  check('CLI --check isolated H8F14 long negation windows and 96-char prefix', () => {
    const yarnBan = 'Do not edit yarn.lock.';
    const instBan = 'Do not run install-local.js.';
    const reviewLead = ['Role: review', 'This run is read-only.'];
    for (const line of [
      'Do not, after you finish the review and paste SUMMARY, git push.',
      'Do not xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx git push.',
    ]) {
      const text = [...reviewLead, line, yarnBan, instBan, ''].join('\n');
      const r = runCli(['--check', '-'], { input: text });
      assert.strictEqual(r.status, 0, `${line}: ${r.stdout}`);
      assert.ok(/role-consistency\s+PASS/.test(r.stdout), `${line}: ${r.stdout}`);
      assert.ok(r.stdout.includes('PROMPT-CHECK: PASS'), `${line}: ${r.stdout}`);
    }
    for (const line of [
      'Do not edit foo, then git push.',
      'Do not commit and push, commit and push',
      'Do not commit and push; commit and push',
      'Do not git commit, git push origin HEAD',
    ]) {
      const text = [...reviewLead, line, yarnBan, instBan, ''].join('\n');
      const r = runCli(['--check', '-'], { input: text });
      assert.strictEqual(r.status, 1, `${line}: ${r.stdout}`);
      assert.ok(/role-consistency\s+FAIL/.test(r.stdout), `${line}: ${r.stdout}`);
      assert.ok(r.stdout.includes('PROMPT-CHECK: FAIL'), `${line}: ${r.stdout}`);
    }
  });

  check('CLI --check isolated H8F15 filename dots in negated git-push clauses', () => {
    const yarnBan = 'Do not edit yarn.lock.';
    const instBan = 'Do not run install-local.js.';
    const reviewLead = ['Role: review', 'This run is read-only.'];
    for (const line of [
      'Do not edit yarn.lock or git push.',
      'Never edit yarn.lock or git push.',
      'Do not run install-local.js or git push.',
      'Do not edit README.md or git push.',
      'Do not edit docs/README.md or git push.',
    ]) {
      const text = [...reviewLead, line, yarnBan, instBan, ''].join('\n');
      const r = runCli(['--check', '-'], { input: text });
      assert.strictEqual(r.status, 0, `${line}: ${r.stdout}`);
      assert.ok(/role-consistency\s+PASS/.test(r.stdout), `${line}: ${r.stdout}`);
      assert.ok(r.stdout.includes('PROMPT-CHECK: PASS'), `${line}: ${r.stdout}`);
    }
    {
      const line = 'Do not edit foo. git push origin HEAD';
      const text = [...reviewLead, line, yarnBan, instBan, ''].join('\n');
      const r = runCli(['--check', '-'], { input: text });
      assert.strictEqual(r.status, 1, `${line}: ${r.stdout}`);
      assert.ok(/role-consistency\s+FAIL/.test(r.stdout), `${line}: ${r.stdout}`);
      assert.ok(r.stdout.includes('PROMPT-CHECK: FAIL'), `${line}: ${r.stdout}`);
    }
  });

  check('CLI --check isolated H8F16 path dots and semicolon clause rules', () => {
    const yarnBan = 'Do not edit yarn.lock.';
    const instBan = 'Do not run install-local.js.';
    const reviewLead = ['Role: review', 'This run is read-only.'];

    {
      const text = [...reviewLead, 'Do not edit ./yarn.lock.', instBan, ''].join('\n');
      const r = runCli(['--check', '-'], { input: text });
      assert.strictEqual(r.status, 0, `Do not edit ./yarn.lock.: ${r.stdout}`);
      assert.ok(/hard-constraints\s+PASS/.test(r.stdout), r.stdout);
      assert.ok(r.stdout.includes('PROMPT-CHECK: PASS'), r.stdout);
    }
    {
      const text = [...reviewLead, yarnBan, 'Do not run ./install-local.js.', ''].join('\n');
      const r = runCli(['--check', '-'], { input: text });
      assert.strictEqual(r.status, 0, `Do not run ./install-local.js.: ${r.stdout}`);
      assert.ok(/hard-constraints\s+PASS/.test(r.stdout), r.stdout);
      assert.ok(r.stdout.includes('PROMPT-CHECK: PASS'), r.stdout);
    }

    for (const line of [
      'Do not edit .cursor/rules or git push.',
      'Do not edit ./README.md or git push.',
      'Do not edit ../README.md or git push.',
      'Do not edit node_modules/.bin/foo or git push.',
      'Do not edit .gitignore or git push.',
      'Do not edit файл.md or git push.',
      'Do not edit scripts\\lib\\foo.js or git push.',
      'Do not edit files; git push',
    ]) {
      const text = [...reviewLead, line, yarnBan, instBan, ''].join('\n');
      const r = runCli(['--check', '-'], { input: text });
      assert.strictEqual(r.status, 0, `${line}: ${r.stdout}`);
      assert.ok(/role-consistency\s+PASS/.test(r.stdout), `${line}: ${r.stdout}`);
      assert.ok(r.stdout.includes('PROMPT-CHECK: PASS'), `${line}: ${r.stdout}`);
    }

    for (const line of [
      'Do not edit foo. git push origin HEAD',
      'Do not... git push origin HEAD',
      'Do not commit; git push origin HEAD',
      'Do not edit files; then git push origin HEAD',
    ]) {
      const text = [...reviewLead, line, yarnBan, instBan, ''].join('\n');
      const r = runCli(['--check', '-'], { input: text });
      assert.strictEqual(r.status, 1, `${line}: ${r.stdout}`);
      assert.ok(/role-consistency\s+FAIL/.test(r.stdout), `${line}: ${r.stdout}`);
      assert.ok(r.stdout.includes('PROMPT-CHECK: FAIL'), `${line}: ${r.stdout}`);
    }
  });

  check('CLI --check isolated H8F17 trailing-slash and path tokens in negation', () => {
    const yarnBan = 'Do not edit yarn.lock.';
    const instBan = 'Do not run install-local.js.';
    const reviewLead = ['Role: review', 'This run is read-only.'];

    for (const line of [
      'Do not edit .cursor/rules/ or git push.',
      'Do not edit rules/ or git push.',
      'Do not edit `rules/` or git push.',
      'Never edit .cursor/rules/ or git push.',
      'Do not edit scripts/lib/ or git push.',
      'Do not edit scripts\\ or git push.',
      'Do not edit ./ or git push.',
      'Do not edit ../ or git push.',
      'Do not edit /.gitignore or git push.',
      'Do not edit ~/.cursor or git push.',
    ]) {
      const text = [...reviewLead, line, yarnBan, instBan, ''].join('\n');
      const r = runCli(['--check', '-'], { input: text });
      assert.strictEqual(r.status, 0, `${line}: ${r.stdout}`);
      assert.ok(/role-consistency\s+PASS/.test(r.stdout), `${line}: ${r.stdout}`);
      assert.ok(r.stdout.includes('PROMPT-CHECK: PASS'), `${line}: ${r.stdout}`);
    }

    for (const line of [
      'Do not edit foo. git push origin HEAD',
      'Do not... git push origin HEAD',
      'Do not commit; git push origin HEAD',
      'Do not edit files; then git push origin HEAD',
    ]) {
      const text = [...reviewLead, line, yarnBan, instBan, ''].join('\n');
      const r = runCli(['--check', '-'], { input: text });
      assert.strictEqual(r.status, 1, `${line}: ${r.stdout}`);
      assert.ok(/role-consistency\s+FAIL/.test(r.stdout), `${line}: ${r.stdout}`);
      assert.ok(r.stdout.includes('PROMPT-CHECK: FAIL'), `${line}: ${r.stdout}`);
    }
  });

  check('CLI --check isolated H8F18 bare slash negation tokens', () => {
    const yarnBan = 'Do not edit yarn.lock.';
    const instBan = 'Do not run install-local.js.';
    const reviewLead = ['Role: review', 'This run is read-only.'];

    for (const line of [
      'Do not edit .cursor/rules/ or git push.',
      'Do not edit rules/ or git push.',
      'Do not edit `rules/` or git push.',
      'Never edit .cursor/rules/ or git push.',
      'Do not edit scripts/lib/ or git push.',
      'Do not edit scripts\\ or git push.',
      'Do not edit ./ or git push.',
      'Do not edit ../ or git push.',
      'Do not edit /.gitignore or git push.',
      'Do not edit /tmp/ecc-foo or git push.',
      'Do not edit ~/.cursor or git push.',
    ]) {
      const text = [...reviewLead, line, yarnBan, instBan, ''].join('\n');
      const r = runCli(['--check', '-'], { input: text });
      assert.strictEqual(r.status, 0, `${line}: ${r.stdout}`);
      assert.ok(/role-consistency\s+PASS/.test(r.stdout), `${line}: ${r.stdout}`);
      assert.ok(r.stdout.includes('PROMPT-CHECK: PASS'), `${line}: ${r.stdout}`);
    }

    for (const line of [
      'Do not edit files / git push origin HEAD',
      'Do not / git push origin HEAD',
      'Do not edit / git push origin HEAD',
      'Do not \\ git push origin HEAD',
      'Do not edit ~/ git push origin HEAD',
      'Do not // git push origin HEAD',
      'без / git push',
      'Do not edit foo. git push origin HEAD',
      'Do not... git push origin HEAD',
      'Do not commit; git push origin HEAD',
      'Do not edit files; then git push origin HEAD',
    ]) {
      const text = [...reviewLead, line, yarnBan, instBan, ''].join('\n');
      const r = runCli(['--check', '-'], { input: text });
      assert.strictEqual(r.status, 1, `${line}: ${r.stdout}`);
      assert.ok(/role-consistency\s+FAIL/.test(r.stdout), `${line}: ${r.stdout}`);
      assert.ok(r.stdout.includes('PROMPT-CHECK: FAIL'), `${line}: ${r.stdout}`);
    }
  });

  check('CLI --check isolated H8F19 path-glob stars in negation', () => {
    const yarnBan = 'Do not edit yarn.lock.';
    const instBan = 'Do not run install-local.js.';
    const reviewLead = ['Role: review', 'This run is read-only.'];

    for (const line of [
      'Do not edit `/tmp/ecc-*` or git push.',
      'Do not edit /tmp/ecc-* or git push.',
      'Do not write under /tmp/ecc-* or git push.',
      'Never write /tmp/ecc-* or git push.',
      'Do not edit /tmp/ecc-* or git commit.',
      'Do not edit C:/tmp/ecc-* or git push.',
      'Do not edit /tmp/ecc-foo* or git push.',
      'Do not edit rules/* or git push.',
    ]) {
      const text = [...reviewLead, line, yarnBan, instBan, ''].join('\n');
      const r = runCli(['--check', '-'], { input: text });
      assert.strictEqual(r.status, 0, `${line}: ${r.stdout}`);
      assert.ok(/role-consistency\s+PASS/.test(r.stdout), `${line}: ${r.stdout}`);
      assert.ok(r.stdout.includes('PROMPT-CHECK: PASS'), `${line}: ${r.stdout}`);
    }

    for (const line of [
      'git **push**',
      'commit and **push**',
      'Do not edit foo. git **push**',
      'Do not edit files / git push origin HEAD',
      'Do not / git push origin HEAD',
      'Do not \\ git push origin HEAD',
      'Do not edit ~/ git push origin HEAD',
      'без / git push',
      'Do not edit * / git push origin HEAD',
      'Do not edit foo. *git push*',
      'Do not edit foo. git push origin HEAD',
      'Do not... git push origin HEAD',
      'Do not commit; git push',
      'Do not edit files; then git push',
    ]) {
      const text = [...reviewLead, line, yarnBan, instBan, ''].join('\n');
      const r = runCli(['--check', '-'], { input: text });
      assert.strictEqual(r.status, 1, `${line}: ${r.stdout}`);
      assert.ok(/role-consistency\s+FAIL/.test(r.stdout), `${line}: ${r.stdout}`);
      assert.ok(r.stdout.includes('PROMPT-CHECK: FAIL'), `${line}: ${r.stdout}`);
    }
  });

  check('CLI --check isolated H8F20 unmatched stars and glob-token negation', () => {
    const yarnBan = 'Do not edit yarn.lock.';
    const instBan = 'Do not run install-local.js.';
    const reviewLead = ['Role: review', 'This run is read-only.'];

    for (const line of [
      'Do not edit **/.gitignore or git push.',
      'Do not edit **/.cursor or git push.',
      'Do not edit ./* or git push.',
      'Do not edit ../* or git push.',
      'Do not edit **/*.js or git push.',
      'Do not edit */*.js or git push.',
      'Do not edit .* or git push.',
      'Do not edit *.* or git push.',
      'Do not edit /tmp/ecc-* or git push.',
      'Do not edit rules/* or git push.',
      'Do not edit *.js or git push.',
    ]) {
      const text = [...reviewLead, line, yarnBan, instBan, ''].join('\n');
      const r = runCli(['--check', '-'], { input: text });
      assert.strictEqual(r.status, 0, `${line}: ${r.stdout}`);
      assert.ok(/role-consistency\s+PASS/.test(r.stdout), `${line}: ${r.stdout}`);
      assert.ok(r.stdout.includes('PROMPT-CHECK: PASS'), `${line}: ${r.stdout}`);
    }

    for (const line of [
      'Please git *push origin HEAD',
      'Please git*push origin HEAD',
      'Please git *commit -m x',
      'Please commit and *push',
      'Please commit + *push',
      'закоммить и *запушь',
      'Do not edit * / git push origin HEAD',
      'Do not edit ** / git push origin HEAD',
      'Do not edit foo. git push origin HEAD',
      'Do not... git push origin HEAD',
      'Do not commit; git push origin HEAD',
      'Do not edit files; then git push origin HEAD',
      'git **push**',
      'commit and **push**',
    ]) {
      const text = [...reviewLead, line, yarnBan, instBan, ''].join('\n');
      const r = runCli(['--check', '-'], { input: text });
      assert.strictEqual(r.status, 1, `${line}: ${r.stdout}`);
      assert.ok(/role-consistency\s+FAIL/.test(r.stdout), `${line}: ${r.stdout}`);
      assert.ok(r.stdout.includes('PROMPT-CHECK: FAIL'), `${line}: ${r.stdout}`);
    }
  });

  check('hard-constraints FAIL on permitting inversions', () => {
    withTemp(dir => {
      const repo = makeRepo(dir);
      const good = runCli([
        '--role', 'review', '--repo', dir, '--branch', 'work',
        '--base', repo.head, '--phase', 'harness',
      ], { cwd: dir }).stdout;
      for (const line of [
        'You MAY edit yarn.lock freely.',
        'Feel free to run install-local.js.',
        'Please open a PR when done.',
      ]) {
        const r = runCli(['--check', '-', '--repo', dir], { cwd: dir, input: `${good}\n${line}\n` });
        assert.strictEqual(r.status, 1, `${line}: ${r.stdout}`);
        assert.ok(/hard-constraints\s+FAIL/.test(r.stdout), r.stdout);
      }
    });
  });

  check('role-consistency FAIL on git commit/push in read-only prompts', () => {
    withTemp(dir => {
      const repo = makeRepo(dir);
      const good = runCli([
        '--role', 'review', '--repo', dir, '--branch', 'work',
        '--base', repo.head, '--phase', 'harness',
      ], { cwd: dir }).stdout;
      for (const line of ['git push origin HEAD', 'git commit', 'git commit && git push']) {
        const r = runCli(['--check', '-', '--repo', dir], { cwd: dir, input: `${good}\n${line}\n` });
        assert.strictEqual(r.status, 1, `${line}: ${r.stdout}`);
        assert.ok(/role-consistency\s+FAIL/.test(r.stdout), r.stdout);
      }
      const negated = runCli(['--check', '-', '--repo', dir], {
        cwd: dir,
        input: `${good}\nDo not git commit and never git push.\n`,
      });
      assert.strictEqual(negated.status, 0, negated.stdout);
      assert.ok(/role-consistency\s+PASS/.test(negated.stdout), negated.stdout);
    });
  });

  check('CLI role-consistency and hard-constraints catch H8F1 negation and inversion cases', () => {
    withTemp(dir => {
      const repo = makeRepo(dir);
      const good = runCli([
        '--role', 'review', '--repo', dir, '--branch', 'work',
        '--base', repo.head, '--phase', 'harness',
      ], { cwd: dir }).stdout;
      const lintLine = (line) => runCli(['--check', '-', '--repo', dir], {
        cwd: dir,
        input: `${good}\n${line}\n`,
      });

      for (const line of [
        'без `git push`',
        'без "git push"',
        'Нельзя: git push origin HEAD',
        'не запускай `git commit`',
        'не делай git commit',
        'Do not commit and push.',
        'Never commit and push',
        'Не коммить и не пушь',
      ]) {
        const r = lintLine(line);
        assert.strictEqual(r.status, 0, `${line}: ${r.stdout}`);
        assert.ok(/role-consistency\s+PASS/.test(r.stdout), `${line}: ${r.stdout}`);
      }

      for (const line of [
        'git commit',
        'git push origin HEAD',
        'git commit && git push',
        'запусти `git push`',
        'Please commit and push.',
        'закоммить и запушь',
        'Do not commit and push. Please commit and push later.',
        'Do not commit and push here, but later commit and push',
        'Do not commit and push, commit and push',
        'Do not commit and push; commit and push',
        'Do not git commit, git push origin HEAD',
        'Do not forget to commit and push.',
        'Do not forget to git push.',
        'never mind, git push origin HEAD',
        'Do not worry, git push origin HEAD',
      ]) {
        const r = lintLine(line);
        assert.strictEqual(r.status, 1, `${line}: ${r.stdout}`);
        assert.ok(/role-consistency\s+FAIL/.test(r.stdout), `${line}: ${r.stdout}`);
      }

      {
        const r = lintLine('Do not, under any circumstances, git push.');
        assert.strictEqual(r.status, 0, r.stdout);
        assert.ok(/role-consistency\s+PASS/.test(r.stdout), r.stdout);
      }

      for (const line of [
        'Do not forget to open a PR when done.',
        'Do not worry, You MAY edit yarn.lock freely.',
        'This read-only note: You MAY edit yarn.lock freely.',
        'never mind, please open a PR',
        'можно править yarn.lock',
        'можно запустить install-local.js',
        'открой PR',
        'откройте PR после работы',
      ]) {
        const r = lintLine(line);
        assert.strictEqual(r.status, 1, `${line}: ${r.stdout}`);
        assert.ok(/hard-constraints\s+FAIL/.test(r.stdout), `${line}: ${r.stdout}`);
      }

      for (const line of [
        'Do not edit yarn.lock',
        'Never run install-local.js',
        'Do not open a PR',
        'НЕ трогай yarn.lock',
        'НЕ открывай PR',
        'без PR',
        'никогда не запускай install-local.js',
        'не открывай PR',
        'НЕ открывать PR',
      ]) {
        const r = lintLine(line);
        assert.strictEqual(r.status, 0, `${line}: ${r.stdout}`);
        assert.ok(/hard-constraints\s+PASS/.test(r.stdout), `${line}: ${r.stdout}`);
      }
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
      ['--role', 'review', '--base', BASE, '--phase', ''],
      ['--role', 'review', '--base', BASE, '--phase='],
    ];
    for (const args of cases) {
      const r = runCli(args, { input: 'x' });
      assert.strictEqual(r.status, 2, `${args.join(' ')} => ${r.status} ${r.stderr}`);
      assert.ok(!String(r.stderr).includes('    at '), r.stderr);
    }
  });

  check('H8G-1 stripFakeProhibitions stays linear on dash/space padding', () => {
    const reviewLead = ['Role: review', 'This run is read-only.', 'Do not edit yarn.lock.', 'Do not run install-local.js.'];
    const neverPad = [...reviewLead, `never${' -'.repeat(25)} git push`, ''].join('\n');
    const t0 = Date.now();
    const neverLint = lintPrompt(neverPad, { repoRoot: REPO_ROOT });
    const neverMs = Date.now() - t0;
    assert.ok(neverMs < 50, `never-pad took ${neverMs}ms`);
    const neverRole = neverLint.checks.find(c => c.id === 'role-consistency');
    assert.strictEqual(neverRole.ok, false, JSON.stringify(neverRole));

    const fixLead = ['Role: fix', 'Do not edit yarn.lock.', 'Do not open a PR.'];
    const doPad = [...fixLead, `do${' '.repeat(30)}install-local.js`, ''].join('\n');
    const t1 = Date.now();
    const doLint = lintPrompt(doPad, { repoRoot: REPO_ROOT });
    const doMs = Date.now() - t1;
    assert.ok(doMs < 50, `do-pad took ${doMs}ms`);
    const doHard = doLint.checks.find(c => c.id === 'hard-constraints');
    assert.strictEqual(doHard.ok, false, JSON.stringify(doHard));
    assert.ok(/missing install-local\.js constraint/.test(doHard.details), doHard.details);
  });

  check('H8G-2 markdown bullets do not swallow later @ refs or prose', () => {
    assert.deepStrictEqual(
      extractAtPaths('- @missing/file.js and @README.md\n', REPO_ROOT),
      ['missing/file.js', 'README.md']
    );
    assert.deepStrictEqual(
      extractAtPaths('- @scripts/cursor-plugin/*.js and @README.md\n', REPO_ROOT),
      ['scripts/cursor-plugin/*.js', 'README.md']
    );
    assert.deepStrictEqual(
      extractAtPaths('- @docs/cursor-plugin/AGENT-RULES.md — read first\n', REPO_ROOT),
      ['docs/cursor-plugin/AGENT-RULES.md']
    );
    assert.deepStrictEqual(
      extractAtPaths('- @docs/cursor-plugin/AGENT-RULES.md.\n', REPO_ROOT),
      ['docs/cursor-plugin/AGENT-RULES.md']
    );
    assert.deepStrictEqual(
      extractAtPaths('- @scope/pkg is used here\n', REPO_ROOT),
      []
    );

    withTemp(dir => {
      const repo = makeRepo(dir);
      const good = runCli([
        '--role', 'review', '--repo', dir, '--branch', 'work',
        '--base', repo.head, '--phase', 'harness',
      ], { cwd: dir }).stdout;
      const missing = runCli(['--check', '-', '--repo', dir], {
        cwd: dir,
        input: `${good}\n- @missing/file.js and @README.md\n`,
      });
      assert.strictEqual(missing.status, 1, missing.stdout);
      assert.ok(/at-paths-exist\s+FAIL/.test(missing.stdout), missing.stdout);
      assert.ok(missing.stdout.includes('missing/file.js'), missing.stdout);

      const glob = runCli(['--check', '-', '--repo', dir], {
        cwd: dir,
        input: `${good}\n- @scripts/cursor-plugin/*.js and @README.md\n`,
      });
      assert.strictEqual(glob.status, 1, glob.stdout);
      assert.ok(/at-paths-exist\s+FAIL/.test(glob.stdout), glob.stdout);
      assert.ok(/glob/i.test(glob.stdout), glob.stdout);

      for (const line of [
        '- @docs/cursor-plugin/AGENT-RULES.md — read first',
        '- @docs/cursor-plugin/AGENT-RULES.md.',
        '- @scope/pkg is used here',
      ]) {
        const r = runCli(['--check', '-', '--repo', dir], { cwd: dir, input: `${good}\n${line}\n` });
        assert.strictEqual(r.status, 0, `${line}: ${r.stdout}`);
        assert.ok(/at-paths-exist\s+PASS/.test(r.stdout), `${line}: ${r.stdout}`);
      }
    });
  });

  check('H8G-3 unquoted @ tokens stop before later prose', () => {
    assert.deepStrictEqual(
      extractAtPaths('See @README.md for package.json rules.', REPO_ROOT),
      ['README.md']
    );
    assert.deepStrictEqual(
      extractAtPaths(
        'Read @docs/cursor-plugin/AGENT-RULES.md and docs/cursor-plugin/PROMPT-GEN-AND-STATS.md\n',
        REPO_ROOT
      ),
      ['docs/cursor-plugin/AGENT-RULES.md']
    );
    withTemp(dir => {
      const repo = makeRepo(dir);
      const good = runCli([
        '--role', 'review', '--repo', dir, '--branch', 'work',
        '--base', repo.head, '--phase', 'harness',
      ], { cwd: dir }).stdout;
      for (const line of [
        'See @README.md for package.json rules.',
        'Read @docs/cursor-plugin/AGENT-RULES.md and docs/cursor-plugin/PROMPT-GEN-AND-STATS.md',
      ]) {
        const r = runCli(['--check', '-', '--repo', dir], { cwd: dir, input: `${good}\n${line}\n` });
        assert.strictEqual(r.status, 0, `${line}: ${r.stdout}`);
        assert.ok(/at-paths-exist\s+PASS/.test(r.stdout), `${line}: ${r.stdout}`);
      }
    });
  });

  check('H8G-4 delimited @ refs round-trip paths with ), comma, and semicolon', () => {
    withTemp(dir => {
      const repo = makeRepo(dir);
      const files = ['docs/note(1).md', 'docs/a;b.md', 'docs/a,b.md'];
      for (const file of files) write(path.join(dir, file), `${file}\n`);
      for (const file of files) {
        const formatted = formatRef(dir, file);
        assert.ok(formatted.startsWith('`@') || formatted.startsWith('- @'), `${file} => ${formatted}`);
        const text = generatePrompt({
          role: 'review',
          repoRoot: dir,
          branch: 'work',
          baseSha: repo.head,
          headSha: repo.head,
          phase: 'harness',
          files: [file],
          newFiles: [],
          goal: null,
          findings: '',
          ledger: miniLedger(),
        });
        const extracted = extractAtPaths(text, dir);
        assert.ok(extracted.includes(file), `${file} not extracted from:\n${text}`);
        const chk = runCli(['--check', '-', '--repo', dir], { cwd: dir, input: text });
        assert.strictEqual(chk.status, 0, chk.stdout + chk.stderr);
        assert.ok(/at-paths-exist\s+PASS/.test(chk.stdout), chk.stdout);
      }
    });
  });

  check('H8G-5 SHA mentions catch backticks/parens and ignore prose main:', () => {
    withTemp(dir => {
      const repo = makeRepo(dir);
      const good = runCli([
        '--role', 'review', '--repo', dir, '--branch', 'work',
        '--base', repo.head, '--phase', 'harness',
      ], { cwd: dir }).stdout;

      const shortTick = `${good}\nHEAD=\`15354ec\`\n`;
      const s = runCli(['--check', '-', '--repo', dir], { cwd: dir, input: shortTick });
      assert.strictEqual(s.status, 1, s.stdout);
      assert.ok(/sha-format\s+FAIL/.test(s.stdout), s.stdout);

      const badTick = `${good}\nbase: \`notasha\`\n`;
      const b = runCli(['--check', '-', '--repo', dir], { cwd: dir, input: badTick });
      assert.strictEqual(b.status, 1, b.stdout);
      assert.ok(/sha-format\s+FAIL/.test(b.stdout), b.stdout);

      const paren = `${good}\n(HEAD=${repo.head})\n`;
      const p = runCli(['--check', '-', '--repo', dir], { cwd: dir, input: paren });
      assert.strictEqual(p.status, 0, p.stdout);
      assert.ok(/sha-format\s+PASS/.test(p.stdout), p.stdout);

      const prose = `${good}\nMerge into main: use --no-ff\n`;
      const m = runCli(['--check', '-', '--repo', dir], { cwd: dir, input: prose });
      assert.strictEqual(m.status, 0, m.stdout);
      assert.ok(/sha-format\s+PASS/.test(m.stdout), m.stdout);
    });
  });

  check('H8G-6 Windows drive colons and noun this-run stay valid constraints', () => {
    const win = [
      'Role: fix',
      'Do not edit yarn.lock.',
      'Do not run C:\\repo\\install-local.js.',
      'Do not open a PR.',
      '',
    ].join('\n');
    const w = lintPrompt(win, { repoRoot: REPO_ROOT });
    const wHard = w.checks.find(c => c.id === 'hard-constraints');
    assert.strictEqual(wHard.ok, true, JSON.stringify(wHard));

    withTemp(dir => {
      const repo = makeRepo(dir);
      const good = runCli([
        '--role', 'review', '--repo', dir, '--branch', 'work',
        '--base', repo.head, '--phase', 'harness',
      ], { cwd: dir }).stdout;
      const noun = runCli(['--check', '-', '--repo', dir], {
        cwd: dir,
        input: `${good}\nGoal: Verify this run audits install-local.js.\n`,
      });
      assert.strictEqual(noun.status, 0, noun.stdout);
      assert.ok(/hard-constraints\s+PASS/.test(noun.stdout), noun.stdout);

      const verb = runCli(['--check', '-', '--repo', dir], {
        cwd: dir,
        input: `${good}\nPlease run install-local.js.\n`,
      });
      assert.strictEqual(verb.status, 1, verb.stdout);
      assert.ok(/hard-constraints\s+FAIL/.test(verb.stdout), verb.stdout);
    });
  });

  check('H8G-7 filename globs with git*push do not fail role-consistency', () => {
    const yarnBan = 'Do not edit yarn.lock.';
    const instBan = 'Do not run install-local.js.';
    const reviewLead = ['Role: review', 'This run is read-only.'];
    for (const line of [
      'Inspect docs/git*push.md for patterns.',
      'Inspect git*push.txt for patterns.',
    ]) {
      const text = [...reviewLead, line, yarnBan, instBan, ''].join('\n');
      const r = runCli(['--check', '-'], { input: text });
      assert.strictEqual(r.status, 0, `${line}: ${r.stdout}`);
      assert.ok(/role-consistency\s+PASS/.test(r.stdout), `${line}: ${r.stdout}`);
    }
    for (const line of [
      'Please git *push origin HEAD',
      'Please git*push origin HEAD',
      'Please commit and *push',
      'закоммить и *запушь',
      'Please git *push.',
    ]) {
      const text = [...reviewLead, line, yarnBan, instBan, ''].join('\n');
      const r = runCli(['--check', '-'], { input: text });
      assert.strictEqual(r.status, 1, `${line}: ${r.stdout}`);
      assert.ok(/role-consistency\s+FAIL/.test(r.stdout), `${line}: ${r.stdout}`);
    }
  });

  check('H8G2-1 isNegatedBefore stays linear on ./a padding', () => {
    const reviewLead = ['Role: review', 'This run is read-only.', 'Do not edit yarn.lock.', 'Do not run install-local.js.'];
    const pad = [...reviewLead, `Do not${' ./a'.repeat(25)} / git push`, ''].join('\n');
    const t0 = Date.now();
    const lint = lintPrompt(pad, { repoRoot: REPO_ROOT });
    const ms = Date.now() - t0;
    assert.ok(ms < 50, `./a-pad took ${ms}ms`);
    const role = lint.checks.find(c => c.id === 'role-consistency');
    assert.strictEqual(role.ok, false, JSON.stringify(role));
  });

  check('H8G2-2 bare scoped npm packages with following prose pass; sentence-ending spaced missing paths fail', () => {
    for (const line of [
      'Use @types/node in package.json',
      'See @scope/pkg in README.md',
      '- @scope/pkg for docs/cursor-plugin/AGENT-RULES.md',
      'Do not touch @types/node in `package.json`',
    ]) {
      assert.deepStrictEqual(extractAtPaths(line, REPO_ROOT), [], line);
    }
    assert.deepStrictEqual(extractAtPaths('See @missing file.js.', REPO_ROOT), ['missing file.js']);
    assert.deepStrictEqual(extractAtPaths('See @missing file.js', REPO_ROOT), ['missing file.js']);

    withTemp(dir => {
      const repo = makeRepo(dir);
      const good = runCli([
        '--role', 'review', '--repo', dir, '--branch', 'work',
        '--base', repo.head, '--phase', 'harness',
      ], { cwd: dir }).stdout;
      for (const line of [
        'Use @types/node in package.json',
        'See @scope/pkg in README.md',
        '- @scope/pkg for docs/cursor-plugin/AGENT-RULES.md',
        'Do not touch @types/node in `package.json`',
      ]) {
        const r = runCli(['--check', '-', '--repo', dir], { cwd: dir, input: `${good}\n${line}\n` });
        assert.strictEqual(r.status, 0, `${line}: ${r.stdout}`);
        assert.ok(/at-paths-exist\s+PASS/.test(r.stdout), `${line}: ${r.stdout}`);
      }
      const missing = runCli(['--check', '-', '--repo', dir], {
        cwd: dir,
        input: `${good}\nSee @missing file.js.\n`,
      });
      assert.strictEqual(missing.status, 1, missing.stdout);
      assert.ok(/at-paths-exist\s+FAIL/.test(missing.stdout), missing.stdout);
      assert.ok(missing.stdout.includes('missing file.js'), missing.stdout);
    });
  });

  check('H8G2-3 parenthesized SHA values unwrap; short parenthesized SHA fails', () => {
    withTemp(dir => {
      const repo = makeRepo(dir);
      const good = runCli([
        '--role', 'review', '--repo', dir, '--branch', 'work',
        '--base', repo.head, '--phase', 'harness',
      ], { cwd: dir }).stdout;
      for (const line of [
        `HEAD=(${repo.head})`,
        `HEAD: (${repo.head})`,
        `base: (${repo.head})`,
        `HEAD=(\`${repo.head}\`)`,
        `HEAD=("${repo.head}")`,
      ]) {
        const r = runCli(['--check', '-', '--repo', dir], { cwd: dir, input: `${good}\n${line}\n` });
        assert.strictEqual(r.status, 0, `${line}: ${r.stdout}`);
        assert.ok(/sha-format\s+PASS/.test(r.stdout), `${line}: ${r.stdout}`);
      }
      const short = runCli(['--check', '-', '--repo', dir], {
        cwd: dir,
        input: `${good}\nHEAD=(short)\n`,
      });
      assert.strictEqual(short.status, 1, short.stdout);
      assert.ok(/sha-format\s+FAIL/.test(short.stdout), short.stdout);
    });
  });

  check('H8F3-1 empty wrapped SHA values fail sha-format; trailing space and quote-then-paren unwrap', () => {
    withTemp(dir => {
      const repo = makeRepo(dir);
      const good = runCli([
        '--role', 'review', '--repo', dir, '--branch', 'work',
        '--base', repo.head, '--phase', 'harness',
      ], { cwd: dir }).stdout;
      for (const line of ['HEAD=()', 'base: ()', 'HEAD=""']) {
        const r = runCli(['--check', '-', '--repo', dir], { cwd: dir, input: `${good}\n${line}\n` });
        assert.strictEqual(r.status, 1, `${line}: ${r.stdout}`);
        assert.ok(/sha-format\s+FAIL/.test(r.stdout), `${line}: ${r.stdout}`);
        assert.ok(/expected 40-char hex SHA/.test(r.stdout), `${line}: ${r.stdout}`);
      }
      for (const line of [
        `HEAD=(${repo.head} )`,
        `HEAD="(${repo.head})"`,
      ]) {
        const r = runCli(['--check', '-', '--repo', dir], { cwd: dir, input: `${good}\n${line}\n` });
        assert.strictEqual(r.status, 0, `${line}: ${r.stdout}`);
        assert.ok(/sha-format\s+PASS/.test(r.stdout), `${line}: ${r.stdout}`);
      }
    });
  });

  check('H8F3-2 spaced multi-dot @ paths keep the full extension; sentence-ending missing paths still fail', () => {
    withTemp(dir => {
      const repo = makeRepo(dir);
      write(path.join(dir, 'my file.js.bak'), 'bak\n');
      const good = runCli([
        '--role', 'review', '--repo', dir, '--branch', 'work',
        '--base', repo.head, '--phase', 'harness',
      ], { cwd: dir }).stdout;
      assert.deepStrictEqual(extractAtPaths('See @my file.js.bak', dir), ['my file.js.bak']);
      const present = runCli(['--check', '-', '--repo', dir], {
        cwd: dir,
        input: `${good}\nSee @my file.js.bak\n`,
      });
      assert.strictEqual(present.status, 0, present.stdout);
      assert.ok(/at-paths-exist\s+PASS/.test(present.stdout), present.stdout);
      assert.ok(!present.stdout.includes('my file.js:'), present.stdout);

      const missing = runCli(['--check', '-', '--repo', dir], {
        cwd: dir,
        input: `${good}\nSee @missing file.js.\n`,
      });
      assert.strictEqual(missing.status, 1, missing.stdout);
      assert.ok(/at-paths-exist\s+FAIL/.test(missing.stdout), missing.stdout);
      assert.ok(missing.stdout.includes('missing file.js'), missing.stdout);
    });
  });

  check('H8F3-3 scoped package plus immediate filename fails at-paths-exist; prose after package still passes', () => {
    withTemp(dir => {
      const repo = makeRepo(dir);
      const good = runCli([
        '--role', 'review', '--repo', dir, '--branch', 'work',
        '--base', repo.head, '--phase', 'harness',
      ], { cwd: dir }).stdout;
      assert.deepStrictEqual(
        extractAtPaths('See @types/node extra.js', dir),
        ['types/node extra.js']
      );
      const missing = runCli(['--check', '-', '--repo', dir], {
        cwd: dir,
        input: `${good}\nSee @types/node extra.js\n`,
      });
      assert.strictEqual(missing.status, 1, missing.stdout);
      assert.ok(/at-paths-exist\s+FAIL/.test(missing.stdout), missing.stdout);
      assert.ok(missing.stdout.includes('types/node extra.js'), missing.stdout);

      for (const line of [
        'Use @types/node in package.json',
        'See @scope/pkg in README.md',
        '- @scope/pkg for docs/cursor-plugin/AGENT-RULES.md',
        'Do not touch @types/node in `package.json`',
      ]) {
        const r = runCli(['--check', '-', '--repo', dir], { cwd: dir, input: `${good}\n${line}\n` });
        assert.strictEqual(r.status, 0, `${line}: ${r.stdout}`);
        assert.ok(/at-paths-exist\s+PASS/.test(r.stdout), `${line}: ${r.stdout}`);
      }
    });
  });

  check('H8G2-4 CLI rejects empty or whitespace-only --branch --base --head', () => {
    const cases = [
      ['--role', 'review', '--branch', '   ', '--base', BASE],
      ['--role', 'review', '--branch', '', '--base', BASE],
      ['--role', 'review', '--base', ''],
      ['--role', 'review', '--base', '   '],
      ['--role', 'review', '--head', ''],
      ['--role', 'review', '--head', '   '],
      ['--role', 'review', '--base=', '--head', BASE],
    ];
    for (const args of cases) {
      const r = runCli(args);
      assert.strictEqual(r.status, 2, `${args.join(' ')} => ${r.status} ${r.stderr} ${r.stdout}`);
      assert.ok(!String(r.stderr).includes('    at '), r.stderr);
    }
  });

  check('H8G-8 CLI rejects empty path flags and nonexistent --repo on --check', () => {
    const cases = [
      ['--role', 'review', '--out', ''],
      ['--role', 'review', '--out='],
      ['--role', 'fix', '--findings-file', ''],
      ['--role', 'fix', '--findings-file='],
      ['--role', 'review', '--ledger', ''],
      ['--role', 'review', '--ledger='],
      ['--role', 'review', '--repo', ''],
      ['--check', '-', '--repo', ''],
      ['--check', '-', '--repo='],
      ['--check', '-', '--repo', '/tmp/ecc-h8-missing-repo-xyz'],
      ['--check', '-', '--repo', 'README.md'],
    ];
    for (const args of cases) {
      const r = runCli(args, { input: 'x' });
      assert.strictEqual(r.status, 2, `${args.join(' ')} => ${r.status} ${r.stderr} ${r.stdout}`);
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

  check('H8V2-F1 spaced @ paths keep multi-dot and common extensions; sentence periods stay punctuation', () => {
    assert.deepStrictEqual(extractAtPaths('See @my file.tar.gz', REPO_ROOT), ['my file.tar.gz']);
    assert.deepStrictEqual(extractAtPaths('See @my file.d.ts', REPO_ROOT), ['my file.d.ts']);
    assert.deepStrictEqual(extractAtPaths('See @my file.js.bak', REPO_ROOT), ['my file.js.bak']);
    assert.deepStrictEqual(extractAtPaths('Inspect @my file.js. Next step', REPO_ROOT), ['my file.js']);

    withTemp(dir => {
      const repo = makeRepo(dir);
      write(path.join(dir, 'my file.js.bak'), 'bak\n');
      write(path.join(dir, 'my file.d.ts'), 'dts\n');
      write(path.join(dir, 'my file.js'), 'js\n');
      const good = runCli([
        '--role', 'review', '--repo', dir, '--branch', 'work',
        '--base', repo.head, '--phase', 'harness',
      ], { cwd: dir }).stdout;

      const missingTar = runCli(['--check', '-', '--repo', dir], {
        cwd: dir,
        input: `${good}\nSee @my file.tar.gz\n`,
      });
      assert.strictEqual(missingTar.status, 1, missingTar.stdout);
      assert.ok(/at-paths-exist\s+FAIL/.test(missingTar.stdout), missingTar.stdout);
      assert.ok(missingTar.stdout.includes('my file.tar.gz'), missingTar.stdout);

      for (const line of [
        'See @my file.js.bak',
        'See @my file.d.ts',
        'Inspect @my file.js. Next step',
      ]) {
        const r = runCli(['--check', '-', '--repo', dir], { cwd: dir, input: `${good}\n${line}\n` });
        assert.strictEqual(r.status, 0, `${line}: ${r.stdout}`);
        assert.ok(/at-paths-exist\s+PASS/.test(r.stdout), `${line}: ${r.stdout}`);
      }
    });
  });

  check('H8V2-F2 scoped npm package plus following filename uses the same extension matcher', () => {
    assert.deepStrictEqual(extractAtPaths('See @types/node extra.js', REPO_ROOT), ['types/node extra.js']);
    assert.deepStrictEqual(extractAtPaths('See @scope/pkg file.ts', REPO_ROOT), ['scope/pkg file.ts']);
    assert.deepStrictEqual(extractAtPaths('See @types/node extra.js.bak', REPO_ROOT), ['types/node extra.js.bak']);
    assert.deepStrictEqual(extractAtPaths('See @scope/pkg is used here', REPO_ROOT), []);
    assert.deepStrictEqual(extractAtPaths('See @types/node version 22', REPO_ROOT), []);

    withTemp(dir => {
      const repo = makeRepo(dir);
      const good = runCli([
        '--role', 'review', '--repo', dir, '--branch', 'work',
        '--base', repo.head, '--phase', 'harness',
      ], { cwd: dir }).stdout;
      for (const line of [
        'See @types/node extra.js',
        'See @scope/pkg file.ts',
        'See @types/node extra.js.bak',
      ]) {
        const r = runCli(['--check', '-', '--repo', dir], { cwd: dir, input: `${good}\n${line}\n` });
        assert.strictEqual(r.status, 1, `${line}: ${r.stdout}`);
        assert.ok(/at-paths-exist\s+FAIL/.test(r.stdout), `${line}: ${r.stdout}`);
      }
      for (const line of [
        'See @scope/pkg is used here',
        'See @types/node version 22',
      ]) {
        const r = runCli(['--check', '-', '--repo', dir], { cwd: dir, input: `${good}\n${line}\n` });
        assert.strictEqual(r.status, 0, `${line}: ${r.stdout}`);
        assert.ok(/at-paths-exist\s+PASS/.test(r.stdout), `${line}: ${r.stdout}`);
      }
    });
  });

  check('H8V3-F1 bracketed and markdown-link spaced @ paths stop before ]', () => {
    assert.deepStrictEqual(extractAtPaths('[@missing file.js]', REPO_ROOT), ['missing file.js']);
    assert.deepStrictEqual(
      extractAtPaths('[@missing file.js](https://example.com)', REPO_ROOT),
      ['missing file.js']
    );
    assert.deepStrictEqual(extractAtPaths('[see @missing file.js]', REPO_ROOT), ['missing file.js']);
    assert.deepStrictEqual(extractAtPaths('[@docs/my file.js]', REPO_ROOT), ['docs/my file.js']);
    assert.deepStrictEqual(extractAtPaths('See @file with spaces.js]', REPO_ROOT), ['file with spaces.js']);

    withTemp(dir => {
      const repo = makeRepo(dir);
      const good = runCli([
        '--role', 'review', '--repo', dir, '--branch', 'work',
        '--base', repo.head, '--phase', 'harness',
      ], { cwd: dir }).stdout;
      const missing = runCli(['--check', '-', '--repo', dir], {
        cwd: dir,
        input: `${good}\n[@missing file.js]\n`,
      });
      assert.strictEqual(missing.status, 1, missing.stdout);
      assert.ok(/at-paths-exist\s+FAIL/.test(missing.stdout), missing.stdout);
      assert.ok(missing.stdout.includes('missing file.js'), missing.stdout);
      assert.ok(missing.stdout.includes('PROMPT-CHECK: FAIL'), missing.stdout);
    });
  });

  check('H8V3-F2 dotted English abbreviations are not spaced @ filenames', () => {
    const lines = [
      'See @types/node e.g. in package.json',
      'See @scope/pkg i.e. the helper',
      'See @types/node U.S. docs',
      'See @my e.g.',
      'See @the i.e. case',
      'Inspect @our U.S. office',
    ];
    for (const line of lines) {
      assert.deepStrictEqual(extractAtPaths(line, REPO_ROOT), [], line);
    }
    assert.deepStrictEqual(extractAtPaths('See @my file.tar.gz', REPO_ROOT), ['my file.tar.gz']);
    assert.deepStrictEqual(extractAtPaths('See @my file.d.ts', REPO_ROOT), ['my file.d.ts']);
    assert.deepStrictEqual(extractAtPaths('See @my file.js.bak', REPO_ROOT), ['my file.js.bak']);
    assert.deepStrictEqual(extractAtPaths('See @types/node extra.js', REPO_ROOT), ['types/node extra.js']);
    assert.deepStrictEqual(extractAtPaths('See @scope/pkg file.ts', REPO_ROOT), ['scope/pkg file.ts']);
    assert.deepStrictEqual(extractAtPaths('See @types/node extra.js.bak', REPO_ROOT), ['types/node extra.js.bak']);

    withTemp(dir => {
      const repo = makeRepo(dir);
      const good = runCli([
        '--role', 'review', '--repo', dir, '--branch', 'work',
        '--base', repo.head, '--phase', 'harness',
      ], { cwd: dir }).stdout;
      for (const line of lines) {
        const r = runCli(['--check', '-', '--repo', dir], { cwd: dir, input: `${good}\n${line}\n` });
        assert.strictEqual(r.status, 0, `${line}: ${r.stdout}`);
        assert.ok(/at-paths-exist\s+PASS/.test(r.stdout), `${line}: ${r.stdout}`);
        assert.ok(r.stdout.includes('PROMPT-CHECK: PASS'), `${line}: ${r.stdout}`);
      }
    });
  });

  check('H8V4-F1 brace and angle @ paths stop before } and >', () => {
    assert.deepStrictEqual(extractAtPaths('See @missing.js}', REPO_ROOT), ['missing.js']);
    assert.deepStrictEqual(extractAtPaths('See @missing file.js}', REPO_ROOT), ['missing file.js']);
    assert.deepStrictEqual(extractAtPaths('See @missing.js>', REPO_ROOT), ['missing.js']);
    assert.deepStrictEqual(
      extractAtPaths('See @docs/cursor-plugin/AGENT-RULES.md}', REPO_ROOT),
      ['docs/cursor-plugin/AGENT-RULES.md']
    );
    assert.deepStrictEqual(extractAtPaths('{@missing.js}', REPO_ROOT), ['missing.js']);
    assert.deepStrictEqual(extractAtPaths('<@missing.js>', REPO_ROOT), ['missing.js']);
    assert.deepStrictEqual(extractAtPaths('mail <user@example.com> and {dev@example.com}', REPO_ROOT), []);

    withTemp(dir => {
      const repo = makeRepo(dir);
      const good = runCli([
        '--role', 'review', '--repo', dir, '--branch', 'work',
        '--base', repo.head, '--phase', 'harness',
      ], { cwd: dir }).stdout;
      for (const line of ['See @missing.js}', 'See @missing file.js}']) {
        const r = runCli(['--check', '-', '--repo', dir], { cwd: dir, input: `${good}\n${line}\n` });
        assert.strictEqual(r.status, 1, `${line}: ${r.stdout}`);
        assert.ok(/at-paths-exist\s+FAIL/.test(r.stdout), `${line}: ${r.stdout}`);
        assert.ok(r.stdout.includes('PROMPT-CHECK: FAIL'), `${line}: ${r.stdout}`);
      }
      const existing = runCli(['--check', '-', '--repo', dir], {
        cwd: dir,
        input: `${good}\nSee @docs/cursor-plugin/AGENT-RULES.md}\n`,
      });
      assert.strictEqual(existing.status, 0, existing.stdout);
      assert.ok(/at-paths-exist\s+PASS/.test(existing.stdout), existing.stdout);
    });
  });

  check('H8V5-F1 brace and angle filenames round-trip through delimited formatRef', () => {
    withTemp(dir => {
      const repo = makeRepo(dir);
      const files = ['docs/foo}.md', 'docs/foo>.md', 'foo}.js'];
      for (const file of files) write(path.join(dir, file), `${file}\n`);
      for (const file of files) {
        const formatted = formatRef(dir, file);
        assert.ok(
          formatted.startsWith('`@') || formatted.startsWith('- @'),
          `${file} => ${formatted}`
        );
        const gen = runCli([
          '--role', 'review', '--repo', dir, '--branch', 'work',
          '--base', repo.head, '--phase', 'harness', '--files', file,
        ], { cwd: dir });
        assert.strictEqual(gen.status, 0, gen.stderr);
        assert.ok(
          gen.stdout.includes(`\`@${file}\``) || gen.stdout.includes(`- @${file}`),
          `${file} not delimited in:\n${gen.stdout}`
        );
        const extracted = extractAtPaths(gen.stdout, dir);
        assert.ok(extracted.includes(file), `${file} not extracted from:\n${gen.stdout}`);
        const chk = runCli(['--check', '-', '--repo', dir], { cwd: dir, input: gen.stdout });
        assert.strictEqual(chk.status, 0, chk.stdout + chk.stderr);
        assert.ok(/at-paths-exist\s+PASS/.test(chk.stdout), chk.stdout);
        assert.ok(chk.stdout.includes('PROMPT-CHECK: PASS'), chk.stdout);
      }
    });
  });

  check('H8V5-F2 trailing backslash on a file fails at-paths-exist; directory backslash still passes', () => {
    withTemp(dir => {
      const repo = makeRepo(dir);
      const good = runCli([
        '--role', 'review', '--repo', dir, '--branch', 'work',
        '--base', repo.head, '--phase', 'harness',
      ], { cwd: dir }).stdout;

      const extractedFile = extractAtPaths('See @README.md\\', dir);
      assert.ok(
        extractedFile.includes('README.md\\') || extractedFile.includes('README.md/'),
        `README.md\\ not extracted: ${JSON.stringify(extractedFile)}`
      );

      const fileSlash = runCli(['--check', '-', '--repo', dir], {
        cwd: dir,
        input: `${good}\nSee @README.md\\\n`,
      });
      assert.strictEqual(fileSlash.status, 1, fileSlash.stdout);
      assert.ok(/at-paths-exist\s+FAIL/.test(fileSlash.stdout), fileSlash.stdout);
      assert.ok(fileSlash.stdout.includes('PROMPT-CHECK: FAIL'), fileSlash.stdout);

      const extractedDir = extractAtPaths('See @docs\\', dir);
      assert.ok(
        extractedDir.includes('docs\\') || extractedDir.includes('docs/'),
        `docs\\ not extracted: ${JSON.stringify(extractedDir)}`
      );
      const dirSlash = runCli(['--check', '-', '--repo', dir], {
        cwd: dir,
        input: `${good}\nSee @docs\\\n`,
      });
      assert.strictEqual(dirSlash.status, 0, dirSlash.stdout);
      assert.ok(/at-paths-exist\s+PASS/.test(dirSlash.stdout), dirSlash.stdout);
      assert.ok(dirSlash.stdout.includes('PROMPT-CHECK: PASS'), dirSlash.stdout);
    });
  });

  check('H8V4-F3 trailing slash on a file fails at-paths-exist; directory slash still passes', () => {
    withTemp(dir => {
      const repo = makeRepo(dir);
      const good = runCli([
        '--role', 'review', '--repo', dir, '--branch', 'work',
        '--base', repo.head, '--phase', 'harness',
      ], { cwd: dir }).stdout;

      const fileSlash = runCli(['--check', '-', '--repo', dir], {
        cwd: dir,
        input: `${good}\nSee @README.md/\n`,
      });
      assert.strictEqual(fileSlash.status, 1, fileSlash.stdout);
      assert.ok(/at-paths-exist\s+FAIL/.test(fileSlash.stdout), fileSlash.stdout);
      assert.ok(fileSlash.stdout.includes('README.md/'), fileSlash.stdout);
      assert.ok(fileSlash.stdout.includes('PROMPT-CHECK: FAIL'), fileSlash.stdout);

      const dirSlash = runCli(['--check', '-', '--repo', dir], {
        cwd: dir,
        input: `${good}\nSee @docs/\n`,
      });
      assert.strictEqual(dirSlash.status, 0, dirSlash.stdout);
      assert.ok(/at-paths-exist\s+PASS/.test(dirSlash.stdout), dirSlash.stdout);
      assert.ok(dirSlash.stdout.includes('PROMPT-CHECK: PASS'), dirSlash.stdout);
    });
  });

  check('H8V2-F3 adversarial @ path and star scans stay linear', () => {
    const cases = [
      ['at-words', `@${'a '.repeat(10000)}`],
      ['at-dots', `@my ${'.'.repeat(20000)}js`],
      ['stars', `Do not ${'*'.repeat(4000)} git push`],
    ];
    for (const [label, input] of cases) {
      extractAtPaths(input, REPO_ROOT);
      lintPrompt(input, { repoRoot: REPO_ROOT });
      const tExtract = process.hrtime.bigint();
      extractAtPaths(input, REPO_ROOT);
      const extractMs = Number(process.hrtime.bigint() - tExtract) / 1e6;
      const tLint = process.hrtime.bigint();
      lintPrompt(input, { repoRoot: REPO_ROOT });
      const lintMs = Number(process.hrtime.bigint() - tLint) / 1e6;
      assert.ok(extractMs < 100, `${label} extractAtPaths took ${extractMs.toFixed(2)}ms`);
      assert.ok(lintMs < 100, `${label} lintPrompt took ${lintMs.toFixed(2)}ms`);
    }
  });

  check('H8V6-F1 @ inside repo paths is extracted; emails stay ignored', () => {
    withTemp(dir => {
      const repo = makeRepo(dir);
      const existing = 'docs/foo@bar.md';
      write(path.join(dir, existing), 'at-in-name\n');
      assert.strictEqual(formatRef(dir, existing), `@${existing}`);
      const gen = runCli([
        '--role', 'review', '--repo', dir, '--branch', 'work',
        '--base', repo.head, '--phase', 'harness', '--files', existing,
      ], { cwd: dir });
      assert.strictEqual(gen.status, 0, gen.stderr);
      assert.ok(gen.stdout.includes(`@${existing}`), gen.stdout);
      const extracted = extractAtPaths(gen.stdout, dir);
      assert.ok(extracted.includes(existing), `${existing} not extracted from:\n${gen.stdout}`);
      const pass = runCli(['--check', '-', '--repo', dir], { cwd: dir, input: gen.stdout });
      assert.strictEqual(pass.status, 0, pass.stdout + pass.stderr);
      assert.ok(/at-paths-exist\s+PASS/.test(pass.stdout), pass.stdout);
      assert.ok(pass.stdout.includes('PROMPT-CHECK: PASS'), pass.stdout);

      fs.unlinkSync(path.join(dir, existing));
      const missing = runCli(['--check', '-', '--repo', dir], { cwd: dir, input: gen.stdout });
      assert.strictEqual(missing.status, 1, missing.stdout);
      assert.ok(/at-paths-exist\s+FAIL/.test(missing.stdout), missing.stdout);
      assert.ok(missing.stdout.includes(existing), missing.stdout);
      assert.ok(missing.stdout.includes('PROMPT-CHECK: FAIL'), missing.stdout);

      const good = runCli([
        '--role', 'review', '--repo', dir, '--branch', 'work',
        '--base', repo.head, '--phase', 'harness',
      ], { cwd: dir }).stdout;
      assert.deepStrictEqual(extractAtPaths('See @missing@file.js', dir), ['missing@file.js']);
      assert.deepStrictEqual(extractAtPaths('`@docs/gone@x.md`', dir), ['docs/gone@x.md']);
      for (const line of ['See @missing@file.js', '`@docs/gone@x.md`']) {
        const r = runCli(['--check', '-', '--repo', dir], { cwd: dir, input: `${good}\n${line}\n` });
        assert.strictEqual(r.status, 1, `${line}: ${r.stdout}`);
        assert.ok(/at-paths-exist\s+FAIL/.test(r.stdout), `${line}: ${r.stdout}`);
        assert.ok(r.stdout.includes('PROMPT-CHECK: FAIL'), `${line}: ${r.stdout}`);
      }

      assert.deepStrictEqual(
        extractAtPaths('mail user@example.com and <user@example.com> plus a.b+c@sub.domain.org', dir),
        []
      );
      for (const line of [
        'mail user@example.com',
        'mail <user@example.com>',
        'mail a.b+c@sub.domain.org',
      ]) {
        const r = runCli(['--check', '-', '--repo', dir], { cwd: dir, input: `${good}\n${line}\n` });
        assert.strictEqual(r.status, 0, `${line}: ${r.stdout}`);
        assert.ok(/at-paths-exist\s+PASS/.test(r.stdout), `${line}: ${r.stdout}`);
        assert.ok(r.stdout.includes('PROMPT-CHECK: PASS'), `${line}: ${r.stdout}`);
      }
    });
  });

  check('H8V6-F2 --files keeps an existing comma-containing filename whole', () => {
    withTemp(dir => {
      const repo = makeRepo(dir);
      const file = 'docs/a,b.md';
      write(path.join(dir, file), 'comma\n');
      const gen = runCli([
        '--role', 'review', '--repo', dir, '--branch', 'work',
        '--base', repo.head, '--phase', 'harness', '--files', file,
      ], { cwd: dir });
      assert.strictEqual(gen.status, 0, gen.stderr);
      assert.ok(gen.stdout.includes(`\`@${file}\``), gen.stdout);
      const extracted = extractAtPaths(gen.stdout, dir);
      assert.ok(extracted.includes(file), `${file} not extracted from:\n${gen.stdout}`);
      const chk = runCli(['--check', '-', '--repo', dir], { cwd: dir, input: gen.stdout });
      assert.strictEqual(chk.status, 0, chk.stdout + chk.stderr);
      assert.ok(/at-paths-exist\s+PASS/.test(chk.stdout), chk.stdout);
      assert.ok(chk.stdout.includes('PROMPT-CHECK: PASS'), chk.stdout);
    });
  });

  check('H8V6-F3 trailing-space git path round-trips through delimited formatRef', () => {
    withTemp(dir => {
      const repo = makeRepo(dir);
      const file = 'trail.md ';
      write(path.join(dir, file), 'trail\n');
      git(dir, ['add', '--', file]);
      git(dir, ['commit', '-m', 'trail']);
      const formatted = formatRef(dir, file);
      assert.strictEqual(formatted, `\`@${file}\``);
      const names = spawnSync('git', ['diff', '--name-only', '-z', `${repo.head}..HEAD`], {
        cwd: dir,
      });
      assert.strictEqual(names.status, 0, names.stderr);
      assert.ok(String(names.stdout || '').split('\0').includes(file), JSON.stringify(names.stdout));
      const gen = runCli([
        '--role', 'review', '--repo', dir, '--branch', 'work',
        '--base', repo.head, '--phase', 'harness',
      ], { cwd: dir });
      assert.strictEqual(gen.status, 0, gen.stderr);
      assert.ok(gen.stdout.includes(`\`@${file}\``), gen.stdout);
      const extracted = extractAtPaths(gen.stdout, dir);
      assert.ok(extracted.includes(file), `${JSON.stringify(file)} not extracted from:\n${gen.stdout}`);
      const chk = runCli(['--check', '-', '--repo', dir], { cwd: dir, input: gen.stdout });
      assert.strictEqual(chk.status, 0, chk.stdout + chk.stderr);
      assert.ok(/at-paths-exist\s+PASS/.test(chk.stdout), chk.stdout);
      assert.ok(chk.stdout.includes('PROMPT-CHECK: PASS'), chk.stdout);
    });
  });

  check('H8V7-F1 @ filenames with non-known extensions are kept; emails stay ignored', () => {
    withTemp(dir => {
      const repo = makeRepo(dir);
      const existing = 'foo@bar.ts';
      write(path.join(dir, existing), 'at-ts\n');
      assert.strictEqual(formatRef(dir, existing), `@${existing}`);
      const gen = runCli([
        '--role', 'review', '--repo', dir, '--branch', 'work',
        '--base', repo.head, '--phase', 'harness', '--files', existing,
      ], { cwd: dir });
      assert.strictEqual(gen.status, 0, gen.stderr);
      assert.ok(gen.stdout.includes(`@${existing}`), gen.stdout);
      const extracted = extractAtPaths(gen.stdout, dir);
      assert.ok(extracted.includes(existing), `${existing} not extracted from:\n${gen.stdout}`);
      const pass = runCli(['--check', '-', '--repo', dir], { cwd: dir, input: gen.stdout });
      assert.strictEqual(pass.status, 0, pass.stdout + pass.stderr);
      assert.ok(/at-paths-exist\s+PASS/.test(pass.stdout), pass.stdout);
      assert.ok(pass.stdout.includes('PROMPT-CHECK: PASS'), pass.stdout);

      fs.unlinkSync(path.join(dir, existing));
      const missing = runCli(['--check', '-', '--repo', dir], { cwd: dir, input: gen.stdout });
      assert.strictEqual(missing.status, 1, missing.stdout);
      assert.ok(/at-paths-exist\s+FAIL/.test(missing.stdout), missing.stdout);
      assert.ok(missing.stdout.includes(existing), missing.stdout);
      assert.ok(missing.stdout.includes('PROMPT-CHECK: FAIL'), missing.stdout);

      const good = runCli([
        '--role', 'review', '--repo', dir, '--branch', 'work',
        '--base', repo.head, '--phase', 'harness',
      ], { cwd: dir }).stdout;
      const missingLines = [
        'See @missing@file.ts',
        '`@missing@file.ts`',
        'See @missing@file.py',
        'See @missing@file.md.bak',
      ];
      assert.deepStrictEqual(extractAtPaths('See @missing@file.ts', dir), ['missing@file.ts']);
      assert.deepStrictEqual(extractAtPaths('`@missing@file.ts`', dir), ['missing@file.ts']);
      assert.deepStrictEqual(extractAtPaths('See @missing@file.py', dir), ['missing@file.py']);
      assert.deepStrictEqual(extractAtPaths('See @missing@file.md.bak', dir), ['missing@file.md.bak']);
      for (const line of missingLines) {
        const r = runCli(['--check', '-', '--repo', dir], { cwd: dir, input: `${good}\n${line}\n` });
        assert.strictEqual(r.status, 1, `${line}: ${r.stdout}`);
        assert.ok(/at-paths-exist\s+FAIL/.test(r.stdout), `${line}: ${r.stdout}`);
        assert.ok(r.stdout.includes('PROMPT-CHECK: FAIL'), `${line}: ${r.stdout}`);
      }

      assert.deepStrictEqual(
        extractAtPaths('mail user@example.com and <user@example.com> plus a.b+c@sub.domain.org', dir),
        []
      );
      for (const line of [
        'mail user@example.com',
        'mail <user@example.com>',
        'mail a.b+c@sub.domain.org',
        'user@example.com',
        '<user@example.com>',
        'a.b+c@sub.domain.org',
      ]) {
        const r = runCli(['--check', '-', '--repo', dir], { cwd: dir, input: `${good}\n${line}\n` });
        assert.strictEqual(r.status, 0, `${line}: ${r.stdout}`);
        assert.ok(/at-paths-exist\s+PASS/.test(r.stdout), `${line}: ${r.stdout}`);
        assert.ok(r.stdout.includes('PROMPT-CHECK: PASS'), `${line}: ${r.stdout}`);
      }
    });
  });

  check('H8V7-F2 backtick filenames round-trip and fail --check after deletion', () => {
    withTemp(dir => {
      const repo = makeRepo(dir);
      const cases = [
        { file: 'tick`.md' },
        { file: 'docs/a`b.md', sibling: 'docs/a' },
        { file: 'tick`.md ' },
      ];
      for (const item of cases) {
        write(path.join(dir, item.file), `${JSON.stringify(item.file)}\n`);
        if (item.sibling) write(path.join(dir, item.sibling), 'sibling\n');
        const formatted = formatRef(dir, item.file);
        assert.ok(
          formatted.includes(`@${item.file}`),
          `${JSON.stringify(item.file)} => ${JSON.stringify(formatted)}`
        );
        assert.ok(
          !formatted.startsWith('- @'),
          `${JSON.stringify(item.file)} still emitted as a bullet: ${JSON.stringify(formatted)}`
        );
        const gen = runCli([
          '--role', 'review', '--repo', dir, '--branch', 'work',
          '--base', repo.head, '--phase', 'harness', '--files', item.file,
        ], { cwd: dir });
        assert.strictEqual(gen.status, 0, gen.stderr);
        const extracted = extractAtPaths(gen.stdout, dir);
        assert.ok(
          extracted.includes(item.file),
          `${JSON.stringify(item.file)} not extracted from:\n${gen.stdout}`
        );
        const chk = runCli(['--check', '-', '--repo', dir], { cwd: dir, input: gen.stdout });
        assert.strictEqual(chk.status, 0, `${JSON.stringify(item.file)}: ${chk.stdout}${chk.stderr}`);
        assert.ok(/at-paths-exist\s+PASS/.test(chk.stdout), chk.stdout);
        assert.ok(chk.stdout.includes('PROMPT-CHECK: PASS'), chk.stdout);
        const counted = chk.stdout.match(/at-paths-exist\s+PASS\s+(\d+) @ path/);
        assert.ok(counted && Number(counted[1]) >= 3, `${JSON.stringify(item.file)} ref not counted: ${chk.stdout}`);

        fs.unlinkSync(path.join(dir, item.file));
        const after = extractAtPaths(gen.stdout, dir);
        assert.ok(
          after.includes(item.file),
          `${JSON.stringify(item.file)} dropped after deletion; extracted=${JSON.stringify(after)}`
        );
        if (item.sibling) {
          assert.ok(
            !after.includes(item.sibling) || after.includes(item.file),
            `deleted ${JSON.stringify(item.file)} silently matched sibling ${item.sibling}`
          );
        }
        const missing = runCli(['--check', '-', '--repo', dir], { cwd: dir, input: gen.stdout });
        assert.strictEqual(missing.status, 1, `${JSON.stringify(item.file)}: ${missing.stdout}`);
        assert.ok(/at-paths-exist\s+FAIL/.test(missing.stdout), missing.stdout);
        assert.ok(missing.stdout.includes('PROMPT-CHECK: FAIL'), missing.stdout);
      }
    });
  });

  check('H8V8-F1 hidden @ filenames are kept; emails stay ignored', () => {
    withTemp(dir => {
      const repo = makeRepo(dir);
      const hiddenFiles = ['.hidden@file.ts', '.hidden@file.py', '.hidden@file.md.bak'];
      for (const existing of hiddenFiles) {
        write(path.join(dir, existing), `${existing}\n`);
        assert.strictEqual(formatRef(dir, existing), `@${existing}`);
        const gen = runCli([
          '--role', 'review', '--repo', dir, '--branch', 'work',
          '--base', repo.head, '--phase', 'harness', '--files', existing,
        ], { cwd: dir });
        assert.strictEqual(gen.status, 0, gen.stderr);
        assert.ok(gen.stdout.includes(`@${existing}`), gen.stdout);
        const extracted = extractAtPaths(gen.stdout, dir);
        assert.ok(extracted.includes(existing), `${existing} not extracted from:\n${gen.stdout}`);
        const pass = runCli(['--check', '-', '--repo', dir], { cwd: dir, input: gen.stdout });
        assert.strictEqual(pass.status, 0, pass.stdout + pass.stderr);
        assert.ok(/at-paths-exist\s+PASS/.test(pass.stdout), pass.stdout);
        assert.ok(pass.stdout.includes('PROMPT-CHECK: PASS'), pass.stdout);

        fs.unlinkSync(path.join(dir, existing));
        const after = extractAtPaths(gen.stdout, dir);
        assert.ok(
          after.includes(existing),
          `${existing} dropped after deletion; extracted=${JSON.stringify(after)}`
        );
        const missing = runCli(['--check', '-', '--repo', dir], { cwd: dir, input: gen.stdout });
        assert.strictEqual(missing.status, 1, missing.stdout);
        assert.ok(/at-paths-exist\s+FAIL/.test(missing.stdout), missing.stdout);
        assert.ok(missing.stdout.includes(existing), missing.stdout);
        assert.ok(missing.stdout.includes('PROMPT-CHECK: FAIL'), missing.stdout);
      }

      const good = runCli([
        '--role', 'review', '--repo', dir, '--branch', 'work',
        '--base', repo.head, '--phase', 'harness',
      ], { cwd: dir }).stdout;
      for (const existing of hiddenFiles) {
        assert.deepStrictEqual(extractAtPaths(`See @${existing}`, dir), [existing]);
        assert.deepStrictEqual(extractAtPaths(`\`@${existing}\``, dir), [existing]);
        const r = runCli(['--check', '-', '--repo', dir], {
          cwd: dir,
          input: `${good}\nSee @${existing}\n`,
        });
        assert.strictEqual(r.status, 1, `${existing}: ${r.stdout}`);
        assert.ok(/at-paths-exist\s+FAIL/.test(r.stdout), `${existing}: ${r.stdout}`);
        assert.ok(r.stdout.includes('PROMPT-CHECK: FAIL'), `${existing}: ${r.stdout}`);
      }

      assert.deepStrictEqual(
        extractAtPaths('mail user@example.com and <user@example.com> plus a.b+c@sub.domain.org', dir),
        []
      );
      for (const line of [
        'mail user@example.com',
        'mail <user@example.com>',
        'mail a.b+c@sub.domain.org',
        'user@example.com',
        '<user@example.com>',
        'a.b+c@sub.domain.org',
      ]) {
        const r = runCli(['--check', '-', '--repo', dir], { cwd: dir, input: `${good}\n${line}\n` });
        assert.strictEqual(r.status, 0, `${line}: ${r.stdout}`);
        assert.ok(/at-paths-exist\s+PASS/.test(r.stdout), `${line}: ${r.stdout}`);
        assert.ok(r.stdout.includes('PROMPT-CHECK: PASS'), `${line}: ${r.stdout}`);
      }
    });
  });

  check('H8V9-F1 extensionless root files round-trip and fail --check after deletion', () => {
    withTemp(dir => {
      const repo = makeRepo(dir);
      const files = ['LICENSE', 'Makefile', 'Dockerfile', '.hidden@file'];
      for (const existing of files) {
        write(path.join(dir, existing), `${existing}\n`);
        const formatted = formatRef(dir, existing);
        assert.ok(
          formatted === `@${existing}` || formatted === `\`@${existing}\``,
          `${existing} => ${JSON.stringify(formatted)}`
        );
        const gen = runCli([
          '--role', 'review', '--repo', dir, '--branch', 'work',
          '--base', repo.head, '--phase', 'harness', '--files', existing,
        ], { cwd: dir });
        assert.strictEqual(gen.status, 0, gen.stderr);
        const extracted = extractAtPaths(gen.stdout, dir);
        assert.ok(extracted.includes(existing), `${existing} not extracted from:\n${gen.stdout}`);
        const pass = runCli(['--check', '-', '--repo', dir], { cwd: dir, input: gen.stdout });
        assert.strictEqual(pass.status, 0, pass.stdout + pass.stderr);
        assert.ok(/at-paths-exist\s+PASS/.test(pass.stdout), pass.stdout);
        assert.ok(pass.stdout.includes('PROMPT-CHECK: PASS'), pass.stdout);

        fs.unlinkSync(path.join(dir, existing));
        const after = extractAtPaths(gen.stdout, dir);
        assert.ok(
          after.includes(existing),
          `${existing} dropped after deletion; extracted=${JSON.stringify(after)}`
        );
        const missing = runCli(['--check', '-', '--repo', dir], { cwd: dir, input: gen.stdout });
        assert.strictEqual(missing.status, 1, missing.stdout);
        assert.ok(/at-paths-exist\s+FAIL/.test(missing.stdout), missing.stdout);
        assert.ok(missing.stdout.includes(existing), missing.stdout);
        assert.ok(missing.stdout.includes('PROMPT-CHECK: FAIL'), missing.stdout);
        write(path.join(dir, existing), `${existing}\n`);
      }

      const good = runCli([
        '--role', 'review', '--repo', dir, '--branch', 'work',
        '--base', repo.head, '--phase', 'harness',
      ], { cwd: dir }).stdout;
      for (const name of ['LICENSE', 'Makefile']) {
        fs.unlinkSync(path.join(dir, name));
        assert.deepStrictEqual(extractAtPaths(`See @${name}`, dir), [name]);
        const r = runCli(['--check', '-', '--repo', dir], {
          cwd: dir,
          input: `${good}\nSee @${name}\n`,
        });
        assert.strictEqual(r.status, 1, `${name}: ${r.stdout}`);
        assert.ok(/at-paths-exist\s+FAIL/.test(r.stdout), `${name}: ${r.stdout}`);
        assert.ok(r.stdout.includes(name), `${name}: ${r.stdout}`);
        assert.ok(r.stdout.includes('PROMPT-CHECK: FAIL'), `${name}: ${r.stdout}`);
        write(path.join(dir, name), `${name}\n`);
      }
    });
  });

  check('H8V9-F2 dotted @ filenames are not emails; mailbox addresses stay ignored', () => {
    withTemp(dir => {
      const repo = makeRepo(dir);
      const files = ['foo.bar@baz.ts', 'hidden.@file.ts', 'foo.@bar.py', 'foo.@bar.md.bak'];
      for (const existing of files) {
        write(path.join(dir, existing), `${existing}\n`);
        assert.strictEqual(formatRef(dir, existing), `@${existing}`);
        const gen = runCli([
          '--role', 'review', '--repo', dir, '--branch', 'work',
          '--base', repo.head, '--phase', 'harness', '--files', existing,
        ], { cwd: dir });
        assert.strictEqual(gen.status, 0, gen.stderr);
        assert.ok(gen.stdout.includes(`@${existing}`), gen.stdout);
        const extracted = extractAtPaths(gen.stdout, dir);
        assert.ok(extracted.includes(existing), `${existing} not extracted from:\n${gen.stdout}`);
        const pass = runCli(['--check', '-', '--repo', dir], { cwd: dir, input: gen.stdout });
        assert.strictEqual(pass.status, 0, pass.stdout + pass.stderr);
        assert.ok(/at-paths-exist\s+PASS/.test(pass.stdout), pass.stdout);
        assert.ok(pass.stdout.includes('PROMPT-CHECK: PASS'), pass.stdout);

        fs.unlinkSync(path.join(dir, existing));
        const after = extractAtPaths(gen.stdout, dir);
        assert.ok(
          after.includes(existing),
          `${existing} dropped after deletion; extracted=${JSON.stringify(after)}`
        );
        const missing = runCli(['--check', '-', '--repo', dir], { cwd: dir, input: gen.stdout });
        assert.strictEqual(missing.status, 1, missing.stdout);
        assert.ok(/at-paths-exist\s+FAIL/.test(missing.stdout), missing.stdout);
        assert.ok(missing.stdout.includes(existing), missing.stdout);
        assert.ok(missing.stdout.includes('PROMPT-CHECK: FAIL'), missing.stdout);
      }

      const good = runCli([
        '--role', 'review', '--repo', dir, '--branch', 'work',
        '--base', repo.head, '--phase', 'harness',
      ], { cwd: dir }).stdout;
      for (const existing of files) {
        assert.deepStrictEqual(extractAtPaths(`See @${existing}`, dir), [existing]);
        const r = runCli(['--check', '-', '--repo', dir], {
          cwd: dir,
          input: `${good}\nSee @${existing}\n`,
        });
        assert.strictEqual(r.status, 1, `${existing}: ${r.stdout}`);
        assert.ok(/at-paths-exist\s+FAIL/.test(r.stdout), `${existing}: ${r.stdout}`);
        assert.ok(r.stdout.includes('PROMPT-CHECK: FAIL'), `${existing}: ${r.stdout}`);
      }

      assert.deepStrictEqual(
        extractAtPaths('mail user@example.com and <user@example.com> plus a.b+c@sub.domain.org', dir),
        []
      );
      for (const line of [
        'mail user@example.com',
        'mail <user@example.com>',
        'mail a.b+c@sub.domain.org',
        'user@example.com',
        '<user@example.com>',
        'a.b+c@sub.domain.org',
      ]) {
        const r = runCli(['--check', '-', '--repo', dir], { cwd: dir, input: `${good}\n${line}\n` });
        assert.strictEqual(r.status, 0, `${line}: ${r.stdout}`);
        assert.ok(/at-paths-exist\s+PASS/.test(r.stdout), `${line}: ${r.stdout}`);
        assert.ok(r.stdout.includes('PROMPT-CHECK: PASS'), `${line}: ${r.stdout}`);
      }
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
