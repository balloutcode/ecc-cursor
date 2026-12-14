'use strict';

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
  const line = formatSummaryLine(summarize(doc));
  return { ok: true, details: line };
}

module.exports = { run };
