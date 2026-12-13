'use strict';

/**
 * Bundle tree diff: compare build/cursor-plugin/ecc-cursor/ at base vs HEAD.
 * Pure helpers are separate from git/worktree/spawn for unit tests.
 */

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const { globToRegExp } = require('./facts');
const { runGit: runGitDefault } = require('./git-paths');

const REPO_ROOT = path.resolve(__dirname, '..', '..', '..');
const DEFAULT_BUNDLE_REL = path.join('build', 'cursor-plugin', 'ecc-cursor');
const DEFAULT_REPORT_REL = path.join('build', 'cursor-plugin', 'report.json');

const CATEGORY_ORDER = Object.freeze([
  'rules',
  'agents',
  'skills',
  'commands',
  'scripts',
  'hooks',
  'other',
]);

function toPosix(rel) {
  return String(rel).split(path.sep).join('/');
}

function normalizeLineEndings(text) {
  return String(text).replace(/\r\n/g, '\n');
}

function hashContent(text) {
  const normalized = normalizeLineEndings(text);
  return crypto.createHash('sha256').update(normalized, 'utf8').digest('hex');
}

function categorizeBundlePath(relPath) {
  const posix = toPosix(relPath);
  const seg = posix.split('/')[0];
  if (CATEGORY_ORDER.includes(seg)) return seg;
  return 'other';
}

function walkBundleTree(bundleRoot) {
  const files = new Map();
  if (!bundleRoot || !fs.existsSync(bundleRoot)) return files;
  const walk = (dir, prefix) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) walk(full, rel);
      else if (entry.isFile()) {
        const body = fs.readFileSync(full, 'utf8');
        files.set(toPosix(rel), hashContent(body));
      }
    }
  };
  walk(bundleRoot, '');
  return files;
}

/**
 * @param {Map<string,string>} baseMap
 * @param {Map<string,string>} headMap
 */
function compareBundleMaps(baseMap, headMap) {
  const added = [];
  const removed = [];
  const changed = [];

  for (const [p, hash] of headMap) {
    if (!baseMap.has(p)) added.push(p);
    else if (baseMap.get(p) !== hash) changed.push(p);
  }
  for (const p of baseMap.keys()) {
    if (!headMap.has(p)) removed.push(p);
  }

  added.sort((a, b) => a.localeCompare(b));
  removed.sort((a, b) => a.localeCompare(b));
  changed.sort((a, b) => a.localeCompare(b));

  const byCategory = {};
  for (const cat of CATEGORY_ORDER) {
    byCategory[cat] = { added: 0, removed: 0, changed: 0 };
  }
  for (const p of added) byCategory[categorizeBundlePath(p)].added += 1;
  for (const p of removed) byCategory[categorizeBundlePath(p)].removed += 1;
  for (const p of changed) byCategory[categorizeBundlePath(p)].changed += 1;

  return {
    added,
    removed,
    changed,
    counts: {
      added: added.length,
      removed: removed.length,
      changed: changed.length,
    },
    byCategory,
  };
}

function compareBundleTrees(baseRoot, headRoot) {
  return compareBundleMaps(walkBundleTree(baseRoot), walkBundleTree(headRoot));
}

function matchAllowPattern(relPath, pattern) {
  const posix = toPosix(relPath);
  return globToRegExp(pattern).test(posix);
}

function pathAllowedByMasks(relPath, masks) {
  if (!masks || masks.length === 0) return false;
  return masks.some(m => matchAllowPattern(relPath, m));
}

function collectViolations(diff, bundleDiffConfig) {
  if (!bundleDiffConfig || !bundleDiffConfig.mode) return [];
  const all = [
  ...diff.added.map(p => ({ kind: 'added', path: p })),
  ...diff.removed.map(p => ({ kind: 'removed', path: p })),
  ...diff.changed.map(p => ({ kind: 'changed', path: p })),
  ];
  if (bundleDiffConfig.mode === 'none') {
    return all;
  }
  if (bundleDiffConfig.mode === 'allow') {
    const masks = bundleDiffConfig.paths || [];
    return all.filter(item => !pathAllowedByMasks(item.path, masks));
  }
  return [];
}

function formatViolationList(violations, max = 20) {
  if (violations.length === 0) return '';
  const lines = violations.slice(0, max).map(v => `${v.kind} ${v.path}`);
  if (violations.length > max) {
    lines.push(`…ещё ${violations.length - max}`);
  }
  return lines.join('; ');
}

function evaluateBundleDiffPolicy(diff, bundleDiffConfig) {
  const violations = collectViolations(diff, bundleDiffConfig);
  const modeLabel = bundleDiffConfig && bundleDiffConfig.mode
    ? bundleDiffConfig.mode
    : 'report';
  const counts = diff.counts;
  const prefix = `+${counts.added} -${counts.removed} ~${counts.changed}`;
  if (!bundleDiffConfig || !bundleDiffConfig.mode) {
    return { ok: true, details: `${prefix} (mode ${modeLabel})`, violations: [] };
  }
  if (violations.length > 0) {
    const listed = formatViolationList(violations);
    return {
      ok: false,
      details: `${prefix} (mode ${modeLabel}); ${listed}`,
      violations,
    };
  }
  return { ok: true, details: `${prefix} (mode ${modeLabel})`, violations: [] };
}

