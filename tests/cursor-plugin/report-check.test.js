'use strict';

const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync, execFileSync } = require('child_process');
const {
  extractReportClaims,
  verifyReportClaims,
  formatReportCheck,
} = require('../../scripts/lib/cursor-plugin/report-check');

const CLI = path.resolve(__dirname, '..', '..', 'scripts', 'cursor-plugin', 'report-check.js');
const temps = [];
let passed = 0;
let failed = 0;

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

const HEAD = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const BASE = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
const FAKE = 'cccccccccccccccccccccccccccccccccccccccc';

function sampleReport(over = {}) {
  const sha = over.sha || HEAD;
  const failedN = over.failed != null ? over.failed : 0;
  const verify = over.verify || 'PASS';
  const entries = over.entries != null ? over.entries : 3;
  const files = over.files != null ? over.files : 2;
  const cleanLine = over.cleanLine !== false;
  return [
    `HEAD ${sha}`,
    `base ${BASE}`,
    '## SUMMARY',
    '| step | status | details | time |',
    `| tests | ok | exit 0; files 17; passed 10; failed ${failedN} | 1s |`,
    '| bundle-diff | ok | +0 -0 ~0 (mode none) | 1s |',
    `VERIFY: ${verify}`,
    `entries=${entries}; class: ; phase: ; status: ; reviews=2 clean=1; findings-per-review=[]`,
    `${files} files changed, 4 insertions(+)`,
    cleanLine ? 'git status --porcelain пуст' : 'git status dirty',
  ].join('\n');
}

function actualOk() {
  return {
    head: HEAD,
    base: BASE,
    commits: {
      [HEAD]: { exists: true, ancestor: true },
      [BASE]: { exists: true, ancestor: true },
    },
    ledger: { entries: 3, reviews: 2, clean: 1 },
    changedFilesCount: 2,
    isClean: true,
  };
}

t('extractReportClaims reads SUMMARY, ledger, diff --stat, SHA', () => {
  const claims = extractReportClaims(sampleReport());
  assert.deepEqual(claims.shas.sort(), [HEAD, BASE].sort());
  assert.equal(claims.verifySummaries.verify, 'PASS');
  assert.equal(claims.verifySummaries.tests.failed, 0);
  assert.equal(claims.verifySummaries.bundleDiff.added, 0);
  assert.deepEqual(claims.ledger, { entries: 3, reviews: 2, clean: 1 });
  assert.equal(claims.diffStatFiles, 2);
  assert.equal(claims.claimsCleanStatus, true);
});

t('extractReportClaims reads 1 file changed and VERIFY: FAIL', () => {
  const claims = extractReportClaims('VERIFY: FAIL (1)\n1 file changed\n');
  assert.equal(claims.verifySummaries.verify, 'FAIL');
  assert.equal(claims.diffStatFiles, 1);
});

t('extractReportClaims does not treat negated clean-status as clean', () => {
  for (const line of [
    'git status --porcelain не пуст',
    'git status --porcelain не чист',
    'git status not empty',
    'working tree not clean',
    'git status --porcelain unclean',
    'working tree non-empty',
    'git status dirty',
  ]) {
    assert.equal(extractReportClaims(line).claimsCleanStatus, false, line);
  }
  assert.equal(extractReportClaims('git status --porcelain пуст').claimsCleanStatus, true);
  assert.equal(extractReportClaims('git status --porcelain empty').claimsCleanStatus, true);
});

t('verifyReportClaims fails bundle-diff +1 -0 ~0 in mode none', () => {
  const md = sampleReport().replace('+0 -0 ~0 (mode none)', '+1 -0 ~0 (mode none)');
  const r = verifyReportClaims(extractReportClaims(md), actualOk());
  assert.equal(r.ok, false);
  assert.ok(r.mismatches.some(m => m.field === 'bundle-diff' || m.field === 'verify'));
});

