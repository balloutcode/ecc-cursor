'use strict';

/**
 * Read-only analytics over cursor-plugin/maps/review-ledger.json.
 * Reuses loadLedger / validateLedger / summarize from review-ledger.js.
 */

const path = require('path');
const {
  loadLedger,
  validateLedger,
  summarize,
  defaultLedgerPath,
  CLASSES,
  reviewKey,
} = require('./review-ledger');

const DEFAULT_TOP = 10;
const RECENT_N = 8;
const AREA_FIELDS = ['file', 'files', 'area', 'target', 'summary'];
const PATH_RE = /(?:^|[\s`'"(])((?:[\w.-]+\/)+[\w./-]+\.[A-Za-z0-9]+|[\w.-]+\.(?:js|mjs|cjs|md|mdc|json|yml|yaml))/g;
const IDENT_RE = /\b([A-Za-z][A-Za-z0-9_-]{5,})\b/g;
const IDENT_STOP = new Set([
  'review', 'reviews', 'finding', 'findings', 'closed', 'status', 'should',
  'without', 'instead', 'because', 'passed', 'failed', 'missing', 'invalid',
  'string', 'object', 'number', 'branch', 'phase', 'commit', 'change',
  'changed', 'changes', 'before', 'after', 'always', 'return', 'returns',
  'accepted', 'rejected', 'tested', 'untested', 'fixture', 'fixtures',
]);

function isRecord(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

function round1(n) {
  return Math.round(n * 10) / 10;
}

function round2(n) {
  return Math.round(n * 100) / 100;
}

function pct(part, whole) {
  if (!whole) return 0;
  return round1((part / whole) * 100);
}

function sortCountName(a, b) {
  if (b.count !== a.count) return b.count - a.count;
  return String(a.name).localeCompare(String(b.name));
}

function addArea(map, name, id) {
  const key = String(name || '').trim();
  if (!key) return;
  let row = map.get(key);
  if (!row) {
    row = { name: key, count: 0, ids: [] };
    map.set(key, row);
  }
  row.count += 1;
  if (id && !row.ids.includes(id) && row.ids.length < 8) row.ids.push(id);
}

function extractAreas(entry) {
  const found = new Set();
  if (!isRecord(entry)) return found;
  for (const field of AREA_FIELDS) {
    const v = entry[field];
    if (typeof v === 'string' && v.trim()) found.add(v.trim());
    else if (Array.isArray(v)) {
      for (const item of v) {
        if (typeof item === 'string' && item.trim()) found.add(item.trim());
      }
    }
  }
  const text = typeof entry.text === 'string' ? entry.text : '';
  PATH_RE.lastIndex = 0;
  let m;
  while ((m = PATH_RE.exec(text))) found.add(m[1]);
  IDENT_RE.lastIndex = 0;
  while ((m = IDENT_RE.exec(text))) {
    const tok = m[1];
    if (IDENT_STOP.has(tok.toLowerCase())) continue;
    if (/[A-Z]/.test(tok.slice(1)) || tok.includes('_')) {
      found.add(tok);
    }
  }
  return found;
}

function filterLedger(doc, phase) {
  const reviews = Array.isArray(doc.reviews) ? doc.reviews.filter(isRecord) : [];
  const entries = Array.isArray(doc.entries) ? doc.entries.filter(isRecord) : [];
  if (!phase) return { reviews, entries };
  return {
    reviews: reviews.filter(r => r.phase === phase),
    entries: entries.filter(e => e.phase === phase),
  };
}

function computeLedgerStats(ledger, opts = {}) {
  const phase = opts.phase || null;
  const top = Number.isInteger(opts.top) && opts.top >= 1 ? opts.top : DEFAULT_TOP;
  const empty = {
    phase,
    top,
    totals: {
      entries: 0,
      closed: 0,
      open: 0,
      reviews: 0,
      clean: 0,
      notClean: 0,
      cleanRate: 0,
      avgFindingsPerReview: 0,
      maxFindingsPerReview: 0,
      findingsPerReview: [],
    },
    byPhase: Object.create(null),
    byClass: Object.create(null),
    hotspots: { classes: [], areas: [] },
    convergence: {
      recent: [],
      recentAvg: 0,
      overallAvg: 0,
      recentVerdicts: [],
    },
  };
  if (!isRecord(ledger)) return empty;

  const { reviews, entries } = filterLedger(ledger, phase);
  const summary = summarize({ reviews, entries });
  const findingsByKey = new Map();
  for (const e of entries) {
    const rk = reviewKey(e);
    findingsByKey.set(rk, (findingsByKey.get(rk) || 0) + 1);
  }
  const findingsPerReview = reviews.map(r => findingsByKey.get(reviewKey(r)) || 0);
  const reviewCount = reviews.length;
  const clean = reviews.filter(r => r.verdict === 'clean').length;
  const notClean = reviewCount - clean;
  const closed = entries.filter(e => e.status === 'closed').length;
  const open = entries.filter(e => e.status === 'open').length;
  const sumFindings = findingsPerReview.reduce((a, b) => a + b, 0);
  const avg = reviewCount ? round2(sumFindings / reviewCount) : 0;
  const maxFindings = findingsPerReview.length ? Math.max(...findingsPerReview) : 0;

  const byPhase = Object.create(null);
  for (const e of entries) {
    const p = typeof e.phase === 'string' && e.phase ? e.phase : '(unknown)';
    if (!byPhase[p]) {
      byPhase[p] = { entries: 0, closed: 0, open: 0, byClass: Object.create(null) };
    }
    byPhase[p].entries += 1;
    if (e.status === 'closed') byPhase[p].closed += 1;
    else if (e.status === 'open') byPhase[p].open += 1;
    const cls = typeof e.class === 'string' && e.class ? e.class : '(unknown)';
    byPhase[p].byClass[cls] = (byPhase[p].byClass[cls] || 0) + 1;
  }

  const classCounts = Object.create(null);
  for (const c of CLASSES) classCounts[c] = 0;
  for (const e of entries) {
    const cls = typeof e.class === 'string' && e.class ? e.class : '(unknown)';
    classCounts[cls] = (classCounts[cls] || 0) + 1;
  }
  const byClass = Object.create(null);
  for (const [name, count] of Object.entries(classCounts)) {
    if (count === 0 && CLASSES.has(name)) {
      byClass[name] = { count: 0, share: 0 };
      continue;
    }
    if (count === 0) continue;
    byClass[name] = { count, share: pct(count, entries.length) };
  }

  const classHot = [];
  const classIds = new Map();
  for (const e of entries) {
    const cls = typeof e.class === 'string' && e.class ? e.class : '(unknown)';
    if (!classIds.has(cls)) classIds.set(cls, []);
    classIds.get(cls).push(e.id);
  }
  for (const [name, ids] of classIds) {
    if (ids.length >= 2) classHot.push({ name, count: ids.length, ids: ids.slice(0, 8) });
  }
  classHot.sort(sortCountName);

  const areaMap = new Map();
  for (const e of entries) {
    for (const area of extractAreas(e)) addArea(areaMap, area, e.id);
  }
  const areaHot = [...areaMap.values()]
    .filter(row => row.count >= 2)
    .sort(sortCountName)
    .slice(0, top);

  const recent = findingsPerReview.slice(-RECENT_N);
  const recentAvg = recent.length
    ? round2(recent.reduce((a, b) => a + b, 0) / recent.length)
    : 0;
  const recentVerdicts = reviews.slice(-RECENT_N).map(r => (
    r.verdict === 'clean' ? 'clean' : 'findings'
  ));

  return {
    phase,
    top,
    totals: {
      entries: entries.length,
      closed,
      open,
      reviews: reviewCount,
      clean,
      notClean,
      cleanRate: reviewCount ? pct(clean, reviewCount) : 0,
      avgFindingsPerReview: avg,
      maxFindingsPerReview: maxFindings,
      findingsPerReview,
    },
    byPhase: Object.fromEntries(
      Object.keys(byPhase).sort().map(k => {
        const row = byPhase[k];
        return [k, {
          entries: row.entries,
          closed: row.closed,
          open: row.open,
          byClass: Object.fromEntries(Object.keys(row.byClass).sort().map(c => [c, row.byClass[c]])),
        }];
      })
    ),
    byClass,
    hotspots: {
      classes: classHot.slice(0, top),
      areas: areaHot,
    },
    convergence: {
      recent,
      recentAvg,
      overallAvg: avg,
      recentVerdicts,
    },
    summaryLine: {
      entries: summary.entryTotal,
      reviews: summary.reviewTotal,
      clean: summary.reviewClean,
    },
  };
}

function mdTable(headers, rows) {
  const head = `| ${headers.join(' | ')} |`;
  const sep = `| ${headers.map(() => '---').join(' | ')} |`;
  const body = rows.map(r => `| ${r.join(' | ')} |`).join('\n');
  return [head, sep, body].filter(Boolean).join('\n');
}

function formatMarkdown(stats) {
  const t = stats.totals;
  const lines = [];
  lines.push('# review-ledger stats');
  lines.push('');
  if (stats.phase) lines.push(`Phase filter: \`${stats.phase}\``);
  else lines.push('Phase filter: (all)');
  lines.push('');
  lines.push('## Totals');
  lines.push('');
  lines.push(mdTable(
    ['metric', 'value'],
    [
      ['entries', String(t.entries)],
      ['closed', String(t.closed)],
      ['open', String(t.open)],
      ['reviews', String(t.reviews)],
      ['clean', String(t.clean)],
      ['notClean', String(t.notClean)],
      ['cleanRate', `${t.cleanRate}%`],
      ['avgFindingsPerReview', String(t.avgFindingsPerReview)],
      ['maxFindingsPerReview', String(t.maxFindingsPerReview)],
      ['findingsPerReview', t.findingsPerReview.join(',') || ''],
    ]
  ));
  lines.push('');
  lines.push(`entries=${t.entries} reviews=${t.reviews} clean=${t.clean}`);
  lines.push('');
  lines.push('## By phase');
  lines.push('');
  const phaseRows = Object.entries(stats.byPhase).map(([name, row]) => [
    name,
    String(row.entries),
    String(row.closed),
    String(row.open),
    Object.entries(row.byClass).map(([c, n]) => `${c}=${n}`).join(' ') || '',
  ]);
  lines.push(phaseRows.length
    ? mdTable(['phase', 'entries', 'closed', 'open', 'classes'], phaseRows)
    : '_none_');
  lines.push('');
  lines.push('## By class');
  lines.push('');
  const classRows = Object.entries(stats.byClass).map(([name, row]) => [
    name, String(row.count), `${row.share}%`,
  ]);
  lines.push(classRows.length
    ? mdTable(['class', 'count', 'share'], classRows)
    : '_none_');
  lines.push('');
  lines.push('## Recurring hotspots');
  lines.push('');
  lines.push('### Classes (≥2)');
  lines.push('');
  const ch = stats.hotspots.classes.map(r => [r.name, String(r.count), r.ids.join(', ')]);
  lines.push(ch.length ? mdTable(['class', 'count', 'ids'], ch) : '_none_');
  lines.push('');
  lines.push(`### Areas / files (top ${stats.top})`);
  lines.push('');
  const ah = stats.hotspots.areas.map(r => [r.name, String(r.count), r.ids.join(', ')]);
  lines.push(ah.length ? mdTable(['area', 'count', 'ids'], ah) : '_none_');
  lines.push('');
  lines.push('## Convergence');
  lines.push('');
  const c = stats.convergence;
  lines.push(mdTable(
    ['metric', 'value'],
    [
      ['recent', c.recent.join(',') || ''],
      ['recentAvg', String(c.recentAvg)],
      ['overallAvg', String(c.overallAvg)],
      ['recentVerdicts', c.recentVerdicts.join(',') || ''],
    ]
  ));
  lines.push('');
  return `${lines.join('\n')}\n`;
}

function formatJson(stats) {
  const { summaryLine, ...rest } = stats;
  return `${JSON.stringify(rest, null, 2)}\n`;
}

function readValidatedLedger(filePath) {
  let doc;
  try {
    doc = loadLedger(filePath);
  } catch (err) {
    const msg = err instanceof SyntaxError
      ? 'invalid JSON'
      : String((err && err.message) || err).split('\n')[0];
    const e = new Error(msg);
    e.code = 'LEDGER';
    throw e;
  }
  const errors = validateLedger(doc);
  if (errors.length) {
    const e = new Error(errors[0]);
    e.code = 'LEDGER';
    throw e;
  }
  return doc;
}

function resolveLedgerPath(repoRoot, ledgerFlag) {
  if (ledgerFlag != null && String(ledgerFlag).trim()) return path.resolve(ledgerFlag);
  return defaultLedgerPath(repoRoot);
}

module.exports = {
  DEFAULT_TOP,
  RECENT_N,
  computeLedgerStats,
  formatMarkdown,
  formatJson,
  readValidatedLedger,
  resolveLedgerPath,
  extractAreas,
};
