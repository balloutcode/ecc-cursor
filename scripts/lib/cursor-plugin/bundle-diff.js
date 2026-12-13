'use strict';

/**
 * Bundle tree diff: compare build/cursor-plugin/ecc-cursor/ at base vs HEAD.
 * Pure helpers are separate from git/worktree/spawn for unit tests.
 */

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const { runGit: runGitDefault } = require('./git-paths');

const REPO_ROOT = path.resolve(__dirname, '..', '..', '..');
const DEFAULT_BUNDLE_REL = path.join('build', 'cursor-plugin', 'ecc-cursor');
const DEFAULT_REPORT_REL = path.join('build', 'cursor-plugin', 'report.json');
const MANIFEST_NAME = 'manifest.json';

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

/** Text iff no NUL byte and valid UTF-8 round-trip (invalid sequences → binary). */
function isTextBuffer(buf) {
  if (!Buffer.isBuffer(buf)) buf = Buffer.from(buf);
  if (buf.includes(0)) return false;
  const s = buf.toString('utf8');
  return Buffer.from(s, 'utf8').equals(buf);
}

function hashBuffer(buf) {
  if (!Buffer.isBuffer(buf)) buf = Buffer.from(buf);
  if (isTextBuffer(buf)) {
    return crypto.createHash('sha256').update(normalizeLineEndings(buf.toString('utf8')), 'utf8').digest('hex');
  }
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function hashContent(text) {
  return hashBuffer(Buffer.from(String(text), 'utf8'));
}

function categorizeBundlePath(relPath) {
  const posix = toPosix(relPath);
  const seg = posix.split('/')[0];
  if (CATEGORY_ORDER.includes(seg)) return seg;
  return 'other';
}

/**
 * Glob for bundle allow masks: * and ** match dot-prefixed path segments.
 */
function bundleGlobToRegExp(pattern) {
  const src = String(pattern || '');
  const seg = '[^/]*';
  const segs = `(?:${seg}(?:/${seg})*)?`;
  let out = '^';
  for (let i = 0; i < src.length; i += 1) {
    const ch = src[i];
    if (ch === '*') {
      if (src[i + 1] === '*') {
        if (src[i + 2] === '/') {
          out += `(?:${segs}/)?`;
          i += 2;
        } else {
          out += segs;
          i += 1;
        }
      } else {
        out += seg;
      }
    } else if (ch === '?') {
      out += '[^/]';
    } else if ('+.^${}()|[]\\'.includes(ch)) {
      out += `\\${ch}`;
    } else {
      out += ch;
    }
  }
  out += '$';
  return new RegExp(out);
}

function matchAllowPattern(relPath, pattern) {
  const posix = toPosix(relPath);
  if (pattern === '**' || pattern === '**/*') {
    return posix.length > 0;
  }
  return bundleGlobToRegExp(pattern).test(posix);
}

function maskCoversParent(parentMask, childMask) {
  if (parentMask === childMask) return true;
  const star = parentMask.indexOf('*');
  if (star === -1) return false;
  const prefix = parentMask.slice(0, star);
  return childMask.startsWith(prefix);
}

function validateBundleDiffConfig(cfg, phaseId) {
  if (!cfg) return;
  if (typeof cfg !== 'object' || !cfg.mode) {
    throw new Error(`Phase "${phaseId}" bundleDiff requires mode "none" or "allow"`);
  }
  if (cfg.mode !== 'none' && cfg.mode !== 'allow') {
    throw new Error(`Phase "${phaseId}" bundleDiff unknown mode: ${cfg.mode}`);
  }
  if (cfg.mode === 'allow') {
    if (!Array.isArray(cfg.paths) || cfg.paths.length === 0) {
      throw new Error(`Phase "${phaseId}" bundleDiff allow requires non-empty paths array`);
    }
    for (const p of cfg.paths) {
      if (typeof p !== 'string' || !p) {
        throw new Error(`Phase "${phaseId}" bundleDiff paths must be non-empty strings`);
      }
    }
  }
}

function walkBundleTree(bundleRoot) {
  const files = new Map();
  if (!bundleRoot || !fs.existsSync(bundleRoot)) return files;
  const walk = (dir, prefix) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) walk(full, rel);
      else if (entry.isSymbolicLink()) {
        const target = fs.readlinkSync(full);
        files.set(toPosix(rel), hashBuffer(Buffer.from(`symlink:${target}`, 'utf8')));
      } else if (entry.isFile()) {
        files.set(toPosix(rel), hashBuffer(fs.readFileSync(full)));
      }
    }
  };
  walk(bundleRoot, '');
  return files;
}

