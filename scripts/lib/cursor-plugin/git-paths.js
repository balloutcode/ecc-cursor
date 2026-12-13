'use strict';

/**
 * Git path helpers for cursor-plugin verify / scope-guard.
 * Always disable core.quotePath; prefer -z NUL records for path lists.
 */

const { spawnSync } = require('child_process');
const path = require('path');

const QUOTE_PATH_OFF = Object.freeze(['-c', 'core.quotePath=false']);

function envWithoutGitConfigOverrides(baseEnv = process.env) {
  const env = { ...baseEnv };
  for (const key of Object.keys(env)) {
    if (
      key === 'GIT_CONFIG_COUNT' ||
      key.startsWith('GIT_CONFIG_KEY_') ||
      key.startsWith('GIT_CONFIG_VALUE_')
    ) {
      delete env[key];
    }
  }
  return env;
}

/**
 * Normalize a path from git -z / quotePath=false output.
 * Does NOT convert backslash to slash (that would corrupt quotePath octal
 * escapes and literal `\` / `"` in filenames). Windows separators from
 * path.relative on win32 are still normalized.
 */
function normalizeGitPath(filePath, repoRoot = null) {
  if (filePath == null) return '';
  let p = String(filePath);
  if (p.endsWith('\r')) p = p.slice(0, -1);
  // Do not trim: leading/trailing spaces are valid path bytes from git -z.
  if (!p || p === '.') return '';
  if (p.startsWith('./')) p = p.slice(2);
  if (path.isAbsolute(p) && repoRoot) {
    let rel = path.relative(repoRoot, p);
    if (path.sep === '\\') rel = rel.replace(/\\/g, '/');
    if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
      return path.sep === '\\' ? p.replace(/\\/g, '/') : p;
    }
    p = rel;
  }
  return p.replace(/^\/+/, '');
}

function splitNul(stdout) {
  return String(stdout || '')
    .split('\0')
    .filter(part => part !== '');
}

/**
 * Parse `git diff --name-status -z` into {status, path, fromPath?} records.
 * Rename/copy: STATUS\0from\0to\0 ; other: STATUS\0path\0
 */
function parseNameStatusZ(stdout, repoRoot = null) {
  const parts = String(stdout || '').split('\0');
  const records = [];
  let i = 0;
  while (i < parts.length) {
    const raw = parts[i];
    if (raw === '') {
      i += 1;
      continue;
    }
    const status = String(raw).charAt(0);
    i += 1;
    if ((status === 'R' || status === 'C') && i + 1 < parts.length) {
      const fromPath = normalizeGitPath(parts[i], repoRoot);
      const toPath = normalizeGitPath(parts[i + 1], repoRoot);
      i += 2;
      records.push({ status, fromPath, path: toPath });
      continue;
    }
    if (i < parts.length) {
      records.push({ status, path: normalizeGitPath(parts[i], repoRoot) });
      i += 1;
    }
  }
  return records;
}

/**
 * Parse `git status --porcelain -z -uall` into repo-relative dirty paths
 * (destination path for renames/copies). Skips empty entries.
 */
function parsePorcelainZ(stdout, repoRoot = null) {
  const s = String(stdout || '');
  const paths = [];
  let i = 0;
  while (i < s.length) {
    if (s[i] === '\0') {
      i += 1;
      continue;
    }
    if (i + 3 > s.length) break;
    const xy = s.slice(i, i + 2);
    if (s[i + 2] !== ' ') {
      const next = s.indexOf('\0', i);
      if (next < 0) break;
      i = next + 1;
      continue;
    }
    i += 3;
    const end1 = s.indexOf('\0', i);
    if (end1 < 0) break;
    const path1 = s.slice(i, end1);
    i = end1 + 1;
    const renameLike =
      xy[0] === 'R' || xy[0] === 'C' || xy[1] === 'R' || xy[1] === 'C';
    if (renameLike && i < s.length) {
      const end2 = s.indexOf('\0', i);
      if (end2 < 0) break;
      // -z order: destination then source; keep destination for dirty list.
      i = end2 + 1;
    }
    const rel = normalizeGitPath(path1, repoRoot);
    if (rel) paths.push(rel);
  }
  return paths;
}

/**
 * Like parsePorcelainZ but for renames includes both endpoints (dest + source).
 * Copies follow scope classifyChange: destination only.
 */
function parsePorcelainZAllPaths(stdout, repoRoot = null) {
  const s = String(stdout || '');
  const paths = [];
  let i = 0;
  while (i < s.length) {
    if (s[i] === '\0') {
      i += 1;
      continue;
    }
    if (i + 3 > s.length) break;
    const xy = s.slice(i, i + 2);
    if (s[i + 2] !== ' ') {
      const next = s.indexOf('\0', i);
      if (next < 0) break;
      i = next + 1;
      continue;
    }
    i += 3;
    const end1 = s.indexOf('\0', i);
    if (end1 < 0) break;
    const path1 = s.slice(i, end1);
    i = end1 + 1;
    const isRename = xy[0] === 'R' || xy[1] === 'R';
    const isCopy = xy[0] === 'C' || xy[1] === 'C';
    const twoPaths = isRename || isCopy;
    const rel1 = normalizeGitPath(path1, repoRoot);
    if (rel1) paths.push(rel1);
    if (twoPaths && i < s.length) {
      const end2 = s.indexOf('\0', i);
      if (end2 < 0) break;
      const path2 = s.slice(i, end2);
      i = end2 + 1;
      if (isRename) {
        const rel2 = normalizeGitPath(path2, repoRoot);
        if (rel2) paths.push(rel2);
      }
    }
  }
  return paths;
}

function runGit(gitArgs, cwd, options = {}) {
  const env = envWithoutGitConfigOverrides(options.env || process.env);
  const spawnOpts = {
    cwd,
    encoding: 'utf8',
    env,
    maxBuffer: options.maxBuffer || 20 * 1024 * 1024,
  };
  if (options.timeout != null) spawnOpts.timeout = options.timeout;
  const result = spawnSync('git', [...QUOTE_PATH_OFF, ...gitArgs], spawnOpts);
  if (result.error) throw result.error;
  return result;
}

module.exports = {
  QUOTE_PATH_OFF,
  envWithoutGitConfigOverrides,
  normalizeGitPath,
  splitNul,
  parseNameStatusZ,
  parsePorcelainZ,
  parsePorcelainZAllPaths,
  runGit,
};
