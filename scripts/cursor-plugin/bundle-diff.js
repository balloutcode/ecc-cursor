#!/usr/bin/env node
'use strict';

/**
 * Compare built plugin bundle at HEAD vs a base ref.
 *
 *   node scripts/cursor-plugin/bundle-diff.js [--base <ref>] [--json] [--list]
 */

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

function main() {
  let args;
  let headSnap = null;
  try {
    args = parseArgs(process.argv);
  } catch (err) {
    console.error(String(err.message || err));
    usage();
    process.exit(1);
    return;
  }
  if (args.help) {
    usage();
    process.exit(0);
    return;
  }

  try {
    const base = args.base || resolveDefaultBase(REPO_ROOT);
    const liveBundle = path.join(REPO_ROOT, DEFAULT_BUNDLE_REL);
    const build = spawnNodeBuild(REPO_ROOT);
    if (build.status !== 0) {
      console.error(build.stderr || build.stdout || 'build failed');
      process.exit(1);
      return;
    }
    headSnap = snapshotHeadBundle(liveBundle);

    const baseMat = ensureBaseBundle(base, { repoRoot: REPO_ROOT });
    if (!baseMat.ok) {
      console.error(baseMat.error);
      process.exit(1);
      return;
    }

    const diff = compareBundleTrees(baseMat.bundleRoot, headSnap.bundleRoot);
    if (args.json) {
      console.log(JSON.stringify(bundleDiffToJson(diff, {
        base,
        baseSha: baseMat.sha,
        fromCache: baseMat.fromCache,
      }), null, 2));
      process.exit(0);
      return;
    }

    console.log(formatBundleDiffHeadline(diff));
    console.log(formatCategoryTable(diff));
    if (args.list) {
      console.log('');
      console.log(formatListOutput(diff));
    }
    process.exit(0);
  } finally {
    if (headSnap && typeof headSnap.cleanup === 'function') {
      headSnap.cleanup();
    }
  }
}

if (require.main === module) {
  main();
}