/**
 * Phase 7 CLv2 memory, stop gating, and instinct CLI tests.
 *
 * Run with: node tests/cursor-plugin/memory-clv2.test.js
 */

'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const { run: runPhaseCheck } = require('../../scripts/lib/cursor-plugin/phase-checks/memory-clv2');

const REPO_ROOT = path.resolve(__dirname, '..', '..');
const OUT_ROOT = path.join(REPO_ROOT, 'build', 'cursor-plugin', 'everything-grok-build');
const RUN_JS = path.join(OUT_ROOT, 'hooks', 'run.js');
const CLI_JS = path.join(OUT_ROOT, 'hooks', 'clv2-cli.js');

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
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ecc-clv2-'));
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

function dataHome(home) {
  return path.join(home, '.cursor', 'egb');
}

function runHook(event, payload, env, home) {
  const input = payload === undefined ? '' : (typeof payload === 'string' ? payload : JSON.stringify(payload));
  return spawnSync(process.execPath, [RUN_JS, event], {
    encoding: 'utf8',
    cwd: REPO_ROOT,
    env: {
      ...process.env,
      HOME: home,
      USERPROFILE: home,
      CURSOR_PLUGIN_ROOT: OUT_ROOT,
      ECC_PLUGIN_ROOT: OUT_ROOT,
      CURSOR_PROJECT_DIR: REPO_ROOT,
      ECC_HOOK_PROFILE: 'standard',
      ECC_CLV2_MIN_TURNS: '10',
      ECC_CLV2_MIN_MINUTES: '120',
      ...env,
    },
    input,
    timeout: 15000,
  });
}

function runCli(args, home, extraEnv = {}) {
  return spawnSync(process.execPath, [CLI_JS, ...args], {
    encoding: 'utf8',
    cwd: REPO_ROOT,
    env: {
      ...process.env,
      HOME: home,
      USERPROFILE: home,
      CURSOR_PROJECT_DIR: REPO_ROOT,
      ...extraEnv,
    },
    timeout: 15000,
  });
}

function stopPayload(generation, transcript, extra = {}) {
  return {
    conversation_id: extra.conversation_id || 'c-clv2',
    generation_id: generation,
    hook_event_name: 'stop',
    status: extra.status || 'completed',
    loop_count: extra.loop_count == null ? 0 : extra.loop_count,
    transcript_path: transcript,
    workspace_roots: [REPO_ROOT],
  };
}

function writeTranscript(home, name, body) {
  const file = path.join(home, name);
  fs.writeFileSync(file, body, 'utf8');
  return file;
}

function bumpTranscript(file, extra) {
  fs.appendFileSync(file, extra, 'utf8');
  const now = Date.now() / 1000 + 2;
  fs.utimesSync(file, now, now);
}

function readIndex(home) {
  const file = path.join(dataHome(home), 'memory', 'index.json');
  if (!fs.existsSync(file)) return null;
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

function seedIndex(home, conversation, state) {
  const dir = path.join(dataHome(home), 'memory');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'index.json'), `${JSON.stringify({
    version: 1,
    conversations: { [conversation]: state },
    transcripts: {},
  }, null, 2)}\n`);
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

function fireStops(home, transcript, count, prefix) {
  for (let i = 0; i < count; i += 1) {
    const result = runHook('stop', stopPayload(`${prefix}-${i}`, transcript), {}, home);
    assert.strictEqual(result.status, 0, result.stderr);
    assert.deepStrictEqual(JSON.parse(result.stdout || '{}'), {});
  }
}

