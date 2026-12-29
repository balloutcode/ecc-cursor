/**
 * Unit tests for cursor-plugin verify helpers (no full build/audit runs).
 *
 * Run with: node tests/cursor-plugin/verify.test.js
 * (picked up by tests/run-all.js; ECC_TEST_ONLY=cursor-plugin selects it)
 */

'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const {
  parseArgs,
  parsePhasesList,
  parseJobsValue,
  testsRunnerEnv,
  PARALLEL_CURSOR_PLUGIN_TEST_FILES,
  listCursorPluginTestFiles,
  loadPhaseProfile,
  PhaseLoadError,
  compareBundleCounts,
  compareAudit,
  runPreflight,
  parseValidateOutput,
  parseTestRunnerOutput,
  parseFileTestSummary,
  evaluateTestResults,
  childEnv,
  countCursorPluginTestFiles,
  assertFreshReport,
  parseBuildStdout,
  formatSummaryBlock,
  resolvePhaseScope,
  runVerify,
  verifyJsonPayload,
  renderFullReport,
  collectChangedJsFiles,
  runChangedJsSyntaxChecks,
  runSyntaxChecks,
  sanitizeSyntaxTempBaseName,
  assertAllowedRootsNarrow,
  BUILD_RUNTIME_MODULES,
  CORE_STEP_IDS,
} = require('../../scripts/lib/cursor-plugin/verify');
const { loadScope, classifyPath, classifyGitPath } = require('../../scripts/lib/cursor-plugin/scope');
const {
  runGit: runGitQuoted,
  envWithoutGitConfigOverrides,
} = require('../../scripts/lib/cursor-plugin/git-paths');

const REPO_ROOT = path.resolve(__dirname, '..', '..');
const VERIFY_CLI = path.join(REPO_ROOT, 'scripts', 'cursor-plugin', 'verify.js');

function test(name, fn) {
  try {
    fn();
    console.log(`  PASS: ${name}`);
    return true;
  } catch (err) {
    console.log(`  FAIL: ${name}`);
    console.log(`    Error: ${err.message}`);
    if (err.stack) console.log(`    ${err.stack.split('\n')[1] || ''}`);
    return false;
  }
}

