#!/usr/bin/env node
'use strict';

/**
 * Generate or lint cloud-agent prompts for the cursor-plugin harness.
 *
 *   node scripts/cursor-plugin/prompt-gen.js --role fix|review|final|merge [options]
 *   node scripts/cursor-plugin/prompt-gen.js --check <file|-> [--repo <path>] [--json]
 *
 * Exit 0 success / PASS, 1 lint FAIL, 2 usage or input errors.
 */

const fs = require('fs');
const path = require('path');
const {
  CliError,
  generatePrompt,
  lintPrompt,
  formatLintTable,
  parsePromptGenArgs,
  resolveGenerateContext,
  writePrompt,
  readStdin,
  defaultLedgerPath,
  loadLedgerOptional,
} = require('../lib/cursor-plugin/prompt-gen');

function usage() {
  console.log(`Usage:
  node scripts/cursor-plugin/prompt-gen.js --role <fix|review|final|merge> [options]
  node scripts/cursor-plugin/prompt-gen.js --check <file|-> [--repo <path>] [--ledger <path>] [--json]

Generate:
  --role <role>           fix | review | final | merge (required unless --check)
  --repo <path>           Git repo (default: cwd)
  --branch <name>         Branch (default: current; detached HEAD requires --branch)
  --base <ref>            Base commit/branch (default: origin/main or main)
  --head <ref>            Head commit (default: HEAD)
  --phase <name>          Phase id (default: phases/current.json phase, else harness; empty → exit 2)
  --files <p1,p2>         Existing files for @ refs (repeatable; default: git diff)
  --new-files <p1,p2>     Paths not yet on disk (always plain, never @)
  --goal <text>           Short run goal
  --findings-file <path>  Findings text for fix prompts
  --ledger <path>         review-ledger.json (explicit missing/invalid → exit 2)
  --out <path>            Write prompt to file instead of stdout

Check:
  --check <file|->        Lint a prompt file or stdin
  --json                  Machine-readable --check result
  -h, --help              Show this help

Examples:
  node scripts/cursor-plugin/prompt-gen.js --role review --phase packaging
  node scripts/cursor-plugin/prompt-gen.js --check /tmp/ecc-prompt.md
`);
}

function fail(err) {
  const code = err && err.exitCode ? err.exitCode : 2;
  const msg = String((err && err.message) || err).split('\n')[0];
  console.error(msg);
  process.exit(code);
}

function runCheck(args) {
  const repoRoot = path.resolve(args.repo);
  if (!fs.existsSync(repoRoot) || !fs.statSync(repoRoot).isDirectory()) {
    throw new CliError(`repo not found: ${args.repo}`);
  }
  let text;
  if (args.check === '-') {
    text = readStdin();
  } else {
    const fp = path.resolve(args.check);
    if (!fs.existsSync(fp) || !fs.statSync(fp).isFile()) {
      throw new CliError(`prompt file not found: ${args.check}`);
    }
    text = fs.readFileSync(fp, 'utf8');
  }
  const ledgerPath = args.ledgerSet
    ? path.resolve(args.ledger)
    : defaultLedgerPath(repoRoot);
  if (args.ledgerSet) {
    loadLedgerOptional(ledgerPath, true);
  }
  const result = lintPrompt(text, { repoRoot, ledgerPath });
  if (args.json) {
    process.stdout.write(`${JSON.stringify({
      ok: result.ok,
      result: result.ok ? 'PASS' : 'FAIL',
      checks: result.checks,
    }, null, 2)}\n`);
  } else {
    process.stdout.write(formatLintTable(result));
  }
  process.exit(result.ok ? 0 : 1);
}

function main() {
  try {
    const args = parsePromptGenArgs(process.argv);
    if (args.help) {
      usage();
      process.exit(0);
    }
    if (args.phaseSet && !String(args.phase || '').trim()) {
      throw new CliError(`invalid --phase: ${args.phase}`);
    }
    if (args.check != null) {
      runCheck(args);
      return;
    }
    const ctx = resolveGenerateContext(args);
    const text = generatePrompt(ctx);
    writePrompt(text, ctx.out);
    process.exit(0);
  } catch (err) {
    fail(err instanceof CliError ? err : new CliError(String((err && err.message) || err).split('\n')[0]));
  }
}

if (require.main === module) main();

module.exports = { main };
