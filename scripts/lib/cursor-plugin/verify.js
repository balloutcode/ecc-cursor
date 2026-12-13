'use strict';

/**
 * Cursor-plugin unified verify: pure helpers + step runners.
 * Node only (no bash). Spawn via process.execPath; paths via path module.
 */

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const { loadScope, resolveScope, REPO_ROOT: SCOPE_REPO_ROOT } = require('./scope');

const REPO_ROOT = SCOPE_REPO_ROOT;
const PHASES_DIR = path.join(REPO_ROOT, 'cursor-plugin', 'maps', 'phases');
const BASELINE_PATH = path.join(REPO_ROOT, 'cursor-plugin', 'maps', 'verify-baseline.json');
const CURRENT_PHASE_PATH = path.join(PHASES_DIR, 'current.json');
const PHASE_CHECKS_DIR = path.join(REPO_ROOT, 'scripts', 'lib', 'cursor-plugin', 'phase-checks');
const BUNDLE_ROOT = path.join(REPO_ROOT, 'build', 'cursor-plugin', 'ecc-cursor');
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
    json: false,
    report: null,
    skip: [],
    fast: false,
    allowDirty: false,
    help: false,
  };
  const list = argv.slice(2);
  for (let i = 0; i < list.length; i += 1) {
    const a = list[i];
    if (a === '--help' || a === '-h') args.help = true;
    else if (a === '--json') args.json = true;
    else if (a === '--fast') args.fast = true;
    else if (a === '--allow-dirty') args.allowDirty = true;
    else if (a === '--base') args.base = list[++i];
    else if (a.startsWith('--base=')) args.base = a.slice('--base='.length);
    else if (a === '--phase') args.phase = list[++i];
    else if (a.startsWith('--phase=')) args.phase = a.slice('--phase='.length);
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
  return args;
}

function runGit(gitArgs, cwd = REPO_ROOT) {
  const result = spawnSync('git', gitArgs, { cwd, encoding: 'utf8' });
  if (result.error) throw result.error;
  return result;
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
  const doc = readJson(currentPath);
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
  const raw = readJson(filePath);
  const self = {
    id: raw.id || phaseId,
    extends: raw.extends == null ? null : raw.extends,
    scope: raw.scope && typeof raw.scope === 'object' ? { ...raw.scope } : {},
    checks: Array.isArray(raw.checks) ? raw.checks.map(c => ({ ...c })) : [],
    acceptance: raw.acceptance == null ? '' : String(raw.acceptance),
  };

  if (!self.extends) return self;

  const parent = loadPhaseProfile(self.extends, { phasesDir, seen });
  return mergePhaseProfiles(parent, self);
}

function mergePhaseProfiles(parent, child) {
  const scope = { ...(parent.scope || {}) };
  const childScope = child.scope || {};
  for (const key of Object.keys(childScope)) {
    if (Array.isArray(childScope[key]) && Array.isArray(scope[key])) {
      scope[key] = [...scope[key], ...childScope[key]];
    } else if (Array.isArray(childScope[key])) {
      scope[key] = [...childScope[key]];
    } else {
      scope[key] = childScope[key];
    }
  }
  const checkIds = new Set();
  const checks = [];
  for (const c of [...(parent.checks || []), ...(child.checks || [])]) {
    if (!c || !c.id || checkIds.has(c.id)) continue;
    checkIds.add(c.id);
    checks.push({ ...c });
  }
  return {
    id: child.id,
    extends: child.extends,
    scope,
    checks,
    acceptance: child.acceptance || parent.acceptance || '',
  };
}

