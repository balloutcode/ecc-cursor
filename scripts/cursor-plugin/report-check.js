#!/usr/bin/env node
'use strict';

/** Check an agent report against git + review-ledger. Exit 0/1/2. */

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const { extractReportClaims, verifyReportClaims, formatReportCheck } = require('../lib/cursor-plugin/report-check');
const { loadLedger, validateLedger, summarize, defaultLedgerPath } = require('../lib/cursor-plugin/review-ledger');

function usage(msg) { console.error(msg); process.exit(2); }

function gitEnv() {
  const env = { ...process.env };
  for (const k of Object.keys(env)) {
    if (k === 'GIT_CONFIG_COUNT' || k.startsWith('GIT_CONFIG_KEY_') || k.startsWith('GIT_CONFIG_VALUE_') || k === 'GIT_CONFIG_PARAMETERS') delete env[k];
  }
  return env;
}

function git(repo, args, allowFail) {
  try {
    return execFileSync('git', ['-c', 'core.quotePath=false', ...args], {
      cwd: repo, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], env: gitEnv(),
    });
  } catch (err) {
    if (allowFail) return null;
    throw new Error(`git ${args.join(' ')} failed: ${String(err.stderr || err.message).trim().split('\n')[0]}`);
  }
}

function parseArgs(argv) {
  const args = { report: null, base: null, repo: process.cwd(), ledger: null, allowEmpty: false };
  for (let i = 2; i < argv.length; i += 1) {
    const a = argv[i];
    const eq = a.indexOf('=');
    const flag = eq > 0 ? a.slice(0, eq) : a;
    const inline = eq > 0 ? a.slice(eq + 1) : null;
    const val = () => {
      if (inline != null) return inline;
      const v = argv[++i];
      if (v == null || (String(v).startsWith('--') && v !== '-')) usage(`Missing value for ${flag}`);
      return v;
    };
    if (flag === '--report') args.report = val();
    else if (flag === '--base') args.base = val();
    else if (flag === '--repo') args.repo = val();
    else if (flag === '--ledger') args.ledger = val();
    else if (flag === '--allow-empty') {
      if (inline != null) usage(`Flag ${flag} does not take a value`);
      args.allowEmpty = true;
    } else usage(`Unknown argument: ${a}`);
  }
  return args;
}

function porcelainClean(repo) {
  return String(git(repo, ['status', '--porcelain', '-uall']) || '').split(/\r?\n/).filter(Boolean).every(line => {
    let rest = line.slice(3);
    if (rest.includes(' -> ')) rest = rest.split(' -> ').pop();
    rest = rest.replace(/^"+|"+$/g, '').replace(/\\/g, '/');
    return rest === 'build' || rest.startsWith('build/');
  });
}

function main() {
  const args = parseArgs(process.argv);
  if (!args.report) usage('Missing required --report <path|->');
  if (!args.base) usage('Missing required --base <ref>');
  const repo = path.resolve(args.repo);
  if (!fs.existsSync(repo) || !fs.statSync(repo).isDirectory()) usage(`--repo does not exist: ${args.repo}`);

  let markdown;
  if (args.report === '-') markdown = fs.readFileSync(0, 'utf8');
  else {
    const reportPath = path.resolve(args.report);
    if (!fs.existsSync(reportPath) || !fs.statSync(reportPath).isFile()) usage(`Report file not found: ${args.report}`);
    markdown = fs.readFileSync(reportPath, 'utf8');
  }

  const claims = extractReportClaims(markdown);
  const baseRaw = git(repo, ['rev-parse', '--verify', `${args.base}^{commit}`], true);
  if (!baseRaw) usage(`Invalid --base: ${args.base}`);
  const base = String(baseRaw).trim().toLowerCase();
  let head;
  try { head = String(git(repo, ['rev-parse', 'HEAD'])).trim().toLowerCase(); }
  catch (err) { usage(String(err.message || err)); }

  const commits = {};
  for (const sha of claims.shas) {
    const exists = String(git(repo, ['cat-file', '-t', sha], true) || '').trim() === 'commit';
    const ancestor = exists && (sha === head || git(repo, ['merge-base', '--is-ancestor', sha, head], true) !== null);
    commits[sha] = { exists, ancestor };
  }

  let ledgerCounts = { entries: 0, reviews: 0, clean: 0 };
  if (claims.ledger) {
    const ledgerPath = args.ledger ? path.resolve(args.ledger) : defaultLedgerPath(repo);
    let doc;
    try { doc = loadLedger(ledgerPath); }
    catch (_) { usage(`Cannot read ledger: ${ledgerPath}`); }
    const errors = validateLedger(doc);
    if (errors.length) usage(`Invalid ledger: ${errors[0]}`);
    const s = summarize(doc);
    ledgerCounts = { entries: s.entryTotal, reviews: s.reviewTotal, clean: s.reviewClean };
  }

  const changed = String(git(repo, ['diff', '--name-only', `${base}...HEAD`]) || '')
    .split(/\r?\n/).map(s => s.trim()).filter(Boolean);

  const result = verifyReportClaims(claims, {
    head, base, commits, ledger: ledgerCounts,
    changedFilesCount: changed.length, isClean: porcelainClean(repo),
  }, { allowEmpty: args.allowEmpty });

  process.stdout.write(`${formatReportCheck(result)}\n`);
  process.exit(result.ok ? 0 : 1);
}

if (require.main === module) main();
module.exports = { parseArgs, main };