t('verifyReportClaims fails when a later SUMMARY tests row has failed 1', () => {
  const md = [
    sampleReport({ failed: 0 }),
    '## SUMMARY',
    '| tests | ok | exit 0; files 17; passed 10; failed 1 | 1s |',
    'VERIFY: PASS',
  ].join('\n');
  const r = verifyReportClaims(extractReportClaims(md), actualOk());
  assert.equal(r.ok, false);
});

t('verifyReportClaims accepts a matching report', () => {
  const r = verifyReportClaims(extractReportClaims(sampleReport()), actualOk());
  assert.equal(r.ok, true);
  assert.ok(r.checkedCount > 0);
});

t('verifyReportClaims fails when a later reviews= claim disagrees', () => {
  const md = `${sampleReport()}\nreviews=9\n`;
  const claims = extractReportClaims(md);
  assert.deepEqual(claims.ledgerHits.reviews, [2, 9]);
  const r = verifyReportClaims(claims, actualOk());
  assert.equal(r.ok, false);
  assert.ok(r.mismatches.some(m => m.field === 'ledger.reviews' && Number(m.claimed) === 9));
});

t('verifyReportClaims fails when an earlier files-changed claim disagrees', () => {
  const md = `7 files changed\n${sampleReport({ files: 1 })}`;
  const claims = extractReportClaims(md);
  assert.deepEqual(claims.diffStatFilesAll, [7, 1]);
  const r = verifyReportClaims(claims, { ...actualOk(), changedFilesCount: 1 });
  assert.equal(r.ok, false);
  assert.ok(r.mismatches.some(m => m.field === 'diffStatFiles' && Number(m.claimed) === 7));
});

t('verifyReportClaims flags fake SHA, ledger mismatch, failed tests, false clean', () => {
  const fake = verifyReportClaims(extractReportClaims(sampleReport({ sha: FAKE })), actualOk());
  assert.equal(fake.ok, false);
  assert.ok(fake.mismatches.some(m => m.field === 'sha'));

  const ledger = verifyReportClaims(extractReportClaims(sampleReport({ entries: 9 })), actualOk());
  assert.equal(ledger.ok, false);
  assert.ok(ledger.mismatches.some(m => m.field === 'ledger.entries'));

  const failed = verifyReportClaims(extractReportClaims(sampleReport({ failed: 1 })), actualOk());
  assert.equal(failed.ok, false);

  const dirty = verifyReportClaims(extractReportClaims(sampleReport()), { ...actualOk(), isClean: false });
  assert.equal(dirty.ok, false);
  assert.ok(dirty.mismatches.some(m => m.field === 'git-status'));
});

t('verifyReportClaims empty report fails unless allowEmpty', () => {
  const claims = extractReportClaims('nothing to see');
  const denied = verifyReportClaims(claims, actualOk());
  assert.equal(denied.ok, false);
  assert.equal(denied.mismatches[0].actual, 'no verifiable claims found');
  const allowed = verifyReportClaims(claims, actualOk(), { allowEmpty: true });
  assert.equal(allowed.ok, true);
});

t('formatReportCheck prints PASS/FAIL', () => {
  assert.match(formatReportCheck({ ok: true, checkedCount: 2, mismatches: [] }), /REPORT-CHECK: PASS/);
  assert.match(formatReportCheck({ ok: false, checkedCount: 1, mismatches: [{ field: 'sha', claimed: FAKE, actual: 'missing commit' }] }), /REPORT-CHECK: FAIL/);
});

