#!/usr/bin/env node
'use strict';

/**
 * PostToolUse dev harness hook: warn on out-of-scope dirt, yarn.lock, package.json.
 * Prints Claude hook JSON to stdout only when needed; always exit 0.
 */

const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { REPO_ROOT, loadScope, classifyGitPath } = require('../../lib/cursor-plugin/scope');
const { runGit, parsePorcelainZAllPaths } = require('../../lib/cursor-plugin/git-paths');

const GIT_STATUS_TIMEOUT_MS = 3000;

function readStdinDrain() {
  try {
    if (process.stdin.isTTY) return;
    fs.readFileSync(0);
  } catch {
    /* ignore */
  }
}

function isScopeWarningSkipped(filePath) {
  const p = filePath == null ? '' : String(filePath);
  if (!p) return true;
  if (p === 'build' || p.startsWith('build/')) return true;
  return false;
}

function stateFilePath(repoRoot) {
  const id = crypto.createHash('sha256').update(repoRoot).digest('hex').slice(0, 16);
  return path.join(os.tmpdir(), `ecc-cursor-dev-hook-${id}.json`);
}

function loadHookState(repoRoot) {
  try {
    const raw = fs.readFileSync(stateFilePath(repoRoot), 'utf8');
    return JSON.parse(raw);
  } catch {
    return { lastMessage: null };
  }
}

function saveHookState(repoRoot, state) {
  try {
    fs.writeFileSync(stateFilePath(repoRoot), JSON.stringify(state));
  } catch {
    /* ignore */
  }
}

function collectDirtyPaths(repoRoot, gitOptions = {}) {
  const result = runGit(
    ['status', '--porcelain', '-z', '-uall'],
    repoRoot,
    { timeout: GIT_STATUS_TIMEOUT_MS, ...gitOptions }
  );
  if (result.status !== 0) return null;
  if (result.error && result.error.code === 'ETIMEDOUT') return null;
  return parsePorcelainZAllPaths(result.stdout, repoRoot);
}

/**
 * Build user-visible warning text from dirty paths (exported for tests).
 * @param {string[]} paths
 * @param {object} scope
 * @returns {string|null}
 */
function buildHookMessage(paths, scope) {
  if (!paths || paths.length === 0) return null;
  const parts = [];
  const pathSet = new Set(paths);

  if (pathSet.has('yarn.lock')) {
    parts.push(
      'yarn.lock is dirty; restore with `git checkout -- yarn.lock` (see AGENT-RULES).'
    );
  }
  if (pathSet.has('package.json')) {
    parts.push('Root package.json is dirty; upstream edits are banned (AGENT-RULES).');
  }

  const outOfScope = paths.filter(p => {
    if (isScopeWarningSkipped(p)) return false;
    return classifyGitPath(p, scope) === 'out_of_scope';
  });
  if (outOfScope.length > 0) {
    const sample = outOfScope.slice(0, 8).join(', ');
    const more = outOfScope.length > 8 ? ` (+${outOfScope.length - 8} more)` : '';
    parts.push(`Out-of-scope paths dirty: ${sample}${more}. See AGENT-RULES.md.`);
  }

  if (parts.length === 0) return null;
  return parts.join(' ');
}

function emitHookJson(message) {
  const payload = {
    hookSpecificOutput: {
      hookEventName: 'PostToolUse',
      additionalContext: message,
    },
  };
  process.stdout.write(JSON.stringify(payload));
}

function main(repoRoot = null) {
  const root = path.resolve(repoRoot || process.cwd());
  try {
    readStdinDrain();
    const scope = loadScope();
    let paths = [];
    try {
      const dirty = collectDirtyPaths(root);
      if (dirty === null) {
        return 0;
      }
      paths = dirty;
    } catch {
      return 0;
    }

    const message = buildHookMessage(paths, scope);
    const state = loadHookState(root);
    if (!message) {
      if (state.lastMessage != null) {
        saveHookState(root, { lastMessage: null });
      }
      return 0;
    }

    if (state.lastMessage === message) return 0;

    saveHookState(root, { lastMessage: message });
    emitHookJson(message);
    return 0;
  } catch {
    return 0;
  }
}

if (require.main === module) {
  process.exit(main());
}

module.exports = {
  buildHookMessage,
  isScopeWarningSkipped,
  stateFilePath,
  loadHookState,
  saveHookState,
  collectDirtyPaths,
  main,
  emitHookJson,
  GIT_STATUS_TIMEOUT_MS,
};