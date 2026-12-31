'use strict';

/**
 * Symlink-safe CLv2 instinct store under the agent data home.
 * Never writes secrets, raw prompts, or raw tool_input values.
 */

const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');

const SAFE_ID_RE = /^[A-Za-z0-9._-]+$/;
const DANGEROUS_KEYS = new Set([
  '__proto__', 'prototype', 'constructor', 'toString', 'valueOf', 'hasOwnProperty',
]);
const SECRET_PATTERNS = [
  /sk-[a-zA-Z0-9]{20,}/,
  /ghp_[a-zA-Z0-9]{36,}/,
  /AKIA[A-Z0-9]{16}/,
  /xox[bpsa]-[a-zA-Z0-9-]+/,
  /-----BEGIN (RSA |EC )?PRIVATE KEY-----/,
];
const MAX_INSTINCTS = 64;
const MAX_IMPORT_BYTES = 256 * 1024;
const MAX_TEXT = 240;
const MAX_CONTEXT = 3500;
const STORE_VERSION = 1;

function homeDir(env) {
  const explicit = (env && (env.HOME || env.USERPROFILE)) || '';
  if (explicit && String(explicit).trim()) return path.resolve(explicit);
  return os.homedir();
}

function dataHome(env) {
  const primary = env && typeof env.EGB_DATA_HOME === 'string' ? env.EGB_DATA_HOME.trim() : '';
  if (primary) return path.resolve(primary);
  const legacy = env && typeof env.ECC_AGENT_DATA_HOME === 'string' ? env.ECC_AGENT_DATA_HOME.trim() : '';
  if (legacy) return path.resolve(legacy);
  return path.join(homeDir(env), '.cursor', 'egb');
}

function lstatOrNull(item) {
  try {
    return fs.lstatSync(item);
  } catch (err) {
    if (err && err.code === 'ENOENT') return null;
    throw err;
  }
}

function containedPath(root, ...parts) {
  const resolvedRoot = path.resolve(root);
  const resolved = path.resolve(resolvedRoot, ...parts);
  const prefix = resolvedRoot.endsWith(path.sep) ? resolvedRoot : `${resolvedRoot}${path.sep}`;
  if (resolved !== resolvedRoot && !resolved.startsWith(prefix)) {
    throw new Error('path escapes agent data home');
  }
  return resolved;
}

function assertSafeDataPath(root, target) {
  const resolvedRoot = path.resolve(root);
  const resolvedTarget = containedPath(resolvedRoot, path.relative(resolvedRoot, path.resolve(target)));
  const rel = path.relative(resolvedRoot, resolvedTarget);
  const segs = !rel || rel === '' ? [] : rel.split(path.sep).filter(Boolean);
  const chain = [resolvedRoot];
  for (let i = 0; i < segs.length; i += 1) {
    chain.push(path.join(resolvedRoot, ...segs.slice(0, i + 1)));
  }
  for (const item of chain) {
    const st = lstatOrNull(item);
    if (!st) break;
    if (st.isSymbolicLink()) {
      throw new Error('symlink component under agent data home');
    }
  }
  let ancestor = resolvedTarget;
  while (!lstatOrNull(ancestor)) {
    const parent = path.dirname(ancestor);
    if (parent === ancestor) break;
    ancestor = parent;
  }
  const rootStat = lstatOrNull(resolvedRoot);
  const ancStat = lstatOrNull(ancestor);
  if (rootStat && ancStat) {
    if (ancStat.isSymbolicLink()) {
      throw new Error('symlink ancestor under agent data home');
    }
    const realRoot = fs.realpathSync(resolvedRoot);
    const realAnc = fs.realpathSync(ancestor);
    const realPrefix = realRoot.endsWith(path.sep) ? realRoot : `${realRoot}${path.sep}`;
    if (realAnc !== realRoot && !realAnc.startsWith(realPrefix)) {
      throw new Error('realpath escapes agent data home');
    }
  }
  return resolvedTarget;
}

function hashId(raw) {
  return crypto.createHash('sha256').update(raw).digest('hex');
}

