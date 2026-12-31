/**
 * Review ledger validation, summarize, phase check, and repo ledger smoke tests.
 *
 * Run with: node tests/cursor-plugin/review-ledger.test.js
 */

'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const {
  loadLedger,
  validateLedger,
  summarize,
  formatSummaryLine,
  defaultLedgerPath,
} = require('../../scripts/lib/cursor-plugin/review-ledger');
const { runVerify, CORE_STEP_IDS } = require('../../scripts/lib/cursor-plugin/verify');
const ledgerPhaseCheck = require('../../scripts/lib/cursor-plugin/phase-checks/review-ledger');

const REPO_ROOT = path.resolve(__dirname, '..', '..');
const LEDGER_CLI = path.join(REPO_ROOT, 'scripts', 'cursor-plugin', 'review-ledger.js');
const REPO_LEDGER = path.join(REPO_ROOT, 'cursor-plugin', 'maps', 'review-ledger.json');
const AGENT_RULES = path.join(REPO_ROOT, 'docs', 'cursor-plugin', 'AGENT-RULES.md');

function isRecord(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

function repoCounters() {
  const raw = JSON.parse(fs.readFileSync(REPO_LEDGER, 'utf8'));
  const reviews = Array.isArray(raw.reviews) ? raw.reviews : [];
  const entries = Array.isArray(raw.entries) ? raw.entries : [];
  let reviewTotal = 0;
  let clean = 0;
  for (let i = 0; i < reviews.length; i += 1) {
    const row = reviews[i];
    if (!isRecord(row)) continue;
    reviewTotal += 1;
    if (row.verdict === 'clean') clean += 1;
  }
  const classNames = ['bug', 'false-positive', 'miss', 'wrong-fact', 'branch-rule'];
  const statusNames = ['open', 'closed', 'rejected'];
  const byClass = {};
  const byStatus = {};
  for (let i = 0; i < classNames.length; i += 1) byClass[classNames[i]] = 0;
  for (let i = 0; i < statusNames.length; i += 1) byStatus[statusNames[i]] = 0;
  const byPhase = Object.create(null);
  const per = new Map();
  let entryTotal = 0;
  let closed = 0;
  for (let i = 0; i < entries.length; i += 1) {
    const row = entries[i];
    if (!isRecord(row)) continue;
    entryTotal += 1;
    if (Object.prototype.hasOwnProperty.call(byClass, row.class)) byClass[row.class] += 1;
    byPhase[row.phase] = (byPhase[row.phase] || 0) + 1;
    if (Object.prototype.hasOwnProperty.call(byStatus, row.status)) byStatus[row.status] += 1;
    if (row.status === 'closed') closed += 1;
    const key = [row.branch, row.phase, row.stage, row.round, row.reviewer].join('\0');
    per.set(key, (per.get(key) || 0) + 1);
  }
  return {
    reviews: reviewTotal,
    clean,
    entries: entryTotal,
    closed,
    byClass,
    byPhase,
    byStatus,
    findingsPerReview: Array.from(per.values()),
  };
}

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

function withTempLedger(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ecc-ledger-test-'));
  const file = path.join(dir, 'review-ledger.json');
  try {
    return fn(file);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function minimalValid() {
  return {
    version: 1,
    comment: 'test ledger',
    reviews: [{
      id: 'R1',
      branch: 'b',
      phase: 'harness',
      stage: 'review',
      round: 1,
      reviewer: 'grok-4.7 high',
      verdict: 'findings',
    }],
    entries: [{
      id: 'E1',
      branch: 'b',
      phase: 'harness',
      stage: 'review',
      round: 1,
      reviewer: 'grok-4.7 high',
      class: 'bug',
      severity: 'low',
      status: 'closed',
      closedBy: 'a'.repeat(40),
      text: 'sample finding',
    }],
  };
}

function writeLedger(file, doc) {
  fs.writeFileSync(file, `${JSON.stringify(doc)}\n`);
}

function withRepoRoot(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ecc-ledger-test-'));
  try {
    return fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function writeRepoLedger(dir, contents) {
  const maps = path.join(dir, 'cursor-plugin', 'maps');
  fs.mkdirSync(maps, { recursive: true });
  const body = typeof contents === 'string' ? contents : `${JSON.stringify(contents)}\n`;
  fs.writeFileSync(path.join(maps, 'review-ledger.json'), body);
}

function runTests() {
  console.log('\n=== Testing review ledger ===\n');
  let passed = 0;
  let failed = 0;
  const check = (name, fn) => {
    if (test(name, fn)) passed += 1;
    else failed += 1;
  };

  check('validateLedger accepts minimal valid doc', () => {
    withTempLedger(file => {
      writeLedger(file, minimalValid());
      const errors = validateLedger(loadLedger(file));
      assert.deepStrictEqual(errors, []);
    });
  });

  check('validateLedger rejects unknown top-level field', () => {
    const doc = minimalValid();
    doc.extra = 1;
    assert.ok(validateLedger(doc).some(e => /unknown field "extra"/.test(e)));
  });

  check('validateLedger rejects invalid class value', () => {
    const doc = minimalValid();
    doc.entries[0].class = 'oops';
    assert.ok(validateLedger(doc).some(e => /invalid class/.test(e)));
  });

  check('validateLedger rejects invalid status', () => {
    const doc = minimalValid();
    doc.entries[0].status = 'pending';
    assert.ok(validateLedger(doc).some(e => /invalid status/.test(e)));
  });

  check('validateLedger rejects open with closedBy set', () => {
    const doc = minimalValid();
    doc.entries[0].status = 'open';
    doc.entries[0].closedBy = 'b'.repeat(40);
    assert.ok(validateLedger(doc).some(e => /open\/rejected must have closedBy null/.test(e)));
  });

  check('validateLedger rejects rejected with closedBy set', () => {
    const doc = minimalValid();
    doc.entries[0].status = 'rejected';
    doc.entries[0].closedBy = 'b'.repeat(40);
    assert.ok(validateLedger(doc).some(e => /open\/rejected must have closedBy null/.test(e)));
  });

  check('validateLedger rejects closedBy with 39-char sha', () => {
    const doc = minimalValid();
    doc.entries[0].closedBy = 'a'.repeat(39);
    assert.ok(validateLedger(doc).some(e => /40-char lowercase hex closedBy/.test(e)));
  });

  check('validateLedger rejects closedBy with 41-char sha', () => {
    const doc = minimalValid();
    doc.entries[0].closedBy = 'a'.repeat(41);
    assert.ok(validateLedger(doc).some(e => /40-char lowercase hex closedBy/.test(e)));
  });

  check('validateLedger rejects closedBy with 40-char non-hex g', () => {
    const doc = minimalValid();
    doc.entries[0].closedBy = 'g'.repeat(40);
    assert.ok(validateLedger(doc).some(e => /40-char lowercase hex closedBy/.test(e)));
  });

  check('validateLedger rejects closedBy with 40-char uppercase Z', () => {
    const doc = minimalValid();
    doc.entries[0].closedBy = 'Z'.repeat(40);
    assert.ok(validateLedger(doc).some(e => /40-char lowercase hex closedBy/.test(e)));
  });

  check('validateLedger rejects closedBy with 40-char uppercase A', () => {
    const doc = minimalValid();
    doc.entries[0].closedBy = 'A'.repeat(40);
    assert.ok(validateLedger(doc).some(e => /40-char lowercase hex closedBy/.test(e)));
  });

  check('validateLedger rejects version other than 1', () => {
    const doc = minimalValid();
    doc.version = 2;
    assert.ok(validateLedger(doc).some(e => /version must be 1/.test(e)));
  });

  check('validateLedger rejects invalid stage on review', () => {
    const doc = minimalValid();
    doc.reviews[0].stage = 'draft';
    assert.ok(validateLedger(doc).some(e => /reviews\[0\]: invalid stage/.test(e)));
  });

  check('validateLedger rejects invalid stage on entry', () => {
    const doc = minimalValid();
    doc.entries[0].stage = 'draft';
    assert.ok(validateLedger(doc).some(e => /entries\[0\]: invalid stage/.test(e)));
  });

  check('validateLedger rejects round < 1 on review', () => {
    const doc = minimalValid();
    doc.reviews[0].round = 0;
    assert.ok(validateLedger(doc).some(e => /reviews\[0\]: round must be integer >= 1/.test(e)));
  });

  check('validateLedger rejects round < 1 on entry', () => {
    const doc = minimalValid();
    doc.entries[0].round = 0;
    assert.ok(validateLedger(doc).some(e => /entries\[0\]: round must be integer >= 1/.test(e)));
  });

  check('validateLedger rejects invalid verdict', () => {
    const doc = minimalValid();
    doc.reviews[0].verdict = 'maybe';
    assert.ok(validateLedger(doc).some(e => /invalid verdict/.test(e)));
  });

  check('validateLedger rejects invalid severity', () => {
    const doc = minimalValid();
    doc.entries[0].severity = 'critical';
    assert.ok(validateLedger(doc).some(e => /invalid severity/.test(e)));
  });

  check('validateLedger rejects text longer than 140 characters', () => {
    const doc = minimalValid();
    doc.entries[0].text = 'x'.repeat(141);
    assert.ok(validateLedger(doc).some(e => /text exceeds 140/.test(e)));
  });

  check('validateLedger rejects duplicate review id', () => {
    const doc = minimalValid();
    doc.reviews.push({ ...doc.reviews[0], verdict: 'clean' });
    assert.ok(validateLedger(doc).some(e => /duplicate review id/.test(e)));
  });

  check('validateLedger rejects duplicate review key', () => {
    const doc = minimalValid();
    doc.reviews.push({
      id: 'R2',
      branch: 'b',
      phase: 'harness',
      stage: 'review',
      round: 1,
      reviewer: 'grok-4.7 high',
      verdict: 'clean',
    });
    assert.ok(validateLedger(doc).some(e => /duplicate review key/.test(e)));
  });

  check('validateLedger rejects unknown field on review', () => {
    const doc = minimalValid();
    doc.reviews[0].note = 'extra';
    assert.ok(validateLedger(doc).some(e => /reviews\[0\]: unknown field "note"/.test(e)));
  });

  check('validateLedger rejects unknown field on entry', () => {
    const doc = minimalValid();
    doc.entries[0].note = 'extra';
    assert.ok(validateLedger(doc).some(e => /entries\[0\]: unknown field "note"/.test(e)));
  });

  check('validateLedger rejects non-integer round 1.5 on review', () => {
    const doc = minimalValid();
    doc.reviews[0].round = 1.5;
    assert.ok(validateLedger(doc).some(e => /reviews\[0\]: round must be integer >= 1/.test(e)));
  });

  check('validateLedger rejects non-integer round 1.5 on entry', () => {
    const doc = minimalValid();
    doc.entries[0].round = 1.5;
    assert.ok(validateLedger(doc).some(e => /entries\[0\]: round must be integer >= 1/.test(e)));
  });

  check('validateLedger rejects entry when phase does not match any review', () => {
    const doc = minimalValid();
    doc.entries[0].phase = 'other-phase';
    assert.ok(validateLedger(doc).some(e => /without matching review/.test(e)));
  });

  check('validateLedger rejects non-object review element', () => {
    const doc = minimalValid();
    doc.reviews[0] = null;
    assert.ok(validateLedger(doc).some(e => /reviews\[0\]: must be an object/.test(e)));
  });

  check('validateLedger rejects non-object entry element', () => {
    const doc = minimalValid();
    doc.entries[0] = 'not-an-object';
    assert.ok(validateLedger(doc).some(e => /entries\[0\]: must be an object/.test(e)));
  });

  check('validateLedger rejects duplicate entry id', () => {
    const doc = minimalValid();
    doc.entries.push({ ...doc.entries[0], text: 'other text duplicate id' });
    assert.ok(validateLedger(doc).some(e => /duplicate entry id/.test(e)));
  });

  check('validateLedger rejects closed without closedBy', () => {
    const doc = minimalValid();
    doc.entries[0].closedBy = null;
    assert.ok(validateLedger(doc).some(e => /closed requires/.test(e)));
  });

  check('validateLedger rejects open without closedBy key', () => {
    const doc = minimalValid();
    doc.entries[0].status = 'open';
    delete doc.entries[0].closedBy;
    assert.ok(validateLedger(doc).some(e => /open\/rejected must have closedBy null/.test(e)));
  });

  check('validateLedger rejects rejected without closedBy key', () => {
    const doc = minimalValid();
    doc.entries[0].status = 'rejected';
    delete doc.entries[0].closedBy;
    assert.ok(validateLedger(doc).some(e => /open\/rejected must have closedBy null/.test(e)));
  });

  check('validateLedger rejects closed without closedBy key', () => {
    const doc = minimalValid();
    delete doc.entries[0].closedBy;
    assert.ok(validateLedger(doc).some(e => /closed requires/.test(e)));
  });

  check('validateLedger accepts open and rejected with closedBy null', () => {
    for (const status of ['open', 'rejected']) {
      const doc = minimalValid();
      doc.entries[0].status = status;
      doc.entries[0].closedBy = null;
      assert.deepStrictEqual(validateLedger(doc), [], status);
    }
  });

  check('validateLedger rejects non-null closedBy on every status', () => {
    const cases = [
      ['open', undefined, /open\/rejected must have closedBy null/],
      ['open', '', /open\/rejected must have closedBy null/],
      ['open', 0, /open\/rejected must have closedBy null/],
      ['rejected', undefined, /open\/rejected must have closedBy null/],
      ['rejected', '', /open\/rejected must have closedBy null/],
      ['rejected', 0, /open\/rejected must have closedBy null/],
      ['closed', undefined, /closed requires/],
      ['closed', '', /closed requires/],
      ['closed', 0, /closed requires/],
      ['closed', null, /closed requires/],
    ];
    for (const [status, closedBy, re] of cases) {
      const doc = minimalValid();
      doc.entries[0].status = status;
      doc.entries[0].closedBy = closedBy;
      const errors = validateLedger(doc);
      assert.ok(
        errors.some(e => re.test(e)),
        `${status} closedBy=${JSON.stringify(closedBy)} => ${errors.join(' | ')}`
      );
    }
  });

  check('validateLedger rejects null root', () => {
    assert.deepStrictEqual(validateLedger(null), ['ledger root must be a JSON object']);
  });

  check('validateLedger rejects array root', () => {
    assert.deepStrictEqual(validateLedger([]), ['ledger root must be a JSON object']);
  });

  check('validateLedger rejects missing comment', () => {
    const doc = minimalValid();
    delete doc.comment;
    assert.ok(validateLedger(doc).some(e => e === 'comment must be a non-empty string'));
  });

  check('validateLedger rejects empty comment', () => {
    const doc = minimalValid();
    doc.comment = '';
    assert.ok(validateLedger(doc).some(e => e === 'comment must be a non-empty string'));
  });

  check('validateLedger rejects blank comment', () => {
    const doc = minimalValid();
    doc.comment = '   ';
    assert.ok(validateLedger(doc).some(e => e === 'comment must be a non-empty string'));
  });

  check('validateLedger rejects reviews that are not an array', () => {
    const doc = minimalValid();
    doc.reviews = { not: 'array' };
    assert.ok(validateLedger(doc).some(e => e === 'reviews must be an array'));
  });

  check('validateLedger rejects entries that are not an array', () => {
    const doc = minimalValid();
    doc.entries = { not: 'array' };
    assert.ok(validateLedger(doc).some(e => e === 'entries must be an array'));
  });

  for (const kind of ['reviews', 'entries']) {
    for (const field of ['id', 'branch', 'phase', 'reviewer']) {
      check(`validateLedger rejects missing ${field} on ${kind}`, () => {
        const doc = minimalValid();
        delete doc[kind][0][field];
        const errors = validateLedger(doc);
        assert.ok(
          errors.some(e => e.includes(`${kind}[0]: ${field} required`)),
          errors.join(' | ')
        );
      });
      check(`validateLedger rejects empty ${field} on ${kind}`, () => {
        const doc = minimalValid();
        doc[kind][0][field] = '';
        const errors = validateLedger(doc);
        assert.ok(
          errors.some(e => e.includes(`${kind}[0]: ${field} required`)),
          errors.join(' | ')
        );
      });
      check(`validateLedger rejects blank ${field} on ${kind}`, () => {
        const doc = minimalValid();
        doc[kind][0][field] = '   ';
        const errors = validateLedger(doc);
        assert.ok(
          errors.some(e => e.includes(`${kind}[0]: ${field} required`)),
          errors.join(' | ')
        );
      });
    }
  }

  check('validateLedger rejects non-hex closedBy', () => {
    const doc = minimalValid();
    doc.entries[0].closedBy = 'not-a-sha';
    assert.ok(validateLedger(doc).some(e => /closed requires/.test(e)));
  });

  check('validateLedger rejects empty text', () => {
    const doc = minimalValid();
    doc.entries[0].text = '   ';
    assert.ok(validateLedger(doc).some(e => /text required/.test(e)));
  });

  check('validateLedger rejects entry without findings review', () => {
    const doc = minimalValid();
    doc.reviews[0].verdict = 'clean';
    assert.ok(validateLedger(doc).some(e => /verdict clean but/.test(e)));
  });

  check('validateLedger rejects findings review without entries', () => {
    const doc = minimalValid();
    doc.entries = [];
    assert.ok(validateLedger(doc).some(e => /verdict findings but no entries/.test(e)));
  });

  check('validateLedger rejects entry with no matching review', () => {
    const doc = minimalValid();
    doc.entries[0].round = 2;
    assert.ok(validateLedger(doc).some(e => /without matching review/.test(e)));
  });

  check('summarize counts on small ledger', () => {
    const doc = minimalValid();
    const s = summarize(doc);
    assert.strictEqual(s.entryTotal, 1);
    assert.strictEqual(s.byClass.bug, 1);
    assert.strictEqual(s.byPhase.harness, 1);
    assert.strictEqual(s.byStatus.closed, 1);
    assert.strictEqual(s.reviewTotal, 1);
    assert.strictEqual(s.reviewClean, 0);
    assert.deepStrictEqual(s.findingsPerReview, [1]);
  });

  check('summarize counts hostile phases on a null-prototype map', () => {
    const protoBefore = Object.getPrototypeOf({});
    for (const phase of ['__proto__', 'constructor']) {
      const doc = minimalValid();
      doc.entries[0].phase = phase;
      doc.entries.push({ ...doc.entries[0], id: 'E2' });
      const s = summarize(doc);
      assert.strictEqual(s.byPhase[phase], 2, phase);
      assert.strictEqual(typeof s.byPhase[phase], 'number', phase);
      assert.strictEqual(Object.hasOwn(s.byPhase, phase), true, phase);
      assert.strictEqual(Object.getPrototypeOf(s.byPhase), null, phase);
      assert.deepStrictEqual(Object.keys(s.byPhase), [phase], phase);
      assert.deepStrictEqual(s.findingsPerReview, [2], phase);
      assert.strictEqual(s.entryTotal, 2, phase);
    }
    assert.strictEqual(Object.getPrototypeOf({}), protoBefore);
    assert.strictEqual({}.constructor, Object);
  });

  const emptySummaryShape = () => ({
    entryTotal: 0,
    byClass: {
      bug: 0,
      'false-positive': 0,
      miss: 0,
      'wrong-fact': 0,
      'branch-rule': 0,
    },
    byPhase: Object.create(null),
    byStatus: { open: 0, closed: 0, rejected: 0 },
    reviewTotal: 0,
    reviewClean: 0,
    findingsPerReview: [],
  });

  check('summarize treats array root as empty ledger without throwing', () => {
    const s = summarize([]);
    assert.deepStrictEqual(s, emptySummaryShape());
    const withFields = [];
    withFields.reviews = [{ verdict: 'clean' }];
    withFields.entries = [{ class: 'bug', status: 'closed', phase: 'harness' }];
    assert.deepStrictEqual(summarize(withFields), emptySummaryShape());
  });

  check('summarize treats a function root with own fields as empty', () => {
    const root = function ledgerFn() {};
    root.reviews = [{ verdict: 'clean' }];
    root.entries = [{ class: 'bug', status: 'closed', phase: 'harness' }];
    assert.deepStrictEqual(summarize(root), emptySummaryShape());
  });

  check('summarize treats null root as empty ledger without throwing', () => {
    const s = summarize(null);
    assert.deepStrictEqual(s, emptySummaryShape());
  });

  check('summarize skips null review elements without throwing', () => {
    const s = summarize({ reviews: [null], entries: [] });
    assert.deepStrictEqual(s, emptySummaryShape());
  });

  check('summarize skips null entry elements without throwing', () => {
    const s = summarize({ reviews: [], entries: [null] });
    assert.deepStrictEqual(s, emptySummaryShape());
  });

  check('summarize treats primitive root as empty ledger without throwing', () => {
    for (const v of [undefined, true, 'str']) {
      const s = summarize(v);
      assert.deepStrictEqual(s, emptySummaryShape(), String(v));
    }
  });

  check('summarize treats non-array reviews and entries as empty without throwing', () => {
    const review = { verdict: 'clean' };
    const entry = { class: 'bug', status: 'closed', phase: 'harness' };
    const reviewsValues = [{}, 42, new Set([review]), 'x'];
    const entriesValues = [
      {},
      42,
      new Set([entry]),
      'x',
      undefined,
      true,
      'str',
      function entriesFn() {},
    ];
    for (const reviews of reviewsValues) {
      for (const entries of entriesValues) {
        const s = summarize({ reviews, entries });
        assert.deepStrictEqual(s, emptySummaryShape());
      }
    }
  });

  check('summarize ignores nested arrays in reviews and entries without throwing', () => {
    const s = summarize({
      reviews: [[], function reviewFn() {}],
      entries: [[], function entryFn() {}],
    });
    assert.deepStrictEqual(s, emptySummaryShape());
  });

  check('summarize handles null-prototype doc and hostile entry fields', () => {
    const doc = Object.create(null);
    doc.reviews = [{
      id: 'R1',
      branch: 'b',
      phase: 'harness',
      stage: 'review',
      round: 1,
      reviewer: 'grok-4.7 high',
      verdict: { toString() { return 'clean'; } },
    }];
    doc.entries = [{
      id: 'E1',
      branch: 'b',
      phase: 'harness',
      stage: 'review',
      round: 1,
      reviewer: 'grok-4.7 high',
      class: 'constructor',
      severity: 'low',
      status: 'closed',
      closedBy: 'a'.repeat(40),
      text: 'hostile keys only in summarize',
    }];
    const s = summarize(doc);
    assert.strictEqual(s.entryTotal, 1);
    assert.strictEqual(s.reviewTotal, 1);
    assert.strictEqual(s.reviewClean, 0);
    assert.strictEqual(s.byClass.bug, 0);
    assert.strictEqual(Object.hasOwn(s.byClass, 'constructor'), false);
    assert.deepStrictEqual(Object.keys(s.byClass), [
      'bug', 'false-positive', 'miss', 'wrong-fact', 'branch-rule',
    ]);
    assert.deepStrictEqual(s.findingsPerReview, [1]);
  });

  check('summarize ignores hostile status and class keys', () => {
    const statusKeys = ['open', 'closed', 'rejected'];
    const classKeys = ['bug', 'false-positive', 'miss', 'wrong-fact', 'branch-rule'];
    const hostile = ['constructor', '__proto__', 'hasOwnProperty', 'toString'];
    for (const status of hostile) {
      const doc = minimalValid();
      doc.entries[0].status = status;
      const s = summarize(doc);
      assert.strictEqual(s.entryTotal, 1, status);
      assert.deepStrictEqual(Object.keys(s.byStatus), statusKeys, status);
      assert.strictEqual(s.byStatus.open, 0, status);
      assert.strictEqual(s.byStatus.closed, 0, status);
      assert.strictEqual(s.byStatus.rejected, 0, status);
      assert.strictEqual(Object.hasOwn(s.byStatus, status), false, status);
      assert.strictEqual(Object.getPrototypeOf(s.byStatus), Object.prototype, status);
      assert.strictEqual(s.byClass.bug, 1, status);
    }
    for (const cls of hostile) {
      const doc = minimalValid();
      doc.entries[0].class = cls;
      const s = summarize(doc);
      assert.strictEqual(s.entryTotal, 1, cls);
      assert.deepStrictEqual(Object.keys(s.byClass), classKeys, cls);
      assert.ok(Object.values(s.byClass).every(n => n === 0), cls);
      assert.strictEqual(Object.hasOwn(s.byClass, cls), false, cls);
      assert.strictEqual(Object.getPrototypeOf(s.byClass), Object.prototype, cls);
      assert.strictEqual(s.byStatus.closed, 1, cls);
    }
  });

  check('summarize counts a proxy document with no traps', () => {
    const s = summarize(new Proxy(minimalValid(), {}));
    assert.strictEqual(s.entryTotal, 1);
    assert.strictEqual(s.reviewTotal, 1);
    assert.strictEqual(s.reviewClean, 0);
    assert.strictEqual(s.byClass.bug, 1);
    assert.strictEqual(s.byStatus.closed, 1);
    assert.strictEqual(s.byPhase.harness, 1);
  });

  check('repo review-ledger.json validates with expected counters', () => {
    const doc = loadLedger(REPO_LEDGER);
    assert.deepStrictEqual(validateLedger(doc), []);
    const s = summarize(doc);
    const raw = repoCounters();
    assert.strictEqual(s.entryTotal, raw.entries);
    assert.deepStrictEqual(s.byClass, raw.byClass);
    assert.deepStrictEqual(s.byPhase, raw.byPhase);
    assert.deepStrictEqual(s.byStatus, raw.byStatus);
    assert.strictEqual(s.byStatus.closed, raw.closed);
    assert.strictEqual(s.reviewTotal, raw.reviews);
    assert.strictEqual(s.reviewClean, raw.clean);
    assert.deepStrictEqual(s.findingsPerReview, raw.findingsPerReview);
  });

  check('AGENT-RULES mentions cursor-plugin/maps/review-ledger.json', () => {
    const text = fs.readFileSync(AGENT_RULES, 'utf8');
    assert.ok(text.includes('cursor-plugin/maps/review-ledger.json'));
    assert.ok(text.includes('Review ledger'));
    assert.ok(text.includes('returns 308'));
    assert.ok(text.includes('draft 2019-09'));
    assert.ok(text.includes('~16 KB'));
    assert.ok(text.includes('no external `$ref`'));
    assert.ok(text.includes('ajv/dist/2019'));
    assert.ok(!text.includes('offline copy is too large'));
    assert.ok(!text.includes('serves HTML'));
    assert.ok(text.includes('do not merge them into a single entry'));
    assert.ok(text.includes('H5B-007'));
    assert.ok(text.includes('H5B-008'));
    assert.ok(text.includes('first-seen review key in `entries[]`'));
    assert.ok(text.includes('Entry ids carry a branch/phase prefix (H5C-…, P51-…); bare numbers are forbidden'));
  });

  check('phase check loadLedger throw with multiline message uses first line only', () => {
    const script = `
      const path = require('path');
      const repoRoot = process.argv[1];
      const ledgerPath = path.join(repoRoot, 'scripts/lib/cursor-plugin/review-ledger.js');
      const phasePath = path.join(repoRoot, 'scripts/lib/cursor-plugin/phase-checks/review-ledger.js');
      const ledger = require(ledgerPath);
      ledger.loadLedger = () => {
        throw new Error('first-line-only\\nSECRET-FRAGMENT');
      };
      const phase = require(phasePath);
      process.stdout.write(JSON.stringify(phase.run({ repoRoot })));
    `;
    const r = spawnSync(process.execPath, ['-e', script, REPO_ROOT], {
      cwd: REPO_ROOT,
      encoding: 'utf8',
    });
    assert.strictEqual(r.status, 0, r.stderr || r.stdout);
    const outcome = JSON.parse(r.stdout);
    assert.strictEqual(outcome.ok, false);
    assert.strictEqual(outcome.details, 'first-line-only');
    assert.ok(!outcome.details.includes('SECRET'), outcome.details);
  });

  check('phase check loadLedger non-Error with message uses String(err)', () => {
    const script = "const path=require('path');const root=process.argv[1];const ledger=require(path.join(root,'scripts/lib/cursor-plugin/review-ledger.js'));ledger.loadLedger=()=>{throw {message:'x'};};const phase=require(path.join(root,'scripts/lib/cursor-plugin/phase-checks/review-ledger.js'));process.stdout.write(JSON.stringify(phase.run({repoRoot:root})));";
    const r = spawnSync(process.execPath, ['-e', script, REPO_ROOT], { cwd: REPO_ROOT, encoding: 'utf8' });
    assert.strictEqual(r.status, 0, r.stderr || r.stdout);
    assert.strictEqual(JSON.parse(r.stdout).details, '[object Object]');
  });

  check('phase check loadLedger throw without message uses String(err) first line', () => {
    const script = `
      const path = require('path');
      const repoRoot = process.argv[1];
      const ledgerPath = path.join(repoRoot, 'scripts/lib/cursor-plugin/review-ledger.js');
      const phasePath = path.join(repoRoot, 'scripts/lib/cursor-plugin/phase-checks/review-ledger.js');
      const ledger = require(ledgerPath);
      ledger.loadLedger = () => {
        const err = new Error();
        err.message = '';
        throw err;
      };
      const phase = require(phasePath);
      process.stdout.write(JSON.stringify(phase.run({ repoRoot })));
    `;
    const r = spawnSync(process.execPath, ['-e', script, REPO_ROOT], {
      cwd: REPO_ROOT,
      encoding: 'utf8',
    });
    assert.strictEqual(r.status, 0, r.stderr || r.stdout);
    const outcome = JSON.parse(r.stdout);
    assert.strictEqual(outcome.ok, false);
    assert.strictEqual(outcome.details, 'Error');
    assert.ok(!outcome.details.includes('SECRET'), outcome.details);
    assert.notStrictEqual(outcome.details, 'invalid JSON');
  });

  check('phase check module ok on repo ledger', () => {
    const outcome = ledgerPhaseCheck.run({ repoRoot: REPO_ROOT });
    assert.strictEqual(outcome.ok, true);
    const raw = repoCounters();
    assert.ok(outcome.details.includes('entries=' + raw.entries));
    assert.ok(outcome.details.includes('reviews=' + raw.reviews + ' clean=' + raw.clean));
  });

  check('runVerify harness includes review-ledger step when core skipped', () => {
    const result = runVerify({
      args: {
        phase: 'harness',
        skip: [...CORE_STEP_IDS],
      },
      repoRoot: REPO_ROOT,
    });
    const step = result.steps.find(s => s.id === 'review-ledger');
    assert.ok(step, result.steps.map(s => s.id).join(', '));
    assert.strictEqual(step.status, 'ok');
    assert.ok(step.details.includes('entries=' + repoCounters().entries));
  });

  check('phase check returns ok false for an invalid ledger', () => {
    withRepoRoot(dir => {
      const doc = minimalValid();
      doc.entries[0].closedBy = null;
      writeRepoLedger(dir, doc);
      const outcome = ledgerPhaseCheck.run({ repoRoot: dir });
      assert.strictEqual(outcome.ok, false);
      assert.ok(/closed requires/.test(outcome.details), outcome.details);
    });
  });

  check('phase check returns ok false for broken JSON', () => {
    withRepoRoot(dir => {
      writeRepoLedger(dir, '{');
      const outcome = ledgerPhaseCheck.run({ repoRoot: dir });
      assert.strictEqual(outcome.ok, false);
      assert.strictEqual(outcome.details, 'invalid JSON');
    });
  });

  check('phase check hides secret fragment on invalid JSON body', () => {
    withRepoRoot(dir => {
      writeRepoLedger(dir, 'not json SECRET-FRAGMENT');
      const outcome = ledgerPhaseCheck.run({ repoRoot: dir });
      assert.strictEqual(outcome.ok, false);
      assert.strictEqual(outcome.details, 'invalid JSON');
      assert.ok(!outcome.details.includes('SECRET-FRAGMENT'), outcome.details);
    });
  });

  check('runVerify review-ledger step FAILs on invalid JSON with sanitized details', () => {
    withRepoRoot(dir => {
      writeRepoLedger(dir, 'not json SECRET-FRAGMENT');
      const result = runVerify({
        args: {
          phase: 'harness',
          skip: [...CORE_STEP_IDS],
        },
        repoRoot: dir,
      });
      const step = result.steps.find(s => s.id === 'review-ledger');
      assert.ok(step, result.steps.map(s => `${s.id}:${s.status}`).join(', '));
      assert.strictEqual(step.status, 'FAIL');
      assert.strictEqual(step.details, 'invalid JSON');
      assert.ok(!step.details.includes('SECRET-FRAGMENT'), step.details);
    });
  });

  check('phase check returns ok false when the ledger file is missing', () => {
    withRepoRoot(dir => {
      const outcome = ledgerPhaseCheck.run({ repoRoot: dir });
      assert.strictEqual(outcome.ok, false);
      assert.ok(outcome.details.startsWith('ENOENT:'), outcome.details);
      assert.ok(!outcome.details.startsWith('Error: '), outcome.details);
      assert.ok(!outcome.details.includes('\n'), outcome.details);
    });
  });

  check('phase check returns ok false when ledger path is a directory', () => {
    withRepoRoot(dir => {
      const maps = path.join(dir, 'cursor-plugin', 'maps');
      fs.mkdirSync(maps, { recursive: true });
      fs.mkdirSync(path.join(maps, 'review-ledger.json'));
      const outcome = ledgerPhaseCheck.run({ repoRoot: dir });
      assert.strictEqual(outcome.ok, false);
      assert.ok(outcome.details.startsWith('EISDIR:'), outcome.details);
      assert.ok(!outcome.details.startsWith('Error: '), outcome.details);
      assert.ok(!outcome.details.includes('\n'), outcome.details);
      assert.notStrictEqual(outcome.details, 'invalid JSON');
    });
  });

  check('runVerify review-ledger step FAILs on an invalid ledger', () => {
    withRepoRoot(dir => {
      const doc = minimalValid();
      doc.entries[0].closedBy = null;
      writeRepoLedger(dir, doc);
      const result = runVerify({
        args: {
          phase: 'harness',
          skip: [...CORE_STEP_IDS],
        },
        repoRoot: dir,
      });
      const step = result.steps.find(s => s.id === 'review-ledger');
      assert.ok(step, result.steps.map(s => `${s.id}:${s.status}`).join(', '));
      assert.strictEqual(step.status, 'FAIL');
      assert.ok(/closed requires/.test(step.details), step.details);
    });
  });

  check('CLI prints counters for repo ledger', () => {
    const r = spawnSync(process.execPath, [LEDGER_CLI], {
      cwd: REPO_ROOT,
      encoding: 'utf8',
    });
    assert.strictEqual(r.status, 0, r.stderr || r.stdout);
    const raw = repoCounters();
    assert.ok(r.stdout.includes('entries=' + raw.entries));
    assert.ok(r.stdout.includes('reviews=' + raw.reviews + ' clean=' + raw.clean));
  });

  check('CLI prints unknown option and exits 1', () => {
    const r = spawnSync(process.execPath, [LEDGER_CLI, '--nope'], {
      cwd: REPO_ROOT,
      encoding: 'utf8',
    });
    assert.strictEqual(r.status, 1);
    assert.strictEqual((r.stderr || '').trim(), 'unknown option: --nope');
  });

  check('CLI --help and -h print usage and exit 0', () => {
    for (const flag of ['--help', '-h']) {
      const r = spawnSync(process.execPath, [LEDGER_CLI, flag], {
        cwd: REPO_ROOT,
        encoding: 'utf8',
      });
      assert.strictEqual(r.status, 0, `${flag} exit ${r.status}: ${r.stderr}`);
      assert.ok(/Usage:/i.test(r.stdout), `${flag} missing Usage`);
      assert.ok(/Examples:/i.test(r.stdout), `${flag} missing Examples`);
    }
  });

  check('CLI rejects a second positional argument', () => {
    const r = spawnSync(process.execPath, [LEDGER_CLI, 'one.json', 'two.json'], {
      cwd: REPO_ROOT,
      encoding: 'utf8',
    });
    assert.strictEqual(r.status, 1);
    assert.strictEqual((r.stderr || '').trim(), 'unexpected argument: two.json');
    assert.strictEqual(r.stdout || '', '');
    assert.ok(!String(r.stderr).includes('at '));
  });

  check('CLI exits 1 on broken JSON with one stderr line and no stack', () => {
    withTempLedger(file => {
      fs.writeFileSync(file, '{');
      const r = spawnSync(process.execPath, [LEDGER_CLI, file], {
        cwd: REPO_ROOT,
        encoding: 'utf8',
      });
      assert.strictEqual(r.status, 1);
      const stderr = r.stderr || '';
      const lines = stderr.split('\n').filter(line => line.length > 0);
      assert.deepStrictEqual(lines, ['invalid JSON']);
      assert.strictEqual(r.stdout || '', '');
      assert.ok(!stderr.includes('at '), stderr);
    });
  });

  check('CLI exits 1 on missing file with one stderr line and no stack', () => {
    withRepoRoot(dir => {
      const file = path.join(dir, 'missing-ledger.json');
      const r = spawnSync(process.execPath, [LEDGER_CLI, file], {
        cwd: REPO_ROOT,
        encoding: 'utf8',
      });
      assert.strictEqual(r.status, 1);
      const stderr = r.stderr || '';
      const lines = stderr.split('\n').filter(line => line.length > 0);
      assert.strictEqual(lines.length, 1, JSON.stringify(stderr));
      assert.ok(lines[0].includes('ENOENT'), lines[0]);
      assert.ok(!stderr.includes('at '), stderr);
      assert.strictEqual(r.stdout || '', '');
    });
  });

  check('CLI exits 1 on validation errors', () => {
    withTempLedger(file => {
      const doc = minimalValid();
      doc.entries[0].closedBy = null;
      writeLedger(file, doc);
      const r = spawnSync(process.execPath, [LEDGER_CLI, file], {
        cwd: REPO_ROOT,
        encoding: 'utf8',
      });
      assert.strictEqual(r.status, 1);
      assert.ok((r.stderr || '').includes('closed requires'));
    });
  });

  check('defaultLedgerPath points at maps file', () => {
    assert.strictEqual(
      defaultLedgerPath(REPO_ROOT),
      path.join(REPO_ROOT, 'cursor-plugin', 'maps', 'review-ledger.json')
    );
  });

  check('ledger sources end with a newline', () => {
    const files = [
      REPO_LEDGER,
      LEDGER_CLI,
      path.join(REPO_ROOT, 'scripts', 'lib', 'cursor-plugin', 'review-ledger.js'),
      path.join(REPO_ROOT, 'scripts', 'lib', 'cursor-plugin', 'phase-checks', 'review-ledger.js'),
      __filename,
    ];
    for (const file of files) {
      const raw = fs.readFileSync(file);
      assert.ok(raw.length > 0 && raw[raw.length - 1] === 0x0a, file);
    }
  });

  check('formatSummaryLine is stable for repo ledger', () => {
    const doc = loadLedger(REPO_LEDGER);
    const line = formatSummaryLine(summarize(doc));
    const raw = repoCounters();
    assert.ok(line.includes('entries=' + raw.entries), line);
    assert.ok(line.includes('reviews=' + raw.reviews + ' clean=' + raw.clean), line);
    assert.ok(line.includes('findings-per-review=[' + raw.findingsPerReview.join(',') + ']'), line);
  });

  console.log(`\nPassed: ${passed}, Failed: ${failed}`);
  return failed === 0 ? 0 : 1;
}

if (require.main === module) {
  process.exitCode = runTests();
}

module.exports = { runTests };