function runTests() {
  console.log('\n=== cursor-plugin memory-clv2 tests ===\n');
  ensureBuild();

  t('phase check memory-clv2 passes on the built plugin', () => {
    const outcome = runPhaseCheck({ repoRoot: REPO_ROOT });
    assert.strictEqual(outcome.ok, true, outcome.details);
  });

  t('stop skips extraction below 10 turns and 120 minutes', () => {
    withTempHome(home => {
      const transcript = writeTranscript(home, 't.jsonl', '{"n":1}\n');
      seedIndex(home, 'c-clv2', {
        lastRunAtMs: Date.now(),
        turnsSinceLastRun: 0,
        lastTranscriptMtimeMs: null,
        lastTranscriptSize: null,
        lastProcessedGenerationId: '',
        updatedAtMs: Date.now(),
      });
      fireStops(home, transcript, 3, 'g-low');
      const index = readIndex(home);
      assert.ok(index && index.conversations['c-clv2']);
      assert.strictEqual(index.conversations['c-clv2'].turnsSinceLastRun, 3);
      assert.strictEqual(index.conversations['c-clv2'].lastRunAtMs > 0, true);
      const instincts = path.join(dataHome(home), 'memory', 'instincts');
      assert.strictEqual(fs.existsSync(instincts), false);
    });
  });

  t('stop extracts at >=10 turns when transcript mtime/size grows', () => {
    withTempHome(home => {
      const transcript = writeTranscript(home, 't.jsonl', '{"n":1}\n');
      seedIndex(home, 'c-clv2', {
        lastRunAtMs: Date.now(),
        turnsSinceLastRun: 0,
        lastTranscriptMtimeMs: fs.statSync(transcript).mtimeMs,
        lastTranscriptSize: fs.statSync(transcript).size,
        lastProcessedGenerationId: '',
        updatedAtMs: Date.now(),
      });
      fireStops(home, transcript, 9, 'g-pre');
      bumpTranscript(transcript, '{"n":2}\n');
      const tenth = runHook('stop', stopPayload('g-tenth', transcript), {}, home);
      assert.strictEqual(tenth.status, 0, tenth.stderr);
      assert.deepStrictEqual(JSON.parse(tenth.stdout || '{}'), {});
      assert.ok(!String(tenth.stdout).includes('followup_message'));
      const index = readIndex(home);
      assert.strictEqual(index.conversations['c-clv2'].turnsSinceLastRun, 0);
      const storeFile = path.join(dataHome(home), 'memory', 'instincts');
      assert.ok(fs.existsSync(storeFile), 'instinct store missing after extraction');
    });
  });

  t('unchanged transcript mtime skips extraction even after 10 turns', () => {
    withTempHome(home => {
      const transcript = writeTranscript(home, 't.jsonl', '{"n":1}\n');
      const st = fs.statSync(transcript);
      seedIndex(home, 'c-clv2', {
        lastRunAtMs: Date.now(),
        turnsSinceLastRun: 0,
        lastTranscriptMtimeMs: st.mtimeMs,
        lastTranscriptSize: st.size,
        lastProcessedGenerationId: '',
        updatedAtMs: Date.now(),
      });
      fireStops(home, transcript, 10, 'g-same');
      const index = readIndex(home);
      assert.strictEqual(index.conversations['c-clv2'].turnsSinceLastRun, 10);
      assert.strictEqual(fs.existsSync(path.join(dataHome(home), 'memory', 'instincts')), false);
    });
  });

  t('duplicate generation_id skips a second extraction', () => {
    withTempHome(home => {
      const transcript = writeTranscript(home, 't.jsonl', '{"n":1}\n');
      seedIndex(home, 'c-clv2', {
        lastRunAtMs: Date.now() - 1000,
        turnsSinceLastRun: 9,
        lastTranscriptMtimeMs: 1,
        lastTranscriptSize: 1,
        lastProcessedGenerationId: '',
        updatedAtMs: Date.now(),
      });
      bumpTranscript(transcript, '{"n":2}\n');
      const first = runHook('stop', stopPayload('g-dup', transcript), {}, home);
      assert.strictEqual(first.status, 0, first.stderr);
      const afterFirst = readIndex(home);
      assert.strictEqual(afterFirst.conversations['c-clv2'].turnsSinceLastRun, 0);
      bumpTranscript(transcript, '{"n":3}\n');
      const second = runHook('stop', stopPayload('g-dup', transcript), {}, home);
      assert.strictEqual(second.status, 0, second.stderr);
      const afterSecond = readIndex(home);
      assert.strictEqual(afterSecond.conversations['c-clv2'].lastProcessedGenerationId, 'g-dup');
      assert.strictEqual(afterSecond.conversations['c-clv2'].turnsSinceLastRun, 0);
    });
  });

  t('stop extracts after >=120 minutes when transcript grows', () => {
    withTempHome(home => {
      const transcript = writeTranscript(home, 't.jsonl', '{"n":1}\n');
      seedIndex(home, 'c-clv2', {
        lastRunAtMs: Date.now() - (121 * 60 * 1000),
        turnsSinceLastRun: 0,
        lastTranscriptMtimeMs: 1,
        lastTranscriptSize: 1,
        lastProcessedGenerationId: '',
        updatedAtMs: Date.now() - (121 * 60 * 1000),
      });
      bumpTranscript(transcript, '{"n":2}\n');
      const result = runHook('stop', stopPayload('g-time', transcript), {
        ECC_CLV2_MIN_TURNS: '10',
        ECC_CLV2_MIN_MINUTES: '120',
      }, home);
      assert.strictEqual(result.status, 0, result.stderr);
      const index = readIndex(home);
      assert.strictEqual(index.conversations['c-clv2'].turnsSinceLastRun, 0);
      assert.ok(index.conversations['c-clv2'].lastRunAtMs > Date.now() - 60_000);
      assert.ok(fs.existsSync(path.join(dataHome(home), 'memory', 'instincts')));
    });
  });

  t('sessionStart injects capped additional_context from stored instincts', () => {
    withTempHome(home => {
      const learned = runCli([
        'learn', '--id', 'prefer-small-diffs', '--action', 'Keep patches small and reviewable.',
        '--confidence', '0.9',
      ], home);
      assert.strictEqual(learned.status, 0, learned.stderr + learned.stdout);
      const result = runHook('sessionStart', {
        conversation_id: 'c-start',
        generation_id: 'g-start',
        hook_event_name: 'sessionStart',
        workspace_roots: [REPO_ROOT],
      }, {}, home);
      assert.strictEqual(result.status, 0, result.stderr);
      const out = JSON.parse(result.stdout);
      assert.ok(out.env && out.env.ECC_AGENT_DATA_HOME);
      assert.ok(typeof out.additional_context === 'string');
      assert.ok(out.additional_context.includes('prefer-small-diffs'));
      assert.ok(out.additional_context.length <= 4000);
    });
  });

  t('ECC_HOOKS_ENABLED=0 and ECC_DISABLED_HOOKS skip CLv2 injection', () => {
    withTempHome(home => {
      runCli(['learn', '--id', 'keep-tests', '--action', 'Add a regression test.', '--confidence', '0.8'], home);
      const off = runHook('sessionStart', {
        conversation_id: 'c-off',
        generation_id: 'g-off',
        workspace_roots: [REPO_ROOT],
      }, { ECC_HOOKS_ENABLED: '0' }, home);
      assert.strictEqual(off.status, 0, off.stderr);
      assert.deepStrictEqual(JSON.parse(off.stdout || '{}'), {});
      const disabled = runHook('sessionStart', {
        conversation_id: 'c-dis',
        generation_id: 'g-dis',
        workspace_roots: [REPO_ROOT],
      }, { ECC_DISABLED_HOOKS: 'session:clv2-memory' }, home);
      assert.strictEqual(disabled.status, 0, disabled.stderr);
      const out = JSON.parse(disabled.stdout);
      assert.ok(out.env);
      assert.ok(!String(out.additional_context || '').includes('keep-tests'));
    });
  });

  t('preCompact writes a bounded checkpoint and refuses symlink escape', () => {
    withTempHome(home => {
      runCli(['learn', '--id', 'checkpoint-me', '--action', 'Survive compaction.', '--confidence', '0.85'], home);
      const ok = runHook('preCompact', {
        conversation_id: 'c-compact',
        generation_id: 'g-compact',
        workspace_roots: [REPO_ROOT],
      }, {}, home);
      assert.strictEqual(ok.status, 0, ok.stderr);
      const snap = path.join(dataHome(home), 'memory', 'checkpoints', 'c-compact.json');
      assert.ok(fs.existsSync(snap), 'checkpoint missing');
      const doc = JSON.parse(fs.readFileSync(snap, 'utf8'));
      assert.ok(Array.isArray(doc.instincts));

      const outside = path.join(home, 'outside-memory');
      fs.mkdirSync(outside);
      fs.rmSync(path.join(dataHome(home), 'memory'), { recursive: true, force: true });
      fs.symlinkSync(outside, path.join(dataHome(home), 'memory'));
      const escaped = runHook('preCompact', {
        conversation_id: 'c-sym',
        generation_id: 'g-sym',
        workspace_roots: [REPO_ROOT],
      }, {}, home);
      assert.strictEqual(escaped.status, 0, escaped.stderr);
      assert.deepStrictEqual(fs.readdirSync(outside), []);
    });
  });

  t('instinct add/reinforce/cap/prune stays bounded', () => {
    withTempHome(home => {
      const store = require(path.join(OUT_ROOT, 'hooks', 'clv2-store.js'));
      const env = { HOME: home, USERPROFILE: home };
      for (let i = 0; i < 70; i += 1) {
        store.upsertInstinct(env, {
          id: `inst-${i}`,
          trigger: 'cap test',
          action: `Instinct number ${i} stays bounded.`,
          confidence: i === 0 ? 0.01 : 0.4,
          scope: 'project',
        }, REPO_ROOT);
      }
      store.upsertInstinct(env, {
        id: 'inst-69',
        trigger: 'cap test',
        action: 'Instinct number 69 stays bounded.',
        confidence: 0.2,
        scope: 'project',
      }, REPO_ROOT);
      const listed = store.listInstincts(env, REPO_ROOT);
      assert.ok(listed.project.length <= store.MAX_INSTINCTS);
      const reinforced = listed.project.find(item => item.id === 'inst-69');
      assert.ok(reinforced);
      assert.ok(reinforced.confidence <= 1);
      assert.ok(reinforced.uses >= 2);
      const low = listed.project.find(item => item.id === 'inst-0');
      assert.strictEqual(low, undefined);
    });
  });

  t('export/import rejects __proto__, malformed JSON, and path traversal', () => {
    withTempHome(home => {
      runCli(['learn', '--id', 'export-me', '--action', 'Round trip this instinct.', '--confidence', '0.77'], home);
      const exported = runCli(['export'], home);
      assert.strictEqual(exported.status, 0, exported.stderr);
      const payload = JSON.parse(exported.stdout);
      assert.ok(Array.isArray(payload.instincts));

      const protoFile = path.join(home, 'proto.json');
      fs.writeFileSync(protoFile, '{"instincts":[{"id":"x","action":"y","__proto__":{"admin":true}}]}\n');
      const proto = runCli(['import', '--in', protoFile], home);
      assert.notStrictEqual(proto.status, 0);
      assert.ok(/prototype pollution|malformed|invalid/i.test(proto.stdout));

      const badFile = path.join(home, 'bad.json');
      fs.writeFileSync(badFile, '{not-json');
      const bad = runCli(['import', '--in', badFile], home);
      assert.notStrictEqual(bad.status, 0);

      const travFile = path.join(home, 'trav.json');
      fs.writeFileSync(travFile, JSON.stringify({
        instincts: [{ id: '../escape', action: 'nope', confidence: 0.5 }],
      }));
      const trav = runCli(['import', '--in', travFile], home);
      assert.notStrictEqual(trav.status, 0);
      assert.ok(/path traversal/i.test(trav.stdout));
    });
  });

  t('AGENTS.md stays untouched and writes remain inside the data home', () => {
    withTempHome(home => {
      const agents = path.join(REPO_ROOT, 'AGENTS.md');
      const before = fs.existsSync(agents) ? fs.readFileSync(agents) : null;
      const transcript = writeTranscript(home, 't.jsonl', '{"n":1}\n');
      seedIndex(home, 'c-clv2', {
        lastRunAtMs: Date.now() - (121 * 60 * 1000),
        turnsSinceLastRun: 0,
        lastTranscriptMtimeMs: 1,
        lastTranscriptSize: 1,
        lastProcessedGenerationId: '',
        updatedAtMs: Date.now(),
      });
      bumpTranscript(transcript, '{"n":2}\n');
      runHook('stop', stopPayload('g-agents', transcript), {}, home);
      runHook('sessionStart', {
        conversation_id: 'c-clv2',
        generation_id: 'g-agents-2',
        workspace_roots: [REPO_ROOT],
      }, {}, home);
      runCli(['evolve'], home);
      if (before) assert.deepStrictEqual(fs.readFileSync(agents), before);
      const root = dataHome(home);
      for (const file of listFilesRecursive(home)) {
        const rel = path.relative(root, file);
        const underHome = path.relative(home, file);
        if (underHome === 't.jsonl' || underHome.startsWith(`t.jsonl`)) continue;
        assert.ok(rel && !rel.startsWith('..') && !path.isAbsolute(rel), `escaped write: ${file}`);
      }
    });
  });

  t('corrupt JSON and EISDIR fail open on stop', () => {
    withTempHome(home => {
      const mem = path.join(dataHome(home), 'memory');
      fs.mkdirSync(mem, { recursive: true });
      fs.writeFileSync(path.join(mem, 'index.json'), '{broken');
      const transcript = writeTranscript(home, 't.jsonl', '{"n":1}\n');
      const corrupt = runHook('stop', stopPayload('g-corrupt', transcript), {}, home);
      assert.strictEqual(corrupt.status, 0, corrupt.stderr);
      assert.deepStrictEqual(JSON.parse(corrupt.stdout || '{}'), {});

      fs.rmSync(path.join(mem, 'index.json'), { force: true });
      fs.mkdirSync(path.join(mem, 'index.json'));
      const eisdir = runHook('stop', stopPayload('g-eisdir-clv2', transcript), {}, home);
      assert.strictEqual(eisdir.status, 0, eisdir.stderr);
      assert.deepStrictEqual(JSON.parse(eisdir.stdout || '{}'), {});
    });
  });

  t('empty and malformed stop stdin fail open without followup_message', () => {
    withTempHome(home => {
      const empty = runHook('stop', '', {}, home);
      assert.strictEqual(empty.status, 0, empty.stderr);
      const bad = runHook('stop', '{nope', {}, home);
      assert.strictEqual(bad.status, 0, bad.stderr);
      assert.ok(!String(bad.stdout).includes('followup_message'));
    });
  });

  t('two HOME values stay isolated', () => {
    withTempHome(homeA => {
      withTempHome(homeB => {
        runCli(['learn', '--id', 'only-a', '--action', 'Home A only.', '--confidence', '0.9'], homeA);
        const statusB = runCli(['status'], homeB);
        const parsed = JSON.parse(statusB.stdout);
        assert.strictEqual(parsed.counts.project, 0);
        const statusA = JSON.parse(runCli(['status'], homeA).stdout);
        assert.ok(statusA.project.some(item => item.id === 'only-a'));
      });
    });
  });

  t('unchanged transcript does not extract after 10 turns on a fresh index', () => {
    withTempHome(home => {
      const transcript = writeTranscript(home, 't.jsonl', '{"n":1}\n');
      fireStops(home, transcript, 10, 'g-fresh');
      const skipped = readIndex(home);
      assert.ok(skipped && skipped.conversations['c-clv2']);
      assert.strictEqual(skipped.conversations['c-clv2'].turnsSinceLastRun, 10);
      assert.strictEqual(fs.existsSync(path.join(dataHome(home), 'memory', 'instincts')), false);
      bumpTranscript(transcript, '{"n":2}\n');
      const grown = runHook('stop', stopPayload('g-fresh-grow', transcript), {}, home);
      assert.strictEqual(grown.status, 0, grown.stderr);
      const after = readIndex(home);
      assert.strictEqual(after.conversations['c-clv2'].turnsSinceLastRun, 0);
      assert.ok(fs.existsSync(path.join(dataHome(home), 'memory', 'instincts')), 'extraction missing after growth');
    });
  });

  t('fresh conversation extracts after 121 minutes when transcript grows', () => {
    withTempHome(home => {
      const transcript = writeTranscript(home, 't.jsonl', '{"n":1}\n');
      const first = runHook('stop', stopPayload('g-fresh-time-1', transcript), {}, home);
      assert.strictEqual(first.status, 0, first.stderr);
      const index = readIndex(home);
      assert.ok(index && index.conversations['c-clv2']);
      assert.strictEqual(fs.existsSync(path.join(dataHome(home), 'memory', 'instincts')), false);
      const aged = Date.now() - (121 * 60 * 1000);
      index.conversations['c-clv2'].firstSeenAtMs = aged;
      index.conversations['c-clv2'].lastRunAtMs = 0;
      fs.writeFileSync(path.join(dataHome(home), 'memory', 'index.json'), `${JSON.stringify(index, null, 2)}\n`);
      bumpTranscript(transcript, '{"n":2}\n');
      const second = runHook('stop', stopPayload('g-fresh-time-2', transcript), {}, home);
      assert.strictEqual(second.status, 0, second.stderr);
      const after = readIndex(home);
      assert.strictEqual(after.conversations['c-clv2'].turnsSinceLastRun, 0);
      assert.ok(after.conversations['c-clv2'].lastRunAtMs > Date.now() - 60_000);
      assert.ok(fs.existsSync(path.join(dataHome(home), 'memory', 'instincts')));
    });
  });

  t('prototype keys in conversation_id and tool_name do not pollute Object.prototype', () => {
    withTempHome(home => {
      const transcript = writeTranscript(home, 't.jsonl', '{"n":1}\n');
      const beforeProto = Object.prototype.lastProcessedGenerationId;
      const beforeCtor = Object.prototype.tools;
      for (const conversationId of ['__proto__', 'constructor']) {
        const stop = runHook('stop', stopPayload(`g-${conversationId}`, transcript, { conversation_id: conversationId }), {}, home);
        assert.strictEqual(stop.status, 0, stop.stderr);
        const observe = runHook('preToolUse', {
          conversation_id: conversationId,
          generation_id: `g-obs-${conversationId}`,
          hook_event_name: 'preToolUse',
          tool_name: conversationId,
          tool_input: { file_path: 'src/app.js' },
          workspace_roots: [REPO_ROOT],
        }, {}, home);
        assert.strictEqual(observe.status, 0, observe.stderr);
      }
      assert.strictEqual(Object.prototype.lastProcessedGenerationId, beforeProto);
      assert.strictEqual(Object.prototype.tools, beforeCtor);
      assert.strictEqual(Object.prototype.constructor === Object, true);
      const index = readIndex(home);
      assert.ok(index && index.conversations);
      assert.strictEqual(Object.keys(index.conversations).length, 2);
      assert.strictEqual(Object.hasOwn(index.conversations, '__proto__'), false);
      assert.strictEqual(Object.hasOwn(index.conversations, 'constructor'), false);
      const obsDir = path.join(dataHome(home), 'memory', 'observations');
      assert.ok(fs.existsSync(obsDir));
      for (const name of fs.readdirSync(obsDir)) {
        const doc = JSON.parse(fs.readFileSync(path.join(obsDir, name), 'utf8'));
        assert.ok(doc.tools && typeof doc.tools === 'object');
        assert.strictEqual(Object.hasOwn(doc.tools, '__proto__'), false);
        assert.strictEqual(Object.hasOwn(doc.tools, 'constructor'), false);
        assert.ok(Object.keys(doc.tools).length >= 1);
      }
    });
  });

  t('import rejects 10-level nested __proto__ payloads', () => {
    withTempHome(home => {
      let nested = '{"__proto__":{"polluted":true}}';
      for (let i = 0; i < 10; i += 1) nested = `{"wrap":${nested}}`;
      const file = path.join(home, 'deep-proto.json');
      fs.writeFileSync(file, `{"instincts":[{"id":"deep","action":"nope","extra":${nested}}]}\n`);
      const result = runCli(['import', '--in', file], home);
      assert.notStrictEqual(result.status, 0);
      assert.ok(/prototype pollution/i.test(result.stdout));
    });
  });

  t('CLI learn --confidence 0.8 stores 0.8 and evolve retains it', () => {
    withTempHome(home => {
      const learned = runCli([
        'learn', '--id', 'built-conf', '--action', 'Built confidence', '--confidence', '0.8',
      ], home);
      assert.strictEqual(learned.status, 0, learned.stderr + learned.stdout);
      const saved = JSON.parse(learned.stdout);
      assert.strictEqual(saved.ok, true);
      assert.strictEqual(saved.instinct.confidence, 0.8);
      const status = JSON.parse(runCli(['status'], home).stdout);
      const stored = status.project.find(item => item.id === 'built-conf');
      assert.ok(stored, 'built-conf missing from status');
      assert.strictEqual(stored.confidence, 0.8);
      const evolved = runCli(['evolve'], home);
      assert.strictEqual(evolved.status, 0, evolved.stderr + evolved.stdout);
      const summary = JSON.parse(evolved.stdout);
      const kept = (summary.summary.instincts || []).find(item => item.id === 'built-conf');
      assert.ok(kept, 'evolve dropped built-conf');
      assert.strictEqual(kept.confidence, 0.8);
    });
  });

  t('CLI --help and -h print usage and exit 0', () => {
    withTempHome(home => {
      for (const flag of ['--help', '-h']) {
        const result = runCli([flag], home);
        assert.strictEqual(result.status, 0, `${flag} -> ${result.status} ${result.stdout} ${result.stderr}`);
        assert.ok(/Usage:/i.test(result.stdout));
        assert.ok(/Examples:/i.test(result.stdout));
      }
      const unknown = runCli(['not-a-command'], home);
      assert.notStrictEqual(unknown.status, 0);
    });
  });

  console.log(`\n=== ${passed} passed, ${failed} failed ===\n`);
  process.exit(failed > 0 ? 1 : 0);
}

runTests();
