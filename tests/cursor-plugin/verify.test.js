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
  loadPhaseProfile,
  PhaseLoadError,
  compareBundleCounts,
  compareAudit,
  runPreflight,
  parseValidateOutput,
  parseTestRunnerOutput,
  parseBuildStdout,
  formatSummaryBlock,
  resolvePhaseScope,
  runVerify,
  BUILD_RUNTIME_MODULES,
} = require('../../scripts/lib/cursor-plugin/verify');
const { loadScope } = require('../../scripts/lib/cursor-plugin/scope');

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

  check('compareBundleCounts match', () => {
    const baseline = {
      rules: 99, agents: 72, skills: 308, commands: 107, hooks: 0, scripts: 41, files: 928,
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
  });

  check('compareBundleCounts reports было → стало', () => {
    const baseline = {
      rules: 99, agents: 72, skills: 308, commands: 107, hooks: 0, scripts: 41, files: 928,
    };
    const actual = {
      rules: 100,
      agents: 72,
      skills: 308,
      commands: { total: 107 },
      hooks: { events: 0 },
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

  check('compareAudit notes disappeared known failure', () => {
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
    assert.strictEqual(cmp.ok, true);
    assert.ok(cmp.notes.some(n => /обнови baseline/.test(n)));
    assert.ok(cmp.notes.some(n => /tool-command-parity/.test(n)));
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
  });

  check('parseTestRunnerOutput extracts passed/failed/files', () => {
    const stdout = [
      'ECC_TEST_PLAN {"jobs":1,"files":["cursor-plugin/a.test.js","cursor-plugin/b.test.js"]}',
      'Passed: 10, Failed: 0',
      'ECC_TEST_COMPLETE {"counts":{"planned":2,"attempted":2,"completed":2,"passed":2,"failed":0},"integrity":{"ok":true,"errors":[]}}',
    ].join('\n');
    const parsed = parseTestRunnerOutput(stdout, '');
    assert.strictEqual(parsed.passed, 10);
    assert.strictEqual(parsed.failed, 0);
    assert.strictEqual(parsed.files, 2);
  });

  check('parseBuildStdout reads warnings', () => {
    const parsed = parseBuildStdout('  warnings: 0\n  files: 928\n');
    assert.strictEqual(parsed.warnings, 0);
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
    const result = spawnSync(process.execPath, [VERIFY_CLI, '--phase', 'nope', '--skip', 'preflight,scope-guard,build,validate,tests,syntax-check,check-links,audit-repo,audit-consumer,git-status'], {
      cwd: REPO_ROOT,
      encoding: 'utf8',
    });
    assert.strictEqual(result.status, 2, `stdout=${result.stdout}\nstderr=${result.stderr}`);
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
          rules: 99, agents: 72, skills: 308, commands: 107, hooks: 0, scripts: 41, files: 928,
        },
        audit: {
          repo: { score: 78, max: 80, knownFailures: [{ id: 'tool-command-parity', reason: 'upstream' }] },
          consumer: { score: 0, max: 39 },
        },
      };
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
        spawnNode: (script) => {
          const name = String(script).replace(/\\/g, '/');
          if (name.endsWith('scope-guard.js')) {
            return { status: 0, stdout: 'summary: allowed=0 guard=0 out_of_scope=0\n', stderr: '', error: null };
          }
          if (name.endsWith('build.js')) {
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
        collectDirtyPaths: () => [],
      });
      assert.strictEqual(result.exitCode, 1);
      assert.ok(result.summary.includes('| tests | SKIPPED |'));
      assert.ok(/VERIFY: FAIL/.test(result.summary));
      const testsStep = result.steps.find(s => s.id === 'tests');
      assert.ok(testsStep);
      assert.strictEqual(testsStep.status, 'SKIPPED');
      assert.strictEqual(testsStep.countsAsFail, true);
    });
  });

  console.log(`\nPassed: ${passed}, Failed: ${failed}`);
  return failed === 0 ? 0 : 1;
}

if (require.main === module) {
  process.exitCode = runTests();
}

module.exports = { runTests };
