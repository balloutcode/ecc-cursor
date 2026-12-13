#!/usr/bin/env node
'use strict';

/**
 * Scope guard for cursor-plugin harness branches.
 *
 *   node scripts/cursor-plugin/scope-guard.js --base <ref>
 *
 * Collects `git diff --name-status <base>...HEAD` plus uncommitted
 * tracked/untracked changes, classifies against cursor-plugin/maps/scope.json,
 * prints OUT OF SCOPE / GUARD FILES CHANGED / summary.
 *
 * Exit 1 if any path is out of scope; guard-only changes exit 0.
 * Dependencies: node + git only.
 */

const { spawnSync } = require('child_process');
const path = require('path');
const {
  REPO_ROOT,
  loadScope,
  classifyChange,
  parseNameStatusLine,
  normalizeRepoPath,
} = require('../lib/cursor-plugin/scope');

function usage(exitCode = 1) {
  console.log(`Usage: node scripts/cursor-plugin/scope-guard.js --base <git-ref>

Compares <base>...HEAD plus the working tree against cursor-plugin/maps/scope.json.
Exit 1 when any changed path is OUT OF SCOPE. Guard-file changes are reported
but do not fail the process.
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
  const result = spawnSync('git', gitArgs, {
    cwd: REPO_ROOT,
    encoding: 'utf8',
  });
  if (result.error) {
    throw result.error;
  }
  if (result.status !== 0) {
    const err = (result.stderr || result.stdout || '').trim();
    throw new Error(`git ${gitArgs.join(' ')} failed (${result.status}): ${err}`);
  }
  return result.stdout || '';
}

function collectNameStatus(base) {
  const range = `${base}...HEAD`;
  const committed = runGit(['diff', '--name-status', range]);
  // Unstaged + staged tracked changes vs HEAD.
  const unstaged = runGit(['diff', '--name-status', 'HEAD']);
  const staged = runGit(['diff', '--name-status', '--cached']);
  // Untracked (not ignored).
  const untrackedRaw = runGit(['ls-files', '--others', '--exclude-standard']);
  const lines = [];
  for (const block of [committed, unstaged, staged]) {
    for (const line of block.split('\n')) {
      if (line.trim()) lines.push(line);
    }
  }
  for (const file of untrackedRaw.split('\n')) {
    const p = normalizeRepoPath(file);
    if (p) lines.push(`A\t${p}`);
  }
  return lines;
}

function dedupeChanges(lines) {
  const byPath = new Map();
  for (const line of lines) {
    const change = parseNameStatusLine(line);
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
  let lines;
  try {
    lines = collectNameStatus(args.base);
  } catch (err) {
    console.error(String(err.message || err));
    process.exit(2);
  }

  const changes = dedupeChanges(lines);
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
