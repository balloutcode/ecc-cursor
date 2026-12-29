/**
 * Ledger stats unit + CLI tests.
 *
 * Run with: node tests/cursor-plugin/ledger-stats.test.js
 *       or: node --test tests/cursor-plugin/ledger-stats.test.js
 */

'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const {
  computeLedgerStats,
  formatMarkdown,
  formatJson,
} = require('../../scripts/lib/cursor-plugin/ledger-stats');
const { loadLedger } = require('../../scripts/lib/cursor-plugin/review-ledger');

const REPO_ROOT = path.resolve(__dirname, '..', '..');
const CLI = path.join(REPO_ROOT, 'scripts', 'cursor-plugin', 'ledger-stats.js');
const REPO_LEDGER = path.join(REPO_ROOT, 'cursor-plugin', 'maps', 'review-ledger.json');
const LIVE_LEDGER_MIN_ENTRIES = 101;
const LIVE_LEDGER_MIN_REVIEWS = 45;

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

function runCli(args, opts = {}) {
  return spawnSync(process.execPath, [CLI, ...args], {
    cwd: opts.cwd || REPO_ROOT,
    encoding: 'utf8',
  });
}

function emptyLedger() {
  return { version: 1, comment: 'empty', reviews: [], entries: [] };
}

function sha() {
  return 'a'.repeat(40);
}

function fixtureLedger() {
  return {
    version: 1,
    comment: 'fixture',
    reviews: [
      { id: 'R1', branch: 'b1', phase: 'harness', stage: 'review', round: 1, reviewer: 'g', verdict: 'findings' },
      { id: 'R2', branch: 'b1', phase: 'harness', stage: 'review', round: 2, reviewer: 'g', verdict: 'clean' },
      { id: 'R3', branch: 'b2', phase: 'rules', stage: 'review', round: 1, reviewer: 'g', verdict: 'findings' },
    ],
    entries: [
      {
        id: 'E1', branch: 'b1', phase: 'harness', stage: 'review', round: 1, reviewer: 'g',
        class: 'bug', severity: 'low', status: 'closed', closedBy: sha(),
        text: 'parseGlobsField missed scripts/lib/cursor-plugin/rules.js',
      },
      {
        id: 'E2', branch: 'b1', phase: 'harness', stage: 'review', round: 1, reviewer: 'g',
        class: 'miss', severity: 'low', status: 'open', closedBy: null,
        text: 'parseGlobsField tests missing scripts/lib/cursor-plugin/rules.js',
      },
      {
        id: 'E3', branch: 'b2', phase: 'rules', stage: 'review', round: 1, reviewer: 'g',
        class: 'bug', severity: 'medium', status: 'closed', closedBy: sha(),
        text: 'validateRules ignored globs',
      },
      {
        id: 'E4', branch: 'b2', phase: 'rules', stage: 'review', round: 1, reviewer: 'g',
        class: 'miss', severity: 'low', status: 'closed', closedBy: sha(),
        text: 'validateRules coverage gap',
      },
    ],
  };
}

function writeJson(file, doc) {
  fs.writeFileSync(file, `${JSON.stringify(doc, null, 2)}\n`);
}

function parseLedgerFile(filePath) {
  return JSON.parse(fs.readFileSync(filePath, 'utf8'));
}

function expectedFromLiveLedger(liveLedger) {
  const entries = Array.isArray(liveLedger.entries) ? liveLedger.entries : [];
  const reviews = Array.isArray(liveLedger.reviews) ? liveLedger.reviews : [];
  const byClass = Object.create(null);
  const byPhase = Object.create(null);
  let closed = 0;
  let open = 0;
  for (const entry of entries) {
    if (!entry || typeof entry !== 'object') continue;
    if (entry.status === 'closed') closed += 1;
    else if (entry.status === 'open') open += 1;
    const cls = typeof entry.class === 'string' && entry.class ? entry.class : '(unknown)';
    byClass[cls] = (byClass[cls] || 0) + 1;
    const phase = typeof entry.phase === 'string' && entry.phase ? entry.phase : '(unknown)';
    if (!byPhase[phase]) {
      byPhase[phase] = { entries: 0, closed: 0, open: 0, byClass: Object.create(null) };
    }
    byPhase[phase].entries += 1;
    if (entry.status === 'closed') byPhase[phase].closed += 1;
    else if (entry.status === 'open') byPhase[phase].open += 1;
    byPhase[phase].byClass[cls] = (byPhase[phase].byClass[cls] || 0) + 1;
  }
  const cleanReviews = reviews.filter(review => review && review.verdict === 'clean').length;
  return {
    entries: entries.length,
    reviews: reviews.length,
    closed,
    open,
    cleanReviews,
    notClean: reviews.length - cleanReviews,
    byClass,
    byPhase,
  };
}

