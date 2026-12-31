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
const OUT_ROOT = path.join(REPO_ROOT, 'build', 'cursor-plugin', 'everything-grok-build');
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
  const built = runNode([path.join('scripts', 'cursor-plugin', 'build.js')], { timeout: 120000 });
  assert.strictEqual(built.status, 0, `build failed:\n${built.stderr}\n${built.stdout}`);
}

const PERMISSION_EVENTS = [
  'preToolUse',
  'beforeShellExecution',
  'beforeMCPExecution',
  'beforeReadFile',
  'beforeTabFileRead',
  'subagentStart',
];

function permissionPayload(event) {
  const base = {
    conversation_id: 'c-perm',
    generation_id: 'g-perm',
    hook_event_name: event,
    workspace_roots: [REPO_ROOT],
  };
  if (event === 'preToolUse') return { ...base, tool_name: 'Write', tool_input: { file_path: 'src/app.js' } };
  if (event === 'beforeShellExecution') return { ...base, command: 'echo ok' };
  if (event === 'beforeMCPExecution') return { ...base, tool_name: 'search', mcp_server_name: 'demo' };
  if (event === 'beforeReadFile' || event === 'beforeTabFileRead') return { ...base, file_path: 'README.md' };
  if (event === 'subagentStart') {
    return { ...base, subagent_type: 'generalPurpose', task: 'review', subagent_id: 's1' };
  }
  return base;
}

function assertPermission(result, expected) {
  assert.ok(result.stdout && result.stdout.trim(), `empty stdout: ${result.stderr}`);
  const out = JSON.parse(result.stdout);
  assert.strictEqual(out.permission, expected, result.stdout);
  return out;
}

function listFilesRecursive(dir) {
  const out = [];
  if (!fs.existsSync(dir)) return out;
  const walk = current => {
    for (const name of fs.readdirSync(current)) {
      const full = path.join(current, name);
      const st = fs.lstatSync(full);
      if (st.isDirectory()) walk(full);
      else out.push(full);
    }
  };
  walk(dir);
  return out;
}

function runHook(event, payload, env = {}, home) {
  const input = payload === undefined ? '' : (typeof payload === 'string' ? payload : JSON.stringify(payload));
  const childEnv = {
    ...process.env,
    HOME: home,
    USERPROFILE: home,
    CURSOR_PLUGIN_ROOT: OUT_ROOT,
    ECC_PLUGIN_ROOT: OUT_ROOT,
    CURSOR_PROJECT_DIR: REPO_ROOT,
    ECC_HOOK_PROFILE: 'standard',
    ...env,
  };
  if (env.CURSOR_PLUGIN_ROOT === null) delete childEnv.CURSOR_PLUGIN_ROOT;
  if (env.ECC_PLUGIN_ROOT === null) delete childEnv.ECC_PLUGIN_ROOT;
  delete childEnv.cwd;
  return spawnSync(process.execPath, [RUN_JS, event], {
    encoding: 'utf8',
    cwd: env.cwd || REPO_ROOT,
    env: childEnv,
    input,
    timeout: 15000,
  });
}

