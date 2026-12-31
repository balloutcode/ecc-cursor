'use strict';

/**
 * Cursor-plugin unified verify: pure helpers + step runners.
 * Node only (no bash). Spawn via process.execPath; paths via path module.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const {
  loadScope,
  resolveScope,
  normalizeRepoPath,
  REPO_ROOT: SCOPE_REPO_ROOT,
} = require('./scope');
const {
  runGit: runGitRaw,
  splitNul,
  normalizeGitPath,
  parsePorcelainZ,
} = require('./git-paths');
const {
  runBundleFacts,
  runBundleFactsStep,
  formatFactsReportSection,
  factsHitsForJson,
  DEFAULT_REGISTRY_PATH,
} = require('./facts');
const {
  mergeBundleDiff,
  runBundleDiffStep,
  snapshotHeadBundle,
  validateBundleDiffConfig,
  formatBuildFailure,
  pruneOrphanBundleTempDirs,
  evaluateBundleDiffPolicy,
  DEFAULT_BUNDLE_REL: BUNDLE_DIFF_DEFAULT_REL,
} = require('./bundle-diff');
const {
  parsePhasesList,
  parseJobsValue,
  testsRunnerEnv,
  phaseStepId,
  skipMatches,
  listCursorPluginTestFiles,
} = require('./verify-runner');

const REPO_ROOT = SCOPE_REPO_ROOT;
const PHASES_DIR = path.join(REPO_ROOT, 'cursor-plugin', 'maps', 'phases');
const BASELINE_PATH = path.join(REPO_ROOT, 'cursor-plugin', 'maps', 'verify-baseline.json');
const CURRENT_PHASE_PATH = path.join(PHASES_DIR, 'current.json');
const PHASE_CHECKS_DIR = path.join(REPO_ROOT, 'scripts', 'lib', 'cursor-plugin', 'phase-checks');
const BUNDLE_ROOT = path.join(REPO_ROOT, 'build', 'cursor-plugin', 'everything-grok-build');
const REPORT_JSON_PATH = path.join(REPO_ROOT, 'build', 'cursor-plugin', 'report.json');

const FIVE_TREES = [
  'scripts/cursor-plugin/',
  'scripts/lib/cursor-plugin/',
  'cursor-plugin/',
  'tests/cursor-plugin/',
  'docs/cursor-plugin/',
];

/** Modules that build.js pulls in via scripts/lib/agent-ir.js (and peers). */
const BUILD_RUNTIME_MODULES = Object.freeze(['js-yaml', 'ajv']);

const CORE_STEP_IDS = Object.freeze([
  'preflight',
  'scope-guard',
  'build',
  'bundle-diff',
  'facts',
  'validate',
  'tests',
  'syntax-check',
  'check-links',
  'audit-repo',
  'audit-consumer',
  'git-status',
]);

class PhaseLoadError extends Error {
  constructor(message, code = 'UNKNOWN_PHASE') {
    super(message);
    this.name = 'PhaseLoadError';
    this.code = code;
  }
}

function parseArgs(argv) {
  const args = {
    base: null,
    phase: null,
    phases: null,
    jobs: null,
    json: false,
    report: null,
    skip: [],
    fast: false,
    allowDirty: false,
    help: false,
  };
  const list = argv.slice(2);
  let sawPhase = false;
  for (let i = 0; i < list.length; i += 1) {
    const a = list[i];
    if (a === '--help' || a === '-h') args.help = true;
    else if (a === '--json') args.json = true;
    else if (a === '--fast') args.fast = true;
    else if (a === '--allow-dirty') args.allowDirty = true;
    else if (a === '--base') args.base = list[++i];
    else if (a.startsWith('--base=')) args.base = a.slice('--base='.length);
    else if (a === '--phase') {
      sawPhase = true;
      args.phase = list[++i];
    } else if (a.startsWith('--phase=')) {
      sawPhase = true;
      args.phase = a.slice('--phase='.length);
    } else if (a === '--phases') args.phases = parsePhasesList(list[++i]);
    else if (a.startsWith('--phases=')) args.phases = parsePhasesList(a.slice('--phases='.length));
    else if (a === '--jobs') args.jobs = parseJobsValue(list[++i]);
    else if (a.startsWith('--jobs=')) args.jobs = parseJobsValue(a.slice('--jobs='.length));
    else if (a === '--report') args.report = list[++i];
    else if (a.startsWith('--report=')) args.report = a.slice('--report='.length);
    else if (a === '--skip') {
      const raw = list[++i] || '';
      args.skip = raw.split(',').map(s => s.trim()).filter(Boolean);
    } else if (a.startsWith('--skip=')) {
      args.skip = a.slice('--skip='.length).split(',').map(s => s.trim()).filter(Boolean);
    } else {
      throw new Error(`Unknown argument: ${a}`);
    }
  }
  if (sawPhase && args.phases) {
    throw new Error('Cannot combine --phase and --phases');
  }
  return args;
}

function runGit(gitArgs, cwd = REPO_ROOT) {
  return runGitRaw(gitArgs, cwd);
}

function resolveDefaultBase(cwd = REPO_ROOT) {
  const mb = runGit(['merge-base', 'HEAD', 'origin/main'], cwd);
  if (mb.status === 0 && (mb.stdout || '').trim()) {
    return (mb.stdout || '').trim();
  }
  const main = runGit(['rev-parse', '--verify', 'main'], cwd);
  if (main.status === 0 && (main.stdout || '').trim()) {
    return (main.stdout || '').trim();
  }
  return 'main';
}

function readJson(filePath) {
  return JSON.parse(fs.readFileSync(filePath, 'utf8'));
}

function loadBaseline(baselinePath = BASELINE_PATH) {
  return readJson(baselinePath);
}

function readCurrentPhaseId(currentPath = CURRENT_PHASE_PATH) {
  if (!fs.existsSync(currentPath)) {
    throw new PhaseLoadError(`Missing current phase file: ${currentPath}`);
  }
  let doc;
  try {
    doc = readJson(currentPath);
  } catch (err) {
    throw new PhaseLoadError(
      `Invalid phase JSON (current): ${err.message}`,
      'INVALID_JSON'
    );
  }
  if (!doc.phase || typeof doc.phase !== 'string') {
    throw new PhaseLoadError(`current.json missing string "phase": ${currentPath}`);
  }
  return doc.phase;
}

/**
 * Load phase profile with extends chain and cycle protection.
 * @returns {object} merged profile { id, extends, scope, checks, acceptance }
 */
function loadPhaseProfile(phaseId, options = {}) {
  const phasesDir = options.phasesDir || PHASES_DIR;
  const seen = options.seen || new Set();
  if (!phaseId || typeof phaseId !== 'string') {
    throw new PhaseLoadError(`Unknown phase: ${phaseId}`);
  }
  if (seen.has(phaseId)) {
    throw new PhaseLoadError(
      `Phase cycle detected: ${[...seen, phaseId].join(' -> ')}`,
      'PHASE_CYCLE'
    );
  }
  seen.add(phaseId);
  const filePath = path.join(phasesDir, `${phaseId}.json`);
  if (!fs.existsSync(filePath)) {
    throw new PhaseLoadError(`Unknown phase: ${phaseId}`);
  }
  let raw;
  try {
    raw = readJson(filePath);
  } catch (err) {
    throw new PhaseLoadError(
      `Invalid phase JSON (${phaseId}): ${err.message}`,
      'INVALID_JSON'
    );
  }
  const self = {
    id: raw.id || phaseId,
    extends: raw.extends == null ? null : raw.extends,
    scope: raw.scope && typeof raw.scope === 'object' ? { ...raw.scope } : {},
    checks: Array.isArray(raw.checks) ? raw.checks.map(c => ({ ...c })) : [],
    acceptance: raw.acceptance == null ? '' : String(raw.acceptance),
    bundleDiff: raw.bundleDiff && typeof raw.bundleDiff === 'object'
      ? { ...raw.bundleDiff, paths: raw.bundleDiff.paths ? [...raw.bundleDiff.paths] : undefined }
      : undefined,
  };

  if (self.bundleDiff) {
    try {
      validateBundleDiffConfig(self.bundleDiff, phaseId);
    } catch (err) {
      throw new PhaseLoadError(err.message, 'INVALID_BUNDLE_DIFF');
    }
  }

  if (!self.extends) return self;

  const parent = loadPhaseProfile(self.extends, { phasesDir, seen });
  return mergePhaseProfiles(parent, self);
}

function normalizeScopeRoot(root) {
  const p = normalizeRepoPath(root);
  return p.endsWith('/') ? p : `${p}/`;
}

function isScopeRootUnder(childRoot, parentRoot) {
  const c = normalizeScopeRoot(childRoot);
  const p = normalizeScopeRoot(parentRoot);
  return c === p || c.startsWith(p);
}