function isDangerousKey(value) {
  return DANGEROUS_KEYS.has(String(value || ''));
}

function safeId(value, fallback = 'unknown') {
  const raw = String(value || '').trim();
  if (!raw) return fallback;
  if (
    raw.includes('\0') || raw.includes('..') || raw.includes('/') || raw.includes('\\')
    || isDangerousKey(raw)
  ) {
    return hashId(raw);
  }
  if (SAFE_ID_RE.test(raw) && raw !== '.' && raw !== '..') return raw;
  return hashId(raw);
}

function finiteNumberOrNull(value) {
  if (value === null || value === undefined) return null;
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  return null;
}

function parseFiniteNumber(value) {
  if (value === null || value === undefined) return null;
  if (typeof value === 'string' && value.trim() === '') return null;
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!/^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/.test(trimmed)) return null;
  const parsed = Number(trimmed);
  return Number.isFinite(parsed) ? parsed : null;
}

function nullMap() {
  return Object.create(null);
}

function projectKey(projectDir) {
  const raw = String(projectDir || '').trim() || 'global';
  return crypto.createHash('sha256').update(raw).digest('hex').slice(0, 16);
}

function clampConfidence(value) {
  const num = parseFiniteNumber(value);
  if (num == null) return 0.5;
  if (num < 0) return 0;
  if (num > 1) return 1;
  return Math.round(num * 1000) / 1000;
}

function looksSecret(text) {
  const value = String(text || '');
  return SECRET_PATTERNS.some(pattern => pattern.test(value));
}

function sanitizeText(value, fallback = '') {
  let text = String(value == null ? '' : value).replace(/\0/g, '').replace(/\s+/g, ' ').trim();
  if (!text) return fallback;
  if (looksSecret(text)) return fallback;
  if (text.length > MAX_TEXT) text = text.slice(0, MAX_TEXT);
  return text;
}

function hasDangerousKey(value) {
  if (!value || typeof value !== 'object') return false;
  const stack = [value];
  const seen = new Set();
  while (stack.length) {
    const current = stack.pop();
    if (!current || typeof current !== 'object' || seen.has(current)) continue;
    seen.add(current);
    if (Array.isArray(current)) {
      for (const item of current) stack.push(item);
      continue;
    }
    for (const key of Object.keys(current)) {
      if (DANGEROUS_KEYS.has(key) || key === '__proto__') return true;
      stack.push(current[key]);
    }
  }
  return false;
}

function stripBom(text) {
  if (!text) return '';
  return text.charCodeAt(0) === 0xFEFF ? text.slice(1) : text;
}

function readJsonSafe(file) {
  try {
    const st = lstatOrNull(file);
    if (!st || !st.isFile()) return null;
    const parsed = JSON.parse(stripBom(fs.readFileSync(file, 'utf8')));
    if (!parsed || typeof parsed !== 'object') return null;
    if (hasDangerousKey(parsed)) return null;
    return parsed;
  } catch {
    return null;
  }
}

function ensureDirSafe(root, dir) {
  const resolved = assertSafeDataPath(root, dir);
  fs.mkdirSync(resolved, { recursive: true });
  assertSafeDataPath(root, resolved);
  return resolved;
}

function atomicWriteJson(env, parts, value) {
  const root = dataHome(env);
  const file = assertSafeDataPath(root, containedPath(root, ...parts));
  const dir = path.dirname(file);
  ensureDirSafe(root, dir);
  assertSafeDataPath(root, file);
  const tmp = assertSafeDataPath(
    root,
    path.join(dir, `.${path.basename(file)}.${process.pid}.${Date.now()}.tmp`)
  );
  const body = `${JSON.stringify(value, null, 2)}\n`;
  fs.writeFileSync(tmp, body, 'utf8');
  try {
    fs.renameSync(tmp, file);
  } catch {
    try {
      fs.unlinkSync(file);
    } catch {
      // dest may not exist
    }
    fs.renameSync(tmp, file);
  }
  return file;
}

function memoryParts(...rest) {
  return ['memory', ...rest];
}