function entriesHashFromMap(files) {
  const lines = [...files.entries()]
    .sort((a, b) => a[0].localeCompare(b[0]))
    .map(([p, h]) => `${p}\t${h}`);
  return crypto.createHash('sha256').update(lines.join('\n'), 'utf8').digest('hex');
}

function buildManifestFromTree(bundleRoot, sha) {
  const files = walkBundleTree(bundleRoot);
  return {
    sha,
    fileCount: files.size,
    entriesHash: entriesHashFromMap(files),
  };
}

function verifyCacheManifest(cacheDir, expectedSha) {
  const manifestPath = path.join(cacheDir, MANIFEST_NAME);
  if (!fs.existsSync(manifestPath)) return { ok: false, reason: 'missing manifest' };
  let manifest;
  try {
    manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  } catch (_) {
    return { ok: false, reason: 'invalid manifest json' };
  }
  if (manifest.sha !== expectedSha) return { ok: false, reason: 'sha mismatch' };
  const bundle = path.join(cacheDir, 'ecc-cursor');
  if (!fs.existsSync(bundle)) return { ok: false, reason: 'missing ecc-cursor' };
  const files = walkBundleTree(bundle);
  if (files.size !== manifest.fileCount) {
    return { ok: false, reason: 'file count mismatch' };
  }
  const hash = entriesHashFromMap(files);
  if (hash !== manifest.entriesHash) {
    return { ok: false, reason: 'entries hash mismatch' };
  }
  return { ok: true };
}

/**
 * @param {Map<string,string>} baseMap
 * @param {Map<string,string>} headMap
 */
function compareBundleMaps(baseMap, headMap) {
  const added = [];
  const removed = [];
  const changed = [];

  for (const [p, h] of headMap) {
    if (!baseMap.has(p)) added.push(p);
    else if (baseMap.get(p) !== h) changed.push(p);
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
  if (bundleDiffConfig.mode !== 'none' && bundleDiffConfig.mode !== 'allow') {
    return all;
  }
  if (bundleDiffConfig.mode === 'none') {
    return all;
  }
  const masks = bundleDiffConfig.paths || [];
  return all.filter(item => !pathAllowedByMasks(item.path, masks));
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

function assertAllowMasksNarrow(parentPaths, childPaths, phaseId) {
  for (const childMask of childPaths) {
    const covered = parentPaths.some(parentMask => maskCoversParent(parentMask, childMask));
    if (!covered) {
      throw new Error(
        `Phase "${phaseId}" bundleDiff allow mask "${childMask}" is not covered by any parent mask`
      );
    }
  }
}

/**
 * Child bundleDiff may only narrow (none stricter than allow; allow masks subset).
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
  if (parentMode === 'allow' && childMode === 'allow') {
    assertAllowMasksNarrow(parentCfg.paths || [], childCfg.paths || [], phaseId);
  }
}

function mergeBundleDiff(parentCfg, childCfg, phaseId) {
  if (!childCfg || !childCfg.mode) {
    return parentCfg ? { ...parentCfg, paths: parentCfg.paths ? [...parentCfg.paths] : undefined } : undefined;
  }
  validateBundleDiffConfig(childCfg, phaseId);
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

function cacheDirForSha(fullSha) {
  return path.join('/tmp', `ecc-bundle-cache-${fullSha}`);
}

function uniqueWorktreeDir() {
  const rand = crypto.randomBytes(4).toString('hex');
  return path.join('/tmp', `ecc-bundle-base-${process.pid}-${rand}`);
}

function uniqueStagingDir(cacheDir) {
  const rand = crypto.randomBytes(4).toString('hex');
  return `${cacheDir}.staging-${process.pid}-${rand}`;
}

function isCacheValid(cacheDir, expectedSha) {
  return verifyCacheManifest(cacheDir, expectedSha).ok;
}

function copyBundleTree(src, dest) {
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.cpSync(src, dest, { recursive: true, force: true, verbatimSymlinks: true });
}

function publishCacheAtomic(bundleRoot, reportSrc, cacheDir, sha) {
  const staging = uniqueStagingDir(cacheDir);
  fs.rmSync(staging, { recursive: true, force: true });
  fs.mkdirSync(staging, { recursive: true });
  copyBundleTree(bundleRoot, path.join(staging, 'ecc-cursor'));
  if (reportSrc && fs.existsSync(reportSrc)) {
    fs.copyFileSync(reportSrc, path.join(staging, 'report.json'));
  }
  const manifest = buildManifestFromTree(path.join(staging, 'ecc-cursor'), sha);
  fs.writeFileSync(path.join(staging, MANIFEST_NAME), `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
  try {
    fs.renameSync(staging, cacheDir);
  } catch (_) {
    fs.rmSync(staging, { recursive: true, force: true });
    if (!verifyCacheManifest(cacheDir, sha).ok) {
      throw new Error('atomic cache publish failed and no valid winner cache');
    }
  }
}

function linkHostNodeModules(wtDir, repoRoot) {
  const wtNodeModules = path.join(wtDir, 'node_modules');
  const hostNodeModules = path.join(repoRoot, 'node_modules');
  if (fs.existsSync(wtNodeModules) || !fs.existsSync(hostNodeModules)) return;
  const linkType = process.platform === 'win32' ? 'junction' : 'dir';
  try {
    fs.symlinkSync(hostNodeModules, wtNodeModules, linkType);
  } catch (_) {
    /* build proceeds without symlink */
  }
}