/**
 * Child allowedRoots must be a subset of parent roots (narrowing only).
 * Wider child roots → PhaseLoadError.
 */
function assertAllowedRootsNarrow(parentRoots, childRoots, phaseId) {
  if (!childRoots || childRoots.length === 0) return;
  // Missing field → no constraint. Empty array → reject every child root.
  if (parentRoots === undefined || parentRoots === null) return;
  for (const cr of childRoots) {
    if (!parentRoots.some(pr => isScopeRootUnder(cr, pr))) {
      throw new PhaseLoadError(
        `Phase "${phaseId}" enlarges allowedRoots with: ${normalizeScopeRoot(cr)}`,
        'SCOPE_ENLARGE'
      );
    }
  }
}

function mergeStringLists(parentList, childList) {
  const out = [];
  const seen = new Set();
  for (const item of [...(parentList || []), ...(childList || [])]) {
    const key = String(item);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(item);
  }
  return out;
}

function mergePhaseProfiles(parent, child) {
  const parentScope = parent.scope || {};
  const childScope = child.scope || {};
  const scope = { ...parentScope };

  if (childScope.allowedRoots) {
    assertAllowedRootsNarrow(parentScope.allowedRoots, childScope.allowedRoots, child.id);
    scope.allowedRoots = [...childScope.allowedRoots];
  }

  for (const key of ['deniedPaths', 'deniedPrefixes', 'guardFiles', 'guardPrefixes']) {
    if (childScope[key]) {
      scope[key] = mergeStringLists(parentScope[key], childScope[key]);
    }
  }

  for (const key of Object.keys(childScope)) {
    if (
      key === 'allowedRoots'
      || key === 'deniedPaths'
      || key === 'deniedPrefixes'
      || key === 'guardFiles'
      || key === 'guardPrefixes'
    ) {
      continue;
    }
    scope[key] = childScope[key];
  }

  const checkIds = new Set();
  const checks = [];
  for (const c of [...(parent.checks || []), ...(child.checks || [])]) {
    if (!c || !c.id || checkIds.has(c.id)) continue;
    checkIds.add(c.id);
    checks.push({ ...c });
  }
  let bundleDiff;
  try {
    bundleDiff = mergeBundleDiff(parent.bundleDiff, child.bundleDiff, child.id);
  } catch (err) {
    throw new PhaseLoadError(err.message, 'BUNDLE_DIFF_ENLARGE');
  }
  return {
    id: child.id,
    extends: child.extends,
    scope,
    checks,
    acceptance: child.acceptance || parent.acceptance || '',
    bundleDiff,
  };
}

function resolvePhaseScope(coreScope, phaseProfile) {
  return resolveScope(coreScope, phaseProfile.scope || {});
}

/** Serialize a resolved scope object into scope.json shape for --scope. */
function scopeToJsonDoc(scope) {
  const core = {
    allowedRoots: [...(scope.allowedRoots || [])],
    deniedPaths: [...(scope.deniedPaths || [])],
    deniedPrefixes: [...(scope.deniedPrefixes || [])],
    guardFiles: [...(scope.guardFiles || [])],
    guardPrefixes: [...(scope.guardPrefixes || [])],
  };
  if (scope.devHarnessPaths && scope.devHarnessPaths.size > 0) {
    core.devHarnessPaths = [...scope.devHarnessPaths];
  }
  return {
    version: scope.version || 1,
    core,
  };
}

function writeTempScopeFile(scope, tmpDir = os.tmpdir()) {
  const filePath = path.join(
    tmpDir,
    `ecc-verify-scope-${process.pid}-${Date.now()}.json`
  );
  fs.writeFileSync(filePath, `${JSON.stringify(scopeToJsonDoc(scope), null, 2)}\n`, 'utf8');
  return filePath;
}

function parseNodeMajor(version = process.version) {
  const m = String(version).match(/^v?(\d+)/);
  return m ? Number(m[1]) : NaN;
}

function parseEnginesNodeMin(enginesNode) {
  if (!enginesNode) return null;
  const m = String(enginesNode).match(/(\d+)/);
  return m ? Number(m[1]) : null;
}

/**
 * @param {object} opts
 * @param {string} [opts.repoRoot]
 * @param {string[]} [opts.modules]
 * @param {function} [opts.resolveModule] - (id, paths) => filename; injectable for tests
 * @param {string} [opts.nodeVersion]
 * @param {object} [opts.packageJson]
 */
function runPreflight(opts = {}) {
  const repoRoot = opts.repoRoot || REPO_ROOT;
  const modules = opts.modules || BUILD_RUNTIME_MODULES;
  const nodeVersion = opts.nodeVersion || process.version;
  const pkg = opts.packageJson || readJson(path.join(repoRoot, 'package.json'));
  const resolveModule = opts.resolveModule || ((id, paths) => require.resolve(id, { paths }));

  const minMajor = parseEnginesNodeMin(pkg.engines && pkg.engines.node);
  const major = parseNodeMajor(nodeVersion);
  const details = [];
  let ok = true;

  if (minMajor != null && !(major >= minMajor)) {
    ok = false;
    details.push(`node ${nodeVersion} < engines.node ${pkg.engines.node}`);
  } else {
    details.push(`node ${nodeVersion} (min ${pkg.engines && pkg.engines.node ? pkg.engines.node : 'none'})`);
  }

  const missing = [];
  for (const id of modules) {
    try {
      resolveModule(id, [repoRoot]);
      details.push(`module ${id}: ok`);
    } catch (err) {
      missing.push(id);
      ok = false;
      details.push(`module ${id}: MISSING`);
    }
  }

  const hint = missing.length
    ? 'npm ci --ignore-scripts, затем git checkout -- yarn.lock'
    : null;

  return {
    ok,
    details: details.join('; '),
    missing,
    hint,
    modules,
  };
}

function normalizeHooksCounts(hooks) {
  if (hooks == null) return { events: NaN, entries: NaN };
  if (typeof hooks === 'object') {
    return {
      events: Number(hooks.events),
      entries: Number(hooks.entries),
    };
  }
  // Legacy scalar: treat as events only; entries unknown → NaN forces mismatch.
  return { events: Number(hooks), entries: NaN };
}

function normalizeBundleCounts(counts) {
  if (!counts) return null;
  return {
    rules: Number(counts.rules),
    agents: Number(counts.agents),
    skills: Number(counts.skills),
    commands: typeof counts.commands === 'object' ? Number(counts.commands.total) : Number(counts.commands),
    hooks: normalizeHooksCounts(counts.hooks),
    scripts: Number(counts.scripts),
    files: Number(counts.files),
  };
}

/**
 * Compare build report counts to baseline.bundle.
 * hooks requires both events and entries to match.
 * @returns {{ ok: boolean, details: string, diffs: Array }}
 */
function compareBundleCounts(actualCounts, baselineBundle) {
  const actual = normalizeBundleCounts(actualCounts);
  const expected = normalizeBundleCounts(baselineBundle);
  const scalarKeys = ['rules', 'agents', 'skills', 'commands', 'scripts', 'files'];
  const diffs = [];
  for (const key of scalarKeys) {
    if (actual[key] !== expected[key]) {
      diffs.push({ key, from: expected[key], to: actual[key] });
    }
  }
  if (
    actual.hooks.events !== expected.hooks.events
    || actual.hooks.entries !== expected.hooks.entries
  ) {
    diffs.push({
      key: 'hooks',
      from: `${expected.hooks.events}/${expected.hooks.entries}`,
      to: `${actual.hooks.events}/${actual.hooks.entries}`,
    });
  }
  const detailsParts = [
    ...scalarKeys.map(k => `${k}=${actual[k]}`),
    `hooks=${actual.hooks.events}/${actual.hooks.entries}`,
  ];
  if (diffs.length === 0) {
    return { ok: true, details: detailsParts.join(' '), diffs };
  }
  const msg = diffs.map(d => `${d.key}: ${d.from} → ${d.to}`).join('; ');
  return {
    ok: false,
    details: `count mismatch (update verify-baseline.json with the build): ${msg}`,
    diffs,
  };
}

function asFiniteNumber(value) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null;
  return value;
}

/**
 * Compare harness audit JSON report to baseline expectations.
 * Score and max must be finite and exactly equal to baseline.
 * Repo: failed id set must equal knownFailures exactly.
 * Consumer (no knownFailures): exactly baseline score/max (0/39).
 * @returns {{ ok: boolean, details: string, notes: string[] }}
 */
