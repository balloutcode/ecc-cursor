'use strict';

/** Pure report-claim extraction and verification. Callers pass git/ledger facts. */

const CLEAN_NEGATION = /(?:не\s+пуст|не\s+чист|not\s+empty|not\s+clean|\bunclean\b|non-empty|\bdirty\b)/i;
const STATUS_CTX = /(?:git\s+status(?:\s+--porcelain)?|porcelain|working\s+tree)/i;
const CLEAN_WORD = /(?:^|[^A-Za-zА-Яа-яЁё])(?:пуст|чист|empty|clean)(?:$|[^A-Za-zА-Яа-яЁё])/i;

function claimsCleanFromText(text) {
  for (const line of String(text || '').split(/\n/)) {
    if (!STATUS_CTX.test(line) || CLEAN_NEGATION.test(line)) continue;
    if (CLEAN_WORD.test(line)) return true;
  }
  return false;
}

function detailsClaimClean(details) {
  const d = String(details || '').trim();
  if (!d || /\bdirty\b/i.test(d)) return false;
  return /^clean\b/i.test(d);
}

function parseGitStatusRows(text) {
  const rows = [];
  for (const m of String(text || '').matchAll(/\|[ \t]*git-status[ \t]*\|[ \t]*([^|\r\n]*)\|[ \t]*([^|\r\n]*)/gi)) {
    rows.push({
      status: String(m[1] || '').trim().toLowerCase(),
      details: String(m[2] || '').trim(),
    });
  }
  return rows;
}

function parseCountToken(token) {
  return token === '?' ? null : +token;
}

