'use strict';

/**
 * Stop-hook CLv2 gating: generation_id dedup, turn/time cadence, mtime/size growth.
 * Never emits followup_message. Fail-open on I/O or malformed state.
 */

const fs = require('fs');
const path = require('path');
const store = require('./clv2-store');

const DEFAULT_MIN_TURNS = 10;
const DEFAULT_MIN_MINUTES = 120;
const INDEX_VERSION = 1;
const MAX_CONVERSATIONS = 200;

function parsePositiveInt(value, fallback) {
  if (value === undefined || value === null || String(value).trim() === '') return fallback;
  const parsed = Number.parseInt(String(value), 10);
  if (!Number.isFinite(parsed) || parsed <= 0) return fallback;
  return parsed;
}

function envOrLegacy(env, primary, legacy) {
  if (!env) return undefined;
  if (env[primary] !== undefined && env[primary] !== null && String(env[primary]).trim() !== '') return env[primary];
  return env[legacy];
}

function minTurns(env) {
  return parsePositiveInt(envOrLegacy(env, 'EGB_CLV2_MIN_TURNS', 'ECC_CLV2_MIN_TURNS'), DEFAULT_MIN_TURNS);
}

function minMinutes(env) {
  return parsePositiveInt(envOrLegacy(env, 'EGB_CLV2_MIN_MINUTES', 'ECC_CLV2_MIN_MINUTES'), DEFAULT_MIN_MINUTES);
}

function emptyIndex() {
  return { version: INDEX_VERSION, conversations: store.nullMap(), transcripts: store.nullMap() };
}

function finiteOrZero(value) {
  const num = store.finiteNumberOrNull(value);
  return num == null ? 0 : num;
}

function indexPath(env) {
  const root = store.dataHome(env);
  return store.assertSafeDataPath(root, store.containedPath(root, 'memory', 'index.json'));
}

function loadIndex(env) {
  try {
    const file = indexPath(env);
    const doc = store.readJsonSafe(file);
    if (!doc || doc.version !== INDEX_VERSION) return emptyIndex();
    const conversations = store.nullMap();
    const src = doc.conversations && typeof doc.conversations === 'object' && !Array.isArray(doc.conversations)
      ? doc.conversations
      : {};
    for (const [key, value] of Object.entries(src)) {
      const id = store.safeId(key, '');
      if (!id || !value || typeof value !== 'object' || Array.isArray(value)) continue;
      const turns = store.finiteNumberOrNull(value.turnsSinceLastRun);
      conversations[id] = {
        lastRunAtMs: finiteOrZero(value.lastRunAtMs),
        firstSeenAtMs: finiteOrZero(value.firstSeenAtMs),
        turnsSinceLastRun: turns != null && turns >= 0 ? Math.floor(turns) : 0,
        lastTranscriptMtimeMs: store.finiteNumberOrNull(value.lastTranscriptMtimeMs),
        lastTranscriptSize: store.finiteNumberOrNull(value.lastTranscriptSize),
        lastProcessedGenerationId: typeof value.lastProcessedGenerationId === 'string'
          ? store.safeId(value.lastProcessedGenerationId, '')
          : '',
        updatedAtMs: finiteOrZero(value.updatedAtMs),
      };
    }
    return { version: INDEX_VERSION, conversations, transcripts: store.nullMap() };
  } catch {
    return emptyIndex();
  }
}

function pruneConversations(conversations) {
  const keys = Object.keys(conversations);
  if (keys.length <= MAX_CONVERSATIONS) return conversations;
  keys.sort((a, b) => (conversations[a].updatedAtMs || 0) - (conversations[b].updatedAtMs || 0));
  const drop = keys.length - MAX_CONVERSATIONS;
  for (let i = 0; i < drop; i += 1) delete conversations[keys[i]];
  return conversations;
}

function saveIndex(env, index) {
  const conversations = pruneConversations({ ...(index.conversations || {}) });
  store.atomicWriteJson(env, ['memory', 'index.json'], {
    version: INDEX_VERSION,
    conversations,
    transcripts: store.nullMap(),
  });
}

function conversationState(index, conversationId) {
  const current = Object.hasOwn(index.conversations, conversationId)
    ? index.conversations[conversationId]
    : null;
  if (current) return current;
  return {
    lastRunAtMs: 0,
    firstSeenAtMs: 0,
    turnsSinceLastRun: 0,
    lastTranscriptMtimeMs: null,
    lastTranscriptSize: null,
    lastProcessedGenerationId: '',
    updatedAtMs: 0,
  };
}

function transcriptStat(transcriptPath) {
  if (!transcriptPath || typeof transcriptPath !== 'string') return null;
  if (transcriptPath.includes('\0')) return null;
  try {
    const st = fs.statSync(transcriptPath);
    if (!st.isFile()) return null;
    return { mtimeMs: st.mtimeMs, size: st.size };
  } catch {
    return null;
  }
}