function formatBundleDiffHeadline(diff) {
  const c = diff.counts;
  return `BUNDLE DIFF: +${c.added} -${c.removed} ~${c.changed}`;
}

function formatCategoryTable(diff) {
  const lines = [];
  lines.push('| category | + | - | ~ |');
  lines.push('|---|---:|---:|---:|');
  for (const cat of CATEGORY_ORDER) {
    const row = diff.byCategory[cat];
    lines.push(`| ${cat} | ${row.added} | ${row.removed} | ${row.changed} |`);
  }
  return lines.join('\n');
}

function bundleDiffToJson(diff, extra = {}) {
  return {
    added: diff.added,
    removed: diff.removed,
    changed: diff.changed,
    counts: diff.counts,
    byCategory: diff.byCategory,
    ...extra,
  };
}

function bundleDiffStrictness(mode) {
  if (mode === 'none') return 2;
  if (mode === 'allow') return 1;
  return 0;
}

/**
 * Child bundleDiff may only narrow (none stricter than allow).
 */
function assertBundleDiffNarrow(parentCfg, childCfg, phaseId) {
  if (!childCfg || !childCfg.mode) return;
  const parentMode = parentCfg && parentCfg.mode;
  const childMode = childCfg.mode;
  if (!parentMode) return;
  const p = bundleDiffStrictness(parentMode);
  const c = bundleDiffStrictness(childMode);
  if (c < p) {
    throw new Error(
      `Phase "${phaseId}" widens bundleDiff from "${parentMode}" to "${childMode}"`
    );
  }
}

function mergeBundleDiff(parentCfg, childCfg, phaseId) {
  if (!childCfg || !childCfg.mode) {
    return parentCfg ? { ...parentCfg } : undefined;
  }
  assertBundleDiffNarrow(parentCfg, childCfg, phaseId);
  if (childCfg.mode === 'none') {
    return { mode: 'none' };
  }
  if (childCfg.mode === 'allow') {
    return {
      mode: 'allow',
      paths: [...(childCfg.paths || [])],
    };
  }
  return { ...childCfg };
}

function resolveBaseSha(baseRef, repoRoot, runGit = runGitDefault) {
  const rev = runGit(['rev-parse', '--verify', baseRef], repoRoot);
  if (rev.status !== 0) {
    return {
      ok: false,
      error: (rev.stderr || rev.stdout || `invalid ref ${baseRef}`).trim(),
    };
  }
  return { ok: true, sha: (rev.stdout || '').trim() };
}

function cacheDirForSha(sha8) {
  return path.join('/tmp', `ecc-bundle-cache-${sha8}`);
}

function worktreeDirForSha(sha8) {
  return path.join('/tmp', `ecc-bundle-base-${sha8}`);
}

function isCacheValid(cacheDir) {
  const report = path.join(cacheDir, 'report.json');
  const bundle = path.join(cacheDir, 'ecc-cursor');
  return fs.existsSync(report) && fs.statSync(report).isFile()
    && fs.existsSync(bundle) && fs.statSync(bundle).isDirectory();
}

function copyDirRecursive(src, dest) {
  fs.mkdirSync(dest, { recursive: true });
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    const s = path.join(src, entry.name);
    const d = path.join(dest, entry.name);
    if (entry.isDirectory()) copyDirRecursive(s, d);
    else if (entry.isFile()) fs.copyFileSync(s, d);
  }
}

function populateCacheFromBuild(repoRoot, cacheDir) {
  const bundleSrc = path.join(repoRoot, DEFAULT_BUNDLE_REL);
  const reportSrc = path.join(repoRoot, DEFAULT_REPORT_REL);
  fs.rmSync(cacheDir, { recursive: true, force: true });
  fs.mkdirSync(cacheDir, { recursive: true });
  copyDirRecursive(bundleSrc, path.join(cacheDir, 'ecc-cursor'));
  fs.copyFileSync(reportSrc, path.join(cacheDir, 'report.json'));
}

function spawnNodeBuild(repoRoot, spawnNode) {
  const runner = spawnNode || ((scriptRel, scriptArgs, opts) => {
    const cwd = opts.cwd || repoRoot;
    const scriptPath = path.join(cwd, scriptRel);
    return spawnSync(process.execPath, [scriptPath, ...(scriptArgs || [])], {
      cwd,
      encoding: 'utf8',
      maxBuffer: 20 * 1024 * 1024,
    });
  });
  const result = runner('scripts/cursor-plugin/build.js', [], { cwd: repoRoot });
  const status = result.status == null ? 1 : result.status;
  return {
    status,
    stdout: result.stdout || '',
    stderr: result.stderr || '',
  };
}