function extractReportClaims(markdown) {
  const text = String(markdown || '');
  const shas = [...new Set((text.match(/\b[0-9a-f]{40}\b/gi) || []).map(s => s.toLowerCase()))];
  const verifyHits = [...text.matchAll(/VERIFY:\s*(PASS|FAIL)\b/gi)].map(m => m[1].toUpperCase());
  const verifySummaries = {
    verify: verifyHits.includes('FAIL') ? 'FAIL' : (verifyHits.includes('PASS') ? 'PASS' : null),
    verifyHits,
    tests: null,
    testsRows: [],
    bundleDiff: null,
    bundleDiffRows: [],
  };

  for (const m of text.matchAll(/\|[ \t]*tests[ \t]*\|[ \t]*([^|\r\n]*)\|[ \t]*([^|\r\n]*)/gi)) {
    const status = String(m[1] || '').trim().toLowerCase();
    const details = String(m[2] || '');
    const nums = details.match(/files\s+(\d+|\?);\s*passed\s+(\d+|\?);\s*failed\s+(\d+)/i);
    const failedFallback = details.match(/\bfailed\s+(\d+)/i);
    const row = {
      status,
      files: nums ? parseCountToken(nums[1]) : null,
      passed: nums ? parseCountToken(nums[2]) : null,
      failed: nums ? +nums[3] : (failedFallback ? +failedFallback[1] : null),
    };
    verifySummaries.testsRows.push(row);
    if (!verifySummaries.tests && (nums || row.failed != null)) {
      verifySummaries.tests = { files: row.files, passed: row.passed, failed: row.failed };
    }
  }

  for (const m of text.matchAll(/\|[ \t]*bundle-diff[ \t]*\|[ \t]*([^|\r\n]*)\|[ \t]*([^|\r\n]*)/gi)) {
    const status = String(m[1] || '').trim().toLowerCase();
    const details = String(m[2] || '');
    const counts = details.match(/\+(\d+)\s+-(\d+)\s+~(\d+)/);
    const modeM = details.match(/\(mode\s+([a-z]+)\)/i) || details.match(/\bmode\s+([a-z]+)\b/i);
    const row = {
      status,
      added: counts ? +counts[1] : null,
      removed: counts ? +counts[2] : null,
      changed: counts ? +counts[3] : null,
      mode: modeM ? modeM[1].toLowerCase() : null,
    };
    verifySummaries.bundleDiffRows.push(row);
    if (!verifySummaries.bundleDiff && counts) {
      verifySummaries.bundleDiff = { added: row.added, removed: row.removed, changed: row.changed };
    }
  }

  const ledger = {};
  const entriesHits = [...text.matchAll(/\bentries=(\d+)/g)].map(m => +m[1]);
  const reviewsHits = [...text.matchAll(/\breviews=(\d+)/g)].map(m => +m[1]);
  const cleanHits = [...text.matchAll(/\bclean=(\d+)/g)].map(m => +m[1]);
  if (entriesHits.length) ledger.entries = entriesHits[0];
  if (reviewsHits.length) ledger.reviews = reviewsHits[0];
  if (cleanHits.length) ledger.clean = cleanHits[0];

  const diffMatches = [...text.matchAll(/\b(\d+)\s+files? changed\b/gi)];
  const diffStatFilesAll = diffMatches.map(m => +m[1]);
  const gitStatusRows = parseGitStatusRows(text);
  let claimsCleanStatus = claimsCleanFromText(text);
  for (const row of gitStatusRows) {
    if (row.status === 'ok' && detailsClaimClean(row.details)) claimsCleanStatus = true;
  }

  return {
    shas,
    verifySummaries,
    ledger: Object.keys(ledger).length ? ledger : null,
    ledgerHits: (entriesHits.length || reviewsHits.length || cleanHits.length)
      ? { entries: entriesHits, reviews: reviewsHits, clean: cleanHits }
      : null,
    diffStatFiles: diffStatFilesAll.length ? diffStatFilesAll[diffStatFilesAll.length - 1] : null,
    diffStatFilesAll,
    claimsCleanStatus,
    gitStatusRows,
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
  const testsRows = Array.isArray(vs.testsRows) && vs.testsRows.length
    ? vs.testsRows
    : (vs.tests ? [vs.tests] : []);
  const bundleRows = Array.isArray(vs.bundleDiffRows) && vs.bundleDiffRows.length
    ? vs.bundleDiffRows
    : (vs.bundleDiff ? [{ ...vs.bundleDiff, status: 'ok', mode: null }] : []);
  if (vs.verify || testsRows.length || bundleRows.length || (vs.verifyHits && vs.verifyHits.length)) {
    checkedCount += 1;
    if (vs.verify === 'FAIL' || (vs.verifyHits || []).includes('FAIL')) {
      miss('verify', 'VERIFY: FAIL', 'VERIFY: PASS');
    }
    for (const row of testsRows) {
      if (row.status !== undefined && row.status !== 'ok') miss('verify', `tests status ${row.status}`, 'ok');
      if (row.failed > 0) miss('verify', `failed ${row.failed}`, 'VERIFY: PASS');
    }
    for (const row of bundleRows) {
      if (row.status !== undefined && row.status !== 'ok') miss('bundle-diff', row.status, 'ok');
      const added = Number(row.added) || 0;
      const removed = Number(row.removed) || 0;
      const changed = Number(row.changed) || 0;
      if (row.mode !== 'allow' && (added || removed || changed)) {
        miss('bundle-diff', `+${added} -${removed} ~${changed}`, '+0 -0 ~0');
      }
    }
  }

  if (c.ledger || c.ledgerHits) {
    checkedCount += 1;
    const got = a.ledger || {};
    const hits = c.ledgerHits || {};
    for (const key of ['entries', 'reviews', 'clean']) {
      const claimed = Array.isArray(hits[key]) && hits[key].length
        ? hits[key]
        : (c.ledger && c.ledger[key] != null ? [c.ledger[key]] : []);
      for (const value of claimed) {
        if (Number(value) !== Number(got[key])) {
          miss(`ledger.${key}`, value, got[key]);
        }
      }
    }
  }

  const diffClaims = Array.isArray(c.diffStatFilesAll) && c.diffStatFilesAll.length
    ? c.diffStatFilesAll
    : (c.diffStatFiles != null ? [c.diffStatFiles] : []);
  if (diffClaims.length) {
    checkedCount += 1;
    for (const claimed of diffClaims) {
      if (Number(claimed) !== Number(a.changedFilesCount)) {
        miss('diffStatFiles', claimed, a.changedFilesCount);
      }
    }
  }

  const gitStatusRows = Array.isArray(c.gitStatusRows) ? c.gitStatusRows : [];
  if (gitStatusRows.length) {
    checkedCount += 1;
    for (const row of gitStatusRows) {
      if (row.status !== 'ok') miss('git-status', row.status || '(blank)', 'ok');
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
