'use strict';

const path = require('path');
const {
  loadLedger,
  validateLedger,
  summarize,
  formatSummaryLine,
  defaultLedgerPath,
} = require('../review-ledger');

function run(ctx) {
  const ledgerPath = defaultLedgerPath(ctx.repoRoot);
  let doc;
  try {
    doc = loadLedger(ledgerPath);
  } catch (err) {
    return { ok: false, details: err.message || String(err) };
  }
  const errors = validateLedger(doc);
  if (errors.length) {
    return { ok: false, details: errors.slice(0, 5).join('; ') };
  }
  const line = formatSummaryLine(summarize(doc));
  return { ok: true, details: line };
}

module.exports = { run };