function assertStatsMatchLiveLedger(stats, liveLedger) {
  const expected = expectedFromLiveLedger(liveLedger);
  assert.strictEqual(stats.totals.entries, liveLedger.entries.length);
  assert.strictEqual(stats.totals.reviews, liveLedger.reviews.length);
  assert.ok(stats.totals.entries >= LIVE_LEDGER_MIN_ENTRIES, `entries=${stats.totals.entries}`);
  assert.ok(stats.totals.reviews >= LIVE_LEDGER_MIN_REVIEWS, `reviews=${stats.totals.reviews}`);
  assert.strictEqual(stats.totals.closed, expected.closed);
  assert.strictEqual(stats.totals.open, expected.open);
  assert.strictEqual(stats.totals.clean, expected.cleanReviews);
  assert.strictEqual(stats.totals.notClean, expected.notClean);
  assert.ok(Array.isArray(stats.totals.findingsPerReview));
  assert.strictEqual(stats.totals.findingsPerReview.length, liveLedger.reviews.length);
  assert.ok(!Number.isNaN(stats.totals.avgFindingsPerReview));
  if (expected.cleanReviews > 0) assert.ok(stats.totals.cleanRate > 0);
  else assert.strictEqual(stats.totals.cleanRate, 0);

  for (const [cls, count] of Object.entries(expected.byClass)) {
    assert.ok(stats.byClass[cls], `missing byClass ${cls}`);
    assert.strictEqual(stats.byClass[cls].count, count, `byClass.${cls}`);
  }
  for (const [cls, row] of Object.entries(stats.byClass)) {
    assert.strictEqual(row.count, expected.byClass[cls] || 0, `byClass.${cls}`);
  }

  assert.deepStrictEqual(
    Object.keys(stats.byPhase).sort(),
    Object.keys(expected.byPhase).sort(),
  );
  for (const [phase, row] of Object.entries(expected.byPhase)) {
    assert.strictEqual(stats.byPhase[phase].entries, row.entries, `byPhase.${phase}.entries`);
    assert.strictEqual(stats.byPhase[phase].closed, row.closed, `byPhase.${phase}.closed`);
    assert.strictEqual(stats.byPhase[phase].open, row.open, `byPhase.${phase}.open`);
    assert.deepStrictEqual(
      Object.keys(stats.byPhase[phase].byClass).sort(),
      Object.keys(row.byClass).sort(),
      `byPhase.${phase}.byClass keys`,
    );
    for (const [cls, count] of Object.entries(row.byClass)) {
      assert.strictEqual(stats.byPhase[phase].byClass[cls], count, `byPhase.${phase}.${cls}`);
    }
  }
}

function liveSummaryLine(liveLedger) {
  const expected = expectedFromLiveLedger(liveLedger);
  return `entries=${expected.entries} reviews=${expected.reviews} clean=${expected.cleanReviews}`;
}