function instinctsFile(scope, projectDir) {
  if (scope === 'global') return memoryParts('instincts', 'global.json');
  return memoryParts('instincts', `${projectKey(projectDir)}.json`);
}

function emptyStore(scope, projectDir) {
  return {
    version: STORE_VERSION,
    scope: scope === 'global' ? 'global' : 'project',
    project_id: scope === 'global' ? null : projectKey(projectDir),
    instincts: [],
  };
}

function normalizeInstinct(raw, scope, projectDir) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  if (hasDangerousKey(raw)) return null;
  const id = safeId(raw.id, '');
  if (!id) return null;
  const trigger = sanitizeText(raw.trigger, 'session observation');
  const action = sanitizeText(raw.action, '');
  if (!action) return null;
  const uses = finiteNumberOrNull(raw.uses);
  const updatedAt = finiteNumberOrNull(raw.updated_at);
  return {
    id,
    trigger,
    action,
    confidence: clampConfidence(raw.confidence),
    domain: sanitizeText(raw.domain, 'workflow') || 'workflow',
    source: sanitizeText(raw.source, 'clv2') || 'clv2',
    scope: scope === 'global' ? 'global' : 'project',
    project_id: scope === 'global' ? null : projectKey(projectDir),
    uses: uses != null && uses > 0 ? Math.min(10000, Math.floor(uses)) : 1,
    updated_at: updatedAt != null ? updatedAt : Date.now(),
  };
}

function pruneInstincts(list) {
  const items = Array.isArray(list) ? list.slice() : [];
  items.sort((a, b) => {
    if (b.confidence !== a.confidence) return b.confidence - a.confidence;
    return (b.updated_at || 0) - (a.updated_at || 0);
  });
  return items.slice(0, MAX_INSTINCTS);
}

function loadInstincts(env, scope, projectDir) {
  const root = dataHome(env);
  try {
    const file = assertSafeDataPath(root, containedPath(root, ...instinctsFile(scope, projectDir)));
    const doc = readJsonSafe(file);
    if (!doc || !Array.isArray(doc.instincts)) return emptyStore(scope, projectDir);
    const instincts = [];
    for (const item of doc.instincts) {
      const normalized = normalizeInstinct(item, scope, projectDir);
      if (normalized) instincts.push(normalized);
    }
    return {
      ...emptyStore(scope, projectDir),
      instincts: pruneInstincts(instincts),
    };
  } catch {
    return emptyStore(scope, projectDir);
  }
}

function saveInstincts(env, scope, projectDir, store) {
  const instincts = pruneInstincts((store && store.instincts) || []);
  atomicWriteJson(env, instinctsFile(scope, projectDir), {
    version: STORE_VERSION,
    scope: scope === 'global' ? 'global' : 'project',
    project_id: scope === 'global' ? null : projectKey(projectDir),
    instincts,
  });
  return instincts;
}

function upsertInstinct(env, input, projectDir) {
  const scope = input && input.scope === 'global' ? 'global' : 'project';
  const incoming = normalizeInstinct(input, scope, projectDir);
  if (!incoming) return null;
  const store = loadInstincts(env, scope, projectDir);
  const idx = store.instincts.findIndex(item => item.id === incoming.id);
  if (idx === -1) {
    store.instincts.push(incoming);
  } else {
    const prev = store.instincts[idx];
    store.instincts[idx] = {
      ...prev,
      trigger: incoming.trigger || prev.trigger,
      action: incoming.action || prev.action,
      domain: incoming.domain || prev.domain,
      confidence: clampConfidence(Math.max(prev.confidence, incoming.confidence) + 0.05),
      uses: Math.min(10000, (prev.uses || 1) + 1),
      updated_at: Date.now(),
    };
  }
  store.instincts = saveInstincts(env, scope, projectDir, store);
  return store.instincts.find(item => item.id === incoming.id) || null;
}

function listInstincts(env, projectDir) {
  const project = loadInstincts(env, 'project', projectDir).instincts;
  const global = loadInstincts(env, 'global', projectDir).instincts;
  return { project, global };
}

