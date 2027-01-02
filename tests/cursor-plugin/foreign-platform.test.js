/**
 * Strict foreign-platform allowlist for the built everything-grok-build bundle.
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
const TOKENS = ['.claude', '.codex', '.hermes', '.opencode', 'claude code'];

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
  const allowed = new Map();
  for (const entry of allowlist.files || []) {
    allowed.set(entry.path, new Set((entry.tokens || []).map(token => String(token).toLowerCase())));
  }

  test('allowlist is documented, minimal, and omits search-first and token-card', () => {
    assert.strictEqual(allowlist.version, 1);
    assert.ok(typeof allowlist.comment === 'string' && allowlist.comment.length > 20);
    assert.deepStrictEqual(allowlist.tokens, ['.claude', '.codex', '.hermes', '.opencode', 'Claude Code']);
    const paths = [...allowed.keys()].sort();
    assert.deepStrictEqual(paths, [
      'scripts/harness-audit.js',
      'skills/continuous-learning-v2/SKILL.md',
      'skills/continuous-learning-v2/scripts/instinct-cli.py',
      'skills/continuous-learning-v2/scripts/migrate-homunculus.sh',
      'skills/workspace-surface-audit/SKILL.md',
    ]);
    assert.ok(!allowed.has('skills/search-first/SKILL.md'));
    assert.ok(!allowed.has('skills/token-card/SKILL.md'));
  });

  test('every bundle file stays inside the foreign-platform allowlist', () => {
    const hits = [];
    for (const file of walkFiles(OUT_ROOT)) {
      const rel = path.relative(OUT_ROOT, file).split(path.sep).join('/');
      const pathTokens = foundTokens(rel);
      const text = readText(file);
      const textTokens = text == null ? [] : foundTokens(text);
      const tokens = [...new Set([...pathTokens, ...textTokens])];
      if (!tokens.length) continue;
      const allowedTokens = allowed.get(rel);
      if (!allowedTokens) {
        hits.push(`${rel}: ${tokens.join(', ')}`);
        continue;
      }
      for (const token of tokens) {
        if (!allowedTokens.has(token)) hits.push(`${rel}: unexpected ${token}`);
      }
    }
    assert.deepStrictEqual(hits, []);
  });

  test('allowlisted files still contain the tokens they are allowed to keep', () => {
    for (const [rel, tokens] of allowed) {
      const file = path.join(OUT_ROOT, rel);
      assert.ok(fs.existsSync(file), `allowlisted file missing: ${rel}`);
      const text = readText(file) || '';
      const present = new Set(foundTokens(`${rel}\n${text}`));
      for (const token of tokens) {
        assert.ok(present.has(token), `${rel} no longer contains allowlisted token ${token}`);
      }
    }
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