function hasTranscriptGrowth(state, stat) {
  if (!stat) return false;
  if (state.lastTranscriptMtimeMs == null && state.lastTranscriptSize == null) return false;
  if (state.lastTranscriptMtimeMs != null && stat.mtimeMs > state.lastTranscriptMtimeMs) return true;
  if (state.lastTranscriptSize != null && stat.size > state.lastTranscriptSize) return true;
  return false;
}

function shouldCountTurn(payload) {
  if (!payload) return false;
  const status = payload.status == null ? 'completed' : String(payload.status);
  const loopCount = Number.isFinite(payload.loop_count) ? payload.loop_count : 0;
  return status === 'completed' && loopCount === 0;
}

function minutesSinceLastRun(state, now) {
  const baseline = state.lastRunAtMs || state.firstSeenAtMs;
  if (!baseline) return 0;
  return Math.max(0, Math.floor((now - baseline) / 60000));
}

function evaluateGate(env, payload, state, now = Date.now()) {
  const turns = state.turnsSinceLastRun;
  const minutes = minutesSinceLastRun(state, now);
  const stat = transcriptStat(payload && payload.transcript_path);
  const growth = hasTranscriptGrowth(state, stat);
  const cadence = turns >= minTurns(env) || minutes >= minMinutes(env);
  return {
    run: Boolean(cadence && growth),
    turns,
    minutes,
    growth,
    stat,
  };
}

function onStop(ctx) {
  const env = ctx.env || {};
  const payload = ctx.payload || {};
  const conversationId = store.safeId(payload.conversation_id || payload.session_id || 'unknown');
  const generationId = payload.generation_id == null || String(payload.generation_id) === ''
    ? ''
    : store.safeId(payload.generation_id, '');
  const index = loadIndex(env);
  const state = conversationState(index, conversationId);
  if (generationId && state.lastProcessedGenerationId === generationId) {
    return { extracted: false, reason: 'duplicate-generation' };
  }
  if (generationId) state.lastProcessedGenerationId = generationId;
  if (shouldCountTurn(payload)) state.turnsSinceLastRun += 1;
  const now = Date.now();
  if (!state.firstSeenAtMs) state.firstSeenAtMs = now;
  const gate = evaluateGate(env, payload, state, now);
  const missingBaseline = Boolean(
    gate.stat && state.lastTranscriptMtimeMs == null && state.lastTranscriptSize == null
  );
  if (missingBaseline) {
    state.lastTranscriptMtimeMs = gate.stat.mtimeMs;
    state.lastTranscriptSize = gate.stat.size;
  }
  let extracted = false;
  if (gate.run && !missingBaseline) {
    store.extractFromObservations(env, payload, ctx.projectDir);
    state.lastRunAtMs = now;
    state.turnsSinceLastRun = 0;
    if (gate.stat) {
      state.lastTranscriptMtimeMs = gate.stat.mtimeMs;
      state.lastTranscriptSize = gate.stat.size;
    }
    extracted = true;
  }
  state.updatedAtMs = now;
  index.conversations[conversationId] = state;
  saveIndex(env, index);
  return { extracted, reason: extracted ? 'ran' : 'gated', gate };
}

function sessionStartContext(ctx) {
  const extra = [];
  try {
    const root = store.dataHome(ctx.env);
    const conv = store.safeId((ctx.payload && (ctx.payload.conversation_id || ctx.payload.session_id)) || 'unknown');
    const checkpoint = store.readJsonSafe(
      store.assertSafeDataPath(root, store.containedPath(root, 'memory', 'checkpoints', `${conv}.json`))
    );
    if (checkpoint && Array.isArray(checkpoint.instincts) && checkpoint.instincts.length) {
      extra.push(`Pre-compact checkpoint instincts: ${checkpoint.instincts.length}`);
    }
  } catch {
    // fail open
  }
  return store.formatContext(ctx.env, ctx.projectDir, extra);
}

function onPreCompact(ctx) {
  const index = loadIndex(ctx.env);
  const conversationId = store.safeId(
    (ctx.payload && (ctx.payload.conversation_id || ctx.payload.session_id)) || 'unknown'
  );
  const state = conversationState(index, conversationId);
  return store.writeCheckpoint(ctx.env, ctx.payload, ctx.projectDir, state.turnsSinceLastRun);
}

function observe(ctx) {
  store.recordObservation(ctx.env, ctx.payload, ctx.projectDir);
}

module.exports = {
  DEFAULT_MIN_TURNS,
  DEFAULT_MIN_MINUTES,
  minTurns,
  minMinutes,
  loadIndex,
  saveIndex,
  evaluateGate,
  onStop,
  sessionStartContext,
  onPreCompact,
  observe,
  transcriptStat,
  hasTranscriptGrowth,
  shouldCountTurn,
};