function topInstincts(env, projectDir, limit = 8) {
  const { project, global } = listInstincts(env, projectDir);
  return [...project, ...global]
    .sort((a, b) => b.confidence - a.confidence || (b.updated_at || 0) - (a.updated_at || 0))
    .slice(0, limit);
}

function formatContext(env, projectDir, extraLines = []) {
  const lines = ['EGB CLv2 memory (bounded, project + global):'];
  const top = topInstincts(env, projectDir, 8);
  if (!top.length) lines.push('- No high-confidence instincts stored yet.');
  for (const item of top) {
    lines.push(`- [${item.confidence.toFixed(2)}] ${item.id}: ${item.action}`);
  }
  for (const extra of extraLines) {
    const text = sanitizeText(extra, '');
    if (text) lines.push(text);
  }
  let block = lines.join('\n');
  if (block.length > MAX_CONTEXT) block = `${block.slice(0, MAX_CONTEXT - 1)}…`;
  return block;
}

function exportInstincts(env, projectDir) {
  const { project, global } = listInstincts(env, projectDir);
  return {
    version: STORE_VERSION,
    exported_at: Date.now(),
    instincts: [...project, ...global],
  };
}

function parseImportPayload(raw) {
  if (raw == null) return { ok: false, error: 'empty payload' };
  let doc = raw;
  if (typeof raw === 'string' || Buffer.isBuffer(raw)) {
    const text = stripBom(String(raw));
    if (Buffer.byteLength(text, 'utf8') > MAX_IMPORT_BYTES) {
      return { ok: false, error: 'payload too large' };
    }
    try {
      doc = JSON.parse(text);
    } catch {
      return { ok: false, error: 'malformed JSON' };
    }
  }
  if (!doc || typeof doc !== 'object' || Array.isArray(doc)) {
    return { ok: false, error: 'payload must be an object' };
  }
  if (hasDangerousKey(doc)) return { ok: false, error: 'prototype pollution rejected' };
  const list = Array.isArray(doc.instincts) ? doc.instincts : null;
  if (!list) return { ok: false, error: 'missing instincts array' };
  if (list.length > 256) return { ok: false, error: 'too many instincts' };
  return { ok: true, instincts: list };
}

function importInstincts(env, raw, projectDir) {
  const parsed = parseImportPayload(raw);
  if (!parsed.ok) return parsed;
  let imported = 0;
  for (const item of parsed.instincts) {
    if (!item || typeof item !== 'object') continue;
    const idRaw = String(item.id || '');
    if (idRaw.includes('..') || idRaw.includes('/') || idRaw.includes('\\') || idRaw.includes('\0')) {
      return { ok: false, error: 'path traversal in instinct id' };
    }
    const saved = upsertInstinct(env, item, projectDir);
    if (saved) imported += 1;
  }
  return { ok: true, imported };
}

function evolveInstincts(env, projectDir) {
  const top = topInstincts(env, projectDir, 16).filter(item => item.confidence >= 0.7);
  const summary = {
    version: STORE_VERSION,
    project_id: projectKey(projectDir),
    evolved_at: Date.now(),
    instincts: top.map(item => ({
      id: item.id,
      confidence: item.confidence,
      action: item.action,
      scope: item.scope,
    })),
  };
  atomicWriteJson(env, memoryParts('summaries', `${projectKey(projectDir)}.json`), summary);
  return summary;
}