function compareAudit(report, expectation, label = 'repo') {
  const notes = [];
  const score = asFiniteNumber(report && report.overall_score);
  const max = asFiniteNumber(report && report.max_score);
  const expectedScore = asFiniteNumber(expectation && expectation.score);
  const expectedMax = asFiniteNumber(expectation && expectation.max);

  if (score == null || max == null) {
    return {
      ok: false,
      details: `${label} missing finite overall_score/max_score`,
      notes,
    };
  }
  if (expectedScore == null || expectedMax == null) {
    return {
      ok: false,
      details: `${label} baseline score/max not finite`,
      notes,
    };
  }

  const trackKnown = Object.prototype.hasOwnProperty.call(expectation, 'knownFailures');
  if (trackKnown) {
    const failedIds = (report.checks || []).filter(c => !c.pass).map(c => c.id).sort();
    const known = (expectation.knownFailures || [])
      .map(k => (typeof k === 'string' ? k : k.id))
      .sort();
    const knownSet = new Set(known);
    const failedSet = new Set(failedIds);
    const newFailures = failedIds.filter(id => !knownSet.has(id));
    const goneKnown = known.filter(id => !failedSet.has(id));

    if (goneKnown.length > 0) {
      return {
        ok: false,
        details: `${label} ${score}/${max}; обнови verify-baseline.json: known failure gone: ${goneKnown.join(', ')}`,
        notes,
      };
    }
    if (newFailures.length > 0) {
      return {
        ok: false,
        details: `${label} ${score}/${max}; new failures: ${newFailures.join(', ')}`,
        notes,
      };
    }
    if (failedIds.length !== known.length) {
      return {
        ok: false,
        details: `${label} ${score}/${max}; failed set ≠ knownFailures`,
        notes,
      };
    }
  }

  if (score !== expectedScore || max !== expectedMax) {
    return {
      ok: false,
      details: `${label} ${score}/${max} ≠ baseline ${expectedScore}/${expectedMax}`,
      notes,
    };
  }

  const knownIds = trackKnown
    ? (expectation.knownFailures || []).map(k => (typeof k === 'string' ? k : k.id))
    : [];
  const knownPart = trackKnown && knownIds.length ? `; known: ${knownIds.join(', ')}` : '';
  return {
    ok: true,
    details: `${label} ${score}/${max}${knownPart}`,
    notes,
  };
}

function parseValidateOutput(stdout, stderr) {
  const text = `${stdout || ''}\n${stderr || ''}`;
  const warnLines = text.split(/\r?\n/).filter(l => /^\s*WARN:/.test(l));
  const failLines = text.split(/\r?\n/).filter(l => /^\s*FAIL:/.test(l));
  const okMatch = text.match(/validate OK \((\d+) warning\(s\)\)/);
  const failMatch = text.match(/validate FAILED: (\d+) failure\(s\), (\d+) warning\(s\)/);
  const parsed = Boolean(okMatch || failMatch);
  let warnings = 0;
  let failures = 0;
  if (okMatch) {
    warnings = Number(okMatch[1]);
    failures = 0;
  } else if (failMatch) {
    failures = Number(failMatch[1]);
    warnings = Number(failMatch[2]);
  }
  return { warnings, failures, warnLines, failLines, parsed };
}

/**
 * Parse one file section for === / Results: / Passed: summary lines.
 * Takes max(failed) across all summary lines (any failed>0 → that file fails).
 * PASS:/FAIL: lines without a real summary → { noSummary: true } (not success).
 */
function parseFileTestSummary(sectionText) {
  const lines = String(sectionText || '').split(/\r?\n/);
  const summaries = [];
  for (const raw of lines) {
    const line = raw.trim();
    let m = line.match(/^===\s*(\d+)\s+passed,\s*(\d+)\s+failed\s*===$/i);
    if (m) {
      summaries.push({ passed: Number(m[1]), failed: Number(m[2]), source: '===' });
      continue;
    }
    m = line.match(/^Results:\s*(\d+)\s+passed,\s*(\d+)\s+failed\.?$/i);
    if (m) {
      summaries.push({ passed: Number(m[1]), failed: Number(m[2]), source: 'Results' });
      continue;
    }
    m = line.match(/^Passed:\s*(\d+),\s*Failed:\s*(\d+)\.?$/);
    if (m) {
      summaries.push({ passed: Number(m[1]), failed: Number(m[2]), source: 'Passed' });
    }
  }
  if (summaries.length > 0) {
    const failed = Math.max(...summaries.map(s => s.failed));
    const worst = summaries.filter(s => s.failed === failed);
    const chosen = worst[worst.length - 1];
    return {
      passed: chosen.passed,
      failed,
      source: chosen.source,
      summaries,
    };
  }
  const passLines = lines.filter(l => /^\s*PASS:/.test(l)).length;
  const failLines = lines.filter(l => /^\s*FAIL:/.test(l)).length;
  if (passLines + failLines > 0) {
    return {
      passed: 0,
      failed: 0,
      source: 'lines',
      noSummary: true,
      passLines,
      failLines,
    };
  }
  return null;
}

/**
 * Sum per-file totals from run-all output. Zeros without parsed summaries are not success.
 */
function parseTestRunnerOutput(stdout, stderr) {
  const text = `${stdout || ''}\n${stderr || ''}`;
  const complete = text.match(/ECC_TEST_COMPLETE\s+(\{[\s\S]*?\})(?=\s*$|\s*\n)/m);
  let filesPassed = null;
  let filesFailed = null;
  let plannedFiles = null;
  if (complete) {
    try {
      const doc = JSON.parse(complete[1]);
      filesPassed = doc.counts && doc.counts.passed;
      filesFailed = doc.counts && doc.counts.failed;
      plannedFiles = doc.counts && doc.counts.planned;
    } catch (_) {
      /* fall through */
    }
  }
  const plan = text.match(/ECC_TEST_PLAN\s+(\{[\s\S]*?\})(?=\s*$|\s*\n)/m);
  if (plannedFiles == null && plan) {
    try {
      plannedFiles = JSON.parse(plan[1]).files.length;
    } catch (_) {
      plannedFiles = null;
    }
  }

  const runRe = /━━━ Running ([^\n━]+?) ━━━/g;
  const runs = [...text.matchAll(runRe)];
  const fileResults = [];
  let failLineCount = 0;

  if (runs.length > 0) {
    for (let i = 0; i < runs.length; i += 1) {
      const start = runs[i].index + runs[i][0].length;
      const end = i + 1 < runs.length ? runs[i + 1].index : text.length;
      let chunk = text.slice(start, end);
      const finalIdx = chunk.indexOf('Final Results');
      if (finalIdx >= 0) chunk = chunk.slice(0, finalIdx);
      failLineCount += chunk.split(/\r?\n/).filter(l => /^\s*FAIL:/.test(l)).length;
      const summary = parseFileTestSummary(chunk);
      fileResults.push({
        file: runs[i][1].trim(),
        summary,
      });
    }
  }

  const withSummary = fileResults.filter(f => f.summary && !f.summary.noSummary);
  const missingSummary = fileResults.filter(f => f.summary && f.summary.noSummary);
  let passed = 0;
  let failed = 0;
  for (const f of withSummary) {
    passed += f.summary.passed;
    failed += f.summary.failed;
  }

  const executedFiles = runs.length > 0
    ? runs.length
    : (plannedFiles != null ? plannedFiles : null);

  return {
    passed,
    failed,
    files: plannedFiles != null
      ? plannedFiles
      : (filesPassed != null && filesFailed != null ? filesPassed + filesFailed : executedFiles),
    filesPassed,
    filesFailed,
    executedFiles,
    filesWithSummary: withSummary.length,
    missingSummaryCount: missingSummary.length,
    failLineCount,
    fileResults,
    parsed: withSummary.length > 0 && missingSummary.length === 0,
  };
}

/**
 * Decide tests step ok/FAIL. Unparsed or suspicious zeros never succeed.
 * @param {object} parsed
 * @param {number} processStatus
 * @param {{ expectedDiskFiles?: number }} [opts]
 */
function evaluateTestResults(parsed, processStatus, opts = {}) {
  const reasons = [];
  if (!parsed || !parsed.parsed || parsed.filesWithSummary === 0) {
    reasons.push('unparsed');
  }
  if (parsed && parsed.missingSummaryCount > 0) {
    reasons.push('нет итога');
  }
  if (parsed && parsed.failed > 0) {
    reasons.push(`failed ${parsed.failed}`);
  }
  if (parsed && parsed.failLineCount > 0) {
    reasons.push(`FAIL: lines ${parsed.failLineCount}`);
  }
  if (
    parsed
    && parsed.executedFiles != null
    && parsed.filesWithSummary < parsed.executedFiles
  ) {
    reasons.push(`summaries ${parsed.filesWithSummary} < files ${parsed.executedFiles}`);
  }
  if (parsed && parsed.passed === 0) {
    reasons.push('passed = 0');
  }
  if (parsed && Array.isArray(parsed.fileResults)) {
    for (const f of parsed.fileResults) {
      if (
        f.summary
        && !f.summary.noSummary
        && f.summary.passed === 0
        && f.summary.failed === 0
      ) {
        reasons.push(`empty 0/0: ${f.file}`);
        break;
      }
    }
  }
  if (
    opts.expectedDiskFiles != null
    && parsed
    && parsed.executedFiles != null
    && parsed.executedFiles !== opts.expectedDiskFiles
  ) {
    reasons.push(
      `executed ${parsed.executedFiles} ≠ disk ${opts.expectedDiskFiles}`
    );
  }
  if (processStatus !== 0) {
    reasons.push(`exit ${processStatus}`);
  }
  const ok = reasons.length === 0;
  const details = ok
    ? `exit ${processStatus}; files ${parsed.files}; passed ${parsed.passed}; failed ${parsed.failed}`
    : `exit ${processStatus}; files ${parsed && parsed.files != null ? parsed.files : '?'}; passed ${parsed ? parsed.passed : 0}; failed ${parsed ? parsed.failed : 0}; ${reasons.join('; ')}`;
  return { ok, reasons, details };
}

