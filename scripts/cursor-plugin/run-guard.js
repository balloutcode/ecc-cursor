#!/usr/bin/env node
'use strict';

/** Preflight / postflight guard. Exit 0 PASS, 1 FAIL, 2 usage. */

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const { evaluatePreflight, evaluatePostflight, formatGuardTable } = require('../lib/cursor-plugin/run-guard');
const { loadScope, applyScopeNarrowing, classifyChange } = require('../lib/cursor-plugin/scope');
const { parseNameStatusZ, splitNul, normalizeGitPath } = require('../lib/cursor-plugin/git-paths');

const TOOL_ROOT = path.resolve(__dirname, '..', '..');
const SHA40 = /^[0-9a-f]{40}$/i;
const PHASE_RE = /^[a-z0-9-]+$/;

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
  const args = { mode: null, expectHead: null, branch: null, base: null, phase: 'harness', tmpDir: '/tmp', repo: process.cwd(), allowPhaseChange: false };
  for (let i = 2; i < argv.length; i += 1) {
    const a = argv[i];
    const eq = a.indexOf('=');
    const flag = eq > 0 ? a.slice(0, eq) : a;
    const inline = eq > 0 ? a.slice(eq + 1) : null;
    const val = () => {
      if (inline != null) return inline;
      const v = argv[++i];
      if (v == null || String(v).startsWith('--')) usage(`Missing value for ${flag}`);
      return v;
    };
    if (flag === '--mode') args.mode = val();
    else if (flag === '--expect-head') args.expectHead = val();
    else if (flag === '--branch') args.branch = val();
    else if (flag === '--base') args.base = val();
    else if (flag === '--phase') args.phase = val();
    else if (flag === '--tmp-dir') args.tmpDir = val();
    else if (flag === '--repo') args.repo = val();
    else if (flag === '--allow-phase-change') {
      if (inline != null) usage(`Flag ${flag} does not take a value`);
      args.allowPhaseChange = true;
    } else usage(`Unknown argument: ${a}`);
  }
  return args;
}

function porcelainPaths(repo) {
  const paths = [];
  for (const line of String(git(repo, ['status', '--porcelain', '-uall']) || '').split(/\r?\n/)) {
    if (!line) continue;
    let rest = line.slice(3).replace(/^"+|"+$/g, '').replace(/\\/g, '/');
    if (rest.includes(' -> ')) {
      for (const part of rest.split(' -> ')) {
        const p = part.replace(/^"+|"+$/g, '');
        if (p) paths.push(p);
      }
    } else if (rest) {
      paths.push(rest);
    }
  }
  return paths;
}

function collectChanges(repo, base) {
  const range = `${base}...HEAD`;
  const committed = parseNameStatusZ(git(repo, ['diff', '--name-status', '-M', '-z', range]) || '', repo);
  const unstaged = parseNameStatusZ(git(repo, ['diff', '--name-status', '-M', '-z', 'HEAD']) || '', repo);
  const staged = parseNameStatusZ(git(repo, ['diff', '--name-status', '-M', '-z', '--cached']) || '', repo);
  const untracked = splitNul(git(repo, ['ls-files', '-z', '--others', '--exclude-standard']) || '')
    .map(file => {
      const p = normalizeGitPath(file, repo);
      return p ? { status: 'A', path: p } : null;
    })
    .filter(Boolean);
  return [...committed, ...unstaged, ...staged, ...untracked];
}

function pathsOfChanges(changes) {
  const paths = [];
  for (const change of changes) {
    if (change.fromPath) paths.push(change.fromPath);
    if (change.path) paths.push(change.path);
  }
  return paths;
}

function classifyChanges(changes, scope) {
  const outOfScope = [];
  for (const change of changes) {
    const result = classifyChange(change, scope);
    if (result.kind !== 'out_of_scope') continue;
    outOfScope.push(result.fromPath
      ? `${result.fromPath} -> ${result.toPath || result.path}`
      : result.path);
  }
  return { outOfScope };
}

function contentUnchanged(repo, spec, m) {
  const src = String(m[3] || '').toLowerCase();
  const dst = String(m[4] || '').toLowerCase();
  if (src && src === dst) return true;
  if (!/^0+$/.test(dst)) return false;
  let numstatArgs;
  if (spec.includes('--cached')) numstatArgs = ['diff', '--numstat', '--cached', '--', 'scripts/memory-mcp.mjs'];
  else if (spec.some(a => String(a).includes('...'))) {
    numstatArgs = ['diff', '--numstat', spec.find(a => String(a).includes('...')), '--', 'scripts/memory-mcp.mjs'];
  } else numstatArgs = ['diff', '--numstat', '--', 'scripts/memory-mcp.mjs'];
  const ns = String(git(repo, numstatArgs, true) || '').trim();
  if (/^0\t0(\t|$)/.test(ns)) return true;
  const hashed = String(git(repo, ['hash-object', '--', 'scripts/memory-mcp.mjs'], true) || '').trim().toLowerCase();
  return Boolean(hashed && src && (hashed === src || hashed.startsWith(src) || src.startsWith(hashed)));
}

