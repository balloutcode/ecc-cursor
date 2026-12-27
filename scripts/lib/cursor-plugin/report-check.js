'use strict';

/** Pure report-claim extraction and verification. Callers pass git/ledger facts. */

function extractReportClaims(markdown) {
  const text = String(markdown || '');
  const shas = [...new Set((text.match(/\b[0-9a-f]{40}\b/gi) || []).map(s => s.toLowerCase()))];
  const verifySummaries = { verify: null, tests: null, bundleDiff: null };
  if (/VERIFY:\s*FAIL\b/.test(text)) verifySummaries.verify = 'FAIL';
  else if (/VERIFY:\s*PASS\b/.test(text)) verifySummaries.verify = 'PASS';
  const tests = text.match(/\|\s*tests\s*\|\s*[^|]*\|\s*[^|]*files\s+(\d+);\s*passed\s+(\d+);\s*failed\s+(\d+)/i);
  if (tests) verifySummaries.tests = { files: +tests[1], passed: +tests[2], failed: +tests[3] };
  const bundle = text.match(/\|\s*bundle-diff\s*\|\s*[^|]*\|\s*\+(\d+)\s+-(\d+)\s+~(\d+)/i);
  if (bundle) verifySummaries.bundleDiff = { added: +bundle[1], removed: +bundle[2], changed: +bundle[3] };

  const ledger = {};
  const entries = text.match(/\bentries=(\d+)/);
  const reviews = text.match(/\breviews=(\d+)/);
  const clean = text.match(/\bclean=(\d+)/);
  if (entries) ledger.entries = +entries[1];
  if (reviews) ledger.reviews = +reviews[1];
  if (clean) ledger.clean = +clean[1];

  const diffMatches = [...text.matchAll(/\b(\d+)\s+files? changed\b/gi)];
  const claimsCleanStatus = /git status(?:\s+--porcelain)?[^\n]{0,80}(?:пуст|empty|clean|чист)/i.test(text)
    || /(?:porcelain|working tree)[^\n]{0,40}(?:пуст|empty|clean|чист)/i.test(text);

  return {
    shas,
    verifySummaries,
    ledger: Object.keys(ledger).length ? ledger : null,
    diffStatFiles: diffMatches.length ? +diffMatches[diffMatches.length - 1][1] : null,
    claimsCleanStatus,
  };
}

function verifyReportClaims(claims, actual, options = {}) {
  const c = claims || {};
  const a = actual || {};
  const mismatches = [];
  let checkedCount = 0;
  const head = String(a.head || '').toLowerCase();
  const base = String(a.base || '').toLowerCase();
  const known = a.commits || {};
  const miss = (field, claimed, got) => mismatches.push({ field, claimed, actual: got });

  for (const sha of c.shas || []) {
    checkedCount += 1;
    const info = known[sha] || {};
    if (!(sha === base || (info.exists && (info.ancestor || sha === head)))) {
      miss('sha', sha, info.exists ? 'not ancestor of HEAD' : 'missing commit');
    }
  }

  const vs = c.verifySummaries || {};
  if (vs.verify || vs.tests) {
    checkedCount += 1;
    if (vs.verify === 'FAIL' || (vs.tests && vs.tests.failed > 0)) {
      miss('verify', vs.verify === 'FAIL' ? 'VERIFY: FAIL' : `failed ${vs.tests.failed}`, 'VERIFY: PASS');
    }
  }

  if (c.ledger) {
    checkedCount += 1;
    const got = a.ledger || {};
    for (const key of ['entries', 'reviews', 'clean']) {
      if (c.ledger[key] != null && Number(c.ledger[key]) !== Number(got[key])) {
        miss(`ledger.${key}`, c.ledger[key], got[key]);
      }
    }
  }

  if (c.diffStatFiles != null) {
    checkedCount += 1;
    if (Number(c.diffStatFiles) !== Number(a.changedFilesCount)) {
      miss('diffStatFiles', c.diffStatFiles, a.changedFilesCount);
    }
  }

  if (c.claimsCleanStatus) {
    checkedCount += 1;
    if (a.isClean !== true) miss('git-status', 'clean', 'dirty');
  }

  if (checkedCount === 0 && !options.allowEmpty) {
    miss('claims', 'none', 'no verifiable claims found');
  }
  return { ok: mismatches.length === 0, checkedCount, mismatches };
}

function formatReportCheck(result) {
  const r = result || { ok: false, checkedCount: 0, mismatches: [] };
  const lines = [`report-check: checked=${r.checkedCount}`];
  for (const m of r.mismatches || []) {
    lines.push(`- ${m.field}: claimed=${JSON.stringify(m.claimed)} actual=${JSON.stringify(m.actual)}`);
  }
  lines.push(r.ok ? 'REPORT-CHECK: PASS' : 'REPORT-CHECK: FAIL');
  return lines.join('\n');
}

module.exports = { extractReportClaims, verifyReportClaims, formatReportCheck };