function forceRemoveWorktree(runGit, repoRoot, wtDir) {
  runGit(['worktree', 'prune'], repoRoot);
  const rm = runGit(['worktree', 'remove', '--force', wtDir], repoRoot);
  if (rm.status !== 0) {
    try {
      fs.rmSync(wtDir, { recursive: true, force: true });
    } catch (_) { /* ignore */ }
    runGit(['worktree', 'prune'], repoRoot);
  }
}

const BUILD_LOCK_PATH = path.join('/tmp', 'ecc-cursor-plugin-build.lock');

function sleepMs(ms) {
  const end = Date.now() + ms;
  while (Date.now() < end) { /* spin */ }
}

/**
 * Serialize main-repo build.js (shared build/ output). Worktree builds skip lock.
 */
function withMainRepoBuildLock(repoRoot, fn, options = {}) {
  const lockPath = options.lockPath || BUILD_LOCK_PATH;
  const timeoutMs = options.timeoutMs || 300000;
  const deadline = Date.now() + timeoutMs;
  let fd;
  while (Date.now() < deadline) {
    try {
      fd = fs.openSync(lockPath, 'wx');
      fs.writeFileSync(fd, `${process.pid}\n`, 'utf8');
      break;
    } catch (err) {
      if (err.code !== 'EEXIST') throw err;
      sleepMs(100);
    }
  }
  if (fd === undefined) {
    return { locked: false, result: { status: 1, stdout: '', stderr: 'build lock timeout' } };
  }
  try {
    return { locked: true, result: fn() };
  } finally {
    try {
      fs.closeSync(fd);
      fs.unlinkSync(lockPath);
    } catch (_) { /* ignore */ }
  }
}

function spawnNodeBuild(repoRoot, spawnNode, options = {}) {
  const runner = spawnNode || ((scriptRel, scriptArgs, opts) => {
    const cwd = opts.cwd || repoRoot;
    const scriptPath = path.join(cwd, scriptRel);
    return spawnSync(process.execPath, [scriptPath, ...(scriptArgs || [])], {
      cwd,
      encoding: 'utf8',
      maxBuffer: 20 * 1024 * 1024,
    });
  });
  const runBuild = () => {
    const result = runner('scripts/cursor-plugin/build.js', [], { cwd: repoRoot });
    const status = result.status == null ? 1 : result.status;
    return {
      status,
      stdout: result.stdout || '',
      stderr: result.stderr || '',
    };
  };
  if (options.skipBuildLock || options.isWorktree) {
    return runBuild();
  }
  const locked = withMainRepoBuildLock(repoRoot, runBuild, options);
  return locked.result;
}

/**
 * Copy HEAD bundle tree to a unique /tmp snapshot (immune to concurrent build.js rmSync).
 */
function snapshotHeadBundle(srcRoot, options = {}) {
  const destRoot = options.destRoot || path.join(
    '/tmp',
    `ecc-bundle-head-${process.pid}-${crypto.randomBytes(4).toString('hex')}`
  );
  const bundleDest = path.join(destRoot, 'ecc-cursor');
  fs.rmSync(destRoot, { recursive: true, force: true });
  copyBundleTree(srcRoot, bundleDest);
  return {
    bundleRoot: bundleDest,
    destRoot,
    cleanup() {
      try {
        fs.rmSync(destRoot, { recursive: true, force: true });
      } catch (_) { /* ignore */ }
    },
  };
}

