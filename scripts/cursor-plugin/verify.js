#!/usr/bin/env node
'use strict';

/**
 * Unified cursor-plugin verify entrypoint.
 *
 *   node scripts/cursor-plugin/verify.js [--base <ref>] [--phase <id>]
 *     [--phases <id1,id2,...>] [--jobs <N|auto>]
 *     [--json] [--report <file>] [--skip <id,...>] [--fast] [--allow-dirty]
 *
 * Exit 0 only when every step is ok.
 * Exit 2 for unknown / cyclic / unloadable phase profiles.
 * Exit 1 for any FAIL, explicit --skip, or unexpected internal error.
 */

const fs = require('fs');
const path = require('path');
const {
  parseArgs,
  runVerify,
  renderFullReport,
} = require('../lib/cursor-plugin/verify');

function usage(exitCode = 1) {
  console.log(`Usage: node scripts/cursor-plugin/verify.js [options]

Options:
  --base <ref>       Diff / scope base (default: merge-base with origin/main, else main)
  --phase <id>       Phase profile id (default: cursor-plugin/maps/phases/current.json)
  --phases <ids>     Comma-separated phase ids; shared steps run once
  --jobs <N|auto>    Test workers (default auto: min(4, cpus); 1 = sequential)
  --json             Machine-readable JSON on stdout (summary still in .summary)
  --report <file>    Write markdown report to <file>
  --skip <id,...>    Skip steps; SUMMARY shows SKIPPED and exit is 1
  --fast             Skip consumer harness audit (marked SKIPPED; does not fail exit)
  --allow-dirty      Dirty tree outside build/ is a warning, not FAIL
  -h, --help         Show this help
`);
  process.exit(exitCode);
}

function main() {
  try {
    let args;
    try {
      args = parseArgs(process.argv);
    } catch (err) {
      console.error(String(err.message || err));
      usage(1);
      return;
    }
    if (args.help) usage(0);

    const result = runVerify({ args });
    const reportText = renderFullReport(result);

    if (args.report) {
      const reportPath = path.isAbsolute(args.report)
        ? args.report
        : path.join(process.cwd(), args.report);
      fs.mkdirSync(path.dirname(reportPath), { recursive: true });
      fs.writeFileSync(reportPath, `${reportText}\n`, 'utf8');
    }

    if (args.json) {
      console.log(JSON.stringify({
        ok: result.ok,
        exitCode: result.exitCode,
        phaseId: result.phaseId,
        phases: result.phases || (result.phaseId ? [result.phaseId] : []),
        base: result.base,
        totalMs: result.totalMs,
        steps: result.steps.map(s => ({
          id: s.id,
          status: s.status,
          details: s.details,
          ms: s.ms,
          countsAsFail: s.countsAsFail,
        })),
        summary: result.summary,
        guardFilesChanged: result.guardFilesChanged || '',
        factsReport: result.factsReportSection || '',
        factsHits: result.factsHits || [],
        error: result.error || null,
      }, null, 2));
    } else {
      console.log(reportText);
    }

    process.exit(result.exitCode);
  } catch (err) {
    const message = err && err.message ? err.message : String(err);
    console.log(`## SUMMARY\nVERIFY: FAIL (internal error)\n${message}`);
    process.exit(1);
  }
}

if (require.main === module) {
  main();
}

module.exports = { main, usage };