/**
 * Materialize base bundle directory (cached under /tmp).
 */
function ensureBaseBundle(baseRef, options = {}) {
  const repoRoot = options.repoRoot || REPO_ROOT;
  const runGit = options.runGit || runGitDefault;
  const spawnNode = options.spawnNode;
  const shaRes = resolveBaseSha(baseRef, repoRoot, runGit);
  if (!shaRes.ok) {
    return { ok: false, error: shaRes.error };
  }
  const sha = shaRes.sha;
  const sha8 = sha.slice(0, 8);
  const cacheDir = options.cacheDir || cacheDirForSha(sha8);
  if (isCacheValid(cacheDir)) {
    return {
      ok: true,
      bundleRoot: path.join(cacheDir, 'ecc-cursor'),
      cacheDir,
      sha,
      fromCache: true,
    };
  }

  const wtDir = options.worktreeDir || worktreeDirForSha(sha8);
  let worktreeAdded = false;
  try {
    const add = runGit(['worktree', 'add', '--detach', wtDir, sha], repoRoot);
    if (add.status !== 0) {
      return {
        ok: false,
        error: (add.stderr || add.stdout || 'git worktree add failed').trim(),
      };
    }
    worktreeAdded = true;
    const wtNodeModules = path.join(wtDir, 'node_modules');
    const hostNodeModules = path.join(repoRoot, 'node_modules');
    if (
      !fs.existsSync(wtNodeModules)
      && fs.existsSync(hostNodeModules)
    ) {
      fs.symlinkSync(hostNodeModules, wtNodeModules, 'dir');
    }
    const build = spawnNodeBuild(wtDir, spawnNode);
    if (build.status !== 0) {
      return {
        ok: false,
        error: `base build failed: ${(build.stderr || build.stdout || '').trim()}`,
      };
    }
    const reportPath = path.join(wtDir, DEFAULT_REPORT_REL);
    if (!fs.existsSync(reportPath)) {
      return { ok: false, error: 'base build missing report.json' };
    }
    populateCacheFromBuild(wtDir, cacheDir);
    return {
      ok: true,
      bundleRoot: path.join(cacheDir, 'ecc-cursor'),
      cacheDir,
      sha,
      fromCache: false,
    };
  } finally {
    if (worktreeAdded) {
      try {
        runGit(['worktree', 'remove', '--force', wtDir], repoRoot);
      } catch (_) {
        runGit(['worktree', 'remove', '--force', wtDir], repoRoot);
      }
    }
  }
}

function runBundleDiffStep(ctx) {
  const {
    base,
    repoRoot = REPO_ROOT,
    headBundleRoot = path.join(repoRoot, DEFAULT_BUNDLE_REL),
    bundleDiffConfig,
    runGit,
    spawnNode,
    compareFn = compareBundleTrees,
    ensureBaseFn = ensureBaseBundle,
  } = ctx;

  const baseMat = ensureBaseFn(base, { repoRoot, runGit, spawnNode });
  if (!baseMat.ok) {
    return {
      ok: false,
      details: baseMat.error,
      diff: null,
    };
  }
  if (!fs.existsSync(headBundleRoot)) {
    return { ok: false, details: 'missing HEAD bundle (run build first)', diff: null };
  }
  const diff = compareFn(baseMat.bundleRoot, headBundleRoot);
  const policy = evaluateBundleDiffPolicy(diff, bundleDiffConfig);
  return {
    ok: policy.ok,
    details: policy.details,
    diff,
    policy,
    baseSha: baseMat.sha,
    fromCache: baseMat.fromCache,
  };
}

function formatListOutput(diff) {
  const lines = [];
  for (const p of diff.added) lines.push(`+ ${p}`);
  for (const p of diff.removed) lines.push(`- ${p}`);
  for (const p of diff.changed) lines.push(`~ ${p}`);
  return lines.join('\n');
}

module.exports = {
  REPO_ROOT,
  DEFAULT_BUNDLE_REL,
  CATEGORY_ORDER,
  toPosix,
  normalizeLineEndings,
  hashContent,
  categorizeBundlePath,
  walkBundleTree,
  compareBundleMaps,
  compareBundleTrees,
  matchAllowPattern,
  pathAllowedByMasks,
  collectViolations,
  evaluateBundleDiffPolicy,
  formatBundleDiffHeadline,
  formatCategoryTable,
  formatListOutput,
  formatViolationList,
  bundleDiffToJson,
  assertBundleDiffNarrow,
  mergeBundleDiff,
  resolveBaseSha,
  cacheDirForSha,
  worktreeDirForSha,
  isCacheValid,
  ensureBaseBundle,
  runBundleDiffStep,
  populateCacheFromBuild,
  copyDirRecursive,
  spawnNodeBuild,
};