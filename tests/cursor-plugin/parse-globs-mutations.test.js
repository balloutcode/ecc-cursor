/**
 * Mutation tests for parseGlobsField (phase 5.1 fix 2).
 * Run: node tests/cursor-plugin/parse-globs-mutations.test.js
 */

const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const REPO_ROOT = path.resolve(__dirname, '..', '..');
const RULES_JS = path.join(REPO_ROOT, 'scripts', 'lib', 'cursor-plugin', 'rules.js');
const PHASE_CHECK = path.join(REPO_ROOT, 'scripts', 'lib', 'cursor-plugin', 'phase-checks', 'review-ledger.js');

function runHarness(sourcePath) {
  const script = `
    const R = require(${JSON.stringify(sourcePath)});
    const assert = require('assert');
    const errors = [];
    function check(name, fn) {
      try { fn(); } catch (e) { errors.push(name + ': ' + e.message); }
    }
    check('block', () => {
      assert.deepStrictEqual(R.parseGlobsField('globs:\\n  - a\\n  - b'), ['a', 'b']);
    });
    check('flow', () => {
      assert.deepStrictEqual(R.parseGlobsField('globs: ["x"]'), ['x']);
    });
    check('csv', () => {
      assert.deepStrictEqual(R.parseGlobsField('globs: a, b'), ['a', 'b']);
    });
    check('brace', () => {
      assert.deepStrictEqual(R.parseGlobsField('globs: **/*.{ts,tsx}, z'), ['**/*.{ts,tsx}', 'z']);
    });
    check('quote-inline', () => {
      assert.deepStrictEqual(R.parseGlobsField('globs: "a # b"'), ['a # b']);
    });
    check('comment-space', () => {
      assert.deepStrictEqual(R.parseGlobsField('globs: a, b # c'), ['a', 'b']);
    });
    check('hash-in-glob', () => {
      assert.deepStrictEqual(R.parseGlobsField('globs: a#b, c'), ['a#b', 'c']);
    });
    check('blank-block', () => {
      assert.deepStrictEqual(R.parseGlobsField('globs:\\n  - a\\n\\n  - b'), ['a', 'b']);
    });
    check('reserved-null', () => {
      assert.throws(() => R.parseGlobsField('globs: null'), /invalid glob scalar/);
    });
    check('invalid-quoted-pair', () => {
      assert.throws(() => R.parseGlobsField('globs: "a", "b"'), /globs:/);
    });
    check('invalid-flow-gap', () => {
      assert.throws(() => R.parseGlobsField('globs: ["a" "b"]'), /globs:/);
    });
    check('bom', () => {
      assert.deepStrictEqual(R.parseGlobsField('\\uFEFFglobs: ["z"]'), ['z']);
    });
    check('quoted-null-glob', () => {
      assert.deepStrictEqual(R.parseGlobsField('globs: "null"'), ['null']);
    });
    check('empty-comma', () => {
      assert.throws(() => R.parseGlobsField('globs: a,,b'), /empty comma-separated/);
    });
    if (errors.length) {
      console.error(errors.join('\\n'));
      process.exit(1);
    }
    process.exit(0);
  `;
  return spawnSync(process.execPath, ['-e', script], { encoding: 'utf8', cwd: REPO_ROOT });
}

const mutations = [
  { id: 'bom-strip', find: ".replace(/^\\uFEFF/, '')", replace: '.replace(/^\\uFEFF/, "X") /*mut*/' },
  { id: 'useYaml-always-false', find: 'if (useYaml) {', replace: 'if (false && useYaml) {' },
  { id: 'fromFlow-always-false', find: 'const fromFlow = rest.startsWith', replace: 'const fromFlow = false && rest.startsWith' },
  { id: 'yaml-schema-remove', find: '{ schema: YAML_GLOBS_SCHEMA }', replace: '{ } /*mut*/' },
  { id: 'comment-strip-disable', find: "const idx = value.indexOf(' #');", replace: "const idx = -1; /*mut*/" },
  { id: 'reserved-always-false', find: 'if (isReservedUnquotedGlobScalar(part))', replace: 'if (false && isReservedUnquotedGlobScalar(part))' },
  { id: 'brace-depth-ignore', find: "if (c === '{') depth += 1;", replace: "if (false && c === '{') depth += 1;" },
  { id: 'fragment-stop-never', find: 'if (j > keyIdx && line.trim() !== \'\' && !/^[\\s]/.test(line)) break;', replace: 'if (false && j > keyIdx && line.trim() !== \'\' && !/^[\\s]/.test(line)) break;' },
  { id: 'finalize-empty-skip', find: 'if (!items.length) globsFieldError(key, \'empty value\');', replace: 'if (false && !items.length) globsFieldError(key, \'empty value\');' },
  { id: 'empty-string-array-allow', find: "if (el === '') globsFieldError(key, emptyInArray);", replace: "if (false && el === '') globsFieldError(key, emptyInArray);" },
  { id: 'tab-normalize-skip', find: 'line.replace(/\\t/g, \'  \')', replace: 'line /*mut*/' },
  { id: 'yaml-catch-rethrow-generic', find: 'globsFieldError(key, msg);', replace: 'throw e; /*mut*/' },
];

