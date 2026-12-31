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
  formatBuildFailure,
  HEAD_SNAPSHOT_PARALLEL_MSG,
  pruneOrphanBundleTempDirs,
  resolveBaseSha,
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
    else if (a === '--base') {
      const value = list[++i];
      args.base = value == null ? '' : value;
    } else if (a.startsWith('--base=')) args.base = a.slice('--base='.length);
    else throw new Error(`Unknown argument: ${a}`);
  }
  return args;
}

function usage() {
  console.log(`Usage: node scripts/cursor-plugin/bundle-diff.js [options]

Options:
  --base <ref>   Base ref (default: resolveDefaultBase())
  --json         JSON report on stdout; with --list, prints only JSON
  --list         List changed paths (omitted when --json is set)
  -h, --help     Show help

Examples:
  node scripts/cursor-plugin/bundle-diff.js --base origin/main
  node scripts/cursor-plugin/bundle-diff.js --base origin/main --list
`);
}

function shortNoStack(err) {
  const raw = err instanceof Error ? (err.message || '') : String(err == null ? '' : err);
  const line = raw.split(/\r?\n/).map(s => s.trim()).find(s => s && !s.startsWith('at '));
  const chosen = line || 'unexpected error';
  const at = chosen.indexOf('    at ');
  return at === -1 ? chosen : chosen.slice(0, at).trim();
}

function readExpectedFileCount(reportPath) {
  if (!fs.existsSync(reportPath)) {
    return { ok: false, error: formatBuildFailure('report.json is missing; file count was not checked') };
  }
  let report;
  try {
    report = JSON.parse(fs.readFileSync(reportPath, 'utf8'));
  } catch (_) {
    return { ok: false, error: formatBuildFailure('report.json is invalid JSON; file count was not checked') };
  }
  if (!report || !report.counts || report.counts.files == null) {
    return {
      ok: false,
      error: formatBuildFailure('report.json has no counts.files; file count was not checked'),
    };
  }
  return { ok: true, files: report.counts.files };
}

/**
 * @returns {number} exit code
 */
function runBundleDiffCli(argv, options = {}) {
  let headSnap = null;
  const finish = () => {
    if (headSnap && typeof headSnap.cleanup === 'function') {
      headSnap.cleanup();
      headSnap = null;
    }
  };
  const fail = (message) => {
    console.error(message);
    finish();
    return 1;
  };
  let args;
  try {
    args = parseArgs(argv);
  } catch (err) {
    console.error(shortNoStack(err));
    usage();
    return 1;
  }
  if (args.help) {
    usage();
    return 0;
  }

  try {
    (options.pruneOrphanBundleTempDirs || pruneOrphanBundleTempDirs)({
      repoRoot: REPO_ROOT,
    });
  } catch (_) {
    /* orphan cleanup is best-effort */
  }

  try {
    if (args.base === '') {
      return fail('base ref is empty');
    }
    const base = args.base || resolveDefaultBase(REPO_ROOT);
    const shaRes = (options.resolveBaseSha || resolveBaseSha)(base, REPO_ROOT);
    if (!shaRes.ok) {
      return fail(shaRes.error);
    }
    const { resolveBuiltBundleRoot } = require('../lib/cursor-plugin/plugin-id');
    const liveBundle = resolveBuiltBundleRoot(REPO_ROOT);
    const spawnBuild = options.spawnNodeBuild || spawnNodeBuild;
    let build;
    try {
      build = spawnBuild(REPO_ROOT);
    } catch (err) {
      return fail(formatBuildFailure(err));
    }
    if (!build || build.status !== 0) {
      const raw = build ? (build.stderr || build.stdout || 'build failed') : 'build failed';
      return fail(formatBuildFailure(raw));
    }

    const counted = readExpectedFileCount(options.reportPath || REPORT_PATH);
    if (!counted.ok) return fail(counted.error);

    const snapFn = options.snapshotHeadBundle || snapshotHeadBundle;
    headSnap = snapFn(liveBundle, { expectedFileCount: counted.files });
    if (!headSnap || !headSnap.ok) {
      return fail((headSnap && headSnap.details) || HEAD_SNAPSHOT_PARALLEL_MSG);
    }

    const ensureBase = options.ensureBaseBundle || ensureBaseBundle;
    const baseMat = ensureBase(base, { repoRoot: REPO_ROOT });
    if (!baseMat.ok) {
      return fail(formatBuildFailure(baseMat.error));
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
    return fail(shortNoStack(err));
  }
}

function main() {
  process.exitCode = runBundleDiffCli(process.argv);
}

if (require.main === module) {
  main();
}

module.exports = { runBundleDiffCli, parseArgs, usage };
