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

/**
 * Conservative narrowing: equal masks, or parent `<P>/**` (no other `*`) and child starts with `<P>/`.
 */
function maskCoversParent(parentMask, childMask) {
  if (parentMask === childMask) return true;
  const m = String(parentMask).match(/^([^*?]+)\/\*\*$/);
  if (!m) return false;
  const prefix = m[1];
  return childMask.startsWith(`${prefix}/`);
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

function buildManifestFromTree(bundleRoot, sha, reportPath) {
  const files = walkBundleTree(bundleRoot);
  let reportHash = null;
  if (reportPath && fs.existsSync(reportPath)) {
    reportHash = hashBuffer(fs.readFileSync(reportPath));
  }
  return {
    sha,
    fileCount: files.size,
    entriesHash: entriesHashFromMap(files),
    reportHash,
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
  const reportPath = path.join(cacheDir, 'report.json');
  if (manifest.reportHash != null) {
    if (!fs.existsSync(reportPath)) return { ok: false, reason: 'missing report.json' };
    const rh = hashBuffer(fs.readFileSync(reportPath));
    if (rh !== manifest.reportHash) return { ok: false, reason: 'report hash mismatch' };
  }
  return { ok: true };
}

const HEAD_SNAPSHOT_PARALLEL_MSG = 'HEAD bundle changed during snapshot (parallel build?)';

function rmDirQuiet(dir) {
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch (_) { /* ignore */ }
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
  const rev = runGit(
    ['rev-parse', '--verify', '--end-of-options', `${baseRef}^{commit}`],
    repoRoot
  );
  if (rev.status !== 0) {
    return { ok: false, error: `base ref not found: ${baseRef}` };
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

const ORPHAN_BUNDLE_TMP_RE = /^ecc-bundle-(head|base)-(\d+)-/;

function isProcessAlive(pid) {
  // Outside the signed 32-bit range kill(2) is not ESRCH; leave those dirs alone.
  if (typeof pid === 'number' && pid >= 2147483648) return true;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err.code !== 'ESRCH';
  }
}

/**
 * Remove /tmp/ecc-bundle-head|base-<pid>-* dirs whose owning pid is dead.
 * Live pids are left untouched. Locked base worktrees use force remove + prune.
 */
function orphanBundleWorktreePathRe(tmpRoot) {
  const root = String(tmpRoot || '/tmp').replace(/\/+$/, '');
  const esc = root.replace(/[|\\{}()[\]^$+*?.]/g, '\\$&');
  return new RegExp(`^${esc}/ecc-bundle-(head|base)-(\\d+)-`);
}

function pruneOrphanBundleWorktreeRegistrations(runGit, repoRoot, tmpRoot) {
  const list = runGit(['worktree', 'list', '--porcelain', '-z'], repoRoot);
  if (list.status !== 0) return;
  const pathRe = orphanBundleWorktreePathRe(tmpRoot);
  for (const part of String(list.stdout || '').split('\0')) {
    if (!part.startsWith('worktree ')) continue;
    const wtPath = part.slice('worktree '.length);
    const m = wtPath.match(pathRe);
    if (!m) continue;
    const pid = Number(m[2]);
    if (!Number.isFinite(pid) || isProcessAlive(pid)) continue;
    forceRemoveWorktree(runGit, repoRoot, wtPath);
  }
}

function pruneOrphanBundleTempDirs(options = {}) {
  const tmpRoot = options.tmpRoot || '/tmp';
  const repoRoot = options.repoRoot || REPO_ROOT;
  const runGit = options.runGit || runGitDefault;
  const lstat = options.lstat || ((p) => fs.lstatSync(p));
  let names;
  try {
    names = fs.readdirSync(tmpRoot);
  } catch (_) {
    return [];
  }
  const removed = [];
  for (const name of names) {
    const m = name.match(ORPHAN_BUNDLE_TMP_RE);
    if (!m) continue;
    const pid = Number(m[2]);
    if (!Number.isFinite(pid) || isProcessAlive(pid)) continue;
    const full = path.join(tmpRoot, name);
    if (m[1] === 'base') {
      let st;
      try {
        st = lstat(full);
      } catch (_) {
        st = null;
      }
      if (!st) {
        /* path gone — skip (prune after loop) */
      } else if (st.isSymbolicLink()) {
        try { fs.unlinkSync(full); } catch (_) { /* ignore */ }
      } else if (!st.isDirectory()) {
        try { fs.unlinkSync(full); } catch (_) { /* ignore */ }
      } else {
        forceRemoveWorktree(runGit, repoRoot, full);
      }
    } else {
      let st;
      try {
        st = lstat(full);
      } catch (_) {
        st = null;
      }
      if (st && st.isSymbolicLink()) {
        try { fs.unlinkSync(full); } catch (_) { /* ignore */ }
      } else if (st && !st.isDirectory()) {
        try { fs.unlinkSync(full); } catch (_) { /* ignore */ }
      } else {
        rmDirQuiet(full);
      }
    }
    removed.push(full);
  }
  pruneOrphanBundleWorktreeRegistrations(runGit, repoRoot, tmpRoot);
  runGit(['worktree', 'prune'], repoRoot);
  return removed;
}

function uniqueStagingDir(cacheDir) {
  const rand = crypto.randomBytes(4).toString('hex');
  return `${cacheDir}.staging-${process.pid}-${rand}`;
}

function isCacheValid(cacheDir, expectedSha) {
  return verifyCacheManifest(cacheDir, expectedSha).ok;
}

function copyBundleTree(src, dest, cpSyncImpl) {
  const copy = typeof cpSyncImpl === 'function' ? cpSyncImpl : fs.cpSync;
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  copy(src, dest, { recursive: true, force: true, verbatimSymlinks: true });
}

function renameReplaceCache(staging, cacheDir, sha) {
  try {
    fs.renameSync(staging, cacheDir);
    return;
  } catch (err) {
    if (!['ENOTEMPTY', 'EEXIST', 'EPERM'].includes(err.code)) throw err;
  }
  if (verifyCacheManifest(cacheDir, sha).ok) {
    rmDirQuiet(staging);
    return;
  }
  const trash = `${cacheDir}.trash-${process.pid}-${crypto.randomBytes(4).toString('hex')}`;
  if (fs.existsSync(cacheDir)) {
    try {
      fs.renameSync(cacheDir, trash);
    } catch (err) {
      if (err.code === 'ENOENT') {
        if (fs.existsSync(cacheDir) && verifyCacheManifest(cacheDir, sha).ok) {
          rmDirQuiet(staging);
          return;
        }
      } else {
        throw err;
      }
    }
  }
  try {
    fs.renameSync(staging, cacheDir);
  } catch (err) {
    if (['ENOTEMPTY', 'EEXIST', 'EPERM'].includes(err.code)
      && verifyCacheManifest(cacheDir, sha).ok) {
      rmDirQuiet(staging);
      return;
    }
    throw err;
  } finally {
    rmDirQuiet(trash);
  }
}

function publishCacheAtomic(bundleRoot, reportSrc, cacheDir, sha) {
  const staging = uniqueStagingDir(cacheDir);
  rmDirQuiet(staging);
  fs.mkdirSync(staging, { recursive: true });
  copyBundleTree(bundleRoot, path.join(staging, 'ecc-cursor'));
  const stagingReport = path.join(staging, 'report.json');
  if (reportSrc && fs.existsSync(reportSrc)) {
    fs.copyFileSync(reportSrc, stagingReport);
  }
  const manifest = buildManifestFromTree(
    path.join(staging, 'ecc-cursor'),
    sha,
    fs.existsSync(stagingReport) ? stagingReport : null
  );
  fs.writeFileSync(path.join(staging, MANIFEST_NAME), `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
  renameReplaceCache(staging, cacheDir, sha);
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
  let st;
  try {
    st = fs.lstatSync(wtDir);
  } catch (_) {
    st = null;
  }
  if (st && st.isSymbolicLink()) {
    try { fs.unlinkSync(wtDir); } catch (_) { /* ignore */ }
    runGit(['worktree', 'prune'], repoRoot);
    return;
  }
  if (st && !st.isDirectory()) {
    try { fs.unlinkSync(wtDir); } catch (_) { /* ignore */ }
    runGit(['worktree', 'prune'], repoRoot);
    return;
  }
  runGit(['worktree', 'prune'], repoRoot);
  const rm = runGit(['worktree', 'remove', '-f', '-f', wtDir], repoRoot);
  if (rm.status !== 0) {
    if (st && st.isDirectory()) {
      try {
        fs.rmSync(wtDir, { recursive: true, force: true });
      } catch (_) { /* ignore */ }
    }
    runGit(['worktree', 'remove', '-f', '-f', wtDir], repoRoot);
    runGit(['worktree', 'prune'], repoRoot);
  }
}

/**
 * One line, no Node stack. Callers use this for any build failure or exception.
 * Parallel builds in one clone are not supported.
 */
function formatBuildFailure(outputOrError) {
  const raw = outputOrError instanceof Error
    ? (outputOrError.message || '')
    : String(outputOrError == null ? '' : outputOrError);
  const candidates = [];
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed === '^') continue;
    if (/^at\s+/.test(trimmed)) continue;
    if (/^throw\b/.test(trimmed)) continue;
    if (/^node:/.test(trimmed)) continue;
    if (/^\[eval\]/.test(trimmed)) continue;
    if (/^[\w./[\]()-]+\.(?:js|mjs|cjs):\d+/.test(trimmed)) continue;
    candidates.push(trimmed);
  }
  const preferred = candidates.find(line => (
    /ENOTEMPTY|EBUSY/.test(line)
    || /^(?:[A-Za-z]+)?Error\b/.test(line)
    || /^SystemError\b/.test(line)
  ));
  let chosen = preferred || candidates[0] || 'unknown error';
  const stackAt = chosen.indexOf('    at ');
  if (stackAt !== -1) chosen = chosen.slice(0, stackAt).trim();
  if (
    chosen.startsWith('build failed:')
    && chosen.includes('parallel builds in one clone are not supported')
  ) {
    return chosen;
  }
  return `build failed: ${chosen} (parallel builds in one clone are not supported; rerun alone)`;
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
 * Copy HEAD bundle to a unique /tmp snapshot.
 * File-count mismatch, a live entries-hash mismatch, or a copy error
 * (including cpSync ENOTEMPTY) is a parallel-build failure: dest is removed.
 */
function snapshotHeadBundle(srcRoot, options = {}) {
  const destRoot = options.destRoot || path.join(
    '/tmp',
    `ecc-bundle-head-${process.pid}-${crypto.randomBytes(4).toString('hex')}`
  );
  const bundleDest = path.join(destRoot, 'ecc-cursor');
  const fail = () => {
    rmDirQuiet(destRoot);
    return { ok: false, details: HEAD_SNAPSHOT_PARALLEL_MSG };
  };
  rmDirQuiet(destRoot);
  try {
    if (!srcRoot || !fs.existsSync(srcRoot)) return fail();
    copyBundleTree(srcRoot, bundleDest, options.cpSync);
    const snapMap = walkBundleTree(bundleDest);
    const expected = options.expectedFileCount;
    if (expected != null && snapMap.size !== expected) return fail();
    const liveMap = walkBundleTree(srcRoot);
    const sameSize = liveMap.size === snapMap.size;
    const sameHash = entriesHashFromMap(liveMap) === entriesHashFromMap(snapMap);
    if (!sameSize || !sameHash) return fail();
  } catch (_) {
    return fail();
  }
  return {
    ok: true,
    bundleRoot: bundleDest,
    destRoot,
    cleanup() {
      rmDirQuiet(destRoot);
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
      const build = spawnNodeBuild(wtDir, spawnNode);
      if (build.status !== 0) {
        return {
          ok: false,
          error: formatBuildFailure(build.stderr || build.stdout || 'base build failed'),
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
    headSnapshotError,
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
  if (headSnapshotError) {
    return { ok: false, details: headSnapshotError, diff: null };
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
  formatBuildFailure,
  HEAD_SNAPSHOT_PARALLEL_MSG,
  rmDirQuiet,
  renameReplaceCache,
  pruneOrphanBundleTempDirs,
  pruneOrphanBundleWorktreeRegistrations,
  isProcessAlive,
  ORPHAN_BUNDLE_TMP_RE,
};
