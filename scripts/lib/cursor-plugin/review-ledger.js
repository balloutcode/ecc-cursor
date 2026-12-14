'use strict';

const fs = require('fs');
const path = require('path');

const STAGES = new Set(['review', 'final', 'second-opinion']);
const VERDICTS = new Set(['findings', 'clean']);
const CLASSES = new Set(['bug', 'false-positive', 'miss', 'wrong-fact', 'branch-rule']);
const SEVERITIES = new Set(['high', 'medium', 'low']);
const STATUSES = new Set(['open', 'closed', 'rejected']);
const SHA_RE = /^[0-9a-f]{40}$/;

const REVIEW_KEYS = new Set(['id', 'branch', 'phase', 'stage', 'round', 'reviewer', 'verdict']);
const ENTRY_KEYS = new Set([
  'id', 'branch', 'phase', 'stage', 'round', 'reviewer',
  'class', 'severity', 'status', 'closedBy', 'text',
]);
const DOC_KEYS = new Set(['version', 'comment', 'reviews', 'entries']);

function reviewKey(r) {
  return `${r.branch}\0${r.phase}\0${r.stage}\0${r.round}\0${r.reviewer}`;
}

function formatReviewKeyForError(rk) {
  return rk.replace(/\0/g, '/');
}

function loadLedger(filePath) {
  const raw = fs.readFileSync(filePath, 'utf8');
  return JSON.parse(raw);
}

function unknownFields(obj, allowed, prefix) {
  const errors = [];
  for (const k of Object.keys(obj)) {
    if (!allowed.has(k)) errors.push(`${prefix}: unknown field "${k}"`);
  }
  return errors;
}

function validateLedger(doc) {
  const errors = [];
  if (!doc || typeof doc !== 'object' || Array.isArray(doc)) {
    return ['ledger root must be a JSON object'];
  }
  errors.push(...unknownFields(doc, DOC_KEYS, 'ledger'));
  if (doc.version !== 1) errors.push(`version must be 1 (got ${JSON.stringify(doc.version)})`);
  if (typeof doc.comment !== 'string' || !doc.comment.trim()) {
    errors.push('comment must be a non-empty string');
  }
  if (!Array.isArray(doc.reviews)) errors.push('reviews must be an array');
  if (!Array.isArray(doc.entries)) errors.push('entries must be an array');
  if (errors.length) return errors;

  const reviewIds = new Set();
  const reviewsByKey = new Map();
  for (let i = 0; i < doc.reviews.length; i += 1) {
    const r = doc.reviews[i];
    const p = `reviews[${i}]`;
    if (!r || typeof r !== 'object' || Array.isArray(r)) {
      errors.push(`${p}: must be an object`);
      continue;
    }
    errors.push(...unknownFields(r, REVIEW_KEYS, p));
    if (typeof r.id !== 'string' || !r.id.trim()) errors.push(`${p}: id required`);
    if (reviewIds.has(r.id)) errors.push(`duplicate review id: ${r.id}`);
    reviewIds.add(r.id);
    for (const f of ['branch', 'phase', 'reviewer']) {
      if (typeof r[f] !== 'string' || !r[f].trim()) errors.push(`${p}: ${f} required`);
    }
    if (!STAGES.has(r.stage)) errors.push(`${p}: invalid stage ${JSON.stringify(r.stage)}`);
    if (!Number.isInteger(r.round) || r.round < 1) {
      errors.push(`${p}: round must be integer >= 1`);
    }
    if (!VERDICTS.has(r.verdict)) errors.push(`${p}: invalid verdict ${JSON.stringify(r.verdict)}`);
    const rk = reviewKey(r);
    if (reviewsByKey.has(rk)) {
      errors.push(`${p}: duplicate review key ${formatReviewKeyForError(rk)}`);
    } else {
      reviewsByKey.set(rk, r);
    }
  }

  const entryIds = new Set();
  const findingsByReviewKey = new Map();
  for (let i = 0; i < doc.entries.length; i += 1) {
    const e = doc.entries[i];
    const p = `entries[${i}]`;
    if (!e || typeof e !== 'object' || Array.isArray(e)) {
      errors.push(`${p}: must be an object`);
      continue;
    }
    errors.push(...unknownFields(e, ENTRY_KEYS, p));
    if (typeof e.id !== 'string' || !e.id.trim()) errors.push(`${p}: id required`);
    if (entryIds.has(e.id)) errors.push(`duplicate entry id: ${e.id}`);
    entryIds.add(e.id);
    for (const f of ['branch', 'phase', 'reviewer']) {
      if (typeof e[f] !== 'string' || !e[f].trim()) errors.push(`${p}: ${f} required`);
    }
    if (!STAGES.has(e.stage)) errors.push(`${p}: invalid stage ${JSON.stringify(e.stage)}`);
    if (!Number.isInteger(e.round) || e.round < 1) {
      errors.push(`${p}: round must be integer >= 1`);
    }
    if (!CLASSES.has(e.class)) errors.push(`${p}: invalid class ${JSON.stringify(e.class)}`);
    if (!SEVERITIES.has(e.severity)) {
      errors.push(`${p}: invalid severity ${JSON.stringify(e.severity)}`);
    }
    if (!STATUSES.has(e.status)) errors.push(`${p}: invalid status ${JSON.stringify(e.status)}`);
    if (typeof e.text !== 'string' || !e.text.trim()) {
      errors.push(`${p}: text required`);
    } else if (e.text.length > 140) {
      errors.push(`${p}: text exceeds 140 characters`);
    }
    if (e.status === 'closed') {
      if (typeof e.closedBy !== 'string' || !SHA_RE.test(e.closedBy)) {
        errors.push(`${p}: closed requires 40-char lowercase hex closedBy`);
      }
    } else if (e.closedBy !== null) {
      errors.push(`${p}: open/rejected must have closedBy null`);
    }

    const rk = reviewKey(e);
    if (!findingsByReviewKey.has(rk)) findingsByReviewKey.set(rk, []);
    findingsByReviewKey.get(rk).push(e);
  }

  for (const [rk, entries] of findingsByReviewKey) {
    const review = reviewsByKey.get(rk);
    if (!review) {
      errors.push(`entries without matching review: ${formatReviewKeyForError(rk)}`);
      continue;
    }
    if (review && review.verdict === 'clean' && entries.length > 0) {
      errors.push(`review ${review.id} verdict clean but ${entries.length} finding(s)`);
    }
  }

  for (const r of doc.reviews) {
    if (!r || typeof r !== 'object' || Array.isArray(r)) continue;
    if (r.verdict === 'findings') {
      const rk = reviewKey(r);
      const entries = findingsByReviewKey.get(rk) || [];
      if (entries.length === 0) {
        errors.push(`review ${r.id} verdict findings but no entries`);
      }
    }
  }

  return errors;
}