function recordObservation(env, payload, projectDir) {
  const conversation = safeId((payload && (payload.conversation_id || payload.session_id)) || 'unknown');
  const rawTool = sanitizeText((payload && payload.tool_name) || (payload && payload.hook_event_name) || 'event', 'event')
    .replace(/[^A-Za-z0-9._-]/g, '')
    .slice(0, 64) || 'event';
  const tool = safeId(rawTool, 'event');
  const root = dataHome(env);
  const parts = memoryParts('observations', `${conversation}.json`);
  let doc = { version: STORE_VERSION, tools: nullMap(), events: 0, project_id: projectKey(projectDir) };
  try {
    const file = assertSafeDataPath(root, containedPath(root, ...parts));
    const existing = readJsonSafe(file);
    if (existing && existing.tools && typeof existing.tools === 'object' && !Array.isArray(existing.tools)) {
      doc = {
        version: STORE_VERSION,
        tools: nullMap(),
        events: finiteNumberOrNull(existing.events) || 0,
        project_id: projectKey(projectDir),
      };
      for (const [key, count] of Object.entries(existing.tools)) {
        const safeKey = safeId(sanitizeText(key, '').replace(/[^A-Za-z0-9._-]/g, '').slice(0, 64), '');
        if (!safeKey) continue;
        const n = finiteNumberOrNull(count);
        if (n != null && n > 0) doc.tools[safeKey] = Math.min(10000, Math.floor(n));
      }
    }
  } catch {
    return;
  }
  doc.events = Math.min(100000, (doc.events || 0) + 1);
  const prev = Object.hasOwn(doc.tools, tool) ? doc.tools[tool] : 0;
  doc.tools[tool] = Math.min(10000, prev + 1);
  try {
    atomicWriteJson(env, parts, doc);
  } catch {
    // fail open
  }
}

function extractFromObservations(env, payload, projectDir) {
  const conversation = safeId((payload && (payload.conversation_id || payload.session_id)) || 'unknown');
  let observed = null;
  try {
    const root = dataHome(env);
    const file = assertSafeDataPath(root, containedPath(root, ...memoryParts('observations', `${conversation}.json`)));
    observed = readJsonSafe(file);
  } catch {
    observed = null;
  }
  const status = sanitizeText(payload && payload.status, 'unknown') || 'unknown';
  upsertInstinct(env, {
    id: 'session-complete',
    trigger: 'when a generation stops',
    action: `Last stop status was ${status}. Review session-data before the next change.`,
    confidence: 0.55,
    domain: 'workflow',
    source: 'stop-extract',
    scope: 'project',
  }, projectDir);
  if (observed && observed.tools && typeof observed.tools === 'object') {
    for (const [tool, count] of Object.entries(observed.tools)) {
      const n = finiteNumberOrNull(count);
      if (n == null || n < 2) continue;
      const id = safeId(`tool-${tool}`, '');
      if (!id) continue;
      upsertInstinct(env, {
        id,
        trigger: `when using ${tool}`,
        action: `Tool ${tool} was used repeatedly in this project.`,
        confidence: 0.6,
        domain: 'workflow',
        source: 'observe',
        scope: 'project',
      }, projectDir);
    }
  }
}

function writeCheckpoint(env, payload, projectDir, turnCount) {
  const conversation = safeId((payload && (payload.conversation_id || payload.session_id)) || 'unknown');
  const snapshot = {
    version: STORE_VERSION,
    conversation_id: conversation,
    generation_id: safeId((payload && payload.generation_id) || '', ''),
    project_id: projectKey(projectDir),
    turn_count: finiteNumberOrNull(turnCount) ?? 0,
    instincts: topInstincts(env, projectDir, 8).map(item => ({
      id: item.id,
      confidence: item.confidence,
      action: item.action,
    })),
    at: Date.now(),
  };
  atomicWriteJson(env, memoryParts('checkpoints', `${conversation}.json`), snapshot);
  return snapshot;
}

module.exports = {
  MAX_INSTINCTS,
  MAX_CONTEXT,
  MAX_IMPORT_BYTES,
  dataHome,
  homeDir,
  containedPath,
  assertSafeDataPath,
  safeId,
  isDangerousKey,
  finiteNumberOrNull,
  parseFiniteNumber,
  nullMap,
  projectKey,
  clampConfidence,
  sanitizeText,
  hasDangerousKey,
  readJsonSafe,
  atomicWriteJson,
  loadInstincts,
  saveInstincts,
  upsertInstinct,
  listInstincts,
  topInstincts,
  formatContext,
  exportInstincts,
  parseImportPayload,
  importInstincts,
  evolveInstincts,
  recordObservation,
  extractFromObservations,
  writeCheckpoint,
};
