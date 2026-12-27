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

t('verifyReportClaims accepts a matching report', () => {
  const r = verifyReportClaims(extractReportClaims(sampleReport()), actualOk());
  assert.equal(r.ok, true);
  assert.ok(r.checkedCount > 0);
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

after(() => {
  for (const dir of temps) fs.rmSync(dir, { recursive: true, force: true });
  console.log(`Passed: ${passed}, Failed: ${failed}`);
});