function runTests() {
  console.log('\n=== Testing ledger-stats ===\n');
  let passed = 0;
  let failed = 0;
  const check = (name, fn) => {
    if (test(name, fn)) passed += 1;
    else failed += 1;
  };

  check('computeLedgerStats on repo ledger matches live counters', () => {
    const liveLedger = parseLedgerFile(REPO_LEDGER);
    const stats = computeLedgerStats(loadLedger(REPO_LEDGER));
    assertStatsMatchLiveLedger(stats, liveLedger);
  });

  check('empty ledger has zeros and no NaN', () => {
    const stats = computeLedgerStats(emptyLedger());
    assert.strictEqual(stats.totals.entries, 0);
    assert.strictEqual(stats.totals.reviews, 0);
    assert.strictEqual(stats.totals.cleanRate, 0);
    assert.strictEqual(stats.totals.avgFindingsPerReview, 0);
    assert.strictEqual(stats.totals.maxFindingsPerReview, 0);
    assert.deepStrictEqual(stats.totals.findingsPerReview, []);
    assert.strictEqual(stats.convergence.recentAvg, 0);
    assert.strictEqual(stats.convergence.overallAvg, 0);
  });

  check('phase filter and unknown phase yield zeros', () => {
    const doc = fixtureLedger();
    const harness = computeLedgerStats(doc, { phase: 'harness' });
    assert.strictEqual(harness.totals.entries, 2);
    assert.strictEqual(harness.totals.reviews, 2);
    const missing = computeLedgerStats(doc, { phase: 'no-such-phase' });
    assert.strictEqual(missing.totals.entries, 0);
    assert.strictEqual(missing.totals.reviews, 0);
    assert.strictEqual(missing.totals.cleanRate, 0);
  });

  check('hotspots sort by count desc then name asc and honor top', () => {
    const stats = computeLedgerStats(fixtureLedger(), { top: 10 });
    assert.ok(stats.hotspots.classes.length >= 1);
    const areas = stats.hotspots.areas;
    for (let i = 1; i < areas.length; i += 1) {
      const prev = areas[i - 1];
      const cur = areas[i];
      assert.ok(prev.count > cur.count || (prev.count === cur.count && prev.name <= cur.name));
    }
    const names = areas.map(a => a.name);
    assert.ok(names.includes('scripts/lib/cursor-plugin/rules.js'), names.join(','));
    assert.ok(names.includes('validateRules'), names.join(','));
    const top2 = computeLedgerStats(fixtureLedger(), { top: 2 });
    assert.ok(top2.hotspots.areas.length <= 2);
    assert.ok(top2.hotspots.classes.length <= 2);
  });

  check('formatMarkdown and formatJson are deterministic', () => {
    const liveLedger = parseLedgerFile(REPO_LEDGER);
    const stats = computeLedgerStats(loadLedger(REPO_LEDGER));
    const md = formatMarkdown(stats);
    const js = formatJson(stats);
    assert.ok(md.includes(liveSummaryLine(liveLedger)));
    const parsed = JSON.parse(js);
    assertStatsMatchLiveLedger(parsed, liveLedger);
    assert.strictEqual(js, `${JSON.stringify(parsed, null, 2)}\n`);
  });

  check('CLI --format md and json on repo ledger exit 0', () => {
    const liveLedger = parseLedgerFile(REPO_LEDGER);
    const expected = expectedFromLiveLedger(liveLedger);
    const md = runCli(['--format', 'md']);
    assert.strictEqual(md.status, 0, md.stderr);
    assert.ok(md.stdout.includes(`entries=${expected.entries}`));
    assert.ok(md.stdout.includes(`reviews=${expected.reviews}`));
    assert.ok(md.stdout.includes(`clean=${expected.cleanReviews}`));
    const js = runCli(['--format', 'json']);
    assert.strictEqual(js.status, 0, js.stderr);
    const parsed = JSON.parse(js.stdout);
    assertStatsMatchLiveLedger(parsed, liveLedger);
  });

  check('CLI --phase unknown prints empty zeros', () => {
    const r = runCli(['--phase', 'does-not-exist', '--format', 'json']);
    assert.strictEqual(r.status, 0, r.stderr);
    const parsed = JSON.parse(r.stdout);
    assert.strictEqual(parsed.totals.entries, 0);
    assert.strictEqual(parsed.totals.reviews, 0);
  });

  check('CLI --fail-on-open exits 1 when open entries exist', () => {
    withTemp(dir => {
      const file = path.join(dir, 'ledger.json');
      writeJson(file, fixtureLedger());
      const open = runCli(['--ledger', file, '--fail-on-open', '--format', 'json']);
      assert.strictEqual(open.status, 1, open.stderr || open.stdout);
      const closed = runCli(['--ledger', file, '--format', 'json']);
      assert.strictEqual(closed.status, 0, closed.stderr);
    });
  });

  check('CLI --top 2 limits area hotspots', () => {
    withTemp(dir => {
      const file = path.join(dir, 'ledger.json');
      writeJson(file, fixtureLedger());
      const r = runCli(['--ledger', file, '--top', '2', '--format', 'json']);
      assert.strictEqual(r.status, 0, r.stderr);
      const parsed = JSON.parse(r.stdout);
      assert.ok(parsed.hotspots.areas.length <= 2);
    });
  });

  check('CLI broken JSON / missing ledger / bad format / top 0 / unknown flag exit 2', () => {
    withTemp(dir => {
      const bad = path.join(dir, 'bad.json');
      fs.writeFileSync(bad, '{');
      const broken = runCli(['--ledger', bad]);
      assert.strictEqual(broken.status, 2);
      assert.ok(!String(broken.stderr).includes('at '));
      const missing = runCli(['--ledger', path.join(dir, 'nope.json')]);
      assert.strictEqual(missing.status, 2);
      const fmt = runCli(['--format', 'xml']);
      assert.strictEqual(fmt.status, 2);
      const top0 = runCli(['--top', '0']);
      assert.strictEqual(top0.status, 2);
      const topNeg = runCli(['--top', '-1']);
      assert.strictEqual(topNeg.status, 2);
      const topAbc = runCli(['--top', 'abc']);
      assert.strictEqual(topAbc.status, 2);
      for (const badTop of ['1.5', '1.0', '1e1', '01']) {
        const bad = runCli(['--top', badTop]);
        assert.strictEqual(bad.status, 2, `--top ${badTop} => ${bad.status} ${bad.stderr}`);
        assert.ok(!String(bad.stderr).includes('    at '), bad.stderr);
      }
      const unk = runCli(['--nope']);
      assert.strictEqual(unk.status, 2);
      const emptyPhase = runCli(['--phase', '']);
      assert.strictEqual(emptyPhase.status, 2, emptyPhase.stderr || emptyPhase.stdout);
      assert.ok(!String(emptyPhase.stderr).includes('    at '), emptyPhase.stderr);
      const emptyPhaseEq = runCli(['--phase=']);
      assert.strictEqual(emptyPhaseEq.status, 2, emptyPhaseEq.stderr || emptyPhaseEq.stdout);
    });
  });

  check('computeLedgerStats byClass is prototype-safe', () => {
    const stats = computeLedgerStats({
      version: 1,
      comment: 'proto',
      reviews: [],
      entries: [{
        id: 'E1', branch: 'b', phase: 'harness', stage: 'review', round: 1, reviewer: 'g',
        class: 'constructor', severity: 'low', status: 'open', closedBy: null, text: 'proto',
      }],
    });
    assert.strictEqual(Object.getPrototypeOf(stats.byClass), null);
    assert.strictEqual(stats.byClass.constructor.count, 1);
    assert.strictEqual(Object.hasOwn(stats.byClass, 'constructor'), true);
  });

  check('CLI --top overflow above safe integer exits 2', () => {
    const huge = `1${'0'.repeat(400)}`;
    const r = runCli(['--top', huge]);
    assert.strictEqual(r.status, 2, `--top overflow => ${r.status} ${r.stderr} ${r.stdout}`);
    assert.ok(!String(r.stderr).includes('    at '), r.stderr);
  });

  check('H8G-8 CLI rejects empty --ledger and --repo', () => {
    for (const args of [
      ['--ledger', ''],
      ['--ledger='],
      ['--repo', ''],
      ['--repo='],
      ['--ledger', '   '],
      ['--repo', '   '],
    ]) {
      const r = runCli(args);
      assert.strictEqual(r.status, 2, `${args.join(' ')} => ${r.status} ${r.stderr}`);
      assert.ok(!String(r.stderr).includes('    at '), r.stderr);
    }
  });

  check('H8V7-F3 --help describes --fail-on-open as status === \'open\'', () => {
    const r = runCli(['--help']);
    assert.strictEqual(r.status, 0, r.stderr);
    assert.ok(r.stdout.includes("status === 'open'"), r.stdout);
    assert.ok(!r.stdout.includes('status !== closed'), r.stdout);
    const src = fs.readFileSync(CLI, 'utf8');
    assert.ok(src.includes("status === 'open'"), 'header/help must mention status === \'open\'');
    assert.ok(!src.includes('status !== closed'), 'header/help must not mention status !== closed');
  });

  check('H8V6-F4 rejected entries are not counted as open', () => {
    const stats = computeLedgerStats({
      version: 1,
      comment: 'rejected',
      reviews: [{
        id: 'R1', branch: 'b', phase: 'harness', stage: 'review',
        round: 1, reviewer: 'g', verdict: 'findings',
      }],
      entries: [{
        id: 'E1', branch: 'b', phase: 'harness', stage: 'review',
        round: 1, reviewer: 'g', class: 'bug', severity: 'low',
        status: 'rejected', closedBy: null, text: 'owner rejected this finding',
      }],
    });
    assert.strictEqual(stats.totals.open, 0);
    assert.strictEqual(stats.totals.closed, 0);
    assert.strictEqual(stats.byPhase.harness.open, 0);
    assert.strictEqual(stats.byPhase.harness.closed, 0);
    assert.strictEqual(stats.byPhase.harness.entries, 1);
  });

  check('sources end with a newline', () => {
    const files = [
      CLI,
      path.join(REPO_ROOT, 'scripts', 'lib', 'cursor-plugin', 'ledger-stats.js'),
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
