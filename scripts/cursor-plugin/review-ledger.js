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

function printHelp() {
  console.log(`Usage: node scripts/cursor-plugin/review-ledger.js [path-to-review-ledger.json]

Validate and summarize the cursor-plugin review ledger.

Options:
  -h, --help     Show this help

Examples:
  node scripts/cursor-plugin/review-ledger.js
  node scripts/cursor-plugin/review-ledger.js cursor-plugin/maps/review-ledger.json
`);
}

function main() {
  const args = process.argv.slice(2);
  if (args.includes('--help') || args.includes('-h')) {
    printHelp();
    process.exit(0);
  }
  const positionals = [];
  for (const arg of args) {
    if (arg.startsWith('-')) {
      console.error(`unknown option: ${arg}`);
      process.exit(1);
    }
    positionals.push(arg);
  }
  if (positionals.length > 1) {
    console.error(`unexpected argument: ${positionals[1]}`);
    process.exit(1);
  }
  const ledgerPath = positionals[0]
    ? path.resolve(positionals[0])
    : defaultLedgerPath(REPO_ROOT);
  let doc;
  try {
    doc = loadLedger(ledgerPath);
  } catch (err) {
    const msg = err instanceof SyntaxError
      ? 'invalid JSON'
      : String((err && err.message) || err).split('\n')[0];
    console.error(msg);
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