function git(repo, args) {
  return execFileSync('git', args, { cwd: repo, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
}

function makeRepo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rg7-rpt-'));
  temps.push(dir);
  git(dir, ['init']);
  git(dir, ['config', 'user.email', 't@example.com']);
  git(dir, ['config', 'user.name', 't']);
  git(dir, ['config', 'commit.gpgsign', 'false']);
  fs.mkdirSync(path.join(dir, 'cursor-plugin', 'maps'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'cursor-plugin', 'maps', 'review-ledger.json'), JSON.stringify({
    version: 1, comment: 'test ledger', reviews: [], entries: [],
  }));
  fs.writeFileSync(path.join(dir, 'README.md'), 'x\n');
  git(dir, ['add', '.']);
  git(dir, ['commit', '-m', 'init']);
  const base = git(dir, ['rev-parse', 'HEAD']).trim();
  fs.writeFileSync(path.join(dir, 'README.md'), 'y\n');
  git(dir, ['add', 'README.md']);
  git(dir, ['commit', '-m', 'change']);
  const head = git(dir, ['rev-parse', 'HEAD']).trim();
  return { dir, base, head };
}

function honestReport(head) {
  return [
    `commit ${head}`,
    'VERIFY: PASS',
    '| tests | ok | exit 0; files 1; passed 1; failed 0 | 1ms |',
    '| bundle-diff | ok | +0 -0 ~0 (mode none) | 1ms |',
    'entries=0; reviews=0 clean=0',
    '1 file changed, 1 insertion(+)',
    'git status --porcelain пуст',
  ].join('\n');
}

function runCli(repo, args, input) {
  return spawnSync(process.execPath, [CLI, '--repo', repo, ...args], {
    encoding: 'utf8',
    cwd: repo,
    input,
  });
}

t('CLI honest report and stdin exit 0', () => {
  const { dir, base, head } = makeRepo();
  const reportPath = path.join(os.tmpdir(), `rg7-report-${process.pid}.md`);
  temps.push(reportPath);
  fs.writeFileSync(reportPath, honestReport(head));
  const fileRun = runCli(dir, ['--report', reportPath, '--base', base]);
  assert.equal(fileRun.status, 0, fileRun.stdout + fileRun.stderr);
  assert.match(fileRun.stdout, /REPORT-CHECK: PASS/);
  const stdinRun = runCli(dir, ['--report', '-', '--base', base], honestReport(head));
  assert.equal(stdinRun.status, 0, stdinRun.stdout + stdinRun.stderr);
});

t('CLI fake SHA and wrong diff --stat exit 1', () => {
  const { dir, base, head } = makeRepo();
  const fake = runCli(dir, ['--report', '-', '--base', base], honestReport(FAKE));
  assert.equal(fake.status, 1);
  const badDiff = honestReport(head).replace('1 file changed', '9 files changed');
  const diffRun = runCli(dir, ['--report', '-', '--base', base], badDiff);
  assert.equal(diffRun.status, 1);
});

t('CLI missing report file and unknown flag exit 2', () => {
  const { dir, base } = makeRepo();
  const missing = runCli(dir, ['--report', path.join(dir, 'nope.md'), '--base', base]);
  assert.equal(missing.status, 2);
  const unknown = runCli(dir, ['--report', '-', '--base', base, '--wat'], 'x');
  assert.equal(unknown.status, 2);
  const noBase = runCli(dir, ['--report', '-'], 'x');
  assert.equal(noBase.status, 2);
  const badBase = runCli(dir, ['--report', '-', '--base', 'not-a-ref'], honestReport(HEAD));
  assert.equal(badBase.status, 2);
});

t('CLI bundle-diff +1 -0 ~0 mode none exits 1', () => {
  const { dir, base, head } = makeRepo();
  const md = honestReport(head).replace('+0 -0 ~0 (mode none)', '+1 -0 ~0 (mode none)');
  const r = runCli(dir, ['--report', '-', '--base', base], md);
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.match(r.stdout, /REPORT-CHECK: FAIL/);
});

t('CLI negated clean-status on dirty repo does not false-fail git-status', () => {
  const { dir, base, head } = makeRepo();
  fs.writeFileSync(path.join(dir, 'dirt.txt'), 'nope\n');
  for (const line of [
    'git status --porcelain не пуст',
    'git status not empty',
    'git status --porcelain unclean',
    'git status --porcelain не чист',
  ]) {
    const md = honestReport(head).replace('git status --porcelain пуст', line);
    const claims = extractReportClaims(md);
    assert.equal(claims.claimsCleanStatus, false, line);
    const r = runCli(dir, ['--report', '-', '--base', base], md);
    assert.doesNotMatch(r.stdout, /git-status/);
  }
});

t('CLI later SUMMARY table with failed 1 exits 1', () => {
  const { dir, base, head } = makeRepo();
  const md = `${honestReport(head)}\n## SUMMARY\n| tests | ok | exit 0; files 1; passed 1; failed 1 | 1ms |\nVERIFY: PASS\n`;
  const r = runCli(dir, ['--report', '-', '--base', base], md);
  assert.equal(r.status, 1, r.stdout + r.stderr);
});

t('CLI SHA that is not an ancestor of HEAD exits 1', () => {
  const { dir, base, head } = makeRepo();
  git(dir, ['checkout', '-B', 'side', base]);
  fs.writeFileSync(path.join(dir, 'side.txt'), 'side\n');
  git(dir, ['add', 'side.txt']);
  git(dir, ['commit', '-m', 'side']);
  const side = git(dir, ['rev-parse', 'HEAD']).trim();
  git(dir, ['checkout', '--detach', head]);
  const r = runCli(dir, ['--report', '-', '--base', base], honestReport(side));
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.match(r.stdout, /sha|ancestor/i);
});

t('CLI broken JSON --ledger exits 2', () => {
  const { dir, base, head } = makeRepo();
  const ledger = path.join(dir, 'bad-ledger.json');
  fs.writeFileSync(ledger, '{not json');
  const r = runCli(dir, ['--report', '-', '--base', base, '--ledger', ledger], honestReport(head));
  assert.equal(r.status, 2, r.stdout + r.stderr);
});

t('CLI --allow-empty=false exits 2', () => {
  const { dir, base, head } = makeRepo();
  const r = runCli(dir, ['--report', '-', '--base', base, '--allow-empty=false'], honestReport(head));
  assert.equal(r.status, 2, r.stdout + r.stderr);
});

t('CLI rename README.md into build/ with clean claim exits 1', () => {
  const { dir, base, head } = makeRepo();
  fs.mkdirSync(path.join(dir, 'build'));
  git(dir, ['mv', 'README.md', 'build/README.md']);
  const z = git(dir, ['status', '--porcelain', '-z', '-uall']);
  assert.match(z, /R {2}build\/README\.md\0README\.md\0/);
  const r = runCli(dir, ['--report', '-', '--base', base], honestReport(head));
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.match(r.stdout, /REPORT-CHECK: FAIL/);
  assert.match(r.stdout, /git-status/);
});

const VERIFY_SUMMARY_GIT_STATUS_OK = [
  '## SUMMARY',
  '| step | status | details | time |',
  '|---|---|---|---|',
  '| git-status | ok | clean (outside build/) | 24ms |',
  'VERIFY: PASS',
].join('\n');

t('extractReportClaims treats verify.js git-status ok clean row as clean', () => {
  const claims = extractReportClaims(VERIFY_SUMMARY_GIT_STATUS_OK);
  assert.equal(claims.claimsCleanStatus, true);
  const dirty = verifyReportClaims(claims, { ...actualOk(), isClean: false });
  assert.equal(dirty.ok, false);
  assert.ok(dirty.mismatches.some(m => m.field === 'git-status'));
});

t('extractReportClaims does not treat git-status FAIL or blank row as clean', () => {
  for (const row of [
    '| git-status | FAIL | dirty 1 path(s): x | 1ms |',
    '| git-status | fail | dirty | 1ms |',
    '| git-status |   | clean (outside build/) | 1ms |',
  ]) {
    const claims = extractReportClaims(`## SUMMARY\n${row}\nVERIFY: PASS`);
    assert.equal(claims.claimsCleanStatus, false, row);
  }
});

t('CLI verify.js SUMMARY git-status ok clean on dirty repo exits 1', () => {
  const { dir, base, head } = makeRepo();
  fs.writeFileSync(path.join(dir, 'dirt.txt'), 'nope\n');
  const md = [`commit ${head}`, VERIFY_SUMMARY_GIT_STATUS_OK].join('\n');
  const claims = extractReportClaims(md);
  assert.equal(claims.claimsCleanStatus, true);
  const r = runCli(dir, ['--report', '-', '--base', base], md);
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.match(r.stdout, /REPORT-CHECK: FAIL/);
  assert.match(r.stdout, /git-status/);
});

t('verifyReportClaims rejects blank tests and bundle-diff status cells', () => {
  const testsBlank = extractReportClaims('| tests |   | exit 0; files 1; passed 1; failed 0 |\nVERIFY: PASS');
  assert.equal(testsBlank.verifySummaries.testsRows[0].status, '');
  const testsResult = verifyReportClaims(testsBlank, actualOk());
  assert.equal(testsResult.ok, false);
  const bundleBlank = extractReportClaims('| bundle-diff |   | +0 -0 ~0 (mode none) |\nVERIFY: PASS');
  assert.equal(bundleBlank.verifySummaries.bundleDiffRows[0].status, '');
  const bundleResult = verifyReportClaims(bundleBlank, actualOk());
  assert.equal(bundleResult.ok, false);
});

t('extractReportClaims parses failed N when files is ?', () => {
  const claims = extractReportClaims('| tests | ok | exit 1; files ?; passed ?; failed 2 | 1s |\nVERIFY: PASS');
  assert.equal(claims.verifySummaries.testsRows[0].failed, 2);
  const r = verifyReportClaims(claims, actualOk());
  assert.equal(r.ok, false);
  assert.ok(r.mismatches.some(m => m.field === 'verify'));
});

t('extractReportClaims captures zero-space blank SUMMARY cells and does not bleed git-status across a newline', () => {
  const testsBlank = extractReportClaims('| tests || exit 0; files 1; passed 1; failed 1 | 1s |\nVERIFY: PASS');
  assert.equal(testsBlank.verifySummaries.testsRows.length, 1);
  assert.equal(testsBlank.verifySummaries.testsRows[0].status, '');
  assert.equal(testsBlank.verifySummaries.testsRows[0].failed, 1);
  const testsResult = verifyReportClaims(testsBlank, actualOk());
  assert.equal(testsResult.ok, false);

  const bundleBlank = extractReportClaims('| bundle-diff || +1 -0 ~0 (mode none) | 1s |\nVERIFY: PASS');
  assert.equal(bundleBlank.verifySummaries.bundleDiffRows.length, 1);
  assert.equal(bundleBlank.verifySummaries.bundleDiffRows[0].status, '');
  assert.equal(bundleBlank.verifySummaries.bundleDiffRows[0].added, 1);
  const bundleResult = verifyReportClaims(bundleBlank, actualOk());
  assert.equal(bundleResult.ok, false);

  const gitBlank = extractReportClaims('| git-status || clean |');
  assert.equal(gitBlank.gitStatusRows.length, 1);
  assert.equal(gitBlank.gitStatusRows[0].status, '');
  assert.equal(gitBlank.gitStatusRows[0].details, 'clean');
  assert.equal(gitBlank.claimsCleanStatus, false);
  const gitResult = verifyReportClaims(gitBlank, actualOk());
  assert.equal(gitResult.ok, false);

  const bleed = extractReportClaims('| git-status |\n| tests | ok | exit 0; files 1; passed 1; failed 0 |');
  assert.equal(bleed.gitStatusRows.length, 0);
  assert.equal(bleed.verifySummaries.testsRows.length, 1);
  assert.equal(bleed.verifySummaries.testsRows[0].status, 'ok');
  assert.equal(bleed.verifySummaries.testsRows[0].failed, 0);
});

t('CLI unreadable --report exits 2', () => {
  if (process.platform === 'win32' || (typeof process.getuid === 'function' && process.getuid() === 0)) return;
  const { dir, base, head } = makeRepo();
  const reportPath = path.join(dir, 'unreadable-report.md');
  fs.writeFileSync(reportPath, honestReport(head));
  try {
    fs.chmodSync(reportPath, 0o000);
    let readable = true;
    try { fs.readFileSync(reportPath, 'utf8'); } catch (err) {
      readable = err.code !== 'EACCES' && err.code !== 'EPERM';
    }
    if (readable) return;
    const r = runCli(dir, ['--report', reportPath, '--base', base]);
    assert.equal(r.status, 2, r.stdout + r.stderr);
    assert.doesNotMatch(r.stderr, /at Object\.readFileSync/);
    assert.doesNotMatch(r.stderr, /Node\.js v/);
  } finally {
    try { fs.chmodSync(reportPath, 0o600); } catch (_) { /* restore before cleanup */ }
  }
});

t('CLI empty inline flag values exit 2', () => {
  const { dir, base, head } = makeRepo();
  for (const args of [
    ['--report=', '--base', base],
    ['--report', '-', '--base='],
    ['--report', '-', '--base', base, '--repo='],
    ['--report', '-', '--base', base, '--ledger='],
  ]) {
    const r = spawnSync(process.execPath, [CLI, ...args], {
      encoding: 'utf8',
      cwd: dir,
      input: honestReport(head),
    });
    assert.equal(r.status, 2, `${args.join(' ')}\n${r.stdout}${r.stderr}`);
    assert.match(r.stderr, /Missing value for/);
  }
});

t('CLI explicit missing --ledger exits 2 without ledger claims', () => {
  const { dir, base, head } = makeRepo();
  const md = [`commit ${head}`, 'VERIFY: PASS'].join('\n');
  const r = runCli(dir, ['--report', '-', '--base', base, '--ledger', path.join(dir, 'no-such-ledger.json')], md);
  assert.equal(r.status, 2, r.stdout + r.stderr);
  assert.match(r.stderr, /ledger/i);
});

t('CLI space-only changed filename counts toward diff --stat', () => {
  const { dir, base } = makeRepo();
  fs.writeFileSync(path.join(dir, '   '), 'space\n');
  git(dir, ['add', '--', '   ']);
  git(dir, ['commit', '-m', 'space-only']);
  const head = git(dir, ['rev-parse', 'HEAD']).trim();
  const md = [`commit ${head}`, 'VERIFY: PASS', '2 files changed'].join('\n');
  const r = runCli(dir, ['--report', '-', '--base', base], md);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /REPORT-CHECK: PASS/);
});

t('CLI unrelated --base exits 2 without a stack trace', () => {
  const { dir, head } = makeRepo();
  git(dir, ['checkout', '--orphan', 'orphan']);
  git(dir, ['rm', '-rf', '.']);
  fs.writeFileSync(path.join(dir, 'orphan.txt'), 'z\n');
  git(dir, ['add', 'orphan.txt']);
  git(dir, ['commit', '-m', 'orphan']);
  const orphan = git(dir, ['rev-parse', 'HEAD']).trim();
  git(dir, ['checkout', '--detach', head]);
  const r = runCli(dir, ['--report', '-', '--base', orphan], honestReport(head));
  assert.equal(r.status, 2, r.stdout + r.stderr);
  assert.doesNotMatch(r.stderr, /at git /);
  assert.doesNotMatch(r.stderr, /Node\.js v/);
});

after(() => {
  for (const dir of temps) fs.rmSync(dir, { recursive: true, force: true });
  console.log(`Passed: ${passed}, Failed: ${failed}`);
});