function withTempDir(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ecc-verify-test-'));
  try {
    return fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function git(cwd, ...args) {
  // Mirror production: -c core.quotePath=false and no GIT_CONFIG_* overrides.
  const result = runGitQuoted(args, cwd, { env: envWithoutGitConfigOverrides() });
  if (result.status !== 0) {
    throw new Error(`git ${args.join(' ')} failed: ${(result.stderr || result.stdout || '').trim()}`);
  }
  return result;
}

/** Minimal five-tree git repo for collectChangedJsFiles / syntax-check tests. */
function initChangedJsFixture(dir) {
  git(dir, 'init');
  git(dir, 'config', 'user.email', 'verify-test@example.com');
  git(dir, 'config', 'user.name', 'Verify Test');
  const rel = path.join('scripts', 'lib', 'cursor-plugin', 'fixture.js');
  const abs = path.join(dir, rel);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, 'module.exports = 1;\n');
  git(dir, 'add', '-A');
  git(dir, 'commit', '-m', 'base');
  const base = git(dir, 'rev-parse', 'HEAD').stdout.trim();
  return { base, rel, abs };
}

function runTests() {
  console.log('\n=== Testing cursor-plugin verify ===\n');
  let passed = 0;
  let failed = 0;
  const check = (name, fn) => {
    if (test(name, fn)) passed += 1;
    else failed += 1;
  };

  check('parseArgs reads base/phase/skip/fast/json/report', () => {
    const args = parseArgs([
      'node', 'verify.js',
      '--base', 'abc',
      '--phase', 'harness',
      '--skip', 'tests,build',
      '--fast',
      '--json',
      '--report', 'out.md',
      '--allow-dirty',
    ]);
    assert.strictEqual(args.base, 'abc');
    assert.strictEqual(args.phase, 'harness');
    assert.deepStrictEqual(args.skip, ['tests', 'build']);
    assert.strictEqual(args.fast, true);
    assert.strictEqual(args.json, true);
    assert.strictEqual(args.report, 'out.md');
    assert.strictEqual(args.allowDirty, true);
    assert.strictEqual(args.phases, null);
    assert.strictEqual(args.jobs, null);
  });

  check('parseArgs reads --phases list, equals form, and dedupes in order', () => {
    const a = parseArgs(['node', 'verify.js', '--phases', 'harness, rules, harness']);
    assert.deepStrictEqual(a.phases, ['harness', 'rules']);
    assert.strictEqual(a.phase, null);
    const b = parseArgs(['node', 'verify.js', '--phases=rules,harness']);
    assert.deepStrictEqual(b.phases, ['rules', 'harness']);
    assert.deepStrictEqual(parsePhasesList('harness,harness,rules'), ['harness', 'rules']);
  });

  check('parseArgs rejects empty --phases and --phase combined with --phases', () => {
    assert.throws(() => parseArgs(['node', 'verify.js', '--phases', '']), /Empty --phases/);
    assert.throws(() => parseArgs(['node', 'verify.js', '--phases=,']), /Empty --phases/);
    assert.throws(() => parseArgs(['node', 'verify.js', '--phases']), /Empty --phases/);
    assert.throws(
      () => parseArgs(['node', 'verify.js', '--phase', 'harness', '--phases', 'rules']),
      /Cannot combine --phase and --phases/
    );
  });

  check('parseArgs rejects --phase combined with --phases even when --phase is empty', () => {
    assert.throws(
      () => parseArgs(['node', 'verify.js', '--phase=', '--phases=harness']),
      /Cannot combine --phase and --phases/
    );
    assert.throws(
      () => parseArgs(['node', 'verify.js', '--phase', '', '--phases', 'harness']),
      /Cannot combine --phase and --phases/
    );
    assert.throws(
      () => parseArgs(['node', 'verify.js', '--phases', 'harness', '--phase']),
      /Cannot combine --phase and --phases/
    );
  });

  check('parseArgs reads --jobs 1/4/auto and rejects invalid values', () => {
    assert.strictEqual(parseArgs(['node', 'verify.js', '--jobs', '1']).jobs, 1);
    assert.strictEqual(parseArgs(['node', 'verify.js', '--jobs=4']).jobs, 4);
    assert.strictEqual(parseArgs(['node', 'verify.js', '--jobs', 'auto']).jobs, 'auto');
    assert.throws(() => parseArgs(['node', 'verify.js', '--jobs', '0']), /Invalid --jobs/);
    assert.throws(() => parseArgs(['node', 'verify.js', '--jobs', '-1']), /Invalid --jobs/);
    assert.throws(() => parseArgs(['node', 'verify.js', '--jobs', 'abc']), /Invalid --jobs/);
    assert.throws(() => parseArgs(['node', 'verify.js', '--jobs', '1.5']), /Invalid --jobs/);
    assert.throws(() => parseArgs(['node', 'verify.js', '--jobs', '17']), /Invalid --jobs/);
    assert.throws(() => parseArgs(['node', 'verify.js', '--jobs']), /Missing --jobs/);
    assert.strictEqual(parseJobsValue('16'), 16);
  });

  check('loadPhaseProfile loads harness from repo maps', () => {
    const profile = loadPhaseProfile('harness');
    assert.strictEqual(profile.id, 'harness');
    assert.strictEqual(profile.extends, null);
    assert.ok(Array.isArray(profile.checks));
    assert.ok(typeof profile.acceptance === 'string');
  });

  check('loadPhaseProfile resolves extends chain', () => {
    withTempDir(dir => {
      fs.writeFileSync(path.join(dir, 'base.json'), JSON.stringify({
        id: 'base',
        extends: null,
        scope: { deniedPaths: ['package.json'] },
        checks: [{ id: 'a', module: 'a' }],
        acceptance: 'base accept',
      }));
      fs.writeFileSync(path.join(dir, 'child.json'), JSON.stringify({
        id: 'child',
        extends: 'base',
        scope: { guardFiles: ['cursor-plugin/maps/scope.json'] },
        checks: [{ id: 'b', module: 'b' }],
        acceptance: 'child accept',
      }));
      const profile = loadPhaseProfile('child', { phasesDir: dir });
      assert.strictEqual(profile.id, 'child');
      assert.deepStrictEqual(profile.scope.deniedPaths, ['package.json']);
      assert.deepStrictEqual(profile.scope.guardFiles, ['cursor-plugin/maps/scope.json']);
      assert.strictEqual(profile.checks.length, 2);
      assert.strictEqual(profile.acceptance, 'child accept');
    });
  });

  check('loadPhaseProfile detects cycles', () => {
    withTempDir(dir => {
      fs.writeFileSync(path.join(dir, 'a.json'), JSON.stringify({
        id: 'a', extends: 'b', scope: {}, checks: [], acceptance: '',
      }));
      fs.writeFileSync(path.join(dir, 'b.json'), JSON.stringify({
        id: 'b', extends: 'a', scope: {}, checks: [], acceptance: '',
      }));
      assert.throws(
        () => loadPhaseProfile('a', { phasesDir: dir }),
        err => err instanceof PhaseLoadError && err.code === 'PHASE_CYCLE'
      );
    });
  });

  check('loadPhaseProfile unknown phase throws', () => {
    withTempDir(dir => {
      assert.throws(
        () => loadPhaseProfile('nope', { phasesDir: dir }),
        err => err instanceof PhaseLoadError && /Unknown phase/.test(err.message)
      );
    });
  });

  check('loadPhaseProfile invalid JSON → PhaseLoadError', () => {
    withTempDir(dir => {
      fs.writeFileSync(path.join(dir, 'broken.json'), '{not json');
      assert.throws(
        () => loadPhaseProfile('broken', { phasesDir: dir }),
        err => err instanceof PhaseLoadError && err.code === 'INVALID_JSON'
      );
    });
  });

  check('extends allowedRoots subset ok; deniedPaths union', () => {
    withTempDir(dir => {
      fs.writeFileSync(path.join(dir, 'base.json'), JSON.stringify({
        id: 'base',
        extends: null,
        scope: {
          allowedRoots: ['docs/cursor-plugin/', 'scripts/cursor-plugin/'],
          deniedPaths: ['package.json'],
        },
        checks: [],
        acceptance: '',
      }));
      fs.writeFileSync(path.join(dir, 'child.json'), JSON.stringify({
        id: 'child',
        extends: 'base',
        scope: {
          allowedRoots: ['docs/cursor-plugin/'],
          deniedPaths: ['yarn.lock'],
        },
        checks: [],
        acceptance: '',
      }));
      const profile = loadPhaseProfile('child', { phasesDir: dir });
      assert.deepStrictEqual(profile.scope.allowedRoots, ['docs/cursor-plugin/']);
      assert.deepStrictEqual(profile.scope.deniedPaths.sort(), ['package.json', 'yarn.lock'].sort());
    });
  });

  check('extends allowedRoots wider than parent → PhaseLoadError', () => {
    withTempDir(dir => {
      fs.writeFileSync(path.join(dir, 'base.json'), JSON.stringify({
        id: 'base',
        extends: null,
        scope: { allowedRoots: ['docs/cursor-plugin/'] },
        checks: [],
        acceptance: '',
      }));
      fs.writeFileSync(path.join(dir, 'child.json'), JSON.stringify({
        id: 'child',
        extends: 'base',
        scope: { allowedRoots: ['docs/cursor-plugin/', 'scripts/cursor-plugin/'] },
        checks: [],
        acceptance: '',
      }));
      assert.throws(
        () => loadPhaseProfile('child', { phasesDir: dir }),
        err => err instanceof PhaseLoadError && /enlarges allowedRoots/.test(err.message)
      );
    });
  });

  check('resolvePhaseScope narrows via existing resolveScope', () => {
    const scope = loadScope();
    const narrowed = resolvePhaseScope(scope, {
      id: 't',
      scope: { deniedPaths: ['docs/cursor-plugin/VERIFY.md'] },
      checks: [],
    });
    assert.ok(narrowed.deniedPaths.has('docs/cursor-plugin/VERIFY.md'));
    assert.strictEqual(narrowed.allowedRoots.length, scope.allowedRoots.length);
  });

  check('resolvePhaseScope rejects enlargement of allowedRoots', () => {
    const scope = loadScope();
    assert.throws(() => resolvePhaseScope(scope, {
      id: 'bad',
      scope: { allowedRoots: ['skills/'] },
      checks: [],
    }), /enlarges allowedRoots/);
  });

  check('phase-narrowed scope marks in-tree but out-of-phase path out_of_scope', () => {
    const scope = loadScope();
    const narrowed = resolvePhaseScope(scope, {
      id: 'docs-only',
      scope: { allowedRoots: ['docs/cursor-plugin/'] },
      checks: [],
    });
    assert.strictEqual(classifyPath('docs/cursor-plugin/AGENT-RULES.md', narrowed), 'guard');
    assert.strictEqual(classifyPath('scripts/cursor-plugin/verify.js', narrowed), 'out_of_scope');
  });

  check('compareBundleCounts match', () => {
    const baseline = {
      rules: 99,
      agents: 72,
      skills: 308,
      commands: 107,
      hooks: { events: 0, entries: 0 },
      scripts: 41,
      files: 928,
    };
    const actual = {
      rules: 99,
      agents: 72,
      skills: 308,
      commands: { total: 107 },
      hooks: { events: 0, entries: 0 },
      scripts: 41,
      files: 928,
    };
    const cmp = compareBundleCounts(actual, baseline);
    assert.strictEqual(cmp.ok, true);
    assert.strictEqual(cmp.diffs.length, 0);
    assert.ok(cmp.details.includes('hooks=0/0'));
  });

  check('compareBundleCounts FAIL when hooks.entries diverge', () => {
    const baseline = {
      rules: 99,
      agents: 72,
      skills: 308,
      commands: 107,
      hooks: { events: 0, entries: 0 },
      scripts: 41,
      files: 928,
    };
    const actual = {
      rules: 99,
      agents: 72,
      skills: 308,
      commands: { total: 107 },
      hooks: { events: 0, entries: 2 },
      scripts: 41,
      files: 928,
    };
    const cmp = compareBundleCounts(actual, baseline);
    assert.strictEqual(cmp.ok, false);
    assert.ok(/hooks: 0\/0 → 0\/2/.test(cmp.details));
  });

  check('compareBundleCounts reports было → стало', () => {
    const baseline = {
      rules: 99,
      agents: 72,
      skills: 308,
      commands: 107,
      hooks: { events: 0, entries: 0 },
      scripts: 41,
      files: 928,
    };
    const actual = {
      rules: 100,
      agents: 72,
      skills: 308,
      commands: { total: 107 },
      hooks: { events: 0, entries: 0 },
      scripts: 41,
      files: 928,
    };
    const cmp = compareBundleCounts(actual, baseline);
    assert.strictEqual(cmp.ok, false);
    assert.ok(cmp.details.includes('rules: 99 → 100'));
  });

  check('compareAudit detects new failure', () => {
    const report = {
      overall_score: 76,
      max_score: 80,
      checks: [
        { id: 'tool-command-parity', pass: false },
        { id: 'brand-new-fail', pass: false },
      ],
    };
    const expectation = {
      score: 78,
      max: 80,
      knownFailures: [{ id: 'tool-command-parity', reason: 'upstream' }],
    };
    const cmp = compareAudit(report, expectation, 'repo');
    assert.strictEqual(cmp.ok, false);
    assert.ok(cmp.details.includes('brand-new-fail'));
  });

  check('compareAudit FAIL when known failure disappears', () => {
    const report = {
      overall_score: 80,
      max_score: 80,
      checks: [
        { id: 'tool-command-parity', pass: true },
      ],
    };
    const expectation = {
      score: 78,
      max: 80,
      knownFailures: [{ id: 'tool-command-parity', reason: 'upstream' }],
    };
    const cmp = compareAudit(report, expectation, 'repo');
    assert.strictEqual(cmp.ok, false);
    assert.ok(/обнови verify-baseline\.json/.test(cmp.details));
    assert.ok(/tool-command-parity/.test(cmp.details));
  });

  check('compareAudit FAIL when score above baseline (false PASS before)', () => {
    const report = {
      overall_score: 39,
      max_score: 39,
      checks: [],
    };
    const expectation = { score: 0, max: 39 };
    const cmp = compareAudit(report, expectation, 'consumer');
    assert.strictEqual(cmp.ok, false);
    assert.ok(/39\/39 ≠ baseline 0\/39/.test(cmp.details));
  });

  check('compareAudit FAIL when overall_score missing (NaN false PASS before)', () => {
    const report = { max_score: 80, checks: [] };
    const expectation = {
      score: 78,
      max: 80,
      knownFailures: [{ id: 'tool-command-parity', reason: 'upstream' }],
    };
    const cmp = compareAudit(report, expectation, 'repo');
    assert.strictEqual(cmp.ok, false);
    assert.ok(/missing finite/.test(cmp.details));
  });

  check('compareAudit accepts matching repo baseline', () => {
    const report = {
      overall_score: 78,
      max_score: 80,
      checks: [
        { id: 'tool-command-parity', pass: false },
        { id: 'other', pass: true },
      ],
    };
    const expectation = {
      score: 78,
      max: 80,
      knownFailures: [{ id: 'tool-command-parity', reason: 'upstream' }],
    };
    const cmp = compareAudit(report, expectation, 'repo');
    assert.strictEqual(cmp.ok, true);
  });

  check('runPreflight fails when resolveModule cannot find js-yaml', () => {
    const result = runPreflight({
      repoRoot: REPO_ROOT,
      modules: BUILD_RUNTIME_MODULES,
      packageJson: { engines: { node: '>=18' } },
      nodeVersion: 'v22.0.0',
      resolveModule: (id) => {
        if (id === 'js-yaml') {
          const err = new Error("Cannot find module 'js-yaml'");
          err.code = 'MODULE_NOT_FOUND';
          throw err;
        }
        return `/fake/${id}`;
      },
    });
    assert.strictEqual(result.ok, false);
    assert.ok(result.missing.includes('js-yaml'));
    assert.ok(/npm ci --ignore-scripts/.test(result.hint));
  });

  check('runPreflight ok when modules resolve', () => {
    const result = runPreflight({
      repoRoot: REPO_ROOT,
      modules: ['js-yaml', 'ajv'],
      packageJson: { engines: { node: '>=18' } },
      nodeVersion: process.version,
      resolveModule: (id) => require.resolve(id, { paths: [REPO_ROOT] }),
    });
    assert.strictEqual(result.ok, true);
  });

  check('parseValidateOutput counts warnings', () => {
    const parsed = parseValidateOutput('validate OK (2 warning(s))\n  WARN: a\n  WARN: b\n', '');
    assert.strictEqual(parsed.warnings, 2);
    assert.strictEqual(parsed.failures, 0);
    assert.strictEqual(parsed.parsed, true);
  });

  check('parseValidateOutput unparsed without OK/FAILED (false PASS before)', () => {
    const parsed = parseValidateOutput('something ran\n', '');
    assert.strictEqual(parsed.parsed, false);
    assert.strictEqual(parsed.warnings, 0);
    assert.strictEqual(parsed.failures, 0);
  });

  check('parseTestRunnerOutput sums three per-file formats to real total', () => {
    const stdout = [
      'ECC_TEST_PLAN {"jobs":1,"files":["cursor-plugin/a.test.js","cursor-plugin/b.test.js","cursor-plugin/c.test.js"]}',
      '━━━ Running cursor-plugin/a.test.js ━━━',
      '=== 16 passed, 0 failed ===',
      'ECC_TEST_FILE {"file":"cursor-plugin/a.test.js"}',
      '━━━ Running cursor-plugin/b.test.js ━━━',
      'Results: 24 passed, 0 failed',
      'ECC_TEST_FILE {"file":"cursor-plugin/b.test.js"}',
      '━━━ Running cursor-plugin/c.test.js ━━━',
      'Passed: 20, Failed: 0',
      'ECC_TEST_COMPLETE {"counts":{"planned":3,"attempted":3,"completed":3,"passed":3,"failed":0},"integrity":{"ok":true,"errors":[]}}',
      'Final Results',
      'Passed:        20',
      'Failed:         0',
      'Passed: 20, Failed: 0',
    ].join('\n');
    const parsed = parseTestRunnerOutput(stdout, '');
    assert.strictEqual(parsed.passed, 60);
    assert.strictEqual(parsed.failed, 0);
    assert.strictEqual(parsed.filesWithSummary, 3);
    assert.strictEqual(parsed.files, 3);
    const evaluated = evaluateTestResults(parsed, 0);
    assert.strictEqual(evaluated.ok, true);
  });

  check('evaluateTestResults FAIL on Results: 0 passed, 1 failed with exit 0 (false PASS before)', () => {
    const stdout = [
      'ECC_TEST_PLAN {"jobs":1,"files":["cursor-plugin/x.test.js"]}',
      '━━━ Running cursor-plugin/x.test.js ━━━',
      'Results: 0 passed, 1 failed',
      'ECC_TEST_COMPLETE {"counts":{"planned":1,"attempted":1,"completed":1,"passed":1,"failed":0},"integrity":{"ok":true,"errors":[]}}',
      'Final Results',
      'Passed:         0',
      'Failed:         0',
      'Passed: 0, Failed: 0',
    ].join('\n');
    const parsed = parseTestRunnerOutput(stdout, '');
    assert.strictEqual(parsed.failed, 1);
    const evaluated = evaluateTestResults(parsed, 0);
    assert.strictEqual(evaluated.ok, false);
    assert.ok(evaluated.reasons.some(r => /failed 1/.test(r)));
  });

  check('parseFileTestSummary max failed across conflicting lines (false PASS before)', () => {
    const summary = parseFileTestSummary([
      'Results: 0 passed, 1 failed',
      'Passed: 1, Failed: 0',
    ].join('\n'));
    assert.strictEqual(summary.failed, 1);
    assert.strictEqual(summary.passed, 0);
    const stdout = [
      'ECC_TEST_PLAN {"jobs":1,"files":["cursor-plugin/x.test.js"]}',
      '━━━ Running cursor-plugin/x.test.js ━━━',
      'Results: 0 passed, 1 failed',
      'Passed: 1, Failed: 0',
    ].join('\n');
    const parsed = parseTestRunnerOutput(stdout, '');
    assert.strictEqual(parsed.failed, 1);
    assert.strictEqual(evaluateTestResults(parsed, 0).ok, false);
  });

  check('PASS: lines without summary → FAIL нет итога (false PASS before)', () => {
    const summary = parseFileTestSummary('  PASS: a\n  PASS: b\n');
    assert.strictEqual(summary.noSummary, true);
    const stdout = [
      'ECC_TEST_PLAN {"jobs":1,"files":["cursor-plugin/x.test.js"]}',
      '━━━ Running cursor-plugin/x.test.js ━━━',
      '  PASS: a',
      '  PASS: b',
    ].join('\n');
    const parsed = parseTestRunnerOutput(stdout, '');
    assert.strictEqual(parsed.missingSummaryCount, 1);
    const evaluated = evaluateTestResults(parsed, 0);
    assert.strictEqual(evaluated.ok, false);
    assert.ok(evaluated.reasons.includes('нет итога'));
  });

  check('empty 0/0 file summary → FAIL even if total passed > 0', () => {
    const stdout = [
      'ECC_TEST_PLAN {"jobs":1,"files":["cursor-plugin/a.test.js","cursor-plugin/b.test.js"]}',
      '━━━ Running cursor-plugin/a.test.js ━━━',
      '=== 5 passed, 0 failed ===',
      '━━━ Running cursor-plugin/b.test.js ━━━',
      'Results: 0 passed, 0 failed',
    ].join('\n');
    const parsed = parseTestRunnerOutput(stdout, '');
    assert.strictEqual(parsed.passed, 5);
    assert.strictEqual(parsed.failed, 0);
    const evaluated = evaluateTestResults(parsed, 0);
    assert.strictEqual(evaluated.ok, false);
    assert.ok(evaluated.reasons.some(r => /empty 0\/0/.test(r)));
  });

  check('executed files must match disk count', () => {
    const stdout = [
      'ECC_TEST_PLAN {"jobs":1,"files":["cursor-plugin/a.test.js"]}',
      '━━━ Running cursor-plugin/a.test.js ━━━',
      '=== 1 passed, 0 failed ===',
    ].join('\n');
    const parsed = parseTestRunnerOutput(stdout, '');
    const evaluated = evaluateTestResults(parsed, 0, { expectedDiskFiles: 9 });
    assert.strictEqual(evaluated.ok, false);
    assert.ok(evaluated.reasons.some(r => /executed 1 ≠ disk 9/.test(r)));
  });

  check('childEnv strips ECC_TEST_* and AUDIT_ROOT then applies overrides', () => {
    const env = childEnv(
      { ECC_TEST_ONLY: 'cursor-plugin', ECC_TEST_JOBS: '1', HOME: '/tmp/h' },
      {
        ECC_TEST_SKIP: 'mcp',
        ECC_TEST_JOBS: '4',
        ECC_TEST_SERIAL: 'x',
        AUDIT_ROOT: '/tmp/x',
        PATH: '/usr/bin',
        HOME: '/old',
      }
    );
    assert.strictEqual(env.ECC_TEST_SKIP, undefined);
    assert.strictEqual(env.ECC_TEST_SERIAL, undefined);
    assert.strictEqual(env.AUDIT_ROOT, undefined);
    assert.strictEqual(env.ECC_TEST_ONLY, 'cursor-plugin');
    assert.strictEqual(env.ECC_TEST_JOBS, '1');
    assert.strictEqual(env.HOME, '/tmp/h');
    assert.strictEqual(env.PATH, '/usr/bin');
  });

  check('countCursorPluginTestFiles matches disk', () => {
    const n = countCursorPluginTestFiles(REPO_ROOT);
    assert.ok(n >= 9);
    const listed = listCursorPluginTestFiles(REPO_ROOT);
    assert.strictEqual(n, listed.length);
    assert.deepStrictEqual(listed, [...listed].sort());
    for (const file of listed) {
      assert.ok(file.startsWith('cursor-plugin/'), file);
      assert.ok(!file.includes('\\'), file);
      assert.ok(file.endsWith('.test.js'), file);
    }
  });

  check('parseTestRunnerOutput ignores Results: inside PASS: test names', () => {
    const stdout = [
      'ECC_TEST_PLAN {"jobs":1,"files":["cursor-plugin/verify.test.js"]}',
      '━━━ Running cursor-plugin/verify.test.js ━━━',
      '  PASS: evaluateTestResults FAIL on Results: 0 passed, 1 failed with exit 0 (false PASS before)',
      '  PASS: something else',
      'Passed: 32, Failed: 0',
      'ECC_TEST_COMPLETE {"counts":{"planned":1,"attempted":1,"completed":1,"passed":1,"failed":0},"integrity":{"ok":true,"errors":[]}}',
    ].join('\n');
    const parsed = parseTestRunnerOutput(stdout, '');
    assert.strictEqual(parsed.passed, 32);
    assert.strictEqual(parsed.failed, 0);
    assert.strictEqual(evaluateTestResults(parsed, 0).ok, true);
  });

  check('evaluateTestResults FAIL when no per-file totals (zeros false PASS before)', () => {
    const parsed = parseTestRunnerOutput('ECC_TEST_PLAN {"jobs":1,"files":["a.test.js"]}\nno summaries\n', '');
    assert.strictEqual(parsed.parsed, false);
    assert.strictEqual(parsed.passed, 0);
    const evaluated = evaluateTestResults(parsed, 0);
    assert.strictEqual(evaluated.ok, false);
    assert.ok(evaluated.reasons.includes('unparsed'));
    assert.ok(evaluated.reasons.includes('passed = 0'));
  });

  check('scope load ENOENT / removeDeniedPaths → exit 2 SUMMARY', () => {
    withTempDir(dir => {
      fs.writeFileSync(path.join(dir, 'current.json'), '{"phase":"narrow"}');
      fs.writeFileSync(path.join(dir, 'narrow.json'), JSON.stringify({
        id: 'narrow',
        extends: null,
        scope: { removeDeniedPaths: ['package.json'] },
        checks: [],
        acceptance: '',
      }));
      const result = runVerify({
        args: { phase: 'narrow', skip: [...CORE_STEP_IDS] },
        phasesDir: dir,
        currentPhasePath: path.join(dir, 'current.json'),
        scopePath: path.join(dir, 'missing-scope.json'),
      });
      // missing scope.json → ENOENT before phase scope apply
      assert.strictEqual(result.exitCode, 2);
      assert.ok(result.summary.includes('## SUMMARY'));
      assert.ok(/VERIFY: FAIL \(phase\)/.test(result.summary));
    });
  });

  check('applyScopeNarrowing removeDeniedPaths → exit 2 SUMMARY', () => {
    withTempDir(dir => {
      const scopePath = path.join(dir, 'scope.json');
      fs.writeFileSync(scopePath, JSON.stringify({
        version: 1,
        core: {
          allowedRoots: ['docs/cursor-plugin/'],
          deniedPaths: ['package.json'],
          deniedPrefixes: [],
          guardFiles: [],
        },
      }));
      fs.writeFileSync(path.join(dir, 'bad.json'), JSON.stringify({
        id: 'bad',
        extends: null,
        scope: { removeDeniedPaths: ['package.json'] },
        checks: [],
        acceptance: '',
      }));
      const result = runVerify({
        args: { phase: 'bad', skip: [...CORE_STEP_IDS] },
        phasesDir: dir,
        scopePath,
      });
      assert.strictEqual(result.exitCode, 2);
      assert.ok(/must not remove denies/.test(result.summary));
    });
  });

  check('assertFreshReport FAIL on stale mtime (false PASS before)', () => {
    withTempDir(dir => {
      const reportPath = path.join(dir, 'report.json');
      fs.writeFileSync(reportPath, '{"counts":{}}\n');
      const mtimeBefore = fs.statSync(reportPath).mtimeMs;
      const fresh = assertFreshReport(reportPath, mtimeBefore, Date.now());
      assert.strictEqual(fresh.ok, false);
      assert.strictEqual(fresh.details, 'stale report');
    });
  });

  check('assertFreshReport ok when mtime advances', () => {
    withTempDir(dir => {
      const reportPath = path.join(dir, 'report.json');
      fs.writeFileSync(reportPath, '{"counts":{}}\n');
      const mtimeBefore = fs.statSync(reportPath).mtimeMs;
      const later = new Date(Date.now() + 2000);
      fs.utimesSync(reportPath, later, later);
      const fresh = assertFreshReport(reportPath, mtimeBefore, Date.now() - 5000);
      assert.strictEqual(fresh.ok, true);
    });
  });

  check('parseBuildStdout reads warnings', () => {
    const parsed = parseBuildStdout('  warnings: 0\n  files: 928\n');
    assert.strictEqual(parsed.warnings, 0);
  });

  check('collectChangedJsFiles skips deleted JS; syntax-check stays ok', () => {
    withTempDir(dir => {
      const { base, abs } = initChangedJsFixture(dir);
      fs.unlinkSync(abs);
      const changed = collectChangedJsFiles(base, dir);
      assert.ok(!changed.some(f => f.endsWith('fixture.js')), `unexpected: ${changed.join(',')}`);
      const syn = runChangedJsSyntaxChecks(base, dir);
      assert.strictEqual(syn.ok, true, syn.details);
      // Unstaged delete relative to HEAD must also be excluded from worktree list.
      const vsHead = collectChangedJsFiles('HEAD', dir);
      assert.ok(!vsHead.some(f => path.resolve(f) === path.resolve(abs)));
      assert.ok(!fs.existsSync(abs));
    });
  });

  check('collectChangedJsFiles checks renamed JS at new path only', () => {
    withTempDir(dir => {
      const { base, rel } = initChangedJsFixture(dir);
      const newRel = path.join('scripts', 'lib', 'cursor-plugin', 'renamed-fixture.js');
      const newAbs = path.join(dir, newRel);
      git(dir, 'mv', rel, newRel);
      git(dir, 'commit', '-m', 'rename');
      const changed = collectChangedJsFiles(base, dir).map(f => path.resolve(f));
      assert.ok(changed.includes(path.resolve(newAbs)), `missing new path in ${changed.join(',')}`);
      assert.ok(!changed.some(f => f.endsWith(`${path.sep}fixture.js`)), 'old path must not be checked');
      const syn = runChangedJsSyntaxChecks(base, dir);
      assert.strictEqual(syn.ok, true, syn.details);
    });
  });

  check('runSyntaxChecks FAILs on broken existing JS (space in name)', () => {
    withTempDir(dir => {
      const { base } = initChangedJsFixture(dir);
      const brokenRel = path.join('scripts', 'lib', 'cursor-plugin', 'broken name.js');
      const brokenAbs = path.join(dir, brokenRel);
      fs.writeFileSync(brokenAbs, 'function ({\n');
      git(dir, 'add', '-A');
      git(dir, 'commit', '-m', 'broken');
      const syn = runChangedJsSyntaxChecks(base, dir);
      assert.strictEqual(syn.ok, false);
      assert.ok(/syntax errors/.test(syn.details));
      assert.ok(syn.failures.some(f => f.file === brokenRel.replace(/\\/g, '/') || f.file.endsWith('broken name.js')));
      assert.ok(fs.existsSync(brokenAbs));
    });
  });

  check('syntax-check FAILs on broken HEAD blob deleted in worktree (--allow-dirty case)', () => {
    withTempDir(dir => {
      const { base, abs, rel } = initChangedJsFixture(dir);
      fs.writeFileSync(abs, 'function ({\n');
      git(dir, 'add', '-A');
      git(dir, 'commit', '-m', 'broken-in-head');
      fs.unlinkSync(abs);
      // Worktree gone; HEAD still broken → must FAIL (not false PASS).
      const syn = runChangedJsSyntaxChecks(base, dir);
      assert.strictEqual(syn.ok, false, syn.details);
      assert.ok(syn.failures.some(f => f.version === 'HEAD' && f.file.replace(/\\/g, '/').endsWith('fixture.js')));
      void rel;
    });
  });

  check('syntax-check FAILs on broken index blob when worktree file is valid', () => {
    withTempDir(dir => {
      const { base, abs } = initChangedJsFixture(dir);
      fs.writeFileSync(abs, 'function ({\n');
      git(dir, 'add', '-A');
      // Index broken; fix worktree without staging.
      fs.writeFileSync(abs, 'module.exports = 1;\n');
      const syn = runChangedJsSyntaxChecks(base, dir);
      assert.strictEqual(syn.ok, false, syn.details);
      assert.ok(syn.failures.some(f => f.version === 'index'));
      assert.ok(!syn.failures.some(f => f.version === 'worktree'));
    });
  });

  check('committed deletion of valid or broken JS does not false-FAIL syntax-check', () => {
    withTempDir(dir => {
      const { base, abs } = initChangedJsFixture(dir);
      // Valid then delete
      fs.unlinkSync(abs);
      git(dir, 'add', '-A');
      git(dir, 'commit', '-m', 'delete-valid');
      assert.strictEqual(runChangedJsSyntaxChecks(base, dir).ok, true);

      // Broken then delete
      const brokenRel = path.join('scripts', 'lib', 'cursor-plugin', 'tmp-broken.js');
      const brokenAbs = path.join(dir, brokenRel);
      fs.writeFileSync(brokenAbs, 'function ({\n');
      git(dir, 'add', '-A');
      git(dir, 'commit', '-m', 'add-broken');
      fs.unlinkSync(brokenAbs);
      git(dir, 'add', '-A');
      git(dir, 'commit', '-m', 'delete-broken');
      const syn = runChangedJsSyntaxChecks(base, dir);
      assert.strictEqual(syn.ok, true, syn.details);
    });
  });

  check('syntax-check FAILs on broken JS with Cyrillic name (GIT_CONFIG cleared)', () => {
    withTempDir(dir => {
      const { base } = initChangedJsFixture(dir);
      const brokenRel = path.join('scripts', 'lib', 'cursor-plugin', 'сломан.js');
      const brokenAbs = path.join(dir, brokenRel);
      fs.writeFileSync(brokenAbs, 'function ({\n');
      git(dir, 'add', '-A');
      git(dir, 'commit', '-m', 'cyrillic-broken');
      // Force default quotePath=true via local config; production runGit still disables it.
      git(dir, 'config', 'core.quotePath', 'true');
      const syn = runChangedJsSyntaxChecks(base, dir);
      assert.strictEqual(syn.ok, false, syn.details);
      assert.ok(syn.failures.some(f => String(f.file).includes('сломан.js')));
      assert.ok(fs.existsSync(brokenAbs));
    });
  });

  check('syntax-check FAILs on broken JS with quote in name (GIT_CONFIG cleared)', () => {
    if (process.platform === 'win32') {
      console.log('  SKIP: quote-in-filename fixture (Windows forbids " in names)');
      return;
    }
    withTempDir(dir => {
      const { base } = initChangedJsFixture(dir);
      const brokenRel = path.join('scripts', 'lib', 'cursor-plugin', 'bad"quote.js');
      const brokenAbs = path.join(dir, brokenRel);
      fs.writeFileSync(brokenAbs, 'function ({\n');
      git(dir, 'add', '-A');
      git(dir, 'commit', '-m', 'quote-broken');
      git(dir, 'config', 'core.quotePath', 'true');
      const syn = runChangedJsSyntaxChecks(base, dir);
      assert.strictEqual(syn.ok, false, syn.details);
      assert.ok(syn.failures.some(f => String(f.file).includes('bad"quote.js')));
      assert.ok(fs.existsSync(brokenAbs));
    });
  });

  check('syntax-check FAILs on broken HEAD .mjs (with) when worktree deleted', () => {
    withTempDir(dir => {
      const { base } = initChangedJsFixture(dir);
      const rel = path.join('scripts', 'lib', 'cursor-plugin', 'broken.mjs');
      const abs = path.join(dir, rel);
      fs.writeFileSync(abs, 'with ({}) {}\n');
      git(dir, 'add', '-A');
      git(dir, 'commit', '-m', 'broken-mjs-head');
      fs.unlinkSync(abs);
      const syn = runChangedJsSyntaxChecks(base, dir);
      assert.strictEqual(syn.ok, false, syn.details);
      assert.ok(
        syn.failures.some(f => f.version === 'HEAD' && String(f.file).replace(/\\/g, '/').endsWith('broken.mjs')),
        syn.details
      );
    });
  });

  check('syntax-check FAILs on broken HEAD .mjs (octal) when worktree valid', () => {
    withTempDir(dir => {
      const { base } = initChangedJsFixture(dir);
      const rel = path.join('scripts', 'lib', 'cursor-plugin', 'octal.mjs');
      const abs = path.join(dir, rel);
      fs.writeFileSync(abs, '012;\n');
      git(dir, 'add', '-A');
      git(dir, 'commit', '-m', 'broken-mjs-octal');
      fs.writeFileSync(abs, 'export const ok = 1;\n');
      const syn = runChangedJsSyntaxChecks(base, dir);
      assert.strictEqual(syn.ok, false, syn.details);
      assert.ok(syn.failures.some(f => f.version === 'HEAD' && String(f.file).endsWith('octal.mjs')), syn.details);
      assert.ok(!syn.failures.some(f => f.version === 'worktree'), syn.details);
    });
  });

  check('syntax-check FAILs on broken index .cjs (import) when worktree valid', () => {
    withTempDir(dir => {
      const { base } = initChangedJsFixture(dir);
      const rel = path.join('scripts', 'lib', 'cursor-plugin', 'broken.cjs');
      const abs = path.join(dir, rel);
      fs.writeFileSync(abs, 'import x from "fs";\n');
      git(dir, 'add', '-A');
      fs.writeFileSync(abs, 'module.exports = 1;\n');
      const syn = runChangedJsSyntaxChecks(base, dir);
      assert.strictEqual(syn.ok, false, syn.details);
      assert.ok(syn.failures.some(f => f.version === 'index' && String(f.file).endsWith('broken.cjs')), syn.details);
      assert.ok(!syn.failures.some(f => f.version === 'worktree'), syn.details);
      void base;
    });
  });

  check('syntax-check FAILs on broken index .cjs with shebang + import', () => {
    withTempDir(dir => {
      const { base } = initChangedJsFixture(dir);
      const rel = path.join('scripts', 'lib', 'cursor-plugin', 'shebang-bad.cjs');
      const abs = path.join(dir, rel);
      fs.writeFileSync(abs, '#!/usr/bin/env node\nimport x from "fs";\n');
      git(dir, 'add', '-A');
      fs.writeFileSync(abs, '#!/usr/bin/env node\nmodule.exports = 1;\n');
      const syn = runChangedJsSyntaxChecks(base, dir);
      assert.strictEqual(syn.ok, false, syn.details);
      assert.ok(
        syn.failures.some(f => f.version === 'index' && String(f.file).endsWith('shebang-bad.cjs')),
        syn.details
      );
      void base;
    });
  });

  check('syntax-check ok for valid HEAD .mjs import and .cjs require', () => {
    withTempDir(dir => {
      const { base } = initChangedJsFixture(dir);
      const mjsRel = path.join('scripts', 'lib', 'cursor-plugin', 'ok.mjs');
      const cjsRel = path.join('scripts', 'lib', 'cursor-plugin', 'ok.cjs');
      fs.writeFileSync(path.join(dir, mjsRel), 'import fs from "fs";\nexport const n = 1;\n');
      fs.writeFileSync(path.join(dir, cjsRel), 'const fs = require("fs");\nmodule.exports = fs;\n');
      git(dir, 'add', '-A');
      git(dir, 'commit', '-m', 'valid-mjs-cjs');
      const syn = runChangedJsSyntaxChecks(base, dir);
      assert.strictEqual(syn.ok, true, syn.details);
      assert.ok(syn.checked >= 2, syn.details);
    });
  });

  check('sanitizeSyntaxTempBaseName keeps ext; sanitizes reserved/illegal', () => {
    assert.strictEqual(sanitizeSyntaxTempBaseName('scripts/lib/cursor-plugin/CON.mjs'), '_CON.mjs');
    assert.strictEqual(sanitizeSyntaxTempBaseName('scripts/lib/cursor-plugin/a"b.cjs'), 'a_b.cjs');
    assert.strictEqual(sanitizeSyntaxTempBaseName('scripts/lib/cursor-plugin/x.'), 'x.js');
    assert.strictEqual(sanitizeSyntaxTempBaseName('foo<>:"|?*.mjs'), 'foo_______.mjs');
    assert.strictEqual(sanitizeSyntaxTempBaseName('ok.js'), 'ok.js');
    assert.strictEqual(sanitizeSyntaxTempBaseName('PRN.cjs'), '_PRN.cjs');
    assert.strictEqual(sanitizeSyntaxTempBaseName('name. .js'), 'name.js');
  });

  check('writeGitBlobTemp write throw → FAIL reason; temp dir cleaned', () => {
    withTempDir(dir => {
      const { base, rel } = initChangedJsFixture(dir);
      fs.writeFileSync(path.join(dir, rel), 'module.exports = 2;\n');
      git(dir, 'add', '-A');
      git(dir, 'commit', '-m', 'change');
      const before = new Set(
        fs.readdirSync(os.tmpdir()).filter(n => n.startsWith('ecc-syntax-'))
      );
      const syn = runChangedJsSyntaxChecks(base, dir, {
        writeFileSync: () => {
          throw new Error('ENOSPC simulated write');
        },
      });
      assert.strictEqual(syn.ok, false, syn.details);
      assert.ok(
        syn.failures.some(f => /ENOSPC simulated write/.test(f.stderr)),
        syn.details
      );
      assert.ok(/ENOSPC simulated write|syntax errors/.test(syn.details), syn.details);
      const after = fs.readdirSync(os.tmpdir()).filter(n => n.startsWith('ecc-syntax-'));
      for (const name of after) {
        assert.ok(before.has(name), `leaked temp dir ${name}`);
      }
    });
  });

  check('runChangedJsSyntaxChecks FAILs on invalid base ref', () => {
    withTempDir(dir => {
      initChangedJsFixture(dir);
      const syn = runChangedJsSyntaxChecks('not-a-ref', dir);
      assert.strictEqual(syn.ok, false, syn.details);
      assert.strictEqual(syn.checked, 0);
      assert.ok(/git .*failed/i.test(syn.details), syn.details);
    });
  });

  check('CLI --base not-a-ref FAILs scope-guard and syntax-check', () => {
    const env = envWithoutGitConfigOverrides();
    const result = spawnSync(
      process.execPath,
      [
        VERIFY_CLI,
        '--base', 'not-a-ref',
        '--skip', 'preflight,build,validate,tests,check-links,audit-repo,audit-consumer,git-status',
      ],
      { cwd: REPO_ROOT, encoding: 'utf8', env }
    );
    assert.notStrictEqual(result.status, 0, result.stdout + result.stderr);
    assert.ok(/\| scope-guard \| FAIL \|/.test(result.stdout), result.stdout);
    assert.ok(/\| syntax-check \| FAIL \|/.test(result.stdout), result.stdout);
    assert.ok(!/\| syntax-check \| ok \|/.test(result.stdout), result.stdout);
    assert.ok(
      /\| syntax-check \| FAIL \|[^|\n]*git .+failed/i.test(result.stdout),
      result.stdout
    );
  });

  check('assertAllowedRootsNarrow: empty parent rejects child roots; missing parent skips', () => {
    assert.throws(
      () => assertAllowedRootsNarrow([], ['docs/cursor-plugin/'], 'empty-parent'),
      err => err instanceof PhaseLoadError && /enlarges allowedRoots/.test(err.message)
    );
    assert.doesNotThrow(() => assertAllowedRootsNarrow(undefined, ['docs/cursor-plugin/'], 'no-parent'));
    assert.doesNotThrow(() => assertAllowedRootsNarrow(null, ['docs/cursor-plugin/'], 'null-parent'));
    assert.doesNotThrow(() => assertAllowedRootsNarrow(
      ['docs/cursor-plugin/', 'scripts/cursor-plugin/'],
      ['docs/cursor-plugin/'],
      'ok'
    ));
  });

  check('phase check requires outcome.ok === true (rejects string/number truthy)', () => {
    withTempDir(dir => {
      const checksDir = path.join(dir, 'checks');
      fs.mkdirSync(checksDir, { recursive: true });
      const cases = [
        { id: 'ok-false-str', ok: 'false', expect: 'FAIL' },
        { id: 'ok-one', ok: 1, expect: 'FAIL' },
        { id: 'ok-yes', ok: 'yes', expect: 'FAIL' },
        { id: 'ok-true', ok: true, expect: 'ok' },
      ];
      for (const c of cases) {
        fs.writeFileSync(
          path.join(checksDir, `${c.id}.js`),
          `module.exports = { run: () => ({ ok: ${JSON.stringify(c.ok)}, details: '${c.id}' }) };\n`
        );
        fs.writeFileSync(path.join(dir, `${c.id}.json`), JSON.stringify({
          id: c.id,
          extends: null,
          scope: {},
          checks: [{ id: c.id, module: c.id }],
          acceptance: '',
        }));
        const result = runVerify({
          args: { phase: c.id, skip: [...CORE_STEP_IDS] },
          phasesDir: dir,
          phaseChecksDir: checksDir,
          scopePath: path.join(REPO_ROOT, 'cursor-plugin', 'maps', 'scope.json'),
        });
        const step = result.steps.find(s => s.id === c.id);
        assert.ok(step, `missing step ${c.id}`);
        assert.strictEqual(step.status, c.expect, `${c.id}: ${step.status} details=${step.details}`);
        // Core steps are skipped (countsAsFail), so only assert the phase-check row.
      }
    });
  });

  check('CLI invalid phase JSON exits 2 with SUMMARY', () => {
    withTempDir(dir => {
      fs.writeFileSync(path.join(dir, 'current.json'), '{"phase":"badjson"}');
      fs.writeFileSync(path.join(dir, 'badjson.json'), '{broken');
      const result = runVerify({
        args: { phase: 'badjson', skip: [...CORE_STEP_IDS] },
        phasesDir: dir,
        currentPhasePath: path.join(dir, 'current.json'),
      });
      assert.strictEqual(result.exitCode, 2);
      assert.ok(result.summary.includes('## SUMMARY'));
      assert.ok(/Invalid phase JSON/.test(result.error || result.summary));
    });
  });

  check('formatSummaryBlock marks SKIPPED and FAIL count', () => {
    const block = formatSummaryBlock([
      { id: 'preflight', status: 'ok', details: 'node ok', ms: 12 },
      { id: 'tests', status: 'SKIPPED', details: 'via --skip', ms: 0 },
      { id: 'build', status: 'FAIL', details: 'warnings 1', ms: 100 },
    ], { ok: false, failCount: 2, totalMs: 200 });
    assert.ok(block.includes('## SUMMARY'));
    assert.ok(block.includes('| tests | SKIPPED |'));
    assert.ok(block.includes('VERIFY: FAIL (2)'));
  });

  check('CLI --phase nope exits 2', () => {
    const result = spawnSync(process.execPath, [VERIFY_CLI, '--phase', 'nope', '--skip', 'preflight,scope-guard,build,facts,validate,tests,syntax-check,check-links,audit-repo,audit-consumer,git-status'], {
      cwd: REPO_ROOT,
      encoding: 'utf8',
    });
    assert.strictEqual(result.status, 2, `stdout=${result.stdout}\nstderr=${result.stderr}`);
  });

  check('tests step --jobs 1 forces ECC_TEST_JOBS=1 and drops ECC_TEST_SKIP', () => {
    withTempDir(dir => {
      const reportPath = path.join(dir, 'report.json');
      fs.writeFileSync(reportPath, JSON.stringify({
        counts: {
          rules: 99, agents: 72, skills: 308,
          commands: { total: 107 },
          hooks: { events: 0, entries: 0 },
          scripts: 41, files: 928,
        },
        warnings: [],
      }));
      let capturedEnv = null;
      const nineFiles = Array.from({ length: 9 }, (_, i) => `cursor-plugin/f${i}.test.js`);
      const runAllOut = [
        `ECC_TEST_PLAN ${JSON.stringify({ jobs: 1, files: nineFiles })}`,
        ...nineFiles.flatMap(f => [
          `━━━ Running ${f} ━━━`,
          '=== 1 passed, 0 failed ===',
        ]),
        `ECC_TEST_COMPLETE ${JSON.stringify({ counts: { planned: 9, attempted: 9, completed: 9, passed: 9, failed: 0 }, integrity: { ok: true, errors: [] } })}`,
      ].join('\n');
      const result = runVerify({
        args: {
          base: 'HEAD',
          phase: 'harness',
          jobs: 1,
          skip: ['preflight', 'scope-guard', 'build', 'bundle-diff', 'facts', 'validate', 'syntax-check', 'check-links', 'audit-repo', 'audit-consumer', 'git-status'],
          allowDirty: true,
        },
        baseline: {
          bundle: {
            rules: 99, agents: 72, skills: 308, commands: 107,
            hooks: { events: 0, entries: 0 }, scripts: 41, files: 928,
          },
          audit: {
            repo: { score: 78, max: 80, knownFailures: [{ id: 'tool-command-parity' }] },
            consumer: { score: 0, max: 39 },
          },
        },
        reportJsonPath: reportPath,
        countCursorPluginTestFiles: () => 9,
        spawnNode: (script, _args, opts) => {
          const name = String(script).replace(/\\/g, '/');
          if (name.endsWith('run-all.js')) {
            capturedEnv = childEnv(opts && opts.env);
            return { status: 0, stdout: runAllOut, stderr: '', error: null };
          }
          return { status: 0, stdout: '', stderr: '', error: null };
        },
      });
      assert.ok(capturedEnv);
      assert.strictEqual(capturedEnv.ECC_TEST_JOBS, '1');
      assert.strictEqual(capturedEnv.ECC_TEST_ONLY, 'cursor-plugin');
      assert.strictEqual(capturedEnv.ECC_TEST_SKIP, undefined);
      assert.strictEqual(capturedEnv.ECC_TEST_SERIAL, undefined);
      const testsStep = result.steps.find(s => s.id === 'tests');
      assert.strictEqual(testsStep.status, 'ok');
    });
  });

  check('SERIAL list covers every cursor-plugin test that spawns build.js', () => {
    const dir = path.join(REPO_ROOT, 'tests', 'cursor-plugin');
    const writers = fs.readdirSync(dir)
      .filter(name => name.endsWith('.test.js'))
      .filter(name => {
        const src = fs.readFileSync(path.join(dir, name), 'utf8');
        return /runNode\(\[path\.join\('scripts', 'cursor-plugin', 'build\.js'\)\]\)/.test(src);
      })
      .map(name => `cursor-plugin/${name}`)
      .sort();
    assert.ok(writers.length >= 6, `expected build writers, got ${writers.join(',')}`);
    const serial = String(testsRunnerEnv(4, REPO_ROOT).ECC_TEST_SERIAL || '')
      .split(',')
      .filter(Boolean);
    for (const file of writers) {
      assert.ok(
        !PARALLEL_CURSOR_PLUGIN_TEST_FILES.includes(file),
        `${file} mutates build/ and must not be parallel-allowlisted`
      );
      assert.ok(serial.includes(file), `${file} mutates build/ and must be serial`);
    }
    for (const file of [
      'cursor-plugin/scope-guard.test.js',
      'cursor-plugin/verify.test.js',
      'cursor-plugin/bundle-diff.test.js',
      'cursor-plugin/dev-hooks.test.js',
    ]) {
      assert.ok(!PARALLEL_CURSOR_PLUGIN_TEST_FILES.includes(file), `${file} must stay serial`);
      assert.ok(serial.includes(file), `${file} must be serial`);
    }
    const verifySrc = fs.readFileSync(path.join(dir, 'verify.test.js'), 'utf8');
    assert.ok(verifySrc.includes('VERIFY_CLI'), 'verify.test.js spawns verify CLI');
  });

  check('unknown cursor-plugin test files default to ECC_TEST_SERIAL', () => {
    withTempDir(dir => {
      const testDir = path.join(dir, 'tests', 'cursor-plugin');
      fs.mkdirSync(testDir, { recursive: true });
      fs.writeFileSync(path.join(testDir, 'facts.test.js'), "'use strict';\n");
      fs.writeFileSync(path.join(testDir, 'zz-new-writer.test.js'), "'use strict';\n");
      const env = testsRunnerEnv(4, dir);
      const serial = String(env.ECC_TEST_SERIAL || '').split(',').filter(Boolean);
      assert.ok(
        serial.includes('cursor-plugin/zz-new-writer.test.js'),
        `unknown file must be serial, got ${env.ECC_TEST_SERIAL}`
      );
      assert.ok(
        !serial.includes('cursor-plugin/facts.test.js'),
        'allowlisted facts.test.js must stay in the pool'
      );
      assert.deepStrictEqual(serial, [...serial].sort());
    });
  });

  check('nested unknown cursor-plugin test files are discovered, counted, and serial', () => {
    withTempDir(dir => {
      const testDir = path.join(dir, 'tests', 'cursor-plugin');
      const nestedDir = path.join(testDir, 'nested');
      fs.mkdirSync(nestedDir, { recursive: true });
      fs.writeFileSync(path.join(testDir, 'facts.test.js'), "'use strict';\n");
      fs.writeFileSync(
        path.join(nestedDir, 'hidden-writer.test.js'),
        "'use strict';\n"
      );
      const listed = listCursorPluginTestFiles(dir);
      assert.ok(
        listed.includes('cursor-plugin/nested/hidden-writer.test.js'),
        `nested file must be listed, got ${listed.join(',')}`
      );
      assert.deepStrictEqual(listed, [...listed].sort());
      assert.strictEqual(countCursorPluginTestFiles(dir), listed.length);
      assert.strictEqual(countCursorPluginTestFiles(dir), 2);
      const env = testsRunnerEnv(4, dir);
      const serial = String(env.ECC_TEST_SERIAL || '').split(',').filter(Boolean);
      assert.ok(
        serial.includes('cursor-plugin/nested/hidden-writer.test.js'),
        `nested unknown file must be serial, got ${env.ECC_TEST_SERIAL}`
      );
      assert.ok(
        !serial.includes('cursor-plugin/facts.test.js'),
        'allowlisted facts.test.js must stay in the pool'
      );
    });
  });

  check('listCursorPluginTestFiles matches run-all glob: excludes dotfiles, bare .test.js, and dot-dirs', () => {
    withTempDir(dir => {
      const testDir = path.join(dir, 'tests', 'cursor-plugin');
      const hiddenDir = path.join(testDir, '.hidden');
      fs.mkdirSync(hiddenDir, { recursive: true });
      fs.writeFileSync(path.join(testDir, 'facts.test.js'), "'use strict';\n");
      fs.writeFileSync(path.join(testDir, '.draft.test.js'), "'use strict';\n");
      fs.writeFileSync(path.join(testDir, '.test.js'), "'use strict';\n");
      fs.writeFileSync(path.join(hiddenDir, 'sub.test.js'), "'use strict';\n");
      const listed = listCursorPluginTestFiles(dir);
      assert.deepStrictEqual(listed, ['cursor-plugin/facts.test.js']);
      assert.ok(!listed.includes('cursor-plugin/.draft.test.js'), listed.join(','));
      assert.ok(!listed.includes('cursor-plugin/.test.js'), listed.join(','));
      assert.ok(!listed.includes('cursor-plugin/.hidden/sub.test.js'), listed.join(','));
      assert.strictEqual(countCursorPluginTestFiles(dir), 1);
    });
  });

  check('directory named *.test.js is not listed; nested regular files inside it are', () => {
    withTempDir(dir => {
      const testDir = path.join(dir, 'tests', 'cursor-plugin');
      const fakeDir = path.join(testDir, 'dir.test.js');
      fs.mkdirSync(fakeDir, { recursive: true });
      fs.writeFileSync(path.join(testDir, 'facts.test.js'), "'use strict';\n");
      fs.writeFileSync(path.join(fakeDir, 'inside.test.js'), "'use strict';\n");
      const listed = listCursorPluginTestFiles(dir);
      assert.ok(
        !listed.includes('cursor-plugin/dir.test.js'),
        `directory dir.test.js must not be listed, got ${listed.join(',')}`
      );
      assert.ok(
        listed.includes('cursor-plugin/dir.test.js/inside.test.js'),
        `regular file inside dir.test.js must be listed, got ${listed.join(',')}`
      );
      assert.strictEqual(countCursorPluginTestFiles(dir), listed.length);
      assert.strictEqual(countCursorPluginTestFiles(dir), 2);
      const env = testsRunnerEnv(4, dir);
      const serial = String(env.ECC_TEST_SERIAL || '').split(',').filter(Boolean);
      assert.ok(
        serial.includes('cursor-plugin/dir.test.js/inside.test.js'),
        `file inside dir.test.js must be serial, got ${env.ECC_TEST_SERIAL}`
      );
      assert.ok(
        !serial.includes('cursor-plugin/dir.test.js'),
        'directory name must not appear in ECC_TEST_SERIAL'
      );
    });
  });

  check('testsRunnerEnv auto uses safe jobs + SERIAL; jobs 1 stays sequential', () => {
    const seq = testsRunnerEnv(1, REPO_ROOT);
    assert.strictEqual(seq.ECC_TEST_JOBS, '1');
    assert.strictEqual(seq.ECC_TEST_ONLY, 'cursor-plugin');
    assert.strictEqual(seq.ECC_TEST_SERIAL, undefined);
    const auto = testsRunnerEnv(null, REPO_ROOT);
    const n = Number(auto.ECC_TEST_JOBS);
    assert.ok(n >= 1 && n <= 4, auto.ECC_TEST_JOBS);
    if (n > 1) {
      assert.ok(String(auto.ECC_TEST_SERIAL).includes('cursor-plugin/build.test.js'));
      assert.ok(String(auto.ECC_TEST_SERIAL).includes('cursor-plugin/scope-guard.test.js'));
    }
  });

  check('default tests step uses auto jobs and still strips caller ECC_TEST_*', () => {
    withTempDir(dir => {
      const reportPath = path.join(dir, 'report.json');
      fs.writeFileSync(reportPath, JSON.stringify({ counts: {}, warnings: [] }));
      let capturedEnv = null;
      const files = Array.from({ length: 9 }, (_, i) => `cursor-plugin/f${i}.test.js`);
      const runAllOut = [
        `ECC_TEST_PLAN ${JSON.stringify({ jobs: 4, files })}`,
        ...files.flatMap(f => [
          `━━━ Running ${f} ━━━`,
          '=== 1 passed, 0 failed ===',
        ]),
        `ECC_TEST_COMPLETE ${JSON.stringify({ counts: { planned: 9, attempted: 9, completed: 9, passed: 9, failed: 0 }, integrity: { ok: true, errors: [] } })}`,
      ].join('\n');
      const prev = {
        ECC_TEST_JOBS: process.env.ECC_TEST_JOBS,
        ECC_TEST_SKIP: process.env.ECC_TEST_SKIP,
        ECC_TEST_ONLY: process.env.ECC_TEST_ONLY,
        AUDIT_ROOT: process.env.AUDIT_ROOT,
      };
      process.env.ECC_TEST_JOBS = '8';
      process.env.ECC_TEST_SKIP = 'mcp';
      process.env.ECC_TEST_ONLY = 'x';
      process.env.AUDIT_ROOT = '/tmp/ecc-audit';
      try {
        const result = runVerify({
          args: {
            base: 'HEAD',
            phase: 'harness',
            skip: ['preflight', 'scope-guard', 'build', 'bundle-diff', 'facts', 'validate', 'syntax-check', 'check-links', 'audit-repo', 'audit-consumer', 'git-status'],
            allowDirty: true,
          },
          baseline: {
            bundle: {
              rules: 99, agents: 72, skills: 308, commands: 107,
              hooks: { events: 0, entries: 0 }, scripts: 41, files: 928,
            },
            audit: {
              repo: { score: 78, max: 80, knownFailures: [{ id: 'tool-command-parity' }] },
              consumer: { score: 0, max: 39 },
            },
          },
          reportJsonPath: reportPath,
          countCursorPluginTestFiles: () => 9,
          spawnNode: (script, _args, opts) => {
            const name = String(script).replace(/\\/g, '/');
            if (name.endsWith('run-all.js')) {
              capturedEnv = childEnv(opts && opts.env, {
                ECC_TEST_JOBS: '8',
                ECC_TEST_SKIP: 'mcp',
                ECC_TEST_ONLY: 'x',
                AUDIT_ROOT: '/tmp/ecc-audit',
              });
              return { status: 0, stdout: runAllOut, stderr: '', error: null };
            }
            return { status: 0, stdout: '', stderr: '', error: null };
          },
        });
        assert.ok(capturedEnv);
        assert.notStrictEqual(capturedEnv.ECC_TEST_JOBS, '8');
        assert.strictEqual(capturedEnv.ECC_TEST_ONLY, 'cursor-plugin');
        assert.strictEqual(capturedEnv.ECC_TEST_SKIP, undefined);
        assert.strictEqual(capturedEnv.AUDIT_ROOT, undefined);
        const jobsN = Number(capturedEnv.ECC_TEST_JOBS);
        assert.ok(jobsN >= 1 && jobsN <= 4, capturedEnv.ECC_TEST_JOBS);
        if (jobsN > 1) {
          assert.ok(String(capturedEnv.ECC_TEST_SERIAL || '').includes('build.test.js'));
        }
        const testsStep = result.steps.find(s => s.id === 'tests');
        assert.strictEqual(testsStep.status, 'ok', testsStep && testsStep.details);
      } finally {
        for (const [k, v] of Object.entries(prev)) {
          if (v === undefined) delete process.env[k];
          else process.env[k] = v;
        }
      }
    });
  });

  check('tests step reports failed file and disk-count mismatch', () => {
    withTempDir(dir => {
      const reportPath = path.join(dir, 'report.json');
      fs.writeFileSync(reportPath, JSON.stringify({ counts: {}, warnings: [] }));
      const files = ['cursor-plugin/a.test.js', 'cursor-plugin/b.test.js'];
      const failOut = [
        `ECC_TEST_PLAN ${JSON.stringify({ jobs: 2, files })}`,
        '━━━ Running cursor-plugin/a.test.js ━━━',
        '=== 1 passed, 0 failed ===',
        '━━━ Running cursor-plugin/b.test.js ━━━',
        '=== 0 passed, 1 failed ===',
        'FAIL: boom',
      ].join('\n');
      const result = runVerify({
        args: {
          base: 'HEAD',
          phase: 'harness',
          jobs: 2,
          skip: ['preflight', 'scope-guard', 'build', 'bundle-diff', 'facts', 'validate', 'syntax-check', 'check-links', 'audit-repo', 'audit-consumer', 'git-status'],
          allowDirty: true,
        },
        baseline: {
          bundle: {
            rules: 99, agents: 72, skills: 308, commands: 107,
            hooks: { events: 0, entries: 0 }, scripts: 41, files: 928,
          },
          audit: {
            repo: { score: 78, max: 80, knownFailures: [{ id: 'tool-command-parity' }] },
            consumer: { score: 0, max: 39 },
          },
        },
        reportJsonPath: reportPath,
        countCursorPluginTestFiles: () => 2,
        spawnNode: (script) => {
          const name = String(script).replace(/\\/g, '/');
          if (name.endsWith('run-all.js')) {
            return { status: 1, stdout: failOut, stderr: '', error: null };
          }
          return { status: 0, stdout: '', stderr: '', error: null };
        },
      });
      const testsStep = result.steps.find(s => s.id === 'tests');
      assert.strictEqual(testsStep.status, 'FAIL');
      assert.ok(/failed/.test(testsStep.details), testsStep.details);
      assert.strictEqual(result.exitCode, 1);

      const shortOut = [
        'ECC_TEST_PLAN {"jobs":2,"files":["cursor-plugin/a.test.js"]}',
        '━━━ Running cursor-plugin/a.test.js ━━━',
        '=== 1 passed, 0 failed ===',
      ].join('\n');
      const missing = runVerify({
        args: {
          base: 'HEAD',
          phase: 'harness',
          jobs: 2,
          skip: ['preflight', 'scope-guard', 'build', 'bundle-diff', 'facts', 'validate', 'syntax-check', 'check-links', 'audit-repo', 'audit-consumer', 'git-status'],
          allowDirty: true,
        },
        baseline: {
          bundle: {
            rules: 99, agents: 72, skills: 308, commands: 107,
            hooks: { events: 0, entries: 0 }, scripts: 41, files: 928,
          },
          audit: {
            repo: { score: 78, max: 80, knownFailures: [{ id: 'tool-command-parity' }] },
            consumer: { score: 0, max: 39 },
          },
        },
        reportJsonPath: reportPath,
        countCursorPluginTestFiles: () => 2,
        spawnNode: (script) => {
          const name = String(script).replace(/\\/g, '/');
          if (name.endsWith('run-all.js')) {
            return { status: 0, stdout: shortOut, stderr: '', error: null };
          }
          return { status: 0, stdout: '', stderr: '', error: null };
        },
      });
      const missStep = missing.steps.find(s => s.id === 'tests');
      assert.strictEqual(missStep.status, 'FAIL');
      assert.ok(/executed 1 ≠ disk 2/.test(missStep.details), missStep.details);
    });
  });

  check('multi-phase runs shared steps once and labels per-phase checks', () => {
    withTempDir(dir => {
      const reportPath = path.join(dir, 'report.json');
      fs.writeFileSync(reportPath, JSON.stringify({
        counts: {
          rules: 99, agents: 72, skills: 308,
          commands: { total: 107 },
          hooks: { events: 0, entries: 0 },
          scripts: 41, files: 928,
        },
        warnings: [],
      }));
      const counts = { build: 0, tests: 0, facts: 0, scope: 0, bundle: 0, validate: 0 };
      const snapDir = path.join(dir, 'mock-head-snap');
      const result = runVerify({
        args: {
          base: 'HEAD',
          phases: ['harness', 'rules'],
          jobs: 1,
          skip: ['audit-repo', 'audit-consumer', 'git-status'],
          allowDirty: true,
          fast: true,
        },
        baseline: {
          bundle: {
            rules: 99, agents: 72, skills: 308, commands: 107,
            hooks: { events: 0, entries: 0 }, scripts: 41, files: 928,
          },
          audit: {
            repo: { score: 78, max: 80, knownFailures: [{ id: 'tool-command-parity' }] },
            consumer: { score: 0, max: 39 },
          },
        },
        reportJsonPath: reportPath,
        runPreflight: () => ({ ok: true, details: 'stub', missing: [], hint: null }),
        snapshotHeadBundle: () => {
          fs.mkdirSync(path.join(snapDir, 'ecc-cursor'), { recursive: true });
          fs.writeFileSync(path.join(snapDir, 'ecc-cursor', 'stub.txt'), 'x');
          return {
            ok: true,
            bundleRoot: path.join(snapDir, 'ecc-cursor'),
            cleanup: () => fs.rmSync(snapDir, { recursive: true, force: true }),
          };
        },
        spawnNode: (script) => {
          const name = String(script).replace(/\\/g, '/');
          if (name.endsWith('scope-guard.js')) {
            counts.scope += 1;
            return { status: 0, stdout: 'summary: allowed=0 guard=0 out_of_scope=0\n', stderr: '', error: null };
          }
          if (name.endsWith('build.js')) {
            counts.build += 1;
            const later = new Date(Date.now() + 2000);
            fs.utimesSync(reportPath, later, later);
            return { status: 0, stdout: 'warnings: 0\n', stderr: '', error: null };
          }
          if (name.endsWith('validate.js')) {
            counts.validate += 1;
            return { status: 0, stdout: 'validate OK (0 warning(s))\n', stderr: '', error: null };
          }
          if (name.endsWith('check-links.js')) {
            return { status: 0, stdout: 'broken: 0\n', stderr: '', error: null };
          }
          if (name.endsWith('run-all.js')) {
            counts.tests += 1;
            const n = countCursorPluginTestFiles(REPO_ROOT);
            const files = Array.from({ length: n }, (_, i) => `cursor-plugin/f${i}.test.js`);
            const stdout = [
              `ECC_TEST_PLAN ${JSON.stringify({ jobs: 1, files })}`,
              ...files.flatMap(f => [`━━━ Running ${f} ━━━`, '=== 1 passed, 0 failed ===']),
            ].join('\n');
            return { status: 0, stdout, stderr: '', error: null };
          }
          return { status: 0, stdout: '', stderr: '', error: null };
        },
        collectBundleJsFiles: () => [],
        runSyntaxChecks: () => ({ ok: true, checked: 0, failures: [], details: 'checked 0 file(s)' }),
        runChangedJsSyntaxChecks: () => ({ ok: true, checked: 0, failures: [], details: 'checked 0 file(s)' }),
        collectDirtyPaths: () => [],
        runBundleFacts: () => {
          counts.facts += 1;
          return { ok: true, details: 'facts stub', facts: [], classes: [], frozen: [] };
        },
        runBundleDiffStep: () => {
          counts.bundle += 1;
          return {
            ok: true,
            details: '+0 -0 ~0 (mode report)',
            diff: {
              added: [],
              removed: [],
              changed: [],
              counts: { added: 0, removed: 0, changed: 0 },
              byCategory: {},
            },
          };
        },
        loadPhaseCheckModule: (id) => ({
          run: () => ({ ok: true, details: `${id} stub` }),
        }),
      });
      assert.strictEqual(counts.build, 1, 'build once');
      assert.strictEqual(counts.tests, 1, 'tests once');
      assert.strictEqual(counts.facts, 1, 'facts once');
      assert.strictEqual(counts.validate, 1, 'validate once');
      assert.strictEqual(counts.scope, 2, 'scope-guard per phase');
      assert.strictEqual(counts.bundle, 1, 'bundle-diff compute once');
      assert.deepStrictEqual(result.phases, ['harness', 'rules']);
      assert.ok(result.steps.find(s => s.id === 'scope-guard[harness]'));
      assert.ok(result.steps.find(s => s.id === 'scope-guard[rules]'));
      const bdH = result.steps.find(s => s.id === 'bundle-diff[harness]');
      const bdR = result.steps.find(s => s.id === 'bundle-diff[rules]');
      assert.ok(bdH && bdR);
      assert.strictEqual(bdH.status, 'ok', bdH.details);
      assert.strictEqual(bdR.status, 'ok', bdR.details);
      assert.ok(/mode none/.test(bdH.details), bdH.details);
      assert.ok(/mode allow/.test(bdR.details), bdR.details);
      assert.ok(result.steps.find(s => s.id === 'review-ledger[harness]'));
      assert.ok(result.steps.find(s => s.id === 'review-ledger[rules]'));
      assert.ok(result.steps.find(s => s.id === 'rules-frontmatter[rules]'));
      assert.ok(!result.steps.find(s => s.id === 'scope-guard'));
      assert.strictEqual(result.steps.filter(s => s.id === 'build').length, 1);
      assert.strictEqual(result.steps.filter(s => s.id === 'tests').length, 1);
    });
  });

  check('multi-phase FAIL if any phase policy fails; unknown phase exits 2 first', () => {
    withTempDir(dir => {
      const reportPath = path.join(dir, 'report.json');
      fs.writeFileSync(reportPath, JSON.stringify({
        counts: {
          rules: 99, agents: 72, skills: 308,
          commands: { total: 107 },
          hooks: { events: 0, entries: 0 },
          scripts: 41, files: 928,
        },
        warnings: [],
      }));
      const snapDir = path.join(dir, 'mock-head-snap');
      const result = runVerify({
        args: {
          base: 'HEAD',
          phases: ['harness', 'rules'],
          skip: ['preflight', 'scope-guard', 'facts', 'validate', 'tests', 'syntax-check', 'check-links', 'audit-repo', 'audit-consumer', 'git-status', 'review-ledger', 'rules-frontmatter'],
          allowDirty: true,
          fast: true,
        },
        baseline: {
          bundle: {
            rules: 99, agents: 72, skills: 308, commands: 107,
            hooks: { events: 0, entries: 0 }, scripts: 41, files: 928,
          },
          audit: {
            repo: { score: 78, max: 80, knownFailures: [{ id: 'tool-command-parity' }] },
            consumer: { score: 0, max: 39 },
          },
        },
        reportJsonPath: reportPath,
        snapshotHeadBundle: () => {
          fs.mkdirSync(path.join(snapDir, 'ecc-cursor'), { recursive: true });
          fs.writeFileSync(path.join(snapDir, 'ecc-cursor', 'stub.txt'), 'x');
          return {
            ok: true,
            bundleRoot: path.join(snapDir, 'ecc-cursor'),
            cleanup: () => fs.rmSync(snapDir, { recursive: true, force: true }),
          };
        },
        spawnNode: (script) => {
          const name = String(script).replace(/\\/g, '/');
          if (name.endsWith('build.js')) {
            const later = new Date(Date.now() + 2000);
            fs.utimesSync(reportPath, later, later);
            return { status: 0, stdout: 'warnings: 0\n', stderr: '', error: null };
          }
          return { status: 0, stdout: '', stderr: '', error: null };
        },
        runBundleDiffStep: () => ({
          ok: true,
          details: '+1 -0 ~0 (mode report)',
          diff: {
            added: ['skills/new.md'],
            removed: [],
            changed: [],
            counts: { added: 1, removed: 0, changed: 0 },
            byCategory: {},
          },
        }),
      });
      const bdH = result.steps.find(s => s.id === 'bundle-diff[harness]');
      const bdR = result.steps.find(s => s.id === 'bundle-diff[rules]');
      assert.strictEqual(bdH.status, 'FAIL', bdH && bdH.details);
      assert.strictEqual(bdR.status, 'FAIL', bdR && bdR.details);
      assert.strictEqual(result.ok, false);
      assert.strictEqual(result.exitCode, 1);
      assert.ok(/VERIFY: FAIL/.test(result.summary));
    });

    const unknown = runVerify({
      args: {
        phases: ['harness', 'no-such-phase'],
        skip: [...CORE_STEP_IDS],
      },
    });
    assert.strictEqual(unknown.exitCode, 2);
    assert.strictEqual(unknown.steps.length, 0);
    assert.ok(/Unknown phase/.test(unknown.error || unknown.summary));
  });

  check('multi-phase scope-guard merges GUARD FILES CHANGED under one header', () => {
    withTempDir(dir => {
      const reportPath = path.join(dir, 'report.json');
      fs.writeFileSync(reportPath, JSON.stringify({
        counts: {
          rules: 99, agents: 72, skills: 308,
          commands: { total: 107 },
          hooks: { events: 0, entries: 0 },
          scripts: 41, files: 928,
        },
        warnings: [],
      }));
      const snapDir = path.join(dir, 'mock-head-snap');
      let scopeCalls = 0;
      const result = runVerify({
        args: {
          base: 'HEAD',
          phases: ['harness', 'rules'],
          skip: ['preflight', 'build', 'bundle-diff', 'facts', 'validate', 'tests', 'syntax-check', 'check-links', 'audit-repo', 'audit-consumer', 'git-status', 'review-ledger', 'rules-frontmatter'],
          allowDirty: true,
          fast: true,
        },
        spawnNode: (script) => {
          const name = String(script).replace(/\\/g, '/');
          if (name.endsWith('scope-guard.js')) {
            scopeCalls += 1;
            const extra = scopeCalls === 1
              ? '  M\tcursor-plugin/maps/bundle-facts.json\n'
              : '  M\tcursor-plugin/maps/bundle-facts.json\n  M\tcursor-plugin/maps/scope.json\n';
            return {
              status: 0,
              stdout: `GUARD FILES CHANGED:\n${extra}\nsummary: allowed=0 guard=1 out_of_scope=0\n`,
              stderr: '',
              error: null,
            };
          }
          return { status: 0, stdout: '', stderr: '', error: null };
        },
        snapshotHeadBundle: () => {
          fs.mkdirSync(path.join(snapDir, 'ecc-cursor'), { recursive: true });
          return {
            ok: true,
            bundleRoot: path.join(snapDir, 'ecc-cursor'),
            cleanup: () => fs.rmSync(snapDir, { recursive: true, force: true }),
          };
        },
        reportJsonPath: reportPath,
      });
      const text = result.guardFilesChanged || '';
      const headers = text.match(/GUARD FILES CHANGED:/g) || [];
      assert.strictEqual(headers.length, 1, text);
      const lines = text.split(/\r?\n/).filter(l => l && l !== 'GUARD FILES CHANGED:');
      assert.deepStrictEqual(lines, [
        '  M\tcursor-plugin/maps/bundle-facts.json',
        '  M\tcursor-plugin/maps/scope.json',
      ]);
      const report = renderFullReport(result);
      assert.strictEqual((report.match(/GUARD FILES CHANGED:/g) || []).length, 1, report);
    });
  });

  check('skipping bundle-diff[harness] attributes compute ms to bundle-diff[rules]', () => {
    withTempDir(dir => {
      const reportPath = path.join(dir, 'report.json');
      fs.writeFileSync(reportPath, JSON.stringify({
        counts: {
          rules: 99, agents: 72, skills: 308,
          commands: { total: 107 },
          hooks: { events: 0, entries: 0 },
          scripts: 41, files: 928,
        },
        warnings: [],
      }));
      const snapDir = path.join(dir, 'mock-head-snap');
      const result = runVerify({
        args: {
          base: 'HEAD',
          phases: ['harness', 'rules'],
          skip: ['preflight', 'scope-guard', 'bundle-diff[harness]', 'facts', 'validate', 'tests', 'syntax-check', 'check-links', 'audit-repo', 'audit-consumer', 'git-status', 'review-ledger', 'rules-frontmatter'],
          allowDirty: true,
          fast: true,
        },
        baseline: {
          bundle: {
            rules: 99, agents: 72, skills: 308, commands: 107,
            hooks: { events: 0, entries: 0 }, scripts: 41, files: 928,
          },
          audit: {
            repo: { score: 78, max: 80, knownFailures: [{ id: 'tool-command-parity' }] },
            consumer: { score: 0, max: 39 },
          },
        },
        reportJsonPath: reportPath,
        snapshotHeadBundle: () => {
          fs.mkdirSync(path.join(snapDir, 'ecc-cursor'), { recursive: true });
          fs.writeFileSync(path.join(snapDir, 'ecc-cursor', 'stub.txt'), 'x');
          return {
            ok: true,
            bundleRoot: path.join(snapDir, 'ecc-cursor'),
            cleanup: () => fs.rmSync(snapDir, { recursive: true, force: true }),
          };
        },
        spawnNode: (script) => {
          const name = String(script).replace(/\\/g, '/');
          if (name.endsWith('build.js')) {
            const later = new Date(Date.now() + 2000);
            fs.utimesSync(reportPath, later, later);
            return { status: 0, stdout: 'warnings: 0\n', stderr: '', error: null };
          }
          return { status: 0, stdout: '', stderr: '', error: null };
        },
        runBundleDiffStep: () => {
          const start = Date.now();
          while (Date.now() - start < 20) { /* attribute measurable elapsed */ }
          return {
            ok: true,
            details: '+0 -0 ~0 (mode report)',
            diff: {
              added: [],
              removed: [],
              changed: [],
              counts: { added: 0, removed: 0, changed: 0 },
              byCategory: {},
            },
          };
        },
      });
      const bdH = result.steps.find(s => s.id === 'bundle-diff[harness]');
      const bdR = result.steps.find(s => s.id === 'bundle-diff[rules]');
      assert.ok(bdH && bdR);
      assert.strictEqual(bdH.status, 'SKIPPED');
      assert.strictEqual(bdH.ms, 0);
      assert.strictEqual(bdR.status, 'ok', bdR.details);
      assert.ok(bdR.ms >= 15, `expected compute ms on bundle-diff[rules], got ${bdR.ms}`);
    });
  });

  check('runVerify dedupes array phases and keeps phaseId/phases on string load failure', () => {
    const skip = [
      'preflight', 'scope-guard', 'build', 'bundle-diff', 'facts', 'validate',
      'tests', 'syntax-check', 'check-links', 'audit-repo', 'audit-consumer',
      'git-status', 'review-ledger',
    ];
    const dup = runVerify({
      args: { phases: ['harness', 'harness'], skip, fast: true, allowDirty: true, base: 'HEAD' },
      spawnNode: () => ({ status: 0, stdout: 'summary: allowed=0 guard=0 out_of_scope=0\n', stderr: '', error: null }),
    });
    assert.deepStrictEqual(dup.phases, ['harness']);
    assert.strictEqual(dup.phaseId, 'harness');
    const ids = dup.steps.map(s => s.id);
    assert.ok(ids.includes('scope-guard'), ids.join(','));
    assert.ok(!ids.some(id => String(id).includes('[')), ids.join(','));
    assert.strictEqual(ids.filter(id => id === 'scope-guard').length, 1);

    const unknown = runVerify({
      args: { phases: 'harness,nope', skip: [...CORE_STEP_IDS] },
    });
    assert.strictEqual(unknown.exitCode, 2);
    assert.strictEqual(unknown.phaseId, 'harness');
    assert.deepStrictEqual(unknown.phases, ['harness', 'nope']);
    const payload = verifyJsonPayload(unknown, { phases: 'harness,nope' });
    assert.strictEqual(payload.phaseId, 'harness');
    assert.deepStrictEqual(payload.phases, ['harness', 'nope']);
  });

  check('CLI --phases unknown exits 2; --phase with --phases exits 1; --jobs 0 exits 1', () => {
    const unknown = spawnSync(
      process.execPath,
      [VERIFY_CLI, '--phases', 'harness,nope', '--skip', 'preflight,scope-guard,build,facts,validate,tests,syntax-check,check-links,audit-repo,audit-consumer,git-status'],
      { cwd: REPO_ROOT, encoding: 'utf8' }
    );
    assert.strictEqual(unknown.status, 2, `stdout=${unknown.stdout}\nstderr=${unknown.stderr}`);

    const conflict = spawnSync(
      process.execPath,
      [VERIFY_CLI, '--phase', 'harness', '--phases', 'rules'],
      { cwd: REPO_ROOT, encoding: 'utf8' }
    );
    assert.strictEqual(conflict.status, 1, conflict.stderr);
    assert.ok(/Cannot combine --phase and --phases/.test(conflict.stderr), conflict.stderr);

    const badJobs = spawnSync(
      process.execPath,
      [VERIFY_CLI, '--jobs', '0'],
      { cwd: REPO_ROOT, encoding: 'utf8' }
    );
    assert.strictEqual(badJobs.status, 1, badJobs.stderr);
    assert.ok(/Invalid --jobs/.test(badJobs.stderr), badJobs.stderr);
  });

  const SINGLE_PHASE_JSON_KEYS = [
    'ok',
    'exitCode',
    'phaseId',
    'base',
    'totalMs',
    'steps',
    'summary',
    'guardFilesChanged',
    'factsReport',
    'factsHits',
    'error',
  ];
  const JSON_SKIP = [
    'preflight',
    'build',
    'facts',
    'validate',
    'tests',
    'syntax-check',
    'check-links',
    'audit-repo',
    'audit-consumer',
    'git-status',
  ].join(',');

  check('CLI --phase harness --json keeps original keys and omits phases', () => {
    const result = spawnSync(
      process.execPath,
      [VERIFY_CLI, '--phase', 'harness', '--json', '--skip', JSON_SKIP, '--allow-dirty', '--fast'],
      { cwd: REPO_ROOT, encoding: 'utf8' }
    );
    const doc = JSON.parse(result.stdout);
    assert.deepStrictEqual(Object.keys(doc), SINGLE_PHASE_JSON_KEYS);
    assert.strictEqual(Object.prototype.hasOwnProperty.call(doc, 'phases'), false);
    assert.strictEqual(doc.phaseId, 'harness');
  });

  check('CLI --phases harness,rules --json includes phases ids', () => {
    const result = spawnSync(
      process.execPath,
      [VERIFY_CLI, '--phases', 'harness,rules', '--json', '--skip', JSON_SKIP, '--allow-dirty', '--fast'],
      { cwd: REPO_ROOT, encoding: 'utf8' }
    );
    const doc = JSON.parse(result.stdout);
    assert.deepStrictEqual(doc.phases, ['harness', 'rules']);
    assert.ok(Object.keys(doc).includes('phases'));
  });

  check('CLI --phases harness keeps unlabeled step ids and JSON phases', () => {
    const result = spawnSync(
      process.execPath,
      [VERIFY_CLI, '--phases', 'harness', '--json', '--skip', JSON_SKIP, '--allow-dirty', '--fast'],
      { cwd: REPO_ROOT, encoding: 'utf8' }
    );
    const doc = JSON.parse(result.stdout);
    assert.deepStrictEqual(doc.phases, ['harness']);
    const ids = (doc.steps || []).map(s => s.id);
    assert.ok(ids.includes('scope-guard'), ids.join(','));
    assert.ok(ids.includes('bundle-diff'), ids.join(','));
    assert.ok(ids.includes('review-ledger'), ids.join(','));
    assert.ok(!ids.some(id => String(id).includes('[')), ids.join(','));
  });

  check('bundle-diff SKIPPED when build step skipped', () => {
    const result = runVerify({
      args: {
        base: 'HEAD',
        phase: 'harness',
        skip: ['preflight', 'scope-guard', 'build', 'facts', 'validate', 'tests', 'syntax-check', 'check-links', 'audit-repo', 'audit-consumer', 'git-status'],
        fast: true,
        allowDirty: true,
      },
      runPreflight: () => ({ ok: true, details: 'stub', missing: [], hint: null }),
      spawnNode: () => ({ status: 0, stdout: '', stderr: '', error: null }),
      runBundleDiffStep: () => {
        throw new Error('bundle-diff must not run when build skipped');
      },
    });
    const bd = result.steps.find(s => s.id === 'bundle-diff');
    assert.strictEqual(bd.status, 'SKIPPED');
    assert.strictEqual(bd.details, 'build skipped');
    assert.strictEqual(bd.countsAsFail, false);
  });

  check('bundle-diff skipped when build FAILs (no comparison)', () => {
    withTempDir(dir => {
      const reportPath = path.join(dir, 'report.json');
      fs.writeFileSync(reportPath, JSON.stringify({ counts: {}, warnings: [1] }));
      const result = runVerify({
        args: {
          base: 'HEAD',
          phase: 'harness',
          skip: ['preflight', 'scope-guard', 'facts', 'validate', 'tests', 'syntax-check', 'check-links', 'audit-repo', 'audit-consumer', 'git-status'],
          allowDirty: true,
          fast: true,
        },
        baseline: {
          bundle: {
            rules: 99, agents: 72, skills: 308, commands: 107,
            hooks: { events: 0, entries: 0 }, scripts: 41, files: 928,
          },
          audit: {
            repo: { score: 78, max: 80, knownFailures: [{ id: 'tool-command-parity' }] },
            consumer: { score: 0, max: 39 },
          },
        },
        reportJsonPath: reportPath,
        spawnNode: (script) => {
          const name = String(script).replace(/\\/g, '/');
          if (name.endsWith('build.js')) {
            return { status: 1, stdout: '', stderr: 'build failed', error: null };
          }
          return { status: 0, stdout: '', stderr: '', error: null };
        },
        runBundleDiffStep: (ctx) => {
          if (ctx.buildOk) {
            throw new Error('bundle-diff must not compare when build failed');
          }
          return require('../../scripts/lib/cursor-plugin/bundle-diff').runBundleDiffStep(ctx);
        },
      });
      const bd = result.steps.find(s => s.id === 'bundle-diff');
      assert.ok(bd);
      assert.strictEqual(bd.status, 'FAIL');
      assert.strictEqual(bd.details, 'build failed, bundle-diff not run');
    });
  });

  check('build crash ENOTEMPTY → FAIL text without stack, no snapshot', () => {
    const err = new Error("ENOTEMPTY: directory not empty, rm '/x'");
    err.stack = `${err.message}\n    at Object.rmSync (node:fs:1:1)\n    at build (build.js:1012:3)`;
    let snapped = false;
    const stderr = [
      'node:fs:1241',
      "Error: ENOTEMPTY: directory not empty, rm '/x'",
      '    at Object.rmSync (node:fs:1241:18)',
    ].join('\n');
    const run = (spawnNode) => runVerify({
      args: {
        base: 'HEAD',
        phase: 'harness',
        skip: ['preflight', 'scope-guard', 'facts', 'validate', 'tests', 'syntax-check', 'check-links', 'audit-repo', 'audit-consumer', 'git-status'],
        allowDirty: true,
        fast: true,
      },
      spawnNode,
      snapshotHeadBundle: () => {
        snapped = true;
        return { ok: true, cleanup() {} };
      },
      runBundleDiffStep: (ctx) => {
        if (ctx.buildOk) throw new Error('bundle-diff must not compare when build crashed');
        return require('../../scripts/lib/cursor-plugin/bundle-diff').runBundleDiffStep(ctx);
      },
    });
    const thrown = run((script) => {
      if (String(script).replace(/\\/g, '/').endsWith('build.js')) throw err;
      return { status: 0, stdout: '', stderr: '', error: null };
    });
    const build = thrown.steps.find(s => s.id === 'build');
    assert.strictEqual(build.status, 'FAIL');
    assert.ok(build.details.includes('build failed'), build.details);
    assert.ok(build.details.includes('parallel'), build.details);
    assert.ok(!build.details.includes('    at '), build.details);
    assert.strictEqual(snapped, false);
    assert.strictEqual(
      thrown.steps.find(s => s.id === 'bundle-diff').details,
      'build failed, bundle-diff not run'
    );
    const crashed = run(() => ({ status: 1, stdout: '', stderr, error: null }));
    const build2 = crashed.steps.find(s => s.id === 'build');
    assert.strictEqual(build2.status, 'FAIL');
    assert.ok(build2.details.includes('build failed'), build2.details);
    assert.ok(build2.details.includes('parallel'), build2.details);
    assert.ok(!build2.details.includes('    at '), build2.details);
    assert.strictEqual(snapped, false);
  });

  check('--skip tests yields exit 1 and SKIPPED in SUMMARY (mocked runners)', () => {
    withTempDir(dir => {
      const reportPath = path.join(dir, 'report.json');
      fs.writeFileSync(reportPath, JSON.stringify({
        counts: {
          rules: 99,
          agents: 72,
          skills: 308,
          commands: { total: 107 },
          hooks: { events: 0, entries: 0 },
          scripts: 41,
          files: 928,
        },
        warnings: [],
      }));
      const baseline = {
        bundle: {
          rules: 99,
          agents: 72,
          skills: 308,
          commands: 107,
          hooks: { events: 0, entries: 0 },
          scripts: 41,
          files: 928,
        },
        audit: {
          repo: { score: 78, max: 80, knownFailures: [{ id: 'tool-command-parity', reason: 'upstream' }] },
          consumer: { score: 0, max: 39 },
        },
      };
      const snapDir = path.join(dir, 'mock-head-snap');
      const result = runVerify({
        args: {
          base: 'HEAD',
          phase: 'harness',
          skip: ['tests'],
          fast: true,
          allowDirty: true,
        },
        baseline,
        reportJsonPath: reportPath,
        runPreflight: () => ({ ok: true, details: 'stub', missing: [], hint: null }),
        snapshotHeadBundle: () => {
          fs.mkdirSync(path.join(snapDir, 'ecc-cursor'), { recursive: true });
          fs.writeFileSync(path.join(snapDir, 'ecc-cursor', 'stub.txt'), 'x');
          return {
            ok: true,
            bundleRoot: path.join(snapDir, 'ecc-cursor'),
            cleanup: () => fs.rmSync(snapDir, { recursive: true, force: true }),
          };
        },
        spawnNode: (script) => {
          const name = String(script).replace(/\\/g, '/');
          if (name.endsWith('scope-guard.js')) {
            return { status: 0, stdout: 'summary: allowed=0 guard=0 out_of_scope=0\n', stderr: '', error: null };
          }
          if (name.endsWith('build.js')) {
            const later = new Date(Date.now() + 2000);
            fs.utimesSync(reportPath, later, later);
            return { status: 0, stdout: 'warnings: 0\n', stderr: '', error: null };
          }
          if (name.endsWith('validate.js')) {
            return { status: 0, stdout: 'validate OK (0 warning(s))\n', stderr: '', error: null };
          }
          if (name.endsWith('check-links.js')) {
            return { status: 0, stdout: 'broken: 0\n', stderr: '', error: null };
          }
          if (name.endsWith('harness-audit.js')) {
            return {
              status: 0,
              stdout: JSON.stringify({
                overall_score: 78,
                max_score: 80,
                checks: [{ id: 'tool-command-parity', pass: false }],
              }),
              stderr: '',
              error: null,
            };
          }
          if (name.endsWith('run-all.js')) {
            assert.fail('tests step should have been skipped');
          }
          return { status: 0, stdout: '', stderr: '', error: null };
        },
        collectBundleJsFiles: () => [],
        collectChangedJsFiles: () => [],
        runSyntaxChecks: () => ({ ok: true, checked: 0, failures: [], details: 'checked 0 file(s)' }),
        runChangedJsSyntaxChecks: () => ({ ok: true, checked: 0, failures: [], details: 'checked 0 file(s)' }),
        collectDirtyPaths: () => [],
        runBundleDiffStep: () => ({
          ok: true,
          details: '+0 -0 ~0 (mode none)',
        }),
      });
      assert.ok(!fs.existsSync(snapDir));
      const headTmp = fs.readdirSync(os.tmpdir()).filter(
        n => n.startsWith(`ecc-bundle-head-${process.pid}`)
      );
      assert.strictEqual(headTmp.length, 0);
      assert.strictEqual(result.exitCode, 1);
      assert.ok(result.summary.includes('| tests | SKIPPED |'));
      assert.ok(/VERIFY: FAIL/.test(result.summary));
      const testsStep = result.steps.find(s => s.id === 'tests');
      assert.ok(testsStep);
      assert.strictEqual(testsStep.status, 'SKIPPED');
      assert.strictEqual(testsStep.countsAsFail, true);
    });
  });

  check('runVerify removes a dead-pid orphan head dir when steps are skipped', () => {
    const full = '/tmp/ecc-bundle-head-2147483646-verify-orphan';
    fs.rmSync(full, { recursive: true, force: true });
    fs.mkdirSync(full, { recursive: true });
    try {
      const result = runVerify({
        args: { skip: [...CORE_STEP_IDS], base: 'nosuchref-orphan-verify' },
      });
      assert.ok(!fs.existsSync(full), 'orphan head dir removed');
      assert.ok(result.summary.includes('## SUMMARY'));
    } finally {
      fs.rmSync(full, { recursive: true, force: true });
    }
  });

  check('runVerify keeps going when orphan prune throws', () => {
    let pruned = false;
    let result;
    try {
      result = runVerify({
        args: { skip: [...CORE_STEP_IDS] },
        pruneOrphanBundleTempDirs() {
          pruned = true;
          throw new Error('PRUNE_BOOM');
        },
      });
    } catch (err) {
      assert.fail(`prune error escaped: ${err.message}`);
    }
    assert.strictEqual(pruned, true);
    assert.ok(result.summary.includes('## SUMMARY'));
  });

  console.log(`\nPassed: ${passed}, Failed: ${failed}`);
  return failed === 0 ? 0 : 1;
}

if (require.main === module) {
  process.exitCode = runTests();
}

module.exports = { runTests };
