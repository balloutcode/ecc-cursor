/**
 * Strict foreign-platform gate for the built everything-grok-build bundle.
 *
 * Run with: node tests/cursor-plugin/foreign-platform.test.js
 */

'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const REPO_ROOT = path.resolve(__dirname, '..', '..');
const OUT_ROOT = path.join(REPO_ROOT, 'build', 'cursor-plugin', 'everything-grok-build');
const ALLOWLIST_PATH = path.join(REPO_ROOT, 'cursor-plugin', 'maps', 'foreign-platform-allowlist.json');
const TOKENS = ['.claude', '.codex', '.hermes', '.opencode', 'claude code', 'claude.md'];

let passed = 0;
let failed = 0;

function test(name, fn) {
  try {
    fn();
    console.log(`  PASS: ${name}`);
    passed += 1;
  } catch (err) {
    console.log(`  FAIL: ${name}`);
    console.log(`    Error: ${err.message}`);
    failed += 1;
  }
}

function ensureBuild() {
  const built = spawnSync(process.execPath, [path.join('scripts', 'cursor-plugin', 'build.js')], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
    timeout: 120000,
  });
  assert.strictEqual(built.status, 0, built.stderr || built.stdout);
}

function walkFiles(root, acc = []) {
  for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
    const full = path.join(root, entry.name);
    if (entry.isDirectory()) walkFiles(full, acc);
    else if (entry.isFile()) acc.push(full);
  }
  return acc;
}

function readText(file) {
  const buf = fs.readFileSync(file);
  if (buf.includes(0)) return null;
  const text = buf.toString('utf8');
  if (Buffer.from(text, 'utf8').compare(buf) !== 0) return null;
  return text;
}

function foundTokens(text) {
  const lower = String(text || '').toLowerCase();
  return TOKENS.filter(token => lower.includes(token));
}

function runTests() {
  console.log('\n=== cursor-plugin foreign-platform allowlist tests ===\n');
  ensureBuild();

  const allowlist = JSON.parse(fs.readFileSync(ALLOWLIST_PATH, 'utf8'));

  test('allowlist is empty: 0 exceptions for foreign-platform tokens', () => {
    assert.strictEqual(allowlist.version, 1);
    assert.ok(typeof allowlist.comment === 'string' && allowlist.comment.length > 20);
    assert.deepStrictEqual(allowlist.tokens, ['.claude', '.codex', '.hermes', '.opencode', 'Claude Code', 'CLAUDE.md']);
    assert.deepStrictEqual(allowlist.allowedFiles, []);
    assert.strictEqual((allowlist.allowedFiles || []).length, 0);
  });

  test('every bundle file has 0 foreign-platform token matches', () => {
    const hits = [];
    for (const file of walkFiles(OUT_ROOT)) {
      const rel = path.relative(OUT_ROOT, file).split(path.sep).join('/');
      const pathTokens = foundTokens(rel);
      const text = readText(file);
      const textTokens = text == null ? [] : foundTokens(text);
      const tokens = [...new Set([...pathTokens, ...textTokens])];
      if (tokens.length) hits.push(`${rel}: ${tokens.join(', ')}`);
    }
    assert.deepStrictEqual(hits, []);
  });

  test('council-multi-model and migrate-homunculus.sh are absent from the built bundle', () => {
    assert.ok(!fs.existsSync(path.join(OUT_ROOT, 'skills', 'council-multi-model')));
    assert.ok(!fs.existsSync(path.join(OUT_ROOT, 'skills', 'continuous-learning-v2', 'scripts', 'migrate-homunculus.sh')));
    const hits = [];
    for (const file of walkFiles(OUT_ROOT)) {
      const rel = path.relative(OUT_ROOT, file).split(path.sep).join('/');
      const text = readText(file) || '';
      if (/council-multi-model|review-with-codex/.test(`${rel}\n${text}`)) hits.push(rel);
    }
    assert.deepStrictEqual(hits, []);
  });

  test('built package.json has no opencode or codex keywords or @opencode-ai/plugin', () => {
    const pkg = JSON.parse(fs.readFileSync(path.join(OUT_ROOT, 'package.json'), 'utf8'));
    assert.ok(!/Codex|OpenCode|Gemini/.test(pkg.description || ''), pkg.description);
    assert.ok(!(pkg.keywords || []).includes('opencode'));
    assert.ok(!(pkg.keywords || []).includes('codex'));
    const depBlob = JSON.stringify({
      dependencies: pkg.dependencies || {},
      devDependencies: pkg.devDependencies || {},
      optionalDependencies: pkg.optionalDependencies || {},
      peerDependencies: pkg.peerDependencies || {},
    });
    assert.ok(!depBlob.includes('@opencode-ai/plugin'), depBlob);
  });

  test('built instinct-cli.py compiles and harness-audit.js parses', () => {
    const instinct = path.join(OUT_ROOT, 'skills', 'continuous-learning-v2', 'scripts', 'instinct-cli.py');
    const compiled = spawnSync('python3', ['-m', 'py_compile', instinct], { encoding: 'utf8' });
    assert.strictEqual(compiled.status, 0, compiled.stderr || compiled.stdout);
    const audit = path.join(OUT_ROOT, 'scripts', 'harness-audit.js');
    const checked = spawnSync(process.execPath, ['--check', audit], { encoding: 'utf8' });
    assert.strictEqual(checked.status, 0, checked.stderr || checked.stdout);
    const instinctText = fs.readFileSync(instinct, 'utf8');
    const auditText = fs.readFileSync(audit, 'utf8');
    assert.ok(!/\.claude/i.test(instinctText), instinctText);
    assert.ok(!/\.opencode/i.test(auditText) && !/OpenCode/.test(auditText), auditText);
  });

  test('search-first has zero .codex references', () => {
    const text = fs.readFileSync(path.join(OUT_ROOT, 'skills', 'search-first', 'SKILL.md'), 'utf8');
    assert.ok(!/\.codex/i.test(text), text);
    assert.ok(text.includes('ls ~/.cursor/skills ~/.cursor/plugins/local/everything-grok-build/skills'), text);
  });

  test('token-card has zero .claude and Claude Code references', () => {
    const text = fs.readFileSync(path.join(OUT_ROOT, 'skills', 'token-card', 'SKILL.md'), 'utf8');
    assert.ok(!/\.claude/i.test(text), text);
    assert.ok(!/Claude Code/i.test(text), text);
  });

  console.log(`\n=== ${passed} passed, ${failed} failed ===\n`);
  process.exit(failed ? 1 : 0);
}

runTests();
