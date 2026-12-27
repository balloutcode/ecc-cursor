'use strict';

/** Pure preflight/postflight evaluators. Callers pass collected facts. */

function pathOf(entry) {
  const raw = String(entry || '').replace(/\\/g, '/');
  return raw.includes(' -> ') ? raw.split(' -> ').pop() : raw;
}

function dirtyList(entries) {
  return (Array.isArray(entries) ? entries : []).filter(e => {
    const p = pathOf(e);
    return p && p !== 'build' && !p.startsWith('build/');
  });
}

function hasYarnLock(list) {
  return (Array.isArray(list) ? list : []).some(e => {
    const raw = String(e || '').replace(/\\/g, '/');
    const parts = raw.includes(' -> ') ? raw.split(' -> ') : [raw];
    return parts.some(p => /(^|\/)yarn\.lock$/.test(pathOf(p)));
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

module.exports = { evaluatePreflight, evaluatePostflight, formatGuardTable, dirtyList };
