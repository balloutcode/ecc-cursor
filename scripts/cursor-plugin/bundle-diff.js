#!/usr/bin/env node
'use strict';

/**
 * Compare built plugin bundle at HEAD vs a base ref.
 *
 *   node scripts/cursor-plugin/bundle-diff.js [--base <ref>] [--json] [--list]
 */

const fs = require('fs');
const path = require('path');
const { resolveDefaultBase } = require('../lib/cursor-plugin/verify');
const {
  REPO_ROOT,
  DEFAULT_BUNDLE_REL,
  ensureBaseBundle,
  compareBundleTrees,
  formatBundleDiffHeadline,
  formatCategoryTable,
  formatListOutput,
  bundleDiffToJson,
  spawnNodeBuild,
  snapshotHeadBundle,
} = require('../lib/cursor-plugin/bundle-diff');

const REPORT_PATH = path.join(REPO_ROOT, 'build', 'cursor-plugin', 'report.json');

function parseArgs(argv) {
  const args = { base: null, json: false, list: false, help: false };
  const list = argv.slice(2);
  for (let i = 0; i < list.length; i += 1) {
    const a = list[i];
    if (a === '--help' || a === '-h') args.help = true;
    else if (a === '--json') args.json = true;
    else if (a === '--list') args.list = true;
    else if (a === '--base') args.base = list[++i];
    else if (a.startsWith('--base=')) args.base = a.slice('--base='.length);
    else throw new Error(`Unknown argument: ${a}`);
  }
  return args;
}

function usage() {
  console.log(`Usage: node scripts/cursor-plugin/bundle-diff.js [options]

Options:
  --base <ref>   Base ref (default: resolveDefaultBase())
  --json         Machine-readable JSON report
  --list         List changed paths
  -h, --help     Show help
`);
}

/**
 * @returns {number} exit code
 */
function runBundleDiffCli(argv) {
  let headSnap = null;
  let exitCode = 0;
  const finish = () => {
    if (headSnap && typeof headSnap.cleanup === 'function') {
      headSnap.cleanup();
      headSnap = null;
    }
  };
  let args;
  try {
    args = parseArgs(argv);
  } catch (err) {
    console.error(String(err.message || err));
    usage();
    return 1;
  }
  if (args.help) {
    usage();
    return 0;
  }

  try {
    const base = args.base || resolveDefaultBase(REPO_ROOT);
    const liveBundle = path.join(REPO_ROOT, DEFAULT_BUNDLE_REL);
    const build = spawnNodeBuild(REPO_ROOT);
    if (build.status !== 0) {
      console.error(build.stderr || build.stdout || 'build failed');
      exitCode = 1;
      return exitCode;
    }
    let expectedFileCount = null;
    const reportPath = REPORT_PATH;
    if (fs.existsSync(reportPath)) {
      try {
        const report = JSON.parse(fs.readFileSync(reportPath, 'utf8'));
        if (report.counts && report.counts.files != null) {
          expectedFileCount = report.counts.files;
        }
      } catch (_) {
        /* ignore */
      }
    }
    headSnap = snapshotHeadBundle(liveBundle, { expectedFileCount });
    if (!headSnap.ok) {
      console.error(headSnap.details);
      exitCode = 1;
      finish();
      return exitCode;
    }

    const baseMat = ensureBaseBundle(base, { repoRoot: REPO_ROOT });
    if (!baseMat.ok) {
      console.error(baseMat.error);
      exitCode = 1;
      finish();
      return exitCode;
    }

    const diff = compareBundleTrees(baseMat.bundleRoot, headSnap.bundleRoot);
    if (args.json) {
      console.log(JSON.stringify(bundleDiffToJson(diff, {
        base,
        baseSha: baseMat.sha,
        fromCache: baseMat.fromCache,
      }), null, 2));
      finish();
      return 0;
    }

    console.log(formatBundleDiffHeadline(diff));
    console.log(formatCategoryTable(diff));
    if (args.list) {
      console.log('');
      console.log(formatListOutput(diff));
    }
    finish();
    return 0;
  } catch (err) {
    exitCode = 1;
    console.error(String(err.message || err));
    finish();
    return exitCode;
  }
}

function main() {
  process.exitCode = runBundleDiffCli(process.argv);
}

if (require.main === module) {
  main();
}

module.exports = { runBundleDiffCli, parseArgs, usage };