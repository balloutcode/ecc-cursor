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

  check('repo review-ledger.json validates with expected counters', () => {
    const doc = loadLedger(REPO_LEDGER);
    assert.deepStrictEqual(validateLedger(doc), []);
    const s = summarize(doc);
    assert.strictEqual(s.entryTotal, 15);
    assert.strictEqual(s.byClass.bug, 6);
    assert.strictEqual(s.byClass.miss, 7);
    assert.strictEqual(s.byClass['wrong-fact'], 2);
    assert.strictEqual(s.byClass['false-positive'], 0);
    assert.strictEqual(s.byClass['branch-rule'], 0);
    assert.strictEqual(s.byPhase.harness, 15);
    assert.strictEqual(s.byStatus.closed, 15);
    assert.strictEqual(s.reviewTotal, 8);
    assert.strictEqual(s.reviewClean, 3);
    assert.deepStrictEqual(s.findingsPerReview, [3, 2, 5, 2, 3]);
  });

  check('AGENT-RULES mentions cursor-plugin/maps/review-ledger.json', () => {
    const text = fs.readFileSync(AGENT_RULES, 'utf8');
    assert.ok(text.includes('cursor-plugin/maps/review-ledger.json'));
    assert.ok(text.includes('Review ledger'));
  });

  check('phase check module ok on repo ledger', () => {
    const outcome = ledgerPhaseCheck.run({ repoRoot: REPO_ROOT });
    assert.strictEqual(outcome.ok, true);
    assert.ok(outcome.details.includes('entries=15'));
    assert.ok(outcome.details.includes('reviews=8 clean=3'));
  });

  check('runVerify harness includes review-ledger step when core skipped', () => {
    const result = runVerify({
      args: {
        phase: 'harness',
        skip: [...CORE_STEP_IDS, 'bundle-diff'],
      },
      repoRoot: REPO_ROOT,
    });
    const step = result.steps.find(s => s.id === 'review-ledger');
    assert.ok(step, result.steps.map(s => s.id).join(', '));
    assert.strictEqual(step.status, 'ok');
    assert.ok(step.details.includes('entries=15'));
  });

  check('CLI prints counters for repo ledger', () => {
    const r = spawnSync(process.execPath, [LEDGER_CLI], {
      cwd: REPO_ROOT,
      encoding: 'utf8',
    });
    assert.strictEqual(r.status, 0, r.stderr || r.stdout);
    assert.ok(r.stdout.includes('entries=15'));
    assert.ok(r.stdout.includes('reviews=8 clean=3'));
  });

  check('CLI prints unknown option and exits 1', () => {
    const r = spawnSync(process.execPath, [LEDGER_CLI, '--nope'], {
      cwd: REPO_ROOT,
      encoding: 'utf8',
    });
    assert.strictEqual(r.status, 1);
    assert.strictEqual((r.stderr || '').trim(), 'unknown option: --nope');
  });

  check('CLI rejects short option -h with exit 1', () => {
    const r = spawnSync(process.execPath, [LEDGER_CLI, '-h'], {
      cwd: REPO_ROOT,
      encoding: 'utf8',
    });
    assert.strictEqual(r.status, 1);
    assert.strictEqual((r.stderr || '').trim(), 'unknown option: -h');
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

  check('formatSummaryLine is stable for repo ledger', () => {
    const doc = loadLedger(REPO_LEDGER);
    const line = formatSummaryLine(summarize(doc));
    assert.ok(/findings-per-review=\[3,2,5,2,3\]/.test(line), line);
  });

  console.log(`\nPassed: ${passed}, Failed: ${failed}`);
  return failed === 0 ? 0 : 1;
}

if (require.main === module) {
  process.exitCode = runTests();
}

module.exports = { runTests };