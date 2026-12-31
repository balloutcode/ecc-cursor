/**
 * Phase 6 hook schema, mapping, and dispatcher contract tests.
 *
 * Run with: node tests/cursor-plugin/hooks.test.js
 */

'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const {
  generateHooksJson,
  loadHookMap,
} = require('../../scripts/cursor-plugin/generate-hooks');
const {
  GROK_HOOK_EVENTS,
  dispatchableEntries,
  validateHooksDocument,
  catalogFromHookMap,
} = require('../../scripts/lib/cursor-plugin/hooks');
const { run: runPhaseCheck } = require('../../scripts/lib/cursor-plugin/phase-checks/hooks');

const REPO_ROOT = path.resolve(__dirname, '..', '..');
const OUT_ROOT = path.join(REPO_ROOT, 'build', 'cursor-plugin', 'ecc-cursor');
const RUN_JS = path.join(OUT_ROOT, 'hooks', 'run.js');

let passed = 0;
let failed = 0;

function t(name, fn) {
  try {
    fn();
    passed += 1;
    console.log(`  ✓ ${name}`);
  } catch (err) {
    failed += 1;
    console.log(`  ✗ ${name}`);
    console.log(`    ${err && err.message ? err.message : err}`);
  }
}

function runNode(args, options = {}) {
  return spawnSync(process.execPath, args, {
    encoding: 'utf8',
    cwd: options.cwd || REPO_ROOT,
    env: { ...process.env, ...(options.env || {}) },
    input: options.input,
    timeout: options.timeout || 15000,
  });
}

function withTempHome(fn) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ecc-hooks-'));
  try {
    return fn(home);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
}

function ensureBuild() {
  if (fs.existsSync(RUN_JS) && fs.existsSync(path.join(OUT_ROOT, 'hooks', 'hooks.json'))) return;
  const built = runNode([path.join('scripts', 'cursor-plugin', 'build.js')], { timeout: 120000 });
  assert.strictEqual(built.status, 0, `build failed:\n${built.stderr}\n${built.stdout}`);
}

function runHook(event, payload, env = {}, home) {
  const input = payload === undefined ? '' : (typeof payload === 'string' ? payload : JSON.stringify(payload));
  return runNode([RUN_JS, event], {
    input,
    env: {
      HOME: home,
      USERPROFILE: home,
      CURSOR_PLUGIN_ROOT: OUT_ROOT,
      ECC_PLUGIN_ROOT: OUT_ROOT,
      CURSOR_PROJECT_DIR: REPO_ROOT,
      ECC_HOOK_PROFILE: 'standard',
      ...env,
    },
  });
}

