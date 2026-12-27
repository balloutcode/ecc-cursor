'use strict';

/** Pure preflight/postflight evaluators. Callers pass collected facts. */

function isIgnoredBuildPath(filePath) {
  const p = String(filePath || '');
  return p === 'build' || p.startsWith('build/');
}

function entryPaths(entry) {
  if (entry && typeof entry === 'object' && !Array.isArray(entry)) {
    const paths = [];
    if (entry.fromPath) paths.push(String(entry.fromPath));
    if (entry.path) paths.push(String(entry.path));
    if (Array.isArray(entry.paths)) {
      for (const p of entry.paths) if (p) paths.push(String(p));
    }
    return paths;
  }
  const raw = String(entry || '');
  if (!raw) return [];
  if (raw.includes(' -> ')) return raw.split(' -> ').filter(Boolean);
  return [raw];
}

function dirtyList(entries) {
  const dirty = [];
  for (const entry of (Array.isArray(entries) ? entries : [])) {
    const paths = entryPaths(entry);
    if (paths.some(p => p && !isIgnoredBuildPath(p))) {
      dirty.push(typeof entry === 'string' ? entry : paths.join(' -> '));
    }
  }
  return dirty;
}

/**
 * Parse `git status --porcelain -z -uall`.
 * Record: `XY PATH\0`; rename/copy (`R`/`C` in either XY column): `XY PATH\0 ORIG_PATH\0`.
 * PATH is the destination; ORIG_PATH is the source. Returns every path of every record.
 */
function parsePorcelainZAllPaths(stdout) {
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
    if (end1 < 0) {
      const path1 = s.slice(i);
      if (path1) paths.push(path1);
      break;
    }
    const path1 = s.slice(i, end1);
    i = end1 + 1;
    if (path1) paths.push(path1);
    const twoPaths = xy[0] === 'R' || xy[1] === 'R' || xy[0] === 'C' || xy[1] === 'C';
    if (twoPaths && i < s.length) {
      const end2 = s.indexOf('\0', i);
      if (end2 < 0) {
        const path2 = s.slice(i);
        if (path2) paths.push(path2);
        break;
      }
      const path2 = s.slice(i, end2);
      i = end2 + 1;
      if (path2) paths.push(path2);
    }
  }
  return paths;
}

function hasYarnLock(list) {
  return (Array.isArray(list) ? list : []).some(e => {
    return entryPaths(e).some(p => /(^|\/)yarn\.lock$/.test(p));
  });
}

function check(name, ok, details) {
  return { name, status: ok ? 'ok' : 'fail', details: String(details || '') };
}

function finish(checks) {
  return { ok: checks.every(c => c.status !== 'fail'), checks };
}

function evaluatePreflight(i = {}) {
  const dirty = dirtyList(i.dirtyEntries);
  const checks = [
    check('node', Number(i.nodeMajor) >= 18, `node ${i.nodeMajor}`),
  ];
  if (i.expectHead) {
    const want = String(i.expectHead).toLowerCase();
    const got = String(i.head || '').toLowerCase();
    checks.push(check('head', got === want, got === want ? got : `HEAD ${got || '?'} != ${want}`));
  } else {
    checks.push(check('head', true, String(i.head || 'unchecked')));
  }
  if (i.detached && i.expectBranch) {
    checks.push(check('branch', false, `detached HEAD; git checkout -B ${i.expectBranch}`));
  } else if (i.expectBranch && i.branch !== i.expectBranch) {
    checks.push(check('branch', false, `branch ${i.branch || '?'} != ${i.expectBranch}`));
  } else {
    checks.push(check('branch', true, i.detached ? 'detached' : String(i.branch || 'ok')));
  }
  checks.push(check('node_modules', Boolean(i.hasNodeModules),
    i.hasNodeModules ? 'present' : 'missing; install via .cursor/environment.json'));
  checks.push(check('git-status', dirty.length === 0, dirty.length ? dirty.join(', ') : 'clean'));
  checks.push(check('worktrees', Number(i.worktreeCount) === 1, `count=${i.worktreeCount}`));
  return finish(checks);
}

function evaluatePostflight(i = {}) {
  const dirty = dirtyList(i.dirtyEntries);
  const checks = [];
  if (i.detached) {
    checks.push(check('branch', false, i.expectBranch
      ? `detached HEAD; git checkout -B ${i.expectBranch}` : 'detached HEAD'));
  } else if (i.expectBranch && i.branch !== i.expectBranch) {
    checks.push(check('branch', false, `branch ${i.branch || '?'} != ${i.expectBranch}`));
  } else {
    checks.push(check('branch', true, String(i.branch || 'ok')));
  }
  checks.push(check('git-status', dirty.length === 0, dirty.length ? dirty.join(', ') : 'clean'));
  checks.push(check('worktrees', Number(i.worktreeCount) === 1, `count=${i.worktreeCount}`));
  const yarnHit = hasYarnLock(i.changedFiles) || hasYarnLock(i.dirtyEntries);
  checks.push(check('yarn-lock', !yarnHit, yarnHit ? 'yarn.lock changed' : 'unchanged'));
  checks.push(check('memory-mcp-mode', !i.memoryMcpModeOnly,
    i.memoryMcpModeOnly ? 'scripts/memory-mcp.mjs mode-only change' : 'ok'));
  const out = i.scopeResult && Array.isArray(i.scopeResult.outOfScope) ? i.scopeResult.outOfScope : [];
  checks.push(check('scope', out.length === 0, out.length ? out.join(', ') : 'in scope'));
  const phaseOk = !i.currentJsonChanged || Boolean(i.allowPhaseChange);
  checks.push(check('current-json', phaseOk, i.currentJsonChanged
    ? (i.allowPhaseChange ? 'changed (allowed)' : 'cursor-plugin/maps/phases/current.json changed')
    : 'unchanged'));
  const leftovers = Array.isArray(i.tmpLeftovers) ? i.tmpLeftovers : [];
  checks.push(check('tmp-hygiene', leftovers.length === 0, leftovers.length ? leftovers.join(', ') : 'clean'));
  return finish(checks);
}

function formatGuardTable(mode, result) {
  const lines = [`run-guard: ${mode || '?'}`, '| check | status | details |', '|---|---|---|'];
  for (const row of (result && result.checks) || []) {
    const details = String(row.details || '').replace(/\|/g, '\\|').replace(/\r?\n/g, ' ');
    lines.push(`| ${row.name} | ${row.status} | ${details} |`);
  }
  lines.push(result && result.ok ? 'GUARD: PASS' : 'GUARD: FAIL');
  return lines.join('\n');
}

module.exports = {
  evaluatePreflight,
  evaluatePostflight,
  formatGuardTable,
  dirtyList,
  parsePorcelainZAllPaths,
  isIgnoredBuildPath,
};