function isLedgerRecord(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

function ledgerReviews(doc) {
  if (!isLedgerRecord(doc)) return [];
  return Array.isArray(doc.reviews) ? doc.reviews : [];
}

function ledgerEntries(doc) {
  if (!isLedgerRecord(doc)) return [];
  return Array.isArray(doc.entries) ? doc.entries : [];
}

function emptySummarize() {
  return {
    entryTotal: 0,
    byClass: Object.fromEntries([...CLASSES].map(c => [c, 0])),
    byPhase: Object.create(null),
    byStatus: Object.fromEntries([...STATUSES].map(s => [s, 0])),
    reviewTotal: 0,
    reviewClean: 0,
    findingsPerReview: [],
  };
}

function summarize(doc) {
  if (!isLedgerRecord(doc)) return emptySummarize();

  const byClass = Object.fromEntries([...CLASSES].map(c => [c, 0]));
  const byPhase = Object.create(null);
  const byStatus = Object.fromEntries([...STATUSES].map(s => [s, 0]));
  let reviewTotal = 0;
  let reviewClean = 0;

  for (const r of ledgerReviews(doc)) {
    if (!isLedgerRecord(r)) continue;
    reviewTotal += 1;
    if (r.verdict === 'clean') reviewClean += 1;
  }

  const findingsPerReview = Object.create(null);
  let entryTotal = 0;
  for (const e of ledgerEntries(doc)) {
    if (!isLedgerRecord(e)) continue;
    entryTotal += 1;
    if (CLASSES.has(e.class)) byClass[e.class] += 1;
    byPhase[e.phase] = (byPhase[e.phase] || 0) + 1;
    if (STATUSES.has(e.status)) byStatus[e.status] += 1;
    const rk = reviewKey(e);
    findingsPerReview[rk] = (findingsPerReview[rk] || 0) + 1;
  }

  const findingsCounts = Object.values(findingsPerReview);

  return {
    entryTotal,
    byClass,
    byPhase,
    byStatus,
    reviewTotal,
    reviewClean,
    findingsPerReview: findingsCounts,
  };
}

function formatSummaryLine(s) {
  const classParts = Object.entries(s.byClass)
    .filter(([, n]) => n > 0)
    .map(([k, n]) => `${k}=${n}`)
    .join(' ');
  const phaseParts = Object.entries(s.byPhase)
    .map(([k, n]) => `${k}=${n}`)
    .join(' ');
  const statusParts = Object.entries(s.byStatus)
    .filter(([, n]) => n > 0)
    .map(([k, n]) => `${k}=${n}`)
    .join(' ');
  const fpr = s.findingsPerReview.length
    ? s.findingsPerReview.join(',')
    : '';
  return [
    `entries=${s.entryTotal}`,
    `class: ${classParts}`,
    `phase: ${phaseParts}`,
    `status: ${statusParts}`,
    `reviews=${s.reviewTotal} clean=${s.reviewClean}`,
    `findings-per-review=[${fpr}]`,
  ].join('; ');
}

const DEFAULT_LEDGER_REL = 'cursor-plugin/maps/review-ledger.json';

function defaultLedgerPath(repoRoot) {
  return path.join(repoRoot || path.resolve(__dirname, '..', '..', '..'), DEFAULT_LEDGER_REL);
}

module.exports = {
  loadLedger,
  validateLedger,
  summarize,
  formatSummaryLine,
  defaultLedgerPath,
  STAGES,
  VERDICTS,
  CLASSES,
  SEVERITIES,
  STATUSES,
  reviewKey,
};
