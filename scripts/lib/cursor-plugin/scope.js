'use strict';

/**
 * Path classification for the cursor-plugin harness scope map.
 * Node + JSON only; no third-party deps.
 */

const fs = require('fs');
const path = require('path');

const REPO_ROOT = path.resolve(__dirname, '..', '..', '..');
const DEFAULT_SCOPE_PATH = path.join(REPO_ROOT, 'cursor-plugin', 'maps', 'scope.json');

/**
 * Normalize config / CLI / fixture paths. Converts Windows path separators
 * (`\`) to `/` for input paths only — do not run this on raw `git diff`
 * quotePath output (use normalizeGitPath from git-paths.js instead).
 */
function normalizeRepoPath(filePath) {
  if (filePath == null) return '';
  let p = String(filePath).replace(/\\/g, '/').trim();
  if (!p || p === '.') return '';
  // Strip leading ./ and any accidental absolute-prefix noise for fixtures.
  p = p.replace(/^\.\//, '');
  if (path.isAbsolute(p)) {
    const rel = path.relative(REPO_ROOT, p).replace(/\\/g, '/');
    if (!rel || rel.startsWith('..')) return p.replace(/\\/g, '/');
    p = rel;
  }
  return p.replace(/^\/+/, '');
}

function loadScope(scopePath = DEFAULT_SCOPE_PATH) {
  const raw = JSON.parse(fs.readFileSync(scopePath, 'utf8'));
  const core = raw.core || raw;
  return {
    version: raw.version || 1,
    allowedRoots: [...(core.allowedRoots || [])].map(normalizeRoot),
    deniedPaths: new Set((core.deniedPaths || []).map(normalizeRepoPath)),
    deniedPrefixes: [...(core.deniedPrefixes || [])].map(normalizeRoot),
    guardFiles: new Set((core.guardFiles || []).map(normalizeRepoPath)),
    guardPrefixes: [...(core.guardPrefixes || [])].map(normalizeRoot),
    devHarnessPaths: new Set((core.devHarnessPaths || []).map(normalizeRepoPath)),
    phases: raw.phases || { profiles: {} },
    raw,
  };
}

function isDevHarnessPath(filePath, scope) {
  const p = normalizeRepoPath(filePath);
  return scope.devHarnessPaths && scope.devHarnessPaths.has(p);
}

function normalizeRoot(root) {
  const p = normalizeRepoPath(root);
  return p.endsWith('/') ? p : `${p}/`;
}

function underRoot(filePath, root) {
  const p = normalizeRepoPath(filePath);
  const r = normalizeRoot(root);
  return p === r.slice(0, -1) || p.startsWith(r);
}

function isDenied(filePath, scope) {
  const p = normalizeRepoPath(filePath);
  if (isDevHarnessPath(p, scope)) return false;
  if (scope.deniedPaths.has(p)) return true;
  for (const prefix of scope.deniedPrefixes) {
    if (underRoot(p, prefix)) return true;
  }
  return false;
}

function isAllowed(filePath, scope) {
  const p = normalizeRepoPath(filePath);
  if (!p) return false;
  if (isDevHarnessPath(p, scope)) return true;
  if (isDenied(p, scope)) return false;
  return scope.allowedRoots.some(root => underRoot(p, root));
}

function isGuardFile(filePath, scope) {
  const p = normalizeRepoPath(filePath);
  if (scope.guardFiles.has(p)) return true;
  const prefixes = scope.guardPrefixes || [];
  for (const prefix of prefixes) {
    if (underRoot(p, prefix)) return true;
  }
  return false;
}

/**
 * Apply a narrowing profile object over core scope.
 * Profile may only narrow. Throws if it would enlarge the writable surface.
 */
function applyScopeNarrowing(scope, profile, phaseName = null) {
  if (!profile || Object.keys(profile).length === 0) {
    return phaseName ? { ...scope, phase: phaseName } : scope;
  }

  const label = phaseName || 'phase';
  const narrowedRoots = profile.allowedRoots
    ? profile.allowedRoots.map(normalizeRoot)
    : scope.allowedRoots;
  for (const root of narrowedRoots) {
    if (!scope.allowedRoots.some(coreRoot => underRoot(root.slice(0, -1), coreRoot) || root === coreRoot)) {
      throw new Error(`Phase "${label}" enlarges allowedRoots with: ${root}`);
    }
  }

  const deniedPaths = new Set(scope.deniedPaths);
  for (const p of profile.deniedPaths || []) deniedPaths.add(normalizeRepoPath(p));

  const deniedPrefixes = [...scope.deniedPrefixes];
  for (const p of profile.deniedPrefixes || []) {
    const n = normalizeRoot(p);
    if (!deniedPrefixes.includes(n)) deniedPrefixes.push(n);
  }

  const guardFiles = new Set(scope.guardFiles);
  for (const p of profile.guardFiles || []) guardFiles.add(normalizeRepoPath(p));

  const guardPrefixes = [...(scope.guardPrefixes || [])];
  for (const p of profile.guardPrefixes || []) {
    const n = normalizeRoot(p);
    if (!guardPrefixes.includes(n)) guardPrefixes.push(n);
  }

  // Removing a deny is enlargement — reject.
  if (profile.removeDeniedPaths || profile.removeDeniedPrefixes || profile.addAllowedRoots) {
    throw new Error(`Phase "${label}" must not remove denies or add roots`);
  }

  return {
    ...scope,
    allowedRoots: narrowedRoots,
    deniedPaths,
    deniedPrefixes,
    guardFiles,
    guardPrefixes,
    devHarnessPaths: scope.devHarnessPaths,
    phase: phaseName,
  };
}

/**
 * Resolve a phase profile over core. Profile may only narrow.
 * Accepts a phase name (looked up in scope.phases.profiles) or a profile object
 * with the same shape as an inline narrowing scope.
 * Throws if the profile would enlarge the writable surface.
 */
function resolveScope(scope, phaseNameOrProfile = null) {
  if (!phaseNameOrProfile) return scope;
  if (typeof phaseNameOrProfile === 'object') {
    return applyScopeNarrowing(scope, phaseNameOrProfile, phaseNameOrProfile.id || null);
  }
  const phaseName = phaseNameOrProfile;
  const profile = (scope.phases && scope.phases.profiles && scope.phases.profiles[phaseName]) || null;
  if (!profile) {
    throw new Error(`Unknown phase profile: ${phaseName}`);
  }
  return applyScopeNarrowing(scope, profile, phaseName);
}

/**
 * Classify a single repo-relative path.
 * Runs through normalizeRepoPath (trim + `\`→`/`) — for scope.json / CLI only.
 * @returns {'allowed'|'guard'|'out_of_scope'}
 */
function classifyPath(filePath, scope) {
  const p = normalizeRepoPath(filePath);
  if (!p) return 'out_of_scope';
  if (isDenied(p, scope)) return 'out_of_scope';
  if (!isAllowed(p, scope)) return 'out_of_scope';
  if (isGuardFile(p, scope)) return 'guard';
  return 'allowed';
}

function underRootRaw(filePath, root) {
  const p = String(filePath || '');
  const r = String(root || '');
  const prefix = r.endsWith('/') ? r : `${r}/`;
  return p === prefix.slice(0, -1) || p.startsWith(prefix);
}

/**
 * Classify a raw git -z path (result of normalizeGitPath).
 * No trim and no `\`→`/` — leading spaces and literal backslashes stay.
 * @returns {'allowed'|'guard'|'out_of_scope'}
 */
function classifyGitPath(filePath, scope) {
  const p = filePath == null ? '' : String(filePath);
  if (!p) return 'out_of_scope';
  if (scope.devHarnessPaths && scope.devHarnessPaths.has(p)) return 'allowed';
  if (scope.deniedPaths.has(p)) return 'out_of_scope';
  for (const prefix of scope.deniedPrefixes) {
    if (underRootRaw(p, prefix)) return 'out_of_scope';
  }
  if (!scope.allowedRoots.some(root => underRootRaw(p, root))) return 'out_of_scope';
  if (scope.guardFiles.has(p)) return 'guard';
  for (const prefix of scope.guardPrefixes || []) {
    if (underRootRaw(p, prefix)) return 'guard';
  }
  return 'allowed';
}

/**
 * Parse `git diff --name-status` lines into {status, path, fromPath?}.
 * Handles renames/copies (R/C) with score: `R100\told\tnew`.
 */
function parseNameStatusLine(line) {
  const trimmed = String(line || '').replace(/\r$/, '');
  if (!trimmed) return null;
  const parts = trimmed.split('\t');
  const statusRaw = parts[0] || '';
  const status = statusRaw.charAt(0);
  if ((status === 'R' || status === 'C') && parts.length >= 3) {
    return { status, fromPath: normalizeRepoPath(parts[1]), path: normalizeRepoPath(parts[2]) };
  }
  if (parts.length >= 2) {
    return { status, path: normalizeRepoPath(parts[1]) };
  }
  return null;
}

/**
 * Classify a name-status entry.
 * Renames (R): both ends matter — moving an out-of-scope source into an
 * allowed/guard tree is still OUT OF SCOPE (upstream deletion / root steal).
 * Copies (C): only the destination path is classified.
 */
function classifyChange(change, scope) {
  if (!change || !change.path) {
    return { kind: 'out_of_scope', path: change && change.path, change };
  }
  // Git -z paths must keep raw bytes (classifyGitPath); do not re-run normalizeRepoPath.
  const destKind = classifyGitPath(change.path, scope);

  if (change.status === 'R') {
    const fromKind = change.fromPath ? classifyGitPath(change.fromPath, scope) : 'out_of_scope';
    // Source outside the writable surface wins even if the destination is allowed/guard.
    if (fromKind === 'out_of_scope') {
      return {
        kind: 'out_of_scope',
        path: change.fromPath || change.path,
        fromPath: change.fromPath,
        toPath: change.path,
        change,
      };
    }
    if (destKind === 'out_of_scope') {
      return {
        kind: 'out_of_scope',
        path: change.path,
        fromPath: change.fromPath,
        toPath: change.path,
        change,
      };
    }
    if (destKind === 'guard' || fromKind === 'guard') {
      return { kind: 'guard', path: change.path, fromPath: change.fromPath, change };
    }
    return { kind: 'allowed', path: change.path, fromPath: change.fromPath, change };
  }

  if (change.status === 'C') {
    // Copy: destination only.
    if (destKind === 'out_of_scope') {
      return { kind: 'out_of_scope', path: change.path, fromPath: change.fromPath, change };
    }
    if (destKind === 'guard') {
      return { kind: 'guard', path: change.path, fromPath: change.fromPath, change };
    }
    return { kind: 'allowed', path: change.path, fromPath: change.fromPath, change };
  }

  return { kind: destKind, path: change.path, change };
}

function classifyPaths(paths, scope) {
  const outOfScope = [];
  const guard = [];
  const allowed = [];
  for (const filePath of paths) {
    const kind = classifyPath(filePath, scope);
    if (kind === 'out_of_scope') outOfScope.push(normalizeRepoPath(filePath));
    else if (kind === 'guard') guard.push(normalizeRepoPath(filePath));
    else allowed.push(normalizeRepoPath(filePath));
  }
  return { outOfScope, guard, allowed };
}

module.exports = {
  REPO_ROOT,
  DEFAULT_SCOPE_PATH,
  normalizeRepoPath,
  loadScope,
  resolveScope,
  applyScopeNarrowing,
  isDevHarnessPath,
  isDenied,
  isAllowed,
  isGuardFile,
  classifyPath,
  classifyGitPath,
  classifyChange,
  classifyPaths,
  parseNameStatusLine,
};