function modeOnlyMemoryMcp(repo, base) {
  for (const spec of [
    ['diff', '--raw', `${base}...HEAD`, '--', 'scripts/memory-mcp.mjs'],
    ['diff', '--raw', 'HEAD', '--', 'scripts/memory-mcp.mjs'],
    ['diff', '--raw', '--cached', '--', 'scripts/memory-mcp.mjs'],
  ]) {
    for (const line of String(git(repo, spec, true) || '').split(/\r?\n/)) {
      const m = line.match(/^:(\d+)\s+(\d+)\s+([0-9a-f]+)\s+([0-9a-f]+)\s+/i);
      if (m && m[1] !== m[2] && contentUnchanged(repo, spec, m)) return true;
    }
  }
  return false;
}

function leftovers(tmpDir) {
  return fs.readdirSync(tmpDir).filter(n => /^ecc-(mutate|tmp|guard)-/.test(n));
}

function loadPhaseScope(repo, phase) {
  const localScope = path.join(repo, 'cursor-plugin', 'maps', 'scope.json');
  const scope = loadScope(fs.existsSync(localScope) ? localScope : path.join(TOOL_ROOT, 'cursor-plugin', 'maps', 'scope.json'));
  const localPhase = path.join(repo, 'cursor-plugin', 'maps', 'phases', `${phase}.json`);
  const phasePath = fs.existsSync(localPhase) ? localPhase : path.join(TOOL_ROOT, 'cursor-plugin', 'maps', 'phases', `${phase}.json`);
  if (!fs.existsSync(phasePath)) usage(`Unknown phase: ${phase}`);
  let raw;
  try { raw = JSON.parse(fs.readFileSync(phasePath, 'utf8')); }
  catch (err) { usage(`Invalid phase JSON (${phase}): ${err.message}`); }
  return applyScopeNarrowing(scope, (raw && raw.scope) || {}, phase);
}

function main() {
  const args = parseArgs(process.argv);
  if (args.mode !== 'preflight' && args.mode !== 'postflight') usage('Missing or invalid --mode (expected preflight|postflight)');
  if (args.expectHead && !SHA40.test(args.expectHead)) usage(`Invalid --expect-head (expected 40-hex): ${args.expectHead}`);
  if (!PHASE_RE.test(String(args.phase || ''))) usage(`Invalid --phase: ${args.phase}`);
  const repo = path.resolve(args.repo);
  if (!fs.existsSync(repo) || !fs.statSync(repo).isDirectory()) usage(`--repo does not exist: ${args.repo}`);
  if (args.mode === 'postflight' && !args.base) usage('Missing required --base <ref> for postflight');
  if (args.mode === 'postflight') {
    let st;
    try { st = fs.statSync(args.tmpDir); }
    catch (_) { usage(`--tmp-dir is not a directory: ${args.tmpDir}`); }
    if (!st.isDirectory()) usage(`--tmp-dir is not a directory: ${args.tmpDir}`);
  }

  let head, abbrev, dirty, wt;
  try {
    head = String(git(repo, ['rev-parse', 'HEAD'])).trim();
    abbrev = String(git(repo, ['rev-parse', '--abbrev-ref', 'HEAD'])).trim();
    dirty = porcelainPaths(repo);
    wt = String(git(repo, ['worktree', 'list', '--porcelain']) || '').split(/\r?\n/).filter(l => l.startsWith('worktree ')).length;
  } catch (err) { usage(String(err.message || err)); }

  const detached = abbrev === 'HEAD';
  const branch = detached ? null : abbrev;
  let result;
  if (args.mode === 'preflight') {
    result = evaluatePreflight({
      head, expectHead: args.expectHead, branch, expectBranch: args.branch, detached,
      nodeMajor: Number(String(process.versions.node).split('.')[0]),
      hasNodeModules: fs.existsSync(path.join(repo, 'node_modules')),
      dirtyEntries: dirty, worktreeCount: wt,
    });
  } else {
    if (!git(repo, ['rev-parse', '--verify', `${args.base}^{commit}`], true)) usage(`Invalid --base: ${args.base}`);
    let changes;
    try { changes = collectChanges(repo, args.base); }
    catch (err) { usage(String(err.message || err)); }
    const changedFiles = [...new Set([...pathsOfChanges(changes), ...dirty])];
    const scope = loadPhaseScope(repo, args.phase);
    result = evaluatePostflight({
      branch, expectBranch: args.branch, detached, dirtyEntries: dirty, worktreeCount: wt,
      changedFiles, scopeResult: classifyChanges(changes, scope),
      tmpLeftovers: leftovers(args.tmpDir),
      currentJsonChanged: changedFiles.includes('cursor-plugin/maps/phases/current.json'),
      allowPhaseChange: args.allowPhaseChange,
      memoryMcpModeOnly: modeOnlyMemoryMcp(repo, args.base),
    });
  }
  process.stdout.write(`${formatGuardTable(args.mode, result)}\n`);
  process.exit(result.ok ? 0 : 1);
}

if (require.main === module) main();
module.exports = { parseArgs, main };