/** Count regular cursor-plugin `.test.js` files on disk (recursive). */
function countCursorPluginTestFiles(repoRoot = REPO_ROOT) {
  return listCursorPluginTestFiles(repoRoot).length;
}

/**
 * Build a child process env: strip ECC_TEST_* and AUDIT_ROOT, then apply overrides.
 */
function childEnv(overrides = {}, baseEnv = process.env) {
  const env = { ...baseEnv };
  for (const key of Object.keys(env)) {
    if (key.startsWith('ECC_TEST_') || key === 'AUDIT_ROOT') {
      delete env[key];
    }
  }
  for (const [key, value] of Object.entries(overrides || {})) {
    if (value === undefined || value === null) delete env[key];
    else env[key] = String(value);
  }
  return env;
}

/**
 * report.json must be newer than the pre-spawn mtime (or created during the step).
 */
function assertFreshReport(reportPath, mtimeBefore, stepStartedAt) {
  if (!fs.existsSync(reportPath)) {
    return { ok: false, details: 'missing report.json' };
  }
  const mtimeAfter = fs.statSync(reportPath).mtimeMs;
  if (mtimeBefore != null) {
    if (!(mtimeAfter > mtimeBefore)) {
      return { ok: false, details: 'stale report', mtimeAfter };
    }
  } else if (!(mtimeAfter >= stepStartedAt - 1000)) {
    return { ok: false, details: 'stale report', mtimeAfter };
  }
  return { ok: true, mtimeAfter };
}

function parseBuildStdout(stdout) {
  const text = stdout || '';
  const warningsMatch = text.match(/warnings:\s*(\d+)/);
  return {
    warnings: warningsMatch ? Number(warningsMatch[1]) : null,
  };
}

/** Uncaught build crash (ENOTEMPTY / Node stack), not a normal warning failure. */
function buildOutputLooksLikeCrash(text) {
  const raw = String(text || '');
  if (/ENOTEMPTY|EBUSY/.test(raw)) return true;
  return /(^|\n)[ \t]+at\s+\S/.test(raw);
}

function spawnNode(scriptRelOrAbs, scriptArgs, options = {}) {
  const cwd = options.cwd || REPO_ROOT;
  const envBuilder = options.childEnv || childEnv;
  const env = envBuilder(options.env || {}, options.baseEnv || process.env);
  const scriptPath = path.isAbsolute(scriptRelOrAbs)
    ? scriptRelOrAbs
    : path.join(cwd, scriptRelOrAbs);
  const result = spawnSync(process.execPath, [scriptPath, ...(scriptArgs || [])], {
    cwd,
    encoding: 'utf8',
    env,
    maxBuffer: options.maxBuffer || 20 * 1024 * 1024,
  });
  return {
    status: result.status == null ? 1 : result.status,
    stdout: result.stdout || '',
    stderr: result.stderr || '',
    error: result.error || null,
    signal: result.signal || null,
  };
}

function walkFiles(dir, acc = []) {
  if (!fs.existsSync(dir)) return acc;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walkFiles(full, acc);
    else if (entry.isFile()) acc.push(full);
  }
  return acc;
}

function collectBundleJsFiles(bundleRoot = BUNDLE_ROOT) {
  return walkFiles(bundleRoot).filter(f => /\.(js|mjs|cjs)$/.test(f)).sort();
}

function isFiveTreeJsPath(relPath) {
  const p = relPath == null ? '' : String(relPath);
  if (!p) return false;
  if (!/\.(js|mjs|cjs)$/.test(p)) return false;
  return FIVE_TREES.some(root => p === root.slice(0, -1) || p.startsWith(root));
}

const WIN_RESERVED_BASENAMES = new Set([
  'CON', 'PRN', 'AUX', 'NUL',
  'COM1', 'COM2', 'COM3', 'COM4', 'COM5', 'COM6', 'COM7', 'COM8', 'COM9',
  'LPT1', 'LPT2', 'LPT3', 'LPT4', 'LPT5', 'LPT6', 'LPT7', 'LPT8', 'LPT9',
]);

/**
 * Safe temp basename for node --check: keep .js/.mjs/.cjs, strip Windows-illegal
 * characters, trailing dots/spaces, and reserved device names.
 */
