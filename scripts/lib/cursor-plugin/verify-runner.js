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

const DEFAULT_REPO_ROOT = path.resolve(__dirname, '..', '..', '..');

/**
 * Proven-isolated, read-only (or /tmp-only) cursor-plugin tests that may
 * run in the worker pool. Every other nested or top-level cursor-plugin
 * `.test.js` file on disk — including newly added or unknown suites — is
 * serial by default until it is audited and added here.
 */
const PARALLEL_CURSOR_PLUGIN_TEST_FILES = Object.freeze([
  'cursor-plugin/facts.test.js',
  'cursor-plugin/mcp.test.js',
  'cursor-plugin/review-ledger.test.js',
  'cursor-plugin/rules-frontmatter.test.js',
  'cursor-plugin/validate-rules.test.js',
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

function walkCursorPluginTestFiles(dir, testsRoot, acc) {
  const entries = fs.readdirSync(dir, { withFileTypes: true });
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      walkCursorPluginTestFiles(full, testsRoot, acc);
    } else if (entry.isFile()) {
      const rel = path.relative(testsRoot, full).split(path.sep).join('/');
      const repoRel = `tests/${rel}`;
      const matches = typeof path.matchesGlob === 'function'
        ? path.matchesGlob(repoRel, 'tests/**/*.test.js')
        : /^tests\/(?:.+\/)?[^/]+\.test\.js$/.test(repoRel);
      if (matches) acc.push(rel);
    }
  }
}

/**
 * Recursively list regular *.test.js files under tests/cursor-plugin/,
 * matching tests/run-all.js discovery (tests glob plus the fallback regex
 * when path.matchesGlob is missing). Dotfiles, bare .test.js, and files
 * under dot-directories are excluded the same way. Directories named
 * *.test.js are walked, not listed. Paths are POSIX, relative to tests/,
 * sorted.
 */
function listCursorPluginTestFiles(repoRoot) {
  const root = repoRoot || DEFAULT_REPO_ROOT;
  const testsRoot = path.join(root, 'tests');
  const dir = path.join(testsRoot, 'cursor-plugin');
  if (!fs.existsSync(dir)) return [];
  const acc = [];
  walkCursorPluginTestFiles(dir, testsRoot, acc);
  return acc.sort();
}

function serialCursorPluginTestFiles(repoRoot) {
  const allow = new Set(PARALLEL_CURSOR_PLUGIN_TEST_FILES);
  return listCursorPluginTestFiles(repoRoot).filter(file => !allow.has(file));
}

function serialTestPatterns(repoRoot) {
  return serialCursorPluginTestFiles(repoRoot).join(',');
}

/**
 * Env overrides for tests/run-all.js. Caller ECC_TEST_* must already be
 * stripped by childEnv; these values are the only ones the child sees.
 * --jobs 1 keeps the historical sequential spawn (no SERIAL).
 * ECC_TEST_SERIAL is computed from recursive cursor-plugin `.test.js` files
 * on disk: any file not in PARALLEL_CURSOR_PLUGIN_TEST_FILES runs serial.
 */
function testsRunnerEnv(jobs, repoRoot) {
  const n = resolveTestJobs(jobs);
  const env = {
    ECC_TEST_ONLY: 'cursor-plugin',
    ECC_TEST_JOBS: String(n),
  };
  if (n > 1) {
    env.ECC_TEST_SERIAL = serialTestPatterns(repoRoot);
  }
  return env;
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
  PARALLEL_CURSOR_PLUGIN_TEST_FILES,
  parsePhasesList,
  parseJobsValue,
  resolveTestJobs,
  serialCursorPluginTestFiles,
  serialTestPatterns,
  testsRunnerEnv,
  listCursorPluginTestFiles,
  phaseStepId,
  skipMatches,
};
