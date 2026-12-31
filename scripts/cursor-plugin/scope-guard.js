#!/usr/bin/env node
'use strict';

/**
 * Scope guard for cursor-plugin harness branches.
 *
 *   node scripts/cursor-plugin/scope-guard.js --base <ref>
 *
 * Collects `git diff --name-status -z <base>...HEAD` plus uncommitted
 * tracked/untracked changes, classifies against cursor-plugin/maps/scope.json,
 * prints OUT OF SCOPE / GUARD FILES CHANGED / summary.
 *
 * Exit 1 if any path is out of scope; guard-only changes exit 0.
 * Dependencies: node + git only.
 */

const {
  REPO_ROOT,
  loadScope,
  classifyChange,
  parseNameStatusLine,
} = require('../lib/cursor-plugin/scope');
const {
  runGit: runGitRaw,
  splitNul,
  parseNameStatusZ,
  normalizeGitPath,
} = require('../lib/cursor-plugin/git-paths');

function usage(exitCode = 1) {
  console.log(`Usage: node scripts/cursor-plugin/scope-guard.js --base <git-ref>

Compares <base>...HEAD plus the working tree against cursor-plugin/maps/scope.json.
Exit 1 when any changed path is OUT OF SCOPE. Guard-file changes are reported
but do not fail the process.

Examples:
  node scripts/cursor-plugin/scope-guard.js --base origin/main
  node scripts/cursor-plugin/scope-guard.js --base HEAD
`);
  process.exit(exitCode);
}

function parseArgs(argv) {
  const args = { base: null, help: false, scopePath: null };
  for (let i = 2; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--help' || a === '-h') args.help = true;
    else if (a === '--base') {
      args.base = argv[++i];
    } else if (a.startsWith('--base=')) {
      args.base = a.slice('--base='.length);
    } else if (a === '--scope') {
      args.scopePath = argv[++i];
    } else if (a.startsWith('--scope=')) {
      args.scopePath = a.slice('--scope='.length);
    } else {
      console.error(`Unknown argument: ${a}`);
      usage(1);
    }
  }
  return args;
}

function runGit(gitArgs) {
  const result = runGitRaw(gitArgs, REPO_ROOT);
  if (result.status !== 0) {
    const err = (result.stderr || result.stdout || '').trim();
    throw new Error(`git ${gitArgs.join(' ')} failed (${result.status}): ${err}`);
  }
  return result.stdout || '';
}

function collectNameStatus(base) {
  const range = `${base}...HEAD`;
  const committed = parseNameStatusZ(runGit(['diff', '--name-status', '-z', range]), REPO_ROOT);
  // Unstaged + staged tracked changes vs HEAD.
  const unstaged = parseNameStatusZ(runGit(['diff', '--name-status', '-z', 'HEAD']), REPO_ROOT);
  const staged = parseNameStatusZ(runGit(['diff', '--name-status', '-z', '--cached']), REPO_ROOT);
  // Untracked (not ignored).
  const untracked = splitNul(runGit(['ls-files', '-z', '--others', '--exclude-standard']))
    .map(file => {
      const p = normalizeGitPath(file, REPO_ROOT);
      return p ? { status: 'A', path: p } : null;
    })
    .filter(Boolean);
  return [...committed, ...unstaged, ...staged, ...untracked];
}

function dedupeChanges(entries) {
  const byPath = new Map();
  for (const entry of entries) {
    // Accept raw name-status lines (tests / callers) or parsed records.
    const change = typeof entry === 'string' ? parseNameStatusLine(entry) : entry;
    if (!change || !change.path) continue;
    // Last write wins; prefer rename records when present.
    const prev = byPath.get(change.path);
    if (!prev || change.status === 'R' || change.status === 'C') {
      byPath.set(change.path, change);
    }
  }
  return [...byPath.values()].sort((a, b) => a.path.localeCompare(b.path));
}

function main() {
  const args = parseArgs(process.argv);
  if (args.help) usage(0);
  if (!args.base) {
    console.error('Missing required --base <ref>');
    usage(1);
  }

  const scope = loadScope(args.scopePath || undefined);
  let records;
  try {
    records = collectNameStatus(args.base);
  } catch (err) {
    console.error(String(err.message || err));
    process.exit(2);
  }

  const changes = dedupeChanges(records);
  const outOfScope = [];
  const guard = [];
  const allowed = [];

  for (const change of changes) {
    const result = classifyChange(change, scope);
    if (result.kind === 'out_of_scope') outOfScope.push(result);
    else if (result.kind === 'guard') guard.push(result);
    else allowed.push(result);
  }

  console.log(`scope-guard: base=${args.base} changes=${changes.length}`);
  console.log('');

  if (outOfScope.length > 0) {
    console.log('OUT OF SCOPE:');
    for (const item of outOfScope) {
      if (item.fromPath) {
        // Prefer toPath so R-from-upstream shows old -> new even when path is the old path.
        const dest = item.toPath || item.change.path || item.path;
        console.log(`  ${item.change.status}\t${item.fromPath} -> ${dest}`);
      } else {
        console.log(`  ${item.change.status}\t${item.path}`);
      }
    }
    console.log('');
  }

  if (guard.length > 0) {
    console.log('GUARD FILES CHANGED:');
    for (const item of guard) {
      if (item.fromPath) console.log(`  ${item.change.status}\t${item.fromPath} -> ${item.path}`);
      else console.log(`  ${item.change.status}\t${item.path}`);
    }
    console.log('');
  }

  console.log(
    `summary: allowed=${allowed.length} guard=${guard.length} out_of_scope=${outOfScope.length}`
  );

  if (outOfScope.length > 0) {
    process.exit(1);
  }
  process.exit(0);
}

if (require.main === module) {
  main();
}

module.exports = {
  parseArgs,
  collectNameStatus,
  dedupeChanges,
  main,
};
