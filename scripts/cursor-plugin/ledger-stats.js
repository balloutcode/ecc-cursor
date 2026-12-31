#!/usr/bin/env node
'use strict';

/**
 * Read-only analytics for cursor-plugin/maps/review-ledger.json.
 *
 *   node scripts/cursor-plugin/ledger-stats.js [--ledger <path>] [--repo <path>]
 *     [--phase <name>] [--format md|json] [--top <N>] [--fail-on-open]
 *
 * Exit 0 on success, 1 with --fail-on-open when any selected entry has status === 'open',
 * 2 on usage / ledger errors.
 */

const path = require('path');
const {
  computeLedgerStats,
  formatMarkdown,
  formatJson,
  readValidatedLedger,
  resolveLedgerPath,
  DEFAULT_TOP,
} = require('../lib/cursor-plugin/ledger-stats');

function fail(msg, code = 2) {
  console.error(msg);
  process.exit(code);
}

function parseArgs(argv) {
  const args = {
    ledger: null,
    ledgerSet: false,
    repo: process.cwd(),
    repoSet: false,
    phase: null,
    format: 'md',
    top: DEFAULT_TOP,
    failOnOpen: false,
    help: false,
  };
  const valueFlags = new Set(['--ledger', '--repo', '--phase', '--format', '--top']);
  for (let i = 2; i < argv.length; i += 1) {
    const raw = argv[i];
    if (raw === '--help' || raw === '-h') {
      args.help = true;
      continue;
    }
    if (raw === '--fail-on-open') {
      args.failOnOpen = true;
      continue;
    }
    let flag = raw;
    let inline = null;
    const eq = raw.indexOf('=');
    if (raw.startsWith('--') && eq !== -1) {
      flag = raw.slice(0, eq);
      inline = raw.slice(eq + 1);
    }
    if (!valueFlags.has(flag) && flag !== '--fail-on-open') {
      fail(`unknown option: ${raw}`);
    }
    if (flag === '--fail-on-open') {
      fail(`boolean flag does not take a value: ${raw}`);
    }
    if (inline === 'true' || inline === 'false') {
      fail(`flag ${flag} requires a value, not ${inline}`);
    }
    let value = inline;
    if (value == null) {
      value = argv[++i];
      if (value == null || value.startsWith('-')) fail(`missing value for ${flag}`);
    }
    if (flag === '--ledger') {
      args.ledger = value;
      args.ledgerSet = true;
    } else if (flag === '--repo') {
      args.repo = value;
      args.repoSet = true;
    }
    else if (flag === '--phase') args.phase = value;
    else if (flag === '--format') args.format = value;
    else if (flag === '--top') args.top = value;
  }
  if (args.format !== 'md' && args.format !== 'json') {
    fail(`invalid --format: ${args.format} (expected md|json)`);
  }
  if (!/^[1-9]\d*$/.test(String(args.top))) {
    fail(`invalid --top: ${args.top} (expected integer >= 1)`);
  }
  args.top = Number(args.top);
  if (!Number.isSafeInteger(args.top) || args.top < 1) {
    fail(`invalid --top: ${args.top} (expected integer >= 1)`);
  }
  if (args.ledgerSet && !String(args.ledger || '').trim()) {
    fail('missing value for --ledger');
  }
  if (args.repoSet && !String(args.repo || '').trim()) {
    fail('missing value for --repo');
  }
  args.repo = path.resolve(args.repo);
  if (args.phase !== null && !String(args.phase).trim()) {
    fail(`invalid --phase: ${args.phase}`);
  }
  return args;
}

function usage() {
  console.log(`Usage: node scripts/cursor-plugin/ledger-stats.js [options]

Read-only analytics over review-ledger.json.

  --ledger <path>   Ledger file (default: <repo>/cursor-plugin/maps/review-ledger.json)
  --repo <path>     Repo root (default: cwd)
  --phase <name>    Filter to one phase (unknown phase → empty zero report; empty → exit 2)
  --format md|json  Output format (default: md)
  --top <N>         Hotspot limit, integer >= 1 (default: 10)
  --fail-on-open    Exit 1 if any selected entry has status === 'open'
  -h, --help        Show this help

Examples:
  node scripts/cursor-plugin/ledger-stats.js
  node scripts/cursor-plugin/ledger-stats.js --phase packaging --format json
`);
}

function main() {
  try {
    const args = parseArgs(process.argv);
    if (args.help) {
      usage();
      process.exit(0);
    }
    const ledgerPath = resolveLedgerPath(args.repo, args.ledger);
    let doc;
    try {
      doc = readValidatedLedger(ledgerPath);
    } catch (err) {
      fail(String((err && err.message) || err).split('\n')[0]);
    }
    const stats = computeLedgerStats(doc, { phase: args.phase, top: args.top });
    const text = args.format === 'json' ? formatJson(stats) : formatMarkdown(stats);
    process.stdout.write(text);
    if (args.failOnOpen && stats.totals.open > 0) process.exit(1);
    process.exit(0);
  } catch (err) {
    fail(String((err && err.message) || err).split('\n')[0]);
  }
}

if (require.main === module) main();

module.exports = { parseArgs, main };
