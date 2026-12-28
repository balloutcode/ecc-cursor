'use strict';

/**
 * Helpers for verify.js --phases / --jobs: arg parsing, safe test schedule.
 * Node only. Does not spawn verify itself.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');

const JOBS_MIN = 1;
const JOBS_MAX = 16;
const AUTO_JOBS_CAP = 4;

/**
 * Suites that mutate the shared checkout or spawn verify.js / build.js
 * against the live repo (no isolated output dir).
 * - Build writers spawn scripts/cursor-plugin/build.js against repo build/.
 * - scope-guard.test.js writes temporary files into the live worktree.
 * - verify.test.js CLI cases spawn verify.js on the live repo.
 * - bundle-diff.test.js and dev-hooks.test.js are git-heavy; together they
 *   inflate from <6s sequential to >20s under a worker pool on this harness.
 * These run one-at-a-time after the parallel pool (ECC_TEST_SERIAL).
 *
 * Read-only / temp-isolated consumers (facts, mcp, review-ledger,
 * validate-rules, rules-frontmatter) stay in the pool: writers are held
 * until the pool finishes, so the tree produced by verify's own build step
 * stays stable.
 */
const SERIAL_CURSOR_PLUGIN_TEST_FILES = Object.freeze([
  'cursor-plugin/agents.test.js',
  'cursor-plugin/build.test.js',
  'cursor-plugin/bundle-diff.test.js',
  'cursor-plugin/claude-paths.test.js',
  'cursor-plugin/commands.test.js',
  'cursor-plugin/dev-hooks.test.js',
  'cursor-plugin/rules.test.js',
  'cursor-plugin/scope-guard.test.js',
  'cursor-plugin/skills.test.js',
  'cursor-plugin/verify.test.js',
]);

function parsePhasesList(raw) {
  if (raw == null || String(raw).trim() === '') {
    throw new Error('Empty --phases list');
  }
  const ids = String(raw).split(',').map(s => s.trim()).filter(Boolean);
  if (ids.length === 0) {
    throw new Error('Empty --phases list');
  }
  const out = [];
  const seen = new Set();
  for (const id of ids) {
    if (seen.has(id)) continue;
    seen.add(id);
    out.push(id);
  }
  return out;
}

function parseJobsValue(raw) {
  if (raw == null || String(raw).trim() === '') {
    throw new Error('Missing --jobs value (expected integer 1..16 or auto)');
  }
  const s = String(raw).trim();
  if (s === 'auto') return 'auto';
  if (!/^[1-9]\d*$/.test(s)) {
    throw new Error(`Invalid --jobs value: ${raw} (expected integer 1..16 or auto)`);
  }
  const n = Number(s);
  if (n < JOBS_MIN || n > JOBS_MAX) {
    throw new Error(`Invalid --jobs value: ${raw} (expected integer 1..16 or auto)`);
  }
  return n;
}

function resolveTestJobs(jobs, cpuCount = os.cpus().length) {
  if (jobs == null || jobs === 'auto') {
    const cpus = Number(cpuCount);
    const n = Number.isFinite(cpus) && cpus > 0 ? Math.floor(cpus) : 1;
    return Math.min(AUTO_JOBS_CAP, Math.max(JOBS_MIN, n));
  }
  return jobs;
}

function serialTestPatterns() {
  return SERIAL_CURSOR_PLUGIN_TEST_FILES.join(',');
}

/**
 * Env overrides for tests/run-all.js. Caller ECC_TEST_* must already be
 * stripped by childEnv; these values are the only ones the child sees.
 * --jobs 1 keeps the historical sequential spawn (no SERIAL).
 */
function testsRunnerEnv(jobs) {
  const n = resolveTestJobs(jobs);
  const env = {
    ECC_TEST_ONLY: 'cursor-plugin',
    ECC_TEST_JOBS: String(n),
  };
  if (n > 1) {
    env.ECC_TEST_SERIAL = serialTestPatterns();
  }
  return env;
}

function listCursorPluginTestFiles(repoRoot) {
  const dir = path.join(repoRoot, 'tests', 'cursor-plugin');
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir)
    .filter(name => name.endsWith('.test.js'))
    .sort()
    .map(name => `cursor-plugin/${name}`);
}

function phaseStepId(stepId, phaseId, multiPhase) {
  if (!multiPhase) return stepId;
  return `${stepId}[${phaseId}]`;
}

function skipMatches(skipSet, stepId, baseId) {
  if (skipSet.has(stepId)) return true;
  if (baseId && skipSet.has(baseId)) return true;
  return false;
}

module.exports = {
  JOBS_MIN,
  JOBS_MAX,
  AUTO_JOBS_CAP,
  SERIAL_CURSOR_PLUGIN_TEST_FILES,
  parsePhasesList,
  parseJobsValue,
  resolveTestJobs,
  serialTestPatterns,
  testsRunnerEnv,
  listCursorPluginTestFiles,
  phaseStepId,
  skipMatches,
};