/**
 * Materialize base bundle directory (cached under /tmp, keyed by full sha).
 */
function ensureBaseBundle(baseRef, options = {}) {
  try {
    const repoRoot = options.repoRoot || REPO_ROOT;
    const runGit = options.runGit || runGitDefault;
    const spawnNode = options.spawnNode;
    const shaRes = resolveBaseSha(baseRef, repoRoot, runGit);
    if (!shaRes.ok) {
      return { ok: false, error: shaRes.error };
    }
    const sha = shaRes.sha;
    const cacheDir = options.cacheDir || cacheDirForSha(sha);
    if (isCacheValid(cacheDir, sha)) {
      return {
        ok: true,
        bundleRoot: path.join(cacheDir, 'ecc-cursor'),
        cacheDir,
        sha,
        fromCache: true,
      };
    }

    runGit(['worktree', 'prune'], repoRoot);
    const wtDir = options.worktreeDir || uniqueWorktreeDir();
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
      linkHostNodeModules(wtDir, repoRoot);
      const build = spawnNodeBuild(wtDir, spawnNode, { isWorktree: true });
      if (build.status !== 0) {
        return {
          ok: false,
          error: `base build failed: ${(build.stderr || build.stdout || '').trim()}`,
        };
      }
      const bundleBuilt = path.join(wtDir, DEFAULT_BUNDLE_REL);
      const reportPath = path.join(wtDir, DEFAULT_REPORT_REL);
      if (!fs.existsSync(bundleBuilt)) {
        return { ok: false, error: 'base build missing bundle tree' };
      }
      publishCacheAtomic(bundleBuilt, reportPath, cacheDir, sha);
      return {
        ok: true,
        bundleRoot: path.join(cacheDir, 'ecc-cursor'),
        cacheDir,
        sha,
        fromCache: false,
      };
    } finally {
      if (worktreeAdded) {
        forceRemoveWorktree(runGit, repoRoot, wtDir);
      }
    }
  } catch (err) {
    return { ok: false, error: err.message || String(err) };
  }
}

function runBundleDiffStep(ctx) {
  const {
    base,
    repoRoot = REPO_ROOT,
    headBundleRoot,
    bundleDiffConfig,
    buildOk = true,
    runGit,
    spawnNode,
    compareFn = compareBundleTrees,
    ensureBaseFn = ensureBaseBundle,
  } = ctx;

  if (!buildOk) {
    return {
      ok: false,
      details: 'build failed, bundle-diff not run',
      diff: null,
    };
  }
  if (!headBundleRoot) {
    return { ok: false, details: 'missing HEAD bundle snapshot', diff: null };
  }
  const baseMat = ensureBaseFn(base, { repoRoot, runGit, spawnNode });
  if (!baseMat.ok) {
    return {
      ok: false,
      details: baseMat.error,
      diff: null,
    };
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
  MANIFEST_NAME,
  CATEGORY_ORDER,
  toPosix,
  normalizeLineEndings,
  isTextBuffer,
  hashBuffer,
  hashContent,
  categorizeBundlePath,
  bundleGlobToRegExp,
  matchAllowPattern,
  maskCoversParent,
  validateBundleDiffConfig,
  walkBundleTree,
  entriesHashFromMap,
  buildManifestFromTree,
  verifyCacheManifest,
  compareBundleMaps,
  compareBundleTrees,
  pathAllowedByMasks,
  collectViolations,
  evaluateBundleDiffPolicy,
  formatBundleDiffHeadline,
  formatCategoryTable,
  formatListOutput,
  formatViolationList,
  bundleDiffToJson,
  assertBundleDiffNarrow,
  assertAllowMasksNarrow,
  mergeBundleDiff,
  resolveBaseSha,
  cacheDirForSha,
  uniqueWorktreeDir,
  isCacheValid,
  copyBundleTree,
  publishCacheAtomic,
  snapshotHeadBundle,
  ensureBaseBundle,
  runBundleDiffStep,
  linkHostNodeModules,
  forceRemoveWorktree,
  spawnNodeBuild,
  withMainRepoBuildLock,
  BUILD_LOCK_PATH,
};