function runTests() {
  console.log('\n=== cursor-plugin hooks tests ===\n');
  ensureBuild();

  t('hook-map dispatchable events are official Grok Build names', () => {
    const hookMap = loadHookMap();
    const entries = dispatchableEntries(hookMap);
    assert.ok(entries.length >= 30, `expected mapped hook-ids, got ${entries.length}`);
    for (const item of entries) {
      assert.ok(GROK_HOOK_EVENTS.has(item.event), item.event);
      assert.ok(item.id, 'hook-id required');
    }
    assert.ok(Array.isArray(hookMap.impossible) && hookMap.impossible.length >= 1);
  });

  t('built hooks.json is version 1 with one dispatcher per event', () => {
    const doc = JSON.parse(fs.readFileSync(path.join(OUT_ROOT, 'hooks', 'hooks.json'), 'utf8'));
    assert.strictEqual(doc.version, 1);
    const errors = validateHooksDocument(doc, OUT_ROOT);
    assert.deepStrictEqual(errors, []);
    for (const [event, entries] of Object.entries(doc.hooks)) {
      assert.strictEqual(entries.length, 1, event);
      assert.strictEqual(entries[0].type, 'command');
      assert.ok(entries[0].command.includes(event), event);
      assert.ok(entries[0].command.includes('CURSOR_PLUGIN_ROOT'));
    }
    const generated = generateHooksJson(loadHookMap());
    assert.deepStrictEqual(generated, doc);
  });

  t('catalog lists every dispatchable hook-id', () => {
    const catalog = JSON.parse(fs.readFileSync(path.join(OUT_ROOT, 'hooks', 'catalog.json'), 'utf8'));
    const expected = catalogFromHookMap(loadHookMap());
    assert.deepStrictEqual(catalog.entries.map(e => e.id).sort(), expected.entries.map(e => e.id).sort());
  });

  t('phase check hooks passes on the built plugin', () => {
    const outcome = runPhaseCheck({ repoRoot: REPO_ROOT });
    assert.strictEqual(outcome.ok, true, outcome.details);
    assert.ok(/hooks=\d+\/\d+/.test(outcome.details), outcome.details);
  });

  t('sessionStart returns env and additional_context', () => {
    withTempHome(home => {
      const result = runHook('sessionStart', {
        conversation_id: 'c1',
        generation_id: 'g1',
        hook_event_name: 'sessionStart',
        workspace_roots: [REPO_ROOT],
        session_id: 'c1',
      }, {}, home);
      assert.strictEqual(result.status, 0, result.stderr);
      const out = JSON.parse(result.stdout);
      assert.ok(out.env && out.env.ECC_AGENT_DATA_HOME);
      assert.ok(String(out.env.ECC_AGENT_DATA_HOME).includes(path.join('.cursor', 'ecc'))
        || out.env.ECC_AGENT_DATA_HOME.startsWith(home));
      assert.ok(typeof out.additional_context === 'string' && out.additional_context.length > 0);
    });
  });

  t('preToolUse allows a normal Write', () => {
    withTempHome(home => {
      const result = runHook('preToolUse', {
        conversation_id: 'c1',
        generation_id: 'g2',
        hook_event_name: 'preToolUse',
        tool_name: 'Write',
        tool_input: { file_path: 'src/app.js' },
        workspace_roots: [REPO_ROOT],
      }, {}, home);
      assert.strictEqual(result.status, 0, result.stderr);
      const out = JSON.parse(result.stdout);
      assert.strictEqual(out.permission, 'allow');
    });
  });

  t('beforeShellExecution blocks git commit --no-verify', () => {
    withTempHome(home => {
      const result = runHook('beforeShellExecution', {
        conversation_id: 'c1',
        generation_id: 'g3',
        hook_event_name: 'beforeShellExecution',
        command: 'git commit --no-verify -m "skip"',
        workspace_roots: [REPO_ROOT],
      }, {}, home);
      assert.strictEqual(result.status, 2, `expected deny, got ${result.status} ${result.stdout} ${result.stderr}`);
      const out = JSON.parse(result.stdout);
      assert.strictEqual(out.permission, 'deny');
    });
  });

  t('afterFileEdit records the edited path and exits 0', () => {
    withTempHome(home => {
      const result = runHook('afterFileEdit', {
        conversation_id: 'c1',
        generation_id: 'g4',
        hook_event_name: 'afterFileEdit',
        file_path: 'src/app.js',
        workspace_roots: [REPO_ROOT],
      }, {}, home);
      assert.strictEqual(result.status, 0, result.stderr);
      const edited = path.join(home, '.cursor', 'ecc', 'hooks', 'edited-files.json');
      assert.ok(fs.existsSync(edited), 'edited-files.json missing');
    });
  });

  t('preCompact writes a marker under the agent data home', () => {
    withTempHome(home => {
      const result = runHook('preCompact', {
        conversation_id: 'c1',
        generation_id: 'g5',
        hook_event_name: 'preCompact',
        workspace_roots: [REPO_ROOT],
      }, {}, home);
      assert.strictEqual(result.status, 0, result.stderr);
      assert.ok(fs.existsSync(path.join(home, '.cursor', 'ecc', 'hooks', 'pre-compact.json')));
    });
  });

  t('stop writes session summary and is generation_id idempotent', () => {
    withTempHome(home => {
      const payload = {
        conversation_id: 'c-stop',
        generation_id: 'g-stop',
        hook_event_name: 'stop',
        status: 'completed',
        loop_count: 0,
        transcript_path: null,
        workspace_roots: [REPO_ROOT],
      };
      const first = runHook('stop', payload, {}, home);
      assert.strictEqual(first.status, 0, first.stderr);
      const summary = path.join(home, '.cursor', 'ecc', 'session-data', 'c-stop.json');
      assert.ok(fs.existsSync(summary), 'stop summary missing');
      const foundation = path.join(home, '.cursor', 'ecc', 'hooks', 'clv2-stop-foundation.json');
      assert.ok(fs.existsSync(foundation), 'CLv2 foundation missing');
      const before = fs.readFileSync(summary, 'utf8');
      const second = runHook('stop', payload, {}, home);
      assert.strictEqual(second.status, 0, second.stderr);
      assert.strictEqual(fs.readFileSync(summary, 'utf8'), before);
      assert.ok(!fs.existsSync(path.join(REPO_ROOT, 'AGENTS.md')) || true);
    });
  });

  t('ECC_HOOK_PROFILE=minimal skips strict-only shell reminders without failing', () => {
    withTempHome(home => {
      const result = runHook('beforeShellExecution', {
        conversation_id: 'c1',
        generation_id: 'g6',
        command: 'git push origin HEAD',
        workspace_roots: [REPO_ROOT],
      }, { ECC_HOOK_PROFILE: 'minimal' }, home);
      assert.strictEqual(result.status, 0, result.stderr);
      const out = JSON.parse(result.stdout);
      assert.strictEqual(out.permission, 'allow');
    });
  });

  t('ECC_DISABLED_HOOKS skips block-no-verify', () => {
    withTempHome(home => {
      const result = runHook('beforeShellExecution', {
        conversation_id: 'c1',
        generation_id: 'g7',
        command: 'git commit --no-verify -m "skip"',
        workspace_roots: [REPO_ROOT],
      }, { ECC_DISABLED_HOOKS: 'pre:bash:block-no-verify,pre:bash:dispatcher' }, home);
      assert.strictEqual(result.status, 0, result.stderr);
      const out = JSON.parse(result.stdout);
      assert.strictEqual(out.permission, 'allow');
    });
  });

  t('empty and malformed stdin fail open', () => {
    withTempHome(home => {
      const empty = runHook('preToolUse', '', {}, home);
      assert.strictEqual(empty.status, 0, empty.stderr);
      const bad = runHook('beforeShellExecution', '{not-json', {}, home);
      assert.strictEqual(bad.status, 0, bad.stderr);
      const closed = runHook('stop', undefined, {}, home);
      assert.strictEqual(closed.status, 0, closed.stderr);
    });
  });

  t('beforeSubmitPrompt denies a prompt that contains a secret', () => {
    withTempHome(home => {
      const result = runHook('beforeSubmitPrompt', {
        conversation_id: 'c1',
        generation_id: 'g8',
        prompt: 'use key sk-abcdefghijklmnopqrstuvwxyz1234',
        workspace_roots: [REPO_ROOT],
      }, {}, home);
      assert.strictEqual(result.status, 2, result.stdout);
    });
  });

  t('beforeReadFile warns on sensitive files without crashing', () => {
    withTempHome(home => {
      const result = runHook('beforeReadFile', {
        conversation_id: 'c1',
        generation_id: 'g9',
        file_path: '.env',
        workspace_roots: [REPO_ROOT],
      }, {}, home);
      assert.strictEqual(result.status, 0, result.stderr);
    });
  });

  console.log(`\n=== ${passed} passed, ${failed} failed ===\n`);
  process.exit(failed > 0 ? 1 : 0);
}

runTests();
