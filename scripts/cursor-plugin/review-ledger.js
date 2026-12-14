#!/usr/bin/env node
'use strict';

/**
 * Validate and summarize cursor-plugin review ledger.
 *
 *   node scripts/cursor-plugin/review-ledger.js [path-to-review-ledger.json]
 */

const path = require('path');
const {
  loadLedger,
  validateLedger,
  summarize,
  formatSummaryLine,
  defaultLedgerPath,
} = require('../lib/cursor-plugin/review-ledger');
const { REPO_ROOT } = require('../lib/cursor-plugin/bundle-diff');

function main() {
  const args = process.argv.slice(2);
  for (const arg of args) {
    if (arg.startsWith('--')) {
      console.error(`unknown option: ${arg}`);
      process.exit(1);
    }
  }
  const ledgerPath = args[0]
    ? path.resolve(args[0])
    : defaultLedgerPath(REPO_ROOT);
  let doc;
  try {
    doc = loadLedger(ledgerPath);
  } catch (err) {
    console.error(err.message || String(err));
    process.exit(1);
  }
  const errors = validateLedger(doc);
  if (errors.length) {
    for (const e of errors) console.error(e);
    process.exit(1);
  }
  const s = summarize(doc);
  console.log(formatSummaryLine(s));
}

main();