function mutantPhaseCheckSource() {
  const src = fs.readFileSync(PHASE_CHECK, 'utf8');
  return src.replace(
    ': String(err)).split',
    ": 'mutant').split"
  );
}

function runMutations() {
  const base = fs.readFileSync(RULES_JS, 'utf8');
  const baseline = runHarness(RULES_JS);
  assert.strictEqual(baseline.status, 0, `baseline harness failed:\\n${baseline.stderr}\\n${baseline.stdout}`);

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ecc-parse-globs-mut-'));
  const results = [];
  try {
    for (const mut of mutations) {
      if (!base.includes(mut.find)) {
        throw new Error(`mutation anchor missing: ${mut.id}`);
      }
      const mutated = base.replace(mut.find, mut.replace);
      const hash = crypto.createHash('sha256').update(mutated).digest('hex').slice(0, 12);
      const mutPath = path.join(tmpDir, `rules-${mut.id}-${hash}.js`);
      fs.writeFileSync(mutPath, mutated);
      const r = runHarness(mutPath);
      results.push({ id: mut.id, killed: r.status !== 0, status: r.status });
    }

    const phaseMutPath = path.join(tmpDir, 'review-ledger-phase-mut.js');
    fs.writeFileSync(phaseMutPath, mutantPhaseCheckSource());
    const phaseSrc = fs.readFileSync(PHASE_CHECK, 'utf8');
    if (!phaseSrc.includes('err instanceof Error && err.message')) {
      throw new Error('phase-check mutation anchor missing');
    }
    const phaseScriptBody = phasePath => `
      const path = require('path');
      const repoRoot = ${JSON.stringify(REPO_ROOT)};
      const ledgerPath = path.join(repoRoot, 'scripts/lib/cursor-plugin/review-ledger.js');
      const ledger = require(ledgerPath);
      ledger.loadLedger = () => { const e = new Error(); e.message = ''; throw e; };
      const phasePath = ${JSON.stringify(phasePath)};
      delete require.cache[phasePath];
      delete require.cache[require.resolve(phasePath)];
      const phase = require(phasePath);
      const outcome = phase.run({ repoRoot });
      const assert = require('assert');
      assert.strictEqual(outcome.ok, false);
      assert.strictEqual(outcome.details, 'Error');
    `;
    const phaseRun = spawnSync(process.execPath, ['-e', phaseScriptBody(PHASE_CHECK)], {
      encoding: 'utf8',
      cwd: REPO_ROOT,
    });
    assert.strictEqual(phaseRun.status, 0, `phase baseline failed: ${phaseRun.stderr}`);
    const phaseMutRun = spawnSync(process.execPath, ['-e', phaseScriptBody(phaseMutPath)], {
      encoding: 'utf8',
      cwd: REPO_ROOT,
    });
    results.push({
      id: 'phase-check-empty-message',
      killed: phaseMutRun.status !== 0,
      status: phaseMutRun.status,
    });
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }

  const survivors = results.filter(r => !r.killed);
  console.log('\n=== parseGlobsField mutation matrix ===\n');
  for (const r of results) {
    console.log(`  ${r.killed ? 'KILLED' : 'SURVIVED'}: ${r.id}`);
  }
  const killed = results.length - survivors.length;
  console.log(`\n=== ${killed} killed, ${survivors.length} survived ===\n`);
  if (survivors.length) {
    console.error('Survivors:', survivors.map(s => s.id).join(', '));
    console.log(`\n=== 0 passed, ${survivors.length} failed ===\n`);
    process.exit(1);
  }
  console.log(`\n=== ${killed} passed, 0 failed ===\n`);
}

runMutations();