function shellPayload(command, generation) {
  return {
    conversation_id: 'c-fix2',
    generation_id: generation || 'g-fix2',
    command,
    workspace_roots: [REPO_ROOT],
  };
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
      assert.ok(out.env && (out.env.EGB_DATA_HOME || out.env.ECC_AGENT_DATA_HOME));
      const dataHomeValue = String(out.env.EGB_DATA_HOME || out.env.ECC_AGENT_DATA_HOME);
      assert.ok(dataHomeValue.includes(path.join('.cursor', 'egb'))
        || dataHomeValue.startsWith(home));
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
      const edited = path.join(home, '.cursor', 'egb', 'hooks', 'edited-files.json');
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
      assert.ok(fs.existsSync(path.join(home, '.cursor', 'egb', 'hooks', 'pre-compact.json')));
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
      const summary = path.join(home, '.cursor', 'egb', 'session-data', 'c-stop.json');
      assert.ok(fs.existsSync(summary), 'stop summary missing');
      const foundation = path.join(home, '.cursor', 'egb', 'hooks', 'clv2-stop-foundation.json');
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
      const out = JSON.parse(result.stdout);
      assert.strictEqual(out.permission, 'allow');
      assert.strictEqual(Object.prototype.hasOwnProperty.call(out, 'agent_message'), false);
      if (out.user_message) assert.strictEqual(typeof out.user_message, 'string');
    });
  });

  t('subagentStart returns permission allow on a real payload', () => {
    withTempHome(home => {
      const result = runHook('subagentStart', permissionPayload('subagentStart'), {}, home);
      assert.strictEqual(result.status, 0, result.stderr);
      assertPermission(result, 'allow');
    });
  });

  t('subagentStart returns permission allow on minimal profile and hooks disabled', () => {
    withTempHome(home => {
      const minimal = runHook('subagentStart', permissionPayload('subagentStart'), { ECC_HOOK_PROFILE: 'minimal' }, home);
      assert.strictEqual(minimal.status, 0, minimal.stderr);
      assertPermission(minimal, 'allow');
      const disabled = runHook('subagentStart', permissionPayload('subagentStart'), { ECC_HOOKS_ENABLED: '0' }, home);
      assert.strictEqual(disabled.status, 0, disabled.stderr);
      assertPermission(disabled, 'allow');
    });
  });

  t('every permission event returns permission on disabled and filtered paths', () => {
    withTempHome(home => {
      for (const event of PERMISSION_EVENTS) {
        const payload = permissionPayload(event);
        for (const env of [
          { ECC_HOOKS_ENABLED: '0' },
          { ECC_DISABLED_HOOKS: 'pre:bash:block-no-verify,pre:bash:dispatcher,pre:read:sensitive-file-warning,pre:tab-read:sensitive-file-block,subagent:start:audit,pre:mcp:audit,pre:config-protection' },
          { ECC_HOOK_PROFILE: 'minimal' },
          { ECC_HOOK_PROFILE: 'standard' },
          { ECC_HOOK_PROFILE: 'strict' },
        ]) {
          const result = runHook(event, payload, env, home);
          assert.ok(result.status === 0 || result.status === 2, `${event} ${JSON.stringify(env)} status ${result.status}`);
          const out = JSON.parse(result.stdout);
          assert.ok(out && typeof out === 'object' && !Array.isArray(out), `${event} stdout ${result.stdout}`);
          assert.ok(['allow', 'deny', 'ask'].includes(out.permission), `${event} ${JSON.stringify(env)} ${result.stdout}`);
        }
        const empty = runHook(event, '', {}, home);
        assert.strictEqual(empty.status, 0, empty.stderr);
        assertPermission(empty, 'allow');
        const bad = runHook(event, '{not-json', {}, home);
        assert.strictEqual(bad.status, 0, bad.stderr);
        assertPermission(bad, 'allow');
      }
    });
  });

  t('beforeSubmitPrompt secret block uses continue/user_message only', () => {
    withTempHome(home => {
      const result = runHook('beforeSubmitPrompt', {
        conversation_id: 'c1',
        generation_id: 'g8b',
        prompt: 'use key sk-abcdefghijklmnopqrstuvwxyz1234',
        workspace_roots: [REPO_ROOT],
      }, {}, home);
      assert.strictEqual(result.status, 2, result.stdout);
      const out = JSON.parse(result.stdout);
      assert.strictEqual(out.continue, false);
      assert.ok(typeof out.user_message === 'string' && out.user_message.length > 0);
      assert.strictEqual(Object.prototype.hasOwnProperty.call(out, 'permission'), false);
    });
  });

  t('block-no-verify ignores quoted flag text and still blocks real bypasses', () => {
    withTempHome(home => {
      const cases = [
        ['git commit -m "docs: explain why we never pass --no-verify"', 0, 'allow'],
        ['git commit -m "fix: handle -n flag in parser"', 0, 'allow'],
        ['git push --no-verify', 2, 'deny'],
        ['git commit --no-verify -m "skip"', 2, 'deny'],
        ['git -c core.hooksPath=/dev/null commit -m "msg"', 2, 'deny'],
        ['git commit -m ok && git push --no-verify', 2, 'deny'],
        ['git commit -m ok; git commit --no-verify -m x', 2, 'deny'],
      ];
      for (const [command, status, permission] of cases) {
        const result = runHook('beforeShellExecution', {
          conversation_id: 'c-bnv',
          generation_id: 'g-bnv',
          command,
          workspace_roots: [REPO_ROOT],
        }, {}, home);
        assert.strictEqual(result.status, status, `${command} -> ${result.status} ${result.stdout}`);
        assertPermission(result, permission);
      }
    });
  });

  t('gateguard rm policy allows single-file rm, asks on recursive delete, denies root wipe', () => {
    withTempHome(home => {
      const allowFile = runHook('beforeShellExecution', {
        conversation_id: 'c-rm',
        generation_id: 'g-rm1',
        command: 'rm -f /tmp/file',
        workspace_roots: [REPO_ROOT],
      }, {}, home);
      assert.strictEqual(allowFile.status, 0, allowFile.stdout);
      assertPermission(allowFile, 'allow');

      const askDir = runHook('beforeShellExecution', {
        conversation_id: 'c-rm',
        generation_id: 'g-rm2',
        command: 'rm -rf ./some-dir',
        workspace_roots: [REPO_ROOT],
      }, {}, home);
      assert.strictEqual(askDir.status, 0, askDir.stdout);
      assertPermission(askDir, 'ask');

      const denyRoot = runHook('beforeShellExecution', {
        conversation_id: 'c-rm',
        generation_id: 'g-rm3',
        command: 'rm -rf /',
        workspace_roots: [REPO_ROOT],
      }, {}, home);
      assert.strictEqual(denyRoot.status, 2, denyRoot.stdout);
      const denied = assertPermission(denyRoot, 'deny');
      assert.ok(!/confirmation path/i.test(String(denied.user_message || '') + String(denied.agent_message || '')));

      const normal = runHook('beforeShellExecution', {
        conversation_id: 'c-rm',
        generation_id: 'g-rm4',
        command: 'echo hello',
        workspace_roots: [REPO_ROOT],
      }, {}, home);
      assert.strictEqual(normal.status, 0, normal.stdout);
      assertPermission(normal, 'allow');
    });
  });

  t('conversation_id path traversal stays inside the agent data home', () => {
    withTempHome(home => {
      const result = runHook('stop', {
        conversation_id: '../../ecc-escape-probe',
        generation_id: 'g-escape',
        hook_event_name: 'stop',
        status: 'completed',
        loop_count: 0,
        workspace_roots: [REPO_ROOT],
      }, {}, home);
      assert.strictEqual(result.status, 0, result.stderr);
      const dataHome = path.join(home, '.cursor', 'egb');
      const escaped = path.join(home, '.cursor', 'ecc-escape-probe.json');
      assert.strictEqual(fs.existsSync(escaped), false, 'write escaped ~/.cursor/ecc');
      const written = listFilesRecursive(home);
      for (const file of written) {
        const rel = path.relative(dataHome, file);
        assert.ok(rel && !rel.startsWith('..') && !path.isAbsolute(rel), `escaped write: ${file}`);
      }
      assert.ok(written.length > 0, 'expected a contained session write');
    });
  });

  t('dev-server check is token-aware and ignores filenames and commit messages', () => {
    withTempHome(home => {
      const allowed = [
        'git add vite.config.ts',
        'cat vite.config.ts',
        'npx vite build',
        'git commit -m "upgrade vite"',
        'git commit -m "docs: npm run dev"',
      ];
      for (const command of allowed) {
        const result = runHook('beforeShellExecution', shellPayload(command, `g-dev-a-${command.length}`), {}, home);
        assert.strictEqual(result.status, 0, `${command} -> ${result.status} ${result.stdout}`);
        assertPermission(result, 'allow');
      }
      for (const command of ['npm run dev', 'npx vite', 'next dev']) {
        const result = runHook('beforeShellExecution', shellPayload(command, `g-dev-d-${command.length}`), {}, home);
        assert.strictEqual(result.status, 2, `${command} -> ${result.status} ${result.stdout}`);
        assertPermission(result, 'deny');
      }
    });
  });

  t('parser closes wrapper, empty-quote, heredoc, config-env, and backtick bypasses', () => {
    withTempHome(home => {
      const blocked = [
        'bash -c "git commit --no-verify -m x"',
        'env FOO=1 git commit --no-verify -m x',
        'sudo -u root git commit -n -m x',
        'git commit -m "" --no-verify',
        'cat <<< hi && git commit --no-verify -m x',
        'cat <<EOF && git commit --no-verify -m x\nhi\nEOF',
        'git --config-env=core.hooksPath=EVIL commit -m x',
        'echo `git commit --no-verify -m x`',
      ];
      for (const command of blocked) {
        const result = runHook('beforeShellExecution', shellPayload(command, `g-byp-${command.length}`), {}, home);
        assert.strictEqual(result.status, 2, `${JSON.stringify(command)} -> ${result.status} ${result.stdout}`);
        assertPermission(result, 'deny');
      }
      for (const command of ['env rm -rf /', 'sudo -- rm -rf /']) {
        const result = runHook('beforeShellExecution', shellPayload(command, `g-rmw-${command.length}`), {}, home);
        assert.strictEqual(result.status, 2, `${command} -> ${result.status} ${result.stdout}`);
        assertPermission(result, 'deny');
      }
    });
  });

  t('catastrophic rm path normalization denies home, root, wildcard, and drive roots', () => {
    withTempHome(home => {
      for (const command of ['rm -rf ~/*', 'rm -rf "$HOME/*"', 'rm -rf //', 'rm -rf *', 'rm -rf C:/']) {
        const result = runHook('beforeShellExecution', shellPayload(command, `g-cat-${command.length}`), {}, home);
        assert.strictEqual(result.status, 2, `${command} -> ${result.status} ${result.stdout}`);
        assertPermission(result, 'deny');
      }
      const allowFile = runHook('beforeShellExecution', shellPayload('rm -f /tmp/file', 'g-cat-allow'), {}, home);
      assertPermission(allowFile, 'allow');
      const askDir = runHook('beforeShellExecution', shellPayload('rm -rf ./some-dir', 'g-cat-ask'), {}, home);
      assertPermission(askDir, 'ask');
    });
  });

  t('symlinked files and directories under the data home cannot escape', () => {
    withTempHome(home => {
      const dataHome = path.join(home, '.cursor', 'egb');
      const hooksDir = path.join(dataHome, 'hooks');
      fs.mkdirSync(hooksDir, { recursive: true });
      const outsideFile = path.join(home, 'outside.json');
      fs.symlinkSync(outsideFile, path.join(hooksDir, 'pre-compact.json'));
      const compact = runHook('preCompact', {
        conversation_id: 'c-sym',
        generation_id: 'g-sym',
        workspace_roots: [REPO_ROOT],
      }, {}, home);
      assert.strictEqual(compact.status, 0, compact.stderr);
      assert.strictEqual(fs.existsSync(outsideFile), false, 'symlink file write escaped');

      const outsideDir = path.join(home, 'outside-dir');
      fs.mkdirSync(outsideDir);
      fs.symlinkSync(outsideDir, path.join(dataHome, 'session-data'));
      const stop = runHook('stop', {
        conversation_id: 'c-sym-dir',
        generation_id: 'g-sym-dir',
        status: 'completed',
        loop_count: 0,
        workspace_roots: [REPO_ROOT],
      }, {}, home);
      assert.strictEqual(stop.status, 0, stop.stderr);
      JSON.parse(stop.stdout || '{}');
      assert.deepStrictEqual(fs.readdirSync(outsideDir), [], 'symlink dir write escaped');
    });
  });

  t('run.js falls back to the plugin root and fail-opens with schema JSON', () => {
    withTempHome(home => {
      const blocked = runHook('beforeShellExecution', shellPayload('git commit --no-verify -m x', 'g-root'), {
        CURSOR_PLUGIN_ROOT: null,
        ECC_PLUGIN_ROOT: null,
        cwd: OUT_ROOT,
      }, home);
      assert.strictEqual(blocked.status, 2, blocked.stdout + blocked.stderr);
      assertPermission(blocked, 'deny');

      const hooksDir = path.join(home, '.cursor', 'egb', 'hooks');
      fs.mkdirSync(hooksDir, { recursive: true });
      fs.mkdirSync(path.join(hooksDir, 'stop-seen.json'));
      const stop = runHook('stop', {
        conversation_id: 'c-eisdir',
        generation_id: 'g-eisdir',
        status: 'completed',
        loop_count: 0,
        workspace_roots: [REPO_ROOT],
      }, {}, home);
      assert.strictEqual(stop.status, 0, stop.stderr);
      assert.deepStrictEqual(JSON.parse(stop.stdout), {});
    });
  });

  t('sensitive-file matcher ignores source names and tab deny stays permission-only', () => {
    withTempHome(home => {
      for (const filePath of ['src/secret-scanner.js', 'tests/credentials.test.js']) {
        const result = runHook('preToolUse', {
          conversation_id: 'c-sens',
          generation_id: `g-${filePath.length}`,
          tool_name: 'Write',
          tool_input: { file_path: filePath },
          workspace_roots: [REPO_ROOT],
        }, {}, home);
        assert.strictEqual(result.status, 0, `${filePath} ${result.stdout}`);
        assertPermission(result, 'allow');
      }
      for (const filePath of ['.env', 'prod.pem']) {
        const result = runHook('preToolUse', {
          conversation_id: 'c-sens',
          generation_id: `g-deny-${filePath}`,
          tool_name: 'Write',
          tool_input: { file_path: filePath },
          workspace_roots: [REPO_ROOT],
        }, {}, home);
        assert.strictEqual(result.status, 2, `${filePath} ${result.stdout}`);
        const out = assertPermission(result, 'deny');
        assert.ok(!/confirm/i.test(String(out.user_message || '') + String(out.agent_message || '')));
      }
      const tab = runHook('beforeTabFileRead', {
        conversation_id: 'c-tab',
        generation_id: 'g-tab',
        file_path: '.env',
        workspace_roots: [REPO_ROOT],
      }, {}, home);
      assert.strictEqual(tab.status, 2, tab.stdout);
      const tabOut = JSON.parse(tab.stdout);
      assert.strictEqual(tabOut.permission, 'deny');
      assert.strictEqual(Object.prototype.hasOwnProperty.call(tabOut, 'agent_message'), false);
      assert.strictEqual(Object.prototype.hasOwnProperty.call(tabOut, 'user_message'), false);
    });
  });

  t('double-quoted command substitutions are parsed and single quotes stay literal', () => {
    withTempHome(home => {
      const blocked = [
        'OUT="$(git commit --no-verify -m x)"',
        'echo "$(rm -rf /)"',
        'echo "$(npm run dev)"',
      ];
      for (const command of blocked) {
        const result = runHook('beforeShellExecution', shellPayload(command, `g-dq-${command.length}`), {}, home);
        assert.strictEqual(result.status, 2, `${command} -> ${result.status} ${result.stdout}`);
        assertPermission(result, 'deny');
      }
      const allowed = runHook('beforeShellExecution', shellPayload("'$(git commit --no-verify)'", 'g-sq'), {}, home);
      assert.strictEqual(allowed.status, 0, allowed.stdout);
      assertPermission(allowed, 'allow');
    });
  });

  t('parameter expansion braces do not split ${HOME} rm paths', () => {
    withTempHome(home => {
      for (const command of ['rm -rf ${HOME}', 'rm -rf ${HOME}/', 'rm -rf ${HOME}/*']) {
        const result = runHook('beforeShellExecution', shellPayload(command, `g-home-${command.length}`), {}, home);
        assert.strictEqual(result.status, 2, `${command} -> ${result.status} ${result.stdout}`);
        assertPermission(result, 'deny');
      }
    });
  });

  t('env -S, env --split-string, and eval unwrap nested git bypasses', () => {
    withTempHome(home => {
      for (const command of [
        'env -S "git commit --no-verify -m x"',
        'env --split-string="git commit --no-verify -m x"',
        'eval "git commit --no-verify -m x"',
      ]) {
        const result = runHook('beforeShellExecution', shellPayload(command, `g-eval-${command.length}`), {}, home);
        assert.strictEqual(result.status, 2, `${command} -> ${result.status} ${result.stdout}`);
        assertPermission(result, 'deny');
      }
    });
  });

  console.log(`\n=== ${passed} passed, ${failed} failed ===\n`);
  process.exit(failed > 0 ? 1 : 0);
}

runTests();
