'use strict';

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const {
  loadLedger,
  validateLedger,
  summarize,
  formatSummaryLine,
  defaultLedgerPath,
} = require('../review-ledger');

const SHA_RE = /^[0-9a-f]{40}$/;
const MUTANT_KEYS = new Set(['id', 'proof']);
const COND_RE = /\bcond\s+(\d+):(\d+):(\d+)\b/g;

function mutantIdLine(id) {
  const m = String(id).match(/:(\d+):(\d+)(?::(\d+))?$/);
  return m ? Number(m[1]) : null;
}

function checkClosedByShas(repoRoot, doc) {
  const seen = new Set();
  for (const entry of doc.entries || []) {
    const sha = entry && entry.closedBy;
    if (sha == null || sha === '') continue;
    if (typeof sha !== 'string' || !SHA_RE.test(sha)) {
      return `closedBy is not a 40-hex commit: ${sha}`;
    }
    if (seen.has(sha)) continue;
    seen.add(sha);
    const r = spawnSync('git', ['cat-file', '-e', `${sha}^{commit}`], {
      cwd: repoRoot,
      encoding: 'utf8',
    });
    if (r.status !== 0) return `closedBy commit missing: ${sha}`;
  }
  return null;
}

function checkEquivalentMutants(repoRoot) {
  const file = path.join(repoRoot, 'cursor-plugin', 'maps', 'equivalent-mutants.json');
  let raw;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch (err) {
    return `equivalent-mutants unreadable: ${err.code || err.message}`;
  }
  let doc;
  try {
    doc = JSON.parse(raw);
  } catch {
    return 'equivalent-mutants invalid JSON';
  }
  if (!Array.isArray(doc)) return 'equivalent-mutants must be an array';
  for (let i = 0; i < doc.length; i += 1) {
    const row = doc[i];
    if (row == null || typeof row !== 'object' || Array.isArray(row)) {
      return `equivalent-mutants[${i}] must be an object`;
    }
    for (const key of Object.keys(row)) {
      if (!MUTANT_KEYS.has(key)) return `equivalent-mutants[${i}] unknown field '${key}'`;
    }
    if (typeof row.id !== 'string' || !row.id.trim()) {
      return `equivalent-mutants[${i}] id must be a non-empty string`;
    }
    if (typeof row.proof !== 'string' || !row.proof.trim()) {
      return `equivalent-mutants[${i}] proof must be a non-empty string`;
    }
    const idLine = mutantIdLine(row.id);
    if (idLine == null) return `equivalent-mutants[${i}] id has no line number`;
    COND_RE.lastIndex = 0;
    let m;
    while ((m = COND_RE.exec(row.proof)) !== null) {
      if (Number(m[1]) !== idLine) {
        return `equivalent-mutants[${i}] proof cites cond ${m[1]} but id line is ${idLine}`;
      }
    }
  }
  return null;
}

function run(ctx) {
  const ledgerPath = defaultLedgerPath(ctx.repoRoot);
  let doc;
  try {
    doc = loadLedger(ledgerPath);
  } catch (err) {
    const details = err instanceof SyntaxError
      ? 'invalid JSON'
      : (err instanceof Error && err.message
        ? String(err.message)
        : String(err)).split('\n')[0];
    return { ok: false, details };
  }
  const errors = validateLedger(doc);
  if (errors.length) {
    return { ok: false, details: errors.slice(0, 5).join('; ') };
  }
  const shaErr = checkClosedByShas(ctx.repoRoot, doc);
  if (shaErr) return { ok: false, details: shaErr };
  const mutErr = checkEquivalentMutants(ctx.repoRoot);
  if (mutErr) return { ok: false, details: mutErr };
  const line = formatSummaryLine(summarize(doc));
  return { ok: true, details: line };
}

module.exports = { run, checkClosedByShas, checkEquivalentMutants, mutantIdLine };