function resolvePhaseScope(coreScope, phaseProfile) {
  return resolveScope(coreScope, phaseProfile.scope || {});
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

function normalizeBundleCounts(counts) {
  if (!counts) return null;
  return {
    rules: Number(counts.rules),
    agents: Number(counts.agents),
    skills: Number(counts.skills),
    commands: typeof counts.commands === 'object' ? Number(counts.commands.total) : Number(counts.commands),
    hooks: typeof counts.hooks === 'object'
      ? Number(counts.hooks.events != null ? counts.hooks.events : counts.hooks.entries)
      : Number(counts.hooks),
    scripts: Number(counts.scripts),
    files: Number(counts.files),
  };
}

/**
 * Compare build report counts to baseline.bundle.
 * @returns {{ ok: boolean, details: string, diffs: Array }}
 */
function compareBundleCounts(actualCounts, baselineBundle) {
  const actual = normalizeBundleCounts(actualCounts);
  const expected = normalizeBundleCounts(baselineBundle);
  const keys = ['rules', 'agents', 'skills', 'commands', 'hooks', 'scripts', 'files'];
  const diffs = [];
  for (const key of keys) {
    if (actual[key] !== expected[key]) {
      diffs.push({ key, from: expected[key], to: actual[key] });
    }
  }
  if (diffs.length === 0) {
    return {
      ok: true,
      details: keys.map(k => `${k}=${actual[k]}`).join(' '),
      diffs,
    };
  }
  const msg = diffs.map(d => `${d.key}: ${d.from} → ${d.to}`).join('; ');
  return {
    ok: false,
    details: `count mismatch (update verify-baseline.json with the build): ${msg}`,
    diffs,
  };
}

/**
 * Compare harness audit JSON report to baseline expectations.
 * @returns {{ ok: boolean, details: string, notes: string[] }}
 */
function compareAudit(report, expectation, label = 'repo') {
  const notes = [];
  const score = Number(report.overall_score);
  const max = Number(report.max_score);
  const expectedScore = Number(expectation.score);
  const expectedMax = Number(expectation.max);

  if (max !== expectedMax) {
    return {
      ok: false,
      details: `${label} max ${max} ≠ baseline ${expectedMax}`,
      notes,
    };
  }

  const trackKnown = Object.prototype.hasOwnProperty.call(expectation, 'knownFailures');
  const failedIds = (report.checks || []).filter(c => !c.pass).map(c => c.id).sort();
  const known = trackKnown
    ? (expectation.knownFailures || []).map(k => (typeof k === 'string' ? k : k.id))
    : [];
  const knownSet = new Set(known);
  const failedSet = new Set(failedIds);

  if (trackKnown) {
    const newFailures = failedIds.filter(id => !knownSet.has(id));
    const goneKnown = known.filter(id => !failedSet.has(id));

    if (goneKnown.length > 0) {
      notes.push(`обнови baseline: known failure gone: ${goneKnown.join(', ')}`);
    }

    if (newFailures.length > 0) {
      return {
        ok: false,
        details: `${label} ${score}/${max}; new failures: ${newFailures.join(', ')}`,
        notes,
      };
    }
  }

  if (score < expectedScore) {
    return {
      ok: false,
      details: `${label} score ${score}/${max} < baseline ${expectedScore}/${expectedMax}`,
      notes,
    };
  }

  if (score > expectedScore) {
    notes.push(`обнови baseline: score ${score}/${max} > ${expectedScore}/${expectedMax}`);
  }

  const knownPart = trackKnown && known.length ? `; known: ${known.join(', ')}` : '';
  return {
    ok: true,
    details: `${label} ${score}/${max}${knownPart}${notes.length ? `; ${notes.join('; ')}` : ''}`,
    notes,
  };
}

function parseValidateOutput(stdout, stderr) {
  const text = `${stdout || ''}\n${stderr || ''}`;
  const warnLines = text.split(/\r?\n/).filter(l => /^\s*WARN:/.test(l));
  const failLines = text.split(/\r?\n/).filter(l => /^\s*FAIL:/.test(l));
  const okMatch = text.match(/validate OK \((\d+) warning\(s\)\)/);
  const failMatch = text.match(/validate FAILED: (\d+) failure\(s\), (\d+) warning\(s\)/);
  let warnings = warnLines.length;
  let failures = failLines.length;
  if (okMatch) warnings = Number(okMatch[1]);
  if (failMatch) {
    failures = Number(failMatch[1]);
    warnings = Number(failMatch[2]);
  }
  return { warnings, failures, warnLines, failLines };
}

function parseTestRunnerOutput(stdout, stderr) {
  const text = `${stdout || ''}\n${stderr || ''}`;
  const complete = text.match(/ECC_TEST_COMPLETE\s+(\{[\s\S]*?\})(?=\s*$|\s*\n)/m);
  let filesPassed = null;
  let filesFailed = null;
  let files = null;
  if (complete) {
    try {
      const doc = JSON.parse(complete[1]);
      filesPassed = doc.counts && doc.counts.passed;
      filesFailed = doc.counts && doc.counts.failed;
      files = doc.counts && doc.counts.planned;
    } catch (_) {
      /* fall through */
    }
  }
  const plan = text.match(/ECC_TEST_PLAN\s+(\{[\s\S]*?\})(?=\s*$|\s*\n)/m);
  if (files == null && plan) {
    try {
      files = JSON.parse(plan[1]).files.length;
    } catch (_) {
      files = null;
    }
  }

  // Prefer the runner's Final Results box / trailing summary over per-file lines.
  const finalIdx = text.lastIndexOf('Final Results');
  const tail = finalIdx >= 0 ? text.slice(finalIdx) : text;
  const boxPassed = tail.match(/Passed:\s+(\d+)/);
  const boxFailed = tail.match(/Failed:\s+(\d+)/);
  const trailing = [...text.matchAll(/Passed:\s*(\d+),\s*Failed:\s*(\d+)/g)];
  const lastTrailing = trailing.length ? trailing[trailing.length - 1] : null;

  let passed = 0;
  let failed = 0;
  if (boxPassed && boxFailed && finalIdx >= 0) {
    passed = Number(boxPassed[1]);
    failed = Number(boxFailed[1]);
  } else if (lastTrailing) {
    passed = Number(lastTrailing[1]);
    failed = Number(lastTrailing[2]);
  }

  return {
    passed,
    failed,
    files: files != null ? files : (filesPassed != null && filesFailed != null ? filesPassed + filesFailed : null),
    filesPassed,
    filesFailed,
  };
}

function parseBuildStdout(stdout) {
  const text = stdout || '';
  const warningsMatch = text.match(/warnings:\s*(\d+)/);
  return {
    warnings: warningsMatch ? Number(warningsMatch[1]) : null,
  };
}

function spawnNode(scriptRelOrAbs, scriptArgs, options = {}) {
  const cwd = options.cwd || REPO_ROOT;
  const env = options.env ? { ...process.env, ...options.env } : { ...process.env };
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

function collectChangedJsFiles(base, repoRoot = REPO_ROOT) {
  const range = `${base}...HEAD`;
  const committed = runGit(['diff', '--name-only', range], repoRoot);
  const unstaged = runGit(['diff', '--name-only', 'HEAD'], repoRoot);
  const staged = runGit(['diff', '--name-only', '--cached'], repoRoot);
  const untracked = runGit(['ls-files', '--others', '--exclude-standard'], repoRoot);
  const names = new Set();
  for (const block of [committed.stdout, unstaged.stdout, staged.stdout, untracked.stdout]) {
    for (const line of String(block || '').split(/\r?\n/)) {
      const p = line.trim().replace(/\\/g, '/');
      if (!p) continue;
      if (!/\.(js|mjs|cjs)$/.test(p)) continue;
      if (!FIVE_TREES.some(root => p === root.slice(0, -1) || p.startsWith(root))) continue;
      names.add(p);
    }
  }
  return [...names].sort().map(rel => path.join(repoRoot, rel));
}

function runSyntaxChecks(files) {
  const failures = [];
  for (const file of files) {
    const result = spawnSync(process.execPath, ['--check', file], {
      encoding: 'utf8',
      cwd: REPO_ROOT,
    });
    if (result.status !== 0) {
      failures.push({
        file,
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

function collectDirtyPaths(repoRoot = REPO_ROOT) {
  const result = runGit(['status', '--porcelain', '-uall'], repoRoot);
  if (result.status !== 0) {
    throw new Error(`git status failed: ${(result.stderr || result.stdout || '').trim()}`);
  }
  const dirty = [];
  for (const line of String(result.stdout || '').split(/\r?\n/)) {
    if (!line) continue;
    // porcelain: XY PATH or XY ORIG -> PATH
    const rest = line.slice(3);
    const rel = (rest.includes(' -> ') ? rest.split(' -> ').pop() : rest).replace(/\\/g, '/');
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

  const mark = (result) => {
    steps.push(result);
    if (result.status === 'FAIL') exitCode = 1;
    if (result.status === 'SKIPPED' && result.countsAsFail !== false) exitCode = 1;
    return result;
  };

  const maybeSkip = (id) => {
    if (!skipSet.has(id)) return null;
    return mark(createStepResult(id, 'SKIPPED', 'via --skip', 0, { countsAsFail: true }));
  };

  // Phase load (before steps; unknown → exit 2)
  let phaseId;
  try {
    phaseId = args.phase || readCurrentPhaseId(options.currentPhasePath || CURRENT_PHASE_PATH);
    phaseProfile = loadPhaseProfile(phaseId, {
      phasesDir: options.phasesDir || PHASES_DIR,
    });
    const coreScope = loadScope(options.scopePath);
    resolvePhaseScope(coreScope, phaseProfile);
  } catch (err) {
    if (err instanceof PhaseLoadError || /Unknown phase|Phase cycle/.test(err.message)) {
      return {
        ok: false,
        exitCode: 2,
        steps,
        summary: `## SUMMARY\nVERIFY: FAIL (phase)\n${err.message}`,
        phaseId: args.phase || null,
        error: err.message,
        guardFilesChanged: '',
        totalMs: Date.now() - started,
      };
    }
    throw err;
  }

  const baseline = options.baseline || loadBaseline(options.baselinePath || BASELINE_PATH);
  const base = args.base || options.base || resolveDefaultBase(repoRoot);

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

  // b) scope-guard
  {
    const skipped = maybeSkip('scope-guard');
    if (!skipped) {
      const t0 = Date.now();
      const result = (options.spawnNode || spawnNode)(
        path.join('scripts', 'cursor-plugin', 'scope-guard.js'),
        ['--base', base],
        { cwd: repoRoot }
      );
      const out = `${result.stdout}\n${result.stderr}`;
      const guardMatch = out.match(/GUARD FILES CHANGED:\n([\s\S]*?)(?:\n\n|\nsummary:)/);
      if (guardMatch) {
        guardFilesChanged = `GUARD FILES CHANGED:\n${guardMatch[1].trimEnd()}`;
      } else if (/GUARD FILES CHANGED:/.test(out)) {
        guardFilesChanged = out.split('GUARD FILES CHANGED:')[1].split(/\nsummary:/)[0]
          .split(/\n\n/)[0]
          .replace(/^\n/, 'GUARD FILES CHANGED:\n')
          .trimEnd();
        if (!guardFilesChanged.startsWith('GUARD')) {
          guardFilesChanged = `GUARD FILES CHANGED:${guardFilesChanged}`;
        }
      }
      const summaryLine = (out.match(/summary:.*$/m) || [''])[0];
      const ok = result.status === 0;
      mark(createStepResult(
        'scope-guard',
        ok ? 'ok' : 'FAIL',
        summaryLine || `exit ${result.status}`,
        Date.now() - t0,
        { stdout: result.stdout, stderr: result.stderr }
      ));
    }
  }

  // c) build
  let buildCounts = null;
  let buildWarnings = null;
  {
    const skipped = maybeSkip('build');
    if (!skipped) {
      const t0 = Date.now();
      const result = (options.spawnNode || spawnNode)(
        path.join('scripts', 'cursor-plugin', 'build.js'),
        [],
        { cwd: repoRoot }
      );
      const parsed = parseBuildStdout(result.stdout);
      buildWarnings = parsed.warnings;
      if (fs.existsSync(options.reportJsonPath || REPORT_JSON_PATH)) {
        try {
          const report = readJson(options.reportJsonPath || REPORT_JSON_PATH);
          buildCounts = report.counts;
          if (Array.isArray(report.warnings)) buildWarnings = report.warnings.length;
        } catch (_) {
          /* ignore */
        }
      }
      const countCmp = buildCounts
        ? compareBundleCounts(buildCounts, baseline.bundle)
        : { ok: false, details: 'missing report.json counts' };
      const warnOk = buildWarnings === 0;
      const ok = result.status === 0 && warnOk && countCmp.ok;
      const parts = [
        `exit ${result.status}`,
        `warnings ${buildWarnings == null ? '?' : buildWarnings}`,
        countCmp.details,
      ];
      mark(createStepResult('build', ok ? 'ok' : 'FAIL', parts.join('; '), Date.now() - t0));
    }
  }

  // d) validate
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
      const ok = result.status === 0 && parsed.failures === 0 && parsed.warnings === 0;
      mark(createStepResult(
        'validate',
        ok ? 'ok' : 'FAIL',
        `exit ${result.status}; failures ${parsed.failures}; warnings ${parsed.warnings}`,
        Date.now() - t0
      ));
    }
  }

  // e) tests
  {
    const skipped = maybeSkip('tests');
    if (!skipped) {
      const t0 = Date.now();
      const result = (options.spawnNode || spawnNode)(
        path.join('tests', 'run-all.js'),
        [],
        { cwd: repoRoot, env: { ECC_TEST_ONLY: 'cursor-plugin' } }
      );
      const parsed = parseTestRunnerOutput(result.stdout, result.stderr);
      const ok = result.status === 0 && parsed.failed === 0;
      mark(createStepResult(
        'tests',
        ok ? 'ok' : 'FAIL',
        `exit ${result.status}; files ${parsed.files == null ? '?' : parsed.files}; passed ${parsed.passed}; failed ${parsed.failed}`,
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
        options.bundleRoot || path.join(repoRoot, 'build', 'cursor-plugin', 'ecc-cursor')
      );
      const changed = (options.collectChangedJsFiles || collectChangedJsFiles)(base, repoRoot);
      const uniq = [...new Set([...bundleFiles, ...changed])];
      const syn = (options.runSyntaxChecks || runSyntaxChecks)(uniq);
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
        ['--format', 'json'],
        { cwd: repoRoot }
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
        const os = require('os');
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

  // phase checks
  for (const check of phaseProfile.checks || []) {
    const id = check.id;
    const skipped = maybeSkip(id);
    if (skipped) continue;
    const t0 = Date.now();
    try {
      const mod = (options.loadPhaseCheckModule || loadPhaseCheckModule)(
        check.module || id,
        options.phaseChecksDir || PHASE_CHECKS_DIR
      );
      const ctx = {
        repoRoot,
        base,
        phaseId,
        phaseProfile,
        baseline,
        args,
      };
      const outcome = mod.run(ctx);
      const ok = Boolean(outcome && outcome.ok);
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
    phaseProfile,
    base,
    guardFilesChanged,
    totalMs,
    baseline,
  };
}

function renderFullReport(result) {
  const parts = [result.summary];
  if (result.guardFilesChanged) {
    parts.push('');
    parts.push(result.guardFilesChanged);
  }
  if (result.phaseProfile && result.phaseProfile.acceptance) {
    parts.push('');
    parts.push(`acceptance: ${result.phaseProfile.acceptance}`);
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
  resolveDefaultBase,
  loadBaseline,
  readCurrentPhaseId,
  loadPhaseProfile,
  mergePhaseProfiles,
  resolvePhaseScope,
  runPreflight,
  parseNodeMajor,
  parseEnginesNodeMin,
  normalizeBundleCounts,
  compareBundleCounts,
  compareAudit,
  parseValidateOutput,
  parseTestRunnerOutput,
  parseBuildStdout,
  spawnNode,
  collectBundleJsFiles,
  collectChangedJsFiles,
  runSyntaxChecks,
  collectDirtyPaths,
  formatDurationMs,
  formatSummaryBlock,
  loadPhaseCheckModule,
  runVerify,
  renderFullReport,
  createStepResult,
};