function sanitizeSyntaxTempBaseName(sourceRelPath = '') {
  const raw = path.basename(String(sourceRelPath || ''));
  const extMatch = raw.match(/(\.(?:mjs|cjs|js))$/i);
  const ext = extMatch ? extMatch[1].toLowerCase() : '.js';
  let stem = extMatch ? raw.slice(0, -extMatch[1].length) : raw;
  stem = stem
    .replace(/[<>:"|?*\\/]/g, '_')
    .replace(/[\u0000-\u001f\u007f]/g, '_');
  stem = stem.replace(/[.\s]+$/g, '');
  if (!stem) stem = 'blob';
  if (WIN_RESERVED_BASENAMES.has(stem.toUpperCase())) stem = `_${stem}`;
  return `${stem}${ext}`;
}

function listDiffJsPaths(gitArgs, repoRoot) {
  const result = runGit(gitArgs, repoRoot);
  if (result.status !== 0) {
    const err = (result.stderr || result.stdout || '').trim() || `exit ${result.status}`;
    const error = new Error(`git ${gitArgs.join(' ')} failed: ${err}`);
    error.gitStatus = result.status;
    error.gitStderr = err;
    throw error;
  }
  const names = [];
  for (const raw of splitNul(result.stdout)) {
    const p = normalizeGitPath(raw, repoRoot);
    if (isFiveTreeJsPath(p)) names.push(p);
  }
  return names;
}

/**
 * Collect changed JS paths that still exist on disk (worktree view).
 * Prefer runChangedJsSyntaxChecks for syntax-check — it also validates HEAD/index blobs.
 * Throws when a listing git command fails (empty stdout must not mean "no changes").
 */
function collectChangedJsFiles(base, repoRoot = REPO_ROOT) {
  const range = `${base}...HEAD`;
  // --diff-filter=d excludes deletions; -z keeps raw path bytes.
  const committed = listDiffJsPaths(['diff', '--name-only', '-z', '--diff-filter=d', range], repoRoot);
  const unstaged = listDiffJsPaths(['diff', '--name-only', '-z', '--diff-filter=d', 'HEAD'], repoRoot);
  const staged = listDiffJsPaths(['diff', '--name-only', '-z', '--diff-filter=d', '--cached'], repoRoot);
  const untracked = listDiffJsPaths(['ls-files', '-z', '--others', '--exclude-standard'], repoRoot);
  const names = new Set([...committed, ...unstaged, ...staged, ...untracked]);
  return [...names]
    .sort()
    .map(rel => path.join(repoRoot, rel))
    .filter(abs => fs.existsSync(abs));
}

/**
 * Materialize a git blob into a temp dir, preserving a sanitized basename/ext
 * so `node --check` applies the correct .js / .mjs / .cjs parsing mode.
 * `temps` receives the temp directory immediately after mkdtemp (cleaned in finally).
 * Write / show failures return { ok:false } — they do not throw.
 */
function writeGitBlobTemp(repoRoot, showSpec, temps, sourceRelPath = '', deps = {}) {
  const writeFileSync = deps.writeFileSync || fs.writeFileSync.bind(fs);
  const mkdtempSync = deps.mkdtempSync || fs.mkdtempSync.bind(fs);
  const result = runGit(['show', showSpec], repoRoot);
  if (result.status !== 0) {
    return {
      ok: false,
      missing: true,
      stderr: (result.stderr || result.stdout || '').trim(),
      tempPath: null,
    };
  }
  const safeBase = sanitizeSyntaxTempBaseName(sourceRelPath);
  let tempDir;
  try {
    tempDir = mkdtempSync(path.join(os.tmpdir(), 'ecc-syntax-'));
  } catch (err) {
    return {
      ok: false,
      missing: false,
      stderr: (err && err.message) ? err.message : String(err),
      tempPath: null,
    };
  }
  temps.push(tempDir);
  const tempPath = path.join(tempDir, safeBase);
  try {
    writeFileSync(tempPath, result.stdout, 'utf8');
  } catch (err) {
    return {
      ok: false,
      missing: false,
      stderr: (err && err.message) ? err.message : String(err),
      tempPath: null,
    };
  }
  return { ok: true, missing: false, stderr: '', tempPath };
}

function nodeCheckFile(filePath, cwd = REPO_ROOT) {
  return spawnSync(process.execPath, ['--check', filePath], {
    encoding: 'utf8',
    cwd,
  });
}

/**
 * Syntax-check changed JS across HEAD blob, index blob, and worktree file.
 * Deletions (--diff-filter=d) are skipped. Any failing version → FAIL.
 * Listing git failures (bad --base, etc.) → FAIL with stderr (not "0 files").
 */
function runChangedJsSyntaxChecks(base, repoRoot = REPO_ROOT, deps = {}) {
  const range = `${base}...HEAD`;
  let committed;
  let staged;
  let unstaged;
  let untracked;
  try {
    committed = listDiffJsPaths(['diff', '--name-only', '-z', '--diff-filter=d', range], repoRoot);
    staged = listDiffJsPaths(['diff', '--name-only', '-z', '--diff-filter=d', '--cached'], repoRoot);
    unstaged = listDiffJsPaths(['diff', '--name-only', '-z', '--diff-filter=d', 'HEAD'], repoRoot);
    untracked = listDiffJsPaths(['ls-files', '-z', '--others', '--exclude-standard'], repoRoot);
  } catch (err) {
    const message = (err && err.message) ? err.message : String(err);
    return {
      ok: false,
      checked: 0,
      failures: [{ file: '(git)', version: 'list', stderr: message }],
      details: message,
    };
  }
  const worktree = [...new Set([...unstaged, ...untracked])];

  const failures = [];
  let checked = 0;
  const temps = [];

  const checkTemp = (relPath, version, showSpec) => {
    const blob = writeGitBlobTemp(repoRoot, showSpec, temps, relPath, deps);
    if (!blob.ok || blob.missing || !blob.tempPath) {
      failures.push({
        file: relPath,
        version,
        stderr: blob.stderr || `missing ${version} blob`,
      });
      checked += 1;
      return;
    }
    checked += 1;
    const result = nodeCheckFile(blob.tempPath, repoRoot);
    if (result.status !== 0) {
      failures.push({
        file: relPath,
        version,
        stderr: (result.stderr || result.stdout || '').trim(),
      });
    }
  };

  try {
    for (const relPath of committed) {
      checkTemp(relPath, 'HEAD', `HEAD:${relPath}`);
    }
    for (const relPath of staged) {
      checkTemp(relPath, 'index', `:${relPath}`);
    }
    for (const relPath of worktree) {
      const abs = path.join(repoRoot, relPath);
      if (!fs.existsSync(abs)) continue;
      checked += 1;
      const result = nodeCheckFile(abs, repoRoot);
      if (result.status !== 0) {
        failures.push({
          file: relPath,
          version: 'worktree',
          stderr: (result.stderr || result.stdout || '').trim(),
        });
      }
    }
  } finally {
    for (const tempPath of temps) {
      try {
        fs.rmSync(tempPath, { recursive: true, force: true });
      } catch (_err) {
        // best-effort cleanup
      }
    }
  }

  const failureLabels = failures.map(f => `${f.version}:${f.file}`);
  const firstErr = failures.length > 0 ? String(failures[0].stderr || '').trim() : '';
  return {
    ok: failures.length === 0,
    checked,
    failures,
    details: failures.length === 0
      ? `checked ${checked} file(s)`
      : `syntax errors in ${failures.length}/${checked}${failureLabels.length ? ` (${failureLabels.join(', ')})` : ''}${firstErr ? `: ${firstErr}` : ''}`,
  };
}

function runSyntaxChecks(files) {
  const failures = [];
  for (const file of files) {
    const result = nodeCheckFile(file, REPO_ROOT);
    if (result.status !== 0) {
      failures.push({
        file,
        version: 'worktree',
        stderr: (result.stderr || result.stdout || '').trim(),
      });
    }
  }
  return {
    ok: failures.length === 0,
    checked: files.length,
    failures,
    details: failures.length === 0
      ? `checked ${files.length} file(s)`
      : `syntax errors in ${failures.length}/${files.length}`,
  };
}

function mergeSyntaxResults(...results) {
  const failures = [];
  let checked = 0;
  for (const r of results) {
    if (!r) continue;
    checked += Number(r.checked) || 0;
    for (const f of r.failures || []) failures.push(f);
  }
  const failureLabels = failures.map(f => `${f.version || 'worktree'}:${f.file}`);
  const firstErr = failures.length > 0 ? String(failures[0].stderr || '').trim() : '';
  // Prefer an explicit listing/git failure detail over a generic "0 files" merge.
  const listFail = results.find(r => r && r.ok === false && /git .+ failed/i.test(String(r.details || '')));
  return {
    ok: failures.length === 0,
    checked,
    failures,
    details: listFail
      ? listFail.details
      : failures.length === 0
        ? `checked ${checked} file(s)`
        : `syntax errors in ${failures.length}/${checked}${failureLabels.length ? ` (${failureLabels.join(', ')})` : ''}${firstErr ? `: ${firstErr}` : ''}`,
  };
}

function collectDirtyPaths(repoRoot = REPO_ROOT) {
  const result = runGit(['status', '--porcelain', '-z', '-uall'], repoRoot);
  if (result.status !== 0) {
    throw new Error(`git status failed: ${(result.stderr || result.stdout || '').trim()}`);
  }
  const dirty = [];
  for (const rel of parsePorcelainZ(result.stdout, repoRoot)) {
    if (!rel) continue;
    if (rel === 'build' || rel.startsWith('build/')) continue;
    dirty.push(rel);
  }
  return dirty;
}

function formatDurationMs(ms) {
  if (ms == null) return '-';
  if (ms < 1000) return `${Math.round(ms)}ms`;
  return `${(ms / 1000).toFixed(1)}s`;
}

function formatSummaryBlock(steps, overall) {
  const lines = [];
  lines.push('## SUMMARY');
  lines.push('| step | status | details | time |');
  lines.push('|---|---|---|---|');
  for (const step of steps) {
    const details = String(step.details || '').replace(/\|/g, '\\|').replace(/\r?\n/g, ' ');
    lines.push(`| ${step.id} | ${step.status} | ${details} | ${formatDurationMs(step.ms)} |`);
  }
  if (overall.ok) {
    lines.push(`VERIFY: PASS`);
  } else {
    lines.push(`VERIFY: FAIL (${overall.failCount})`);
  }
  lines.push(`total: ${formatDurationMs(overall.totalMs)}`);
  return lines.join('\n');
}

function loadPhaseCheckModule(checkId, checksDir = PHASE_CHECKS_DIR) {
  const filePath = path.join(checksDir, `${checkId}.js`);
  if (!fs.existsSync(filePath)) {
    throw new Error(`phase check module missing: ${filePath}`);
  }
  // Fresh load for tests that swap files.
  delete require.cache[require.resolve(filePath)];
  return require(filePath);
}

function createStepResult(id, status, details, ms, extra = {}) {
  return { id, status, details, ms, ...extra };
}

/**
 * Merge per-phase GUARD FILES CHANGED blocks under one header.
 * Guard-file lines keep first-seen order; identical lines are dropped.
 */
function mergeGuardFilesChanged(existing, chunk) {
  const lines = [];
  const seen = new Set();
  const take = (text) => {
    if (!text) return;
    for (const raw of String(text).split(/\r?\n/)) {
      const line = raw.replace(/\s+$/, '');
      if (!line || line === 'GUARD FILES CHANGED:') continue;
      if (seen.has(line)) continue;
      seen.add(line);
      lines.push(line);
    }
  };
  take(existing);
  take(chunk);
  if (lines.length === 0) return '';
  return `GUARD FILES CHANGED:\n${lines.join('\n')}`;
}

/**
 * Orchestrate all verify steps. Returns a result object (does not process.exit).
 */
function runVerify(options = {}) {
  const started = Date.now();
  const args = options.args || {};
  const repoRoot = options.repoRoot || REPO_ROOT;
  const skipSet = new Set(args.skip || []);
  const steps = [];
  let guardFilesChanged = '';
  let phaseProfile = null;
  let exitCode = 0;
  let buildStepOk = false;
  let buildStepSkipped = false;
  let headBundleSnapshotRoot = null;
  let headSnapshotError = null;
  let releaseHeadBundleSnapshot = null;

  const mark = (result) => {
    steps.push(result);
    if (result.status === 'FAIL') exitCode = 1;
    if (result.status === 'SKIPPED' && result.countsAsFail !== false) exitCode = 1;
    return result;
  };

  const maybeSkip = (id, baseId) => {
    if (!skipMatches(skipSet, id, baseId)) return null;
    return mark(createStepResult(id, 'SKIPPED', 'via --skip', 0, { countsAsFail: true }));
  };

  // Phase load (before steps; unknown / bad JSON → exit 2)
  let phaseId;
  let phaseIds = [];
  let phaseProfiles = [];
  let narrowedScope = null;
  let narrowedScopes = [];
  let multiPhase = false;
  try {
    if (typeof args.phases === 'string') {
      phaseIds = parsePhasesList(args.phases);
    } else if (Array.isArray(args.phases) && args.phases.length > 0) {
      phaseIds = parsePhasesList(args.phases.join(','));
    } else {
      phaseId = args.phase || readCurrentPhaseId(options.currentPhasePath || CURRENT_PHASE_PATH);
      phaseIds = [phaseId];
    }
    const phasesDir = options.phasesDir || PHASES_DIR;
    phaseProfiles = phaseIds.map(id => loadPhaseProfile(id, { phasesDir }));
    phaseId = phaseIds[0];
    phaseProfile = phaseProfiles[0];
    multiPhase = phaseIds.length > 1;
    const coreScope = loadScope(options.scopePath);
    narrowedScopes = phaseProfiles.map(profile => resolvePhaseScope(coreScope, profile));
    narrowedScope = narrowedScopes[0];
  } catch (err) {
    // Any phase/scope load failure → exit 2 with SUMMARY (incl. ENOENT, applyScopeNarrowing).
    const message = err && err.message ? err.message : String(err);
    return {
      ok: false,
      exitCode: 2,
      steps,
      summary: `## SUMMARY\nVERIFY: FAIL (phase)\n${message}`,
      phaseId: phaseIds.length > 0
        ? phaseIds[0]
        : (args.phase || (Array.isArray(args.phases) && args.phases[0]) || null),
      phases: phaseIds.length > 0
        ? [...phaseIds]
        : (Array.isArray(args.phases) ? [...args.phases] : (args.phase ? [args.phase] : [])),
      error: message,
      guardFilesChanged: '',
      totalMs: Date.now() - started,
    };
  }

  const baseline = options.baseline || loadBaseline(options.baselinePath || BASELINE_PATH);
  const base = args.base || options.base || resolveDefaultBase(repoRoot);

  try {
    (options.pruneOrphanBundleTempDirs || pruneOrphanBundleTempDirs)({ repoRoot });
  } catch (_) {
    /* orphan cleanup is best-effort */
  }

  try {
  // a) preflight
  {
    const skipped = maybeSkip('preflight');
    if (!skipped) {
      const t0 = Date.now();
      const pre = (options.runPreflight || runPreflight)({
        repoRoot,
        modules: options.buildModules || BUILD_RUNTIME_MODULES,
        resolveModule: options.resolveModule,
        packageJson: options.packageJson,
        nodeVersion: options.nodeVersion,
      });
      const details = pre.ok
        ? pre.details
        : `${pre.details}${pre.hint ? `; hint: ${pre.hint}` : ''}`;
      mark(createStepResult('preflight', pre.ok ? 'ok' : 'FAIL', details, Date.now() - t0, {
        hint: pre.hint,
      }));
      if (!pre.ok && options.shortCircuitPreflight !== false) {
        // Continue other steps only if caller wants; default: still run remaining
        // except we keep going for full report unless earlyExit set.
      }
    }
  }

  // b) scope-guard (with phase-narrowed scope; once per requested phase)
  const scopeGuardRuns = multiPhase
    ? phaseProfiles.map((profile, idx) => ({
      profile,
      scope: narrowedScopes[idx],
      stepId: phaseStepId('scope-guard', profile.id, true),
    }))
    : [{ profile: phaseProfile, scope: narrowedScope, stepId: 'scope-guard' }];
  for (const run of scopeGuardRuns) {
    const skipped = maybeSkip(run.stepId, 'scope-guard');
    if (!skipped) {
      const t0 = Date.now();
      let tmpScopePath = null;
      try {
        const scopeArgs = ['--base', base];
        if (run.scope) {
          tmpScopePath = (options.writeTempScopeFile || writeTempScopeFile)(
            run.scope,
            options.tmpDir
          );
          scopeArgs.push('--scope', tmpScopePath);
        }
        const result = (options.spawnNode || spawnNode)(
          path.join('scripts', 'cursor-plugin', 'scope-guard.js'),
          scopeArgs,
          { cwd: repoRoot }
        );
        const out = `${result.stdout}\n${result.stderr}`;
        const guardMatch = out.match(/GUARD FILES CHANGED:\n([\s\S]*?)(?:\n\n|\nsummary:)/);
        let guardChunk = '';
        if (guardMatch) {
          guardChunk = `GUARD FILES CHANGED:\n${guardMatch[1].trimEnd()}`;
        } else if (/GUARD FILES CHANGED:/.test(out)) {
          guardChunk = out.split('GUARD FILES CHANGED:')[1].split(/\nsummary:/)[0]
            .split(/\n\n/)[0]
            .replace(/^\n/, 'GUARD FILES CHANGED:\n')
            .trimEnd();
          if (!guardChunk.startsWith('GUARD')) {
            guardChunk = `GUARD FILES CHANGED:${guardChunk}`;
          }
        }
        if (guardChunk) {
          guardFilesChanged = mergeGuardFilesChanged(guardFilesChanged, guardChunk);
        }
        const summaryLine = (out.match(/summary:.*$/m) || [''])[0];
        const ok = result.status === 0;
        mark(createStepResult(
          run.stepId,
          ok ? 'ok' : 'FAIL',
          summaryLine || `exit ${result.status}`,
          Date.now() - t0,
          { stdout: result.stdout, stderr: result.stderr }
        ));
      } finally {
        if (tmpScopePath) {
          try { fs.unlinkSync(tmpScopePath); } catch (_) { /* ignore */ }
        }
      }
    }
  }

  // c) build
  let buildCounts = null;
  let buildWarnings = null;
  {
    const skipped = maybeSkip('build');
    if (skipped) {
      buildStepSkipped = true;
    }
    if (!skipped) {
      const t0 = Date.now();
      const reportPath = options.reportJsonPath || REPORT_JSON_PATH;
      let mtimeBefore = null;
      if (fs.existsSync(reportPath)) {
        mtimeBefore = fs.statSync(reportPath).mtimeMs;
      }
      let result = null;
      let thrown = null;
      try {
        result = (options.spawnNode || spawnNode)(
          path.join('scripts', 'cursor-plugin', 'build.js'),
          [],
          { cwd: repoRoot }
        );
      } catch (err) {
        thrown = err;
      }
      const crashText = thrown
        ? ''
        : `${(result && result.stderr) || ''}\n${(result && result.stdout) || ''}`;
      const crashed = thrown != null || result == null || (
        result.status !== 0 && buildOutputLooksLikeCrash(crashText)
      );
      if (crashed) {
        mark(createStepResult(
          'build',
          'FAIL',
          formatBuildFailure(thrown || crashText || 'build failed'),
          Date.now() - t0
        ));
        buildStepOk = false;
      } else {
        const parsed = parseBuildStdout(result.stdout);
        buildWarnings = parsed.warnings;
        const freshness = (options.assertFreshReport || assertFreshReport)(
          reportPath,
          mtimeBefore,
          t0
        );
        if (freshness.ok) {
          try {
            const report = readJson(reportPath);
            buildCounts = report.counts;
            if (Array.isArray(report.warnings)) buildWarnings = report.warnings.length;
          } catch (_) {
            /* ignore parse — missing counts handled below */
          }
        }
        const countCmp = buildCounts
          ? compareBundleCounts(buildCounts, baseline.bundle)
          : { ok: false, details: freshness.ok ? 'missing report.json counts' : freshness.details };
        const warnOk = buildWarnings === 0;
        const ok = result.status === 0 && warnOk && freshness.ok && countCmp.ok;
        buildStepOk = ok;
        const parts = [
          `exit ${result.status}`,
          `warnings ${buildWarnings == null ? '?' : buildWarnings}`,
          countCmp.details,
        ];
        mark(createStepResult('build', ok ? 'ok' : 'FAIL', parts.join('; '), Date.now() - t0));
        if (ok && buildCounts && buildCounts.files != null) {
          const liveBundle = options.bundleRoot
            || path.join(repoRoot, BUNDLE_DIFF_DEFAULT_REL);
          const snapFn = options.snapshotHeadBundle || snapshotHeadBundle;
          const snap = snapFn(liveBundle, {
            ...(options.headSnapshotOptions || {}),
            expectedFileCount: buildCounts.files,
          });
          if (snap.ok) {
            headBundleSnapshotRoot = snap.bundleRoot;
            releaseHeadBundleSnapshot = snap.cleanup;
          } else {
            headSnapshotError = snap.details;
          }
        }
      }
    }
  }

  // c2) bundle-diff — after build (compute once; evaluate each phase policy)
  {
    const bundleStepIds = multiPhase
      ? phaseProfiles.map(p => phaseStepId('bundle-diff', p.id, true))
      : ['bundle-diff'];
    const anyBundleWanted = bundleStepIds.some(id => !skipMatches(skipSet, id, 'bundle-diff'));
    if (!anyBundleWanted) {
      for (const id of bundleStepIds) maybeSkip(id, 'bundle-diff');
    } else if (buildStepSkipped) {
      for (let i = 0; i < bundleStepIds.length; i += 1) {
        const id = bundleStepIds[i];
        const skipped = maybeSkip(id, 'bundle-diff');
        if (!skipped) {
          mark(createStepResult(
            id,
            'SKIPPED',
            'build skipped',
            0,
            { countsAsFail: false }
          ));
        }
      }
    } else {
      const t0 = Date.now();
      const buildStep = steps.find(s => s.id === 'build');
      const buildOk = buildStep
        ? buildStep.status === 'ok'
        : buildStepOk;
      const bundleDiffRunner = options.runBundleDiffStep || runBundleDiffStep;
      const sharedCtx = {
        base,
        repoRoot,
        buildOk,
        headSnapshotError: options.headSnapshotError != null
          ? options.headSnapshotError
          : headSnapshotError,
        runGit: options.runGit || runGit,
        spawnNode: options.spawnNode || spawnNode,
        headBundleRoot: options.headBundleSnapshotRoot != null
          ? options.headBundleSnapshotRoot
          : headBundleSnapshotRoot,
      };
      if (!multiPhase) {
        const skipped = maybeSkip('bundle-diff');
        if (!skipped) {
          const bundleDiffResult = bundleDiffRunner({
            ...sharedCtx,
            bundleDiffConfig: phaseProfile.bundleDiff,
          });
          mark(createStepResult(
            'bundle-diff',
            bundleDiffResult.ok ? 'ok' : 'FAIL',
            bundleDiffResult.details || bundleDiffResult.error || '',
            Date.now() - t0
          ));
        }
      } else {
        const computed = bundleDiffRunner({
          ...sharedCtx,
          bundleDiffConfig: undefined,
        });
        const elapsed = Date.now() - t0;
        let elapsedAssigned = false;
        for (let i = 0; i < phaseProfiles.length; i += 1) {
          const profile = phaseProfiles[i];
          const id = bundleStepIds[i];
          const skipped = maybeSkip(id, 'bundle-diff');
          if (skipped) continue;
          const ms = elapsedAssigned ? 0 : elapsed;
          elapsedAssigned = true;
          if (!computed || !computed.diff) {
            mark(createStepResult(
              id,
              'FAIL',
              (computed && (computed.details || computed.error)) || 'bundle-diff compute failed',
              ms
            ));
            continue;
          }
          const policyFn = options.evaluateBundleDiffPolicy || evaluateBundleDiffPolicy;
          const policy = policyFn(computed.diff, profile.bundleDiff);
          mark(createStepResult(
            id,
            policy.ok ? 'ok' : 'FAIL',
            policy.details || '',
            ms
          ));
        }
      }
    }
  }

  // d) facts — after build, before validate (core step; not phase-checks)
  let factsReportSection = '';
  let factsHitsJson = [];
  {
    const skipped = maybeSkip('facts');
    if (!skipped) {
      const t0 = Date.now();
      const buildStep = steps.find(s => s.id === 'build');
      const buildOk = Boolean(buildStep && buildStep.status === 'ok');
      const bundleRoot = options.bundleRoot
        || path.join(repoRoot, 'build', 'cursor-plugin', 'everything-grok-build');
      const factsRunner = options.runBundleFacts || runBundleFactsStep;
      const factsResult = factsRunner({
        bundleRoot,
        registryPath: options.factsRegistryPath || DEFAULT_REGISTRY_PATH,
        allowlistPath: options.factsAllowlistPath,
        allowlist: options.factsAllowlist,
        registry: options.factsRegistry,
        buildOk: options.factsBuildOk != null ? options.factsBuildOk : buildOk,
      });
      factsReportSection = formatFactsReportSection(factsResult);
      factsHitsJson = factsHitsForJson(factsResult);
      mark(createStepResult(
        'facts',
        factsResult.ok ? 'ok' : 'FAIL',
        factsResult.details || factsResult.error || '',
        Date.now() - t0,
        { factsResult }
      ));
    }
  }

  // e) validate
  {
    const skipped = maybeSkip('validate');
    if (!skipped) {
      const t0 = Date.now();
      const result = (options.spawnNode || spawnNode)(
        path.join('scripts', 'cursor-plugin', 'validate.js'),
        [],
        { cwd: repoRoot }
      );
      const parsed = parseValidateOutput(result.stdout, result.stderr);
      let ok = false;
      let details;
      if (!parsed.parsed) {
        details = `exit ${result.status}; unparsed`;
      } else {
        ok = result.status === 0 && parsed.failures === 0 && parsed.warnings === 0;
        details = `exit ${result.status}; failures ${parsed.failures}; warnings ${parsed.warnings}`;
      }
      mark(createStepResult(
        'validate',
        ok ? 'ok' : 'FAIL',
        details,
        Date.now() - t0
      ));
    }
  }

  // e) tests
  {
    const skipped = maybeSkip('tests');
    if (!skipped) {
      const t0 = Date.now();
      const expectedDiskFiles = (
        options.countCursorPluginTestFiles || countCursorPluginTestFiles
      )(repoRoot);
      const result = (options.spawnNode || spawnNode)(
        path.join('tests', 'run-all.js'),
        [],
        {
          cwd: repoRoot,
          env: (options.testsRunnerEnv || testsRunnerEnv)(args.jobs, repoRoot),
        }
      );
      const parsed = parseTestRunnerOutput(result.stdout, result.stderr);
      const evaluated = evaluateTestResults(parsed, result.status, { expectedDiskFiles });
      mark(createStepResult(
        'tests',
        evaluated.ok ? 'ok' : 'FAIL',
        evaluated.details,
        Date.now() - t0
      ));
    }
  }

  // f) syntax-check
  {
    const skipped = maybeSkip('syntax-check');
    if (!skipped) {
      const t0 = Date.now();
      const bundleFiles = (options.collectBundleJsFiles || collectBundleJsFiles)(
        options.bundleRoot || path.join(repoRoot, 'build', 'cursor-plugin', 'everything-grok-build')
      );
      const bundleSyn = (options.runSyntaxChecks || runSyntaxChecks)(bundleFiles);
      const changedSyn = (options.runChangedJsSyntaxChecks || runChangedJsSyntaxChecks)(
        base,
        repoRoot
      );
      const syn = mergeSyntaxResults(bundleSyn, changedSyn);
      mark(createStepResult(
        'syntax-check',
        syn.ok ? 'ok' : 'FAIL',
        syn.details,
        Date.now() - t0
      ));
    }
  }

  // g) check-links
  {
    const skipped = maybeSkip('check-links');
    if (!skipped) {
      const t0 = Date.now();
      const result = (options.spawnNode || spawnNode)(
        path.join('scripts', 'cursor-plugin', 'check-links.js'),
        [],
        { cwd: repoRoot }
      );
      const brokenMatch = `${result.stdout}\n${result.stderr}`.match(/broken[:\s]+(\d+)/i);
      const broken = brokenMatch ? Number(brokenMatch[1]) : (result.status === 0 ? 0 : '?');
      const ok = result.status === 0;
      mark(createStepResult(
        'check-links',
        ok ? 'ok' : 'FAIL',
        `exit ${result.status}; broken ${broken}`,
        Date.now() - t0
      ));
    }
  }

  // h) audit-repo
  {
    const skipped = maybeSkip('audit-repo');
    if (!skipped) {
      const t0 = Date.now();
      const result = (options.spawnNode || spawnNode)(
        path.join('scripts', 'harness-audit.js'),
        ['--root', repoRoot, '--format', 'json'],
        { cwd: repoRoot, env: {} }
      );
      let cmp = { ok: false, details: `exit ${result.status}; no json` };
      if (result.status === 0 || result.stdout.trim().startsWith('{')) {
        try {
          const report = JSON.parse(result.stdout);
          cmp = compareAudit(report, baseline.audit.repo, 'repo');
        } catch (err) {
          cmp = { ok: false, details: `json parse: ${err.message}` };
        }
      }
      mark(createStepResult(
        'audit-repo',
        cmp.ok ? 'ok' : 'FAIL',
        cmp.details,
        Date.now() - t0
      ));
    }
  }

  // i) audit-consumer
  {
    if (args.fast) {
      mark(createStepResult(
        'audit-consumer',
        'SKIPPED',
        'via --fast',
        0,
        { countsAsFail: false }
      ));
    } else {
      const skipped = maybeSkip('audit-consumer');
      if (!skipped) {
        const t0 = Date.now();
        const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ecc-verify-consumer-'));
        const homeDir = path.join(tmpRoot, 'home');
        const consumerDir = path.join(tmpRoot, 'consumer');
        fs.mkdirSync(homeDir, { recursive: true });
        fs.mkdirSync(consumerDir, { recursive: true });
        try {
          const result = (options.spawnNode || spawnNode)(
            path.join('scripts', 'harness-audit.js'),
            ['--root', consumerDir, '--format', 'json'],
            {
              cwd: repoRoot,
              env: { HOME: homeDir, USERPROFILE: homeDir },
            }
          );
          let cmp = { ok: false, details: `exit ${result.status}; no json` };
          try {
            const report = JSON.parse(result.stdout);
            cmp = compareAudit(report, baseline.audit.consumer, 'consumer');
          } catch (err) {
            cmp = { ok: false, details: `json parse: ${err.message}` };
          }
          mark(createStepResult(
            'audit-consumer',
            cmp.ok ? 'ok' : 'FAIL',
            cmp.details,
            Date.now() - t0
          ));
        } finally {
          try {
            fs.rmSync(tmpRoot, { recursive: true, force: true });
          } catch (_) {
            /* ignore */
          }
        }
      }
    }
  }

  // j) git-status
  {
    const skipped = maybeSkip('git-status');
    if (!skipped) {
      const t0 = Date.now();
      let dirty = [];
      try {
        dirty = (options.collectDirtyPaths || collectDirtyPaths)(repoRoot);
      } catch (err) {
        mark(createStepResult('git-status', 'FAIL', err.message, Date.now() - t0));
        dirty = null;
      }
      if (dirty) {
        if (dirty.length === 0) {
          mark(createStepResult('git-status', 'ok', 'clean (outside build/)', Date.now() - t0));
        } else if (args.allowDirty) {
          mark(createStepResult(
            'git-status',
            'ok',
            `WARNING dirty ${dirty.length} path(s) (--allow-dirty): ${dirty.slice(0, 8).join(', ')}`,
            Date.now() - t0
          ));
        } else {
          mark(createStepResult(
            'git-status',
            'FAIL',
            `dirty ${dirty.length} path(s): ${dirty.slice(0, 8).join(', ')}`,
            Date.now() - t0
          ));
        }
      }
    }
  }

  // phase checks (per requested phase; labeled when --phases has 2+)
  for (const profile of phaseProfiles) {
    for (const check of profile.checks || []) {
      const baseId = check.id;
      const id = phaseStepId(baseId, profile.id, multiPhase);
      const skipped = maybeSkip(id, baseId);
      if (skipped) continue;
      const t0 = Date.now();
      try {
        const mod = (options.loadPhaseCheckModule || loadPhaseCheckModule)(
          check.module || baseId,
          options.phaseChecksDir || PHASE_CHECKS_DIR
        );
        const ctx = {
          repoRoot,
          base,
          phaseId: profile.id,
          phaseProfile: profile,
          baseline,
          args,
        };
        const outcome = mod.run(ctx);
        const ok = Boolean(outcome && outcome.ok === true);
        mark(createStepResult(
          id,
          ok ? 'ok' : 'FAIL',
          (outcome && outcome.details) || '',
          Date.now() - t0
        ));
      } catch (err) {
        mark(createStepResult(id, 'FAIL', err.message, Date.now() - t0));
      }
    }
  }

  const failCount = steps.filter(
    s => s.status === 'FAIL' || (s.status === 'SKIPPED' && s.countsAsFail !== false)
  ).length;
  const totalMs = Date.now() - started;
  const ok = failCount === 0 && exitCode === 0;
  const overall = { ok, failCount, totalMs };
  const summary = formatSummaryBlock(steps, overall);

  return {
    ok,
    exitCode: ok ? 0 : (exitCode || 1),
    steps,
    summary,
    phaseId,
    phases: phaseIds,
    phaseProfile,
    phaseProfiles,
    base,
    guardFilesChanged,
    factsReportSection,
    factsHits: factsHitsJson,
    totalMs,
    baseline,
  };
  } finally {
    if (typeof releaseHeadBundleSnapshot === 'function') {
      try {
        releaseHeadBundleSnapshot();
      } catch (_) { /* ignore */ }
    }
  }
}

/**
 * Machine-readable --json payload. Single-phase runs (--phase or default
 * current.json) keep the original key set. `phases` is included only when
 * --phases was explicitly passed.
 */
function verifyJsonPayload(result, args = {}) {
  const payload = {
    ok: result.ok,
    exitCode: result.exitCode,
    phaseId: result.phaseId,
  };
  const phasesPassed = args.phases != null
    && !(Array.isArray(args.phases) && args.phases.length === 0);
  if (phasesPassed) {
    payload.phases = Array.isArray(result.phases)
      ? [...result.phases]
      : (Array.isArray(args.phases) ? [...args.phases] : []);
  }
  payload.base = result.base;
  payload.totalMs = result.totalMs;
  payload.steps = (result.steps || []).map(s => ({
    id: s.id,
    status: s.status,
    details: s.details,
    ms: s.ms,
    countsAsFail: s.countsAsFail,
  }));
  payload.summary = result.summary;
  payload.guardFilesChanged = result.guardFilesChanged || '';
  payload.factsReport = result.factsReportSection || '';
  payload.factsHits = result.factsHits || [];
  payload.error = result.error || null;
  return payload;
}

function renderFullReport(result) {
  const parts = [result.summary];
  if (result.guardFilesChanged) {
    parts.push('');
    parts.push(result.guardFilesChanged);
  }
  if (result.factsReportSection) {
    parts.push('');
    parts.push(result.factsReportSection);
  }
  const profiles = Array.isArray(result.phaseProfiles) && result.phaseProfiles.length > 0
    ? result.phaseProfiles
    : (result.phaseProfile ? [result.phaseProfile] : []);
  for (const profile of profiles) {
    if (profile && profile.acceptance) {
      parts.push('');
      parts.push(profiles.length > 1
        ? `acceptance[${profile.id}]: ${profile.acceptance}`
        : `acceptance: ${profile.acceptance}`);
    }
  }
  return parts.join('\n');
}

module.exports = {
  REPO_ROOT,
  PHASES_DIR,
  BASELINE_PATH,
  CURRENT_PHASE_PATH,
  BUNDLE_ROOT,
  BUILD_RUNTIME_MODULES,
  CORE_STEP_IDS,
  FIVE_TREES,
  PhaseLoadError,
  parseArgs,
  parsePhasesList,
  parseJobsValue,
  resolveTestJobs: require('./verify-runner').resolveTestJobs,
  testsRunnerEnv,
  listCursorPluginTestFiles,
  PARALLEL_CURSOR_PLUGIN_TEST_FILES: require('./verify-runner').PARALLEL_CURSOR_PLUGIN_TEST_FILES,
  resolveDefaultBase,
  loadBaseline,
  readCurrentPhaseId,
  loadPhaseProfile,
  mergePhaseProfiles,
  resolvePhaseScope,
  scopeToJsonDoc,
  writeTempScopeFile,
  assertAllowedRootsNarrow,
  runPreflight,
  parseNodeMajor,
  parseEnginesNodeMin,
  normalizeBundleCounts,
  normalizeHooksCounts,
  compareBundleCounts,
  compareAudit,
  asFiniteNumber,
  parseValidateOutput,
  parseFileTestSummary,
  parseTestRunnerOutput,
  evaluateTestResults,
  countCursorPluginTestFiles,
  childEnv,
  assertFreshReport,
  parseBuildStdout,
  spawnNode,
  collectBundleJsFiles,
  collectChangedJsFiles,
  listDiffJsPaths,
  sanitizeSyntaxTempBaseName,
  writeGitBlobTemp,
  runChangedJsSyntaxChecks,
  runSyntaxChecks,
  mergeSyntaxResults,
  collectDirtyPaths,
  formatDurationMs,
  formatSummaryBlock,
  loadPhaseCheckModule,
  runVerify,
  verifyJsonPayload,
  renderFullReport,
  createStepResult,
  runBundleFacts,
  runBundleFactsStep,
  formatFactsReportSection,
  factsHitsForJson,
  runBundleDiffStep,
  mergeBundleDiff,
  snapshotHeadBundle,
  evaluateBundleDiffPolicy,
};
