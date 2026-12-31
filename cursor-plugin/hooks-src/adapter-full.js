'use strict';

/**
 * Native Grok Build hook adapter for Everything Grok Build.
 * Translates event payloads into EGB hook-id handlers and Cursor/Grok
 * stdout JSON. No shell, no bash, no repo writes.
 */

const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { findGitBypass, classifyRmCommand, findDevServer } = require('./shell-parse');
const clv2 = require('./clv2-gate');

const VALID_PROFILES = new Set(['minimal', 'standard', 'strict']);
const SECRET_PATTERNS = [
  /sk-[a-zA-Z0-9]{20,}/,
  /ghp_[a-zA-Z0-9]{36,}/,
  /AKIA[A-Z0-9]{16}/,
  /xox[bpsa]-[a-zA-Z0-9-]+/,
  /-----BEGIN (RSA |EC )?PRIVATE KEY-----/,
];
const SAFE_ENV_EXAMPLES = new Set(['.env.example', '.env.sample', '.env.template']);
const SENSITIVE_BASENAMES = new Set([
  '.env', 'id_rsa', 'id_ed25519', '.npmrc', '.netrc',
  'credentials.json', 'secrets.json', 'secrets.yaml', 'secrets.yml',
]);
const PROTECTED_CONFIG_RE = /(^|[\\/])(\.eslintrc(\.(js|cjs|json|yml|yaml))?|eslint\.config\.[cm]?[jt]s|\.prettierrc(\.(js|cjs|json|yml|yaml))?|prettier\.config\.[cm]?js|tsconfig(\..+)?\.json|biome\.jsonc?)$/i;
const DOC_FILE_RE = /\.(md|mdc|txt)$/i;
const PERMISSION_EVENTS = new Set([
  'preToolUse',
  'beforeShellExecution',
  'beforeMCPExecution',
  'beforeReadFile',
  'beforeTabFileRead',
  'subagentStart',
]);
const SAFE_ID_RE = /^[A-Za-z0-9._-]+$/;

function homeDir(env) {
  const explicit = (env && (env.HOME || env.USERPROFILE)) || '';
  if (explicit && String(explicit).trim()) return path.resolve(explicit);
  return os.homedir();
}

function envOrLegacy(env, primary, legacy) {
  if (!env) return undefined;
  if (env[primary] !== undefined && env[primary] !== null && String(env[primary]).trim() !== '') return env[primary];
  return env[legacy];
}

function dataHome(env) {
  const primary = env && typeof env.EGB_DATA_HOME === 'string' ? env.EGB_DATA_HOME.trim() : '';
  if (primary) return path.resolve(primary);
  const legacy = env && typeof env.ECC_AGENT_DATA_HOME === 'string' ? env.ECC_AGENT_DATA_HOME.trim() : '';
  if (legacy) return path.resolve(legacy);
  return path.join(homeDir(env), '.cursor', 'egb');
}

function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true });
}

function readJsonSafe(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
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

function isSensitiveFile(filePath) {
  const base = path.basename(String(filePath || '')).toLowerCase();
  if (!base) return false;
  if (SENSITIVE_BASENAMES.has(base)) return true;
  if (base.startsWith('.env.') && !SAFE_ENV_EXAMPLES.has(base)) return true;
  return /\.(key|pem|p12|pfx)$/.test(base);
}

function lstatOrNull(item) {
  try {
    return fs.lstatSync(item);
  } catch (err) {
    if (err && err.code === 'ENOENT') return null;
    throw err;
  }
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

function safeId(value, fallback = 'unknown') {
  const raw = String(value || '').trim();
  if (raw && SAFE_ID_RE.test(raw) && raw !== '.' && raw !== '..') return raw;
  if (!raw) return fallback;
  return crypto.createHash('sha256').update(raw).digest('hex');
}

function writeJson(file, value) {
  ensureDir(path.dirname(file));
  fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
}

function writeDataJson(env, parts, value) {
  const root = dataHome(env);
  const file = assertSafeDataPath(root, containedPath(root, ...parts));
  assertSafeDataPath(root, path.dirname(file));
  writeJson(file, value);
  return file;
}

function appendLog(env, line) {
  try {
    const root = dataHome(env);
    const file = assertSafeDataPath(root, containedPath(root, 'hooks.log'));
    ensureDir(path.dirname(file));
    fs.appendFileSync(file, `${line}\n`, 'utf8');
  } catch {
    // logging must never fail the hook
  }
}

function parseBoolean(value, fallback = true) {
  if (value === undefined || value === null || String(value).trim() === '') return fallback;
  const normalized = String(value).trim().toLowerCase();
  if (['1', 'true', 'yes', 'on'].includes(normalized)) return true;
  if (['0', 'false', 'no', 'off'].includes(normalized)) return false;
  return fallback;
}

function readSetup(env) {
  const setupPath = path.join(dataHome(env), 'setup.json');
  const configPath = path.join(dataHome(env), 'config.json');
  const setup = readJsonSafe(setupPath) || {};
  const config = readJsonSafe(configPath) || {};
  const hooks = setup.hooks && typeof setup.hooks === 'object' && !Array.isArray(setup.hooks)
    ? setup.hooks
    : {};
  return {
    enabled: hooks.enabled,
    profile: hooks.profile || config.hook_profile || config.profile,
  };
}

function hooksEnabled(env) {
  const managed = readSetup(env);
  const selectedEnabled = envOrLegacy(env, 'EGB_HOOKS_ENABLED', 'ECC_HOOKS_ENABLED');
  const raw = selectedEnabled !== undefined ? selectedEnabled : managed.enabled;
  return parseBoolean(raw, true);
}

function hookProfile(env) {
  const managed = readSetup(env);
  const selected = envOrLegacy(env, 'EGB_HOOK_PROFILE', 'ECC_HOOK_PROFILE');
  const chosen = selected !== undefined ? selected : managed.profile;
  const raw = String(chosen ?? 'standard').trim().toLowerCase();
  return VALID_PROFILES.has(raw) ? raw : 'standard';
}

function disabledIds(env) {
  return new Set(
    String(envOrLegacy(env, 'EGB_DISABLED_HOOKS', 'ECC_DISABLED_HOOKS') || '')
      .split(',')
      .map(value => value.trim().toLowerCase())
      .filter(Boolean)
  );
}

function isHookEnabled(entry, env) {
  if (!hooksEnabled(env)) return false;
  const id = String(entry.id || '').trim().toLowerCase();
  if (disabledIds(env).has(id)) return false;
  const profiles = Array.isArray(entry.profiles) ? entry.profiles : ['standard', 'strict'];
  if (!profiles.includes(hookProfile(env))) return false;
  if (entry.win32 === false && process.platform === 'win32') return false;
  return true;
}

function matcherHits(matcher, value) {
  if (!matcher || matcher === '*') return true;
  try {
    return new RegExp(matcher).test(String(value || ''));
  } catch {
    return String(value || '') === matcher;
  }
}

function eventMatchValue(event, payload) {
  if (!payload) return '';
  if (event === 'preToolUse' || event === 'postToolUse' || event === 'postToolUseFailure') {
    return payload.tool_name || '';
  }
  if (event === 'beforeShellExecution' || event === 'afterShellExecution') {
    return payload.command || '';
  }
  if (event === 'beforeReadFile') return 'Read';
  if (event === 'afterFileEdit') return 'Write';
  if (event === 'beforeSubmitPrompt') return 'UserPromptSubmit';
  if (event === 'stop') return 'Stop';
  if (event === 'afterAgentResponse') return 'AgentResponse';
  if (event === 'beforeTabFileRead') return 'TabRead';
  if (event === 'afterTabFileEdit') return 'TabWrite';
  if (event === 'subagentStart' || event === 'subagentStop') return payload.subagent_type || '';
  return '';
}

function filePathOf(payload) {
  if (!payload) return '';
  const input = payload.tool_input && typeof payload.tool_input === 'object' ? payload.tool_input : {};
  return String(
    payload.file_path || payload.path || payload.file || input.file_path || input.path || ''
  );
}

function commandOf(payload) {
  if (!payload) return '';
  const input = payload.tool_input && typeof payload.tool_input === 'object' ? payload.tool_input : {};
  return String(payload.command || input.command || '');
}

function promptOf(payload) {
  if (!payload) return '';
  return String(payload.prompt || payload.content || payload.message || '');
}

function conversationKey(payload) {
  return safeId((payload && (payload.conversation_id || payload.session_id)) || 'unknown');
}

function generationKey(payload) {
  const raw = payload && payload.generation_id;
  if (raw == null || String(raw) === '') return '';
  return safeId(raw, '');
}

function seenGeneration(env, payload, bucket) {
  try {
    const gen = generationKey(payload);
    if (!gen) return false;
    const root = dataHome(env);
    const file = assertSafeDataPath(root, containedPath(root, 'hooks', `${safeId(bucket, 'bucket')}.json`));
    const doc = readJsonSafe(file) || {};
    const key = `${conversationKey(payload)}:${gen}`;
    if (doc[key]) return true;
    doc[key] = Date.now();
    const keys = Object.keys(doc);
    if (keys.length > 200) {
      keys.sort((a, b) => doc[a] - doc[b]).slice(0, keys.length - 200).forEach(old => {
        delete doc[old];
      });
    }
    writeDataJson(env, ['hooks', `${safeId(bucket, 'bucket')}.json`], doc);
    return false;
  } catch {
    return false;
  }
}

function deny(message) {
  return {
    permission: 'deny',
    user_message: message,
    agent_message: message,
    exitCode: 2,
  };
}

function ask(message) {
  return {
    permission: 'ask',
    user_message: message,
    agent_message: message,
  };
}

function allow() {
  return { permission: 'allow' };
}

function permissionAllowResult() {
  return { stdout: allow(), exitCode: 0 };
}

function isPermissionEvent(event) {
  return PERMISSION_EVENTS.has(event);
}

function detectDoubleLoad(projectDir, env) {
  const notes = [];
  if (projectDir) {
    const projectHooks = path.join(projectDir, '.cursor', 'hooks.json');
    const agentsDir = path.join(projectDir, '.cursor', 'agents');
    if (fs.existsSync(projectHooks)) {
      try {
        const text = fs.readFileSync(projectHooks, 'utf8');
        if (text.includes('adapter.js') || text.includes('.cursor/hooks/')) {
          notes.push('Project .cursor/hooks.json looks like a legacy EGB adapter install.');
        }
      } catch {
        // ignore unreadable project hooks
      }
    }
    if (fs.existsSync(agentsDir)) {
      try {
        const names = fs.readdirSync(agentsDir);
        if (names.some(name => /^(?:ecc|egb)-.*\.md$/i.test(name))) {
          notes.push('Project .cursor/agents contains egb-* files from a previous copy install.');
        }
      } catch {
        // ignore
      }
    }
  }
  const legacyDir = path.join(homeDir(env), `.${'cl'}${'aude'}`);
  const legacySettings = path.join(legacyDir, 'settings.json');
  if (fs.existsSync(legacySettings)) {
    try {
      const text = fs.readFileSync(legacySettings, 'utf8');
      if (text.includes('scripts/hooks/') || text.includes('plugin-hook-bootstrap') || text.includes('run-with-flags')) {
        notes.push('User settings still load EGB hooks through third-party imports.');
      }
    } catch {
      // ignore
    }
  }
  return notes;
}

function latestSessionSummary(env) {
  const dir = path.join(dataHome(env), 'session-data');
  if (!fs.existsSync(dir)) return '';
  try {
    const files = fs.readdirSync(dir)
      .filter(name => name.endsWith('.json'))
      .map(name => ({ name, mtime: fs.statSync(path.join(dir, name)).mtimeMs }))
      .sort((a, b) => b.mtime - a.mtime);
    if (!files.length) return '';
    const doc = readJsonSafe(path.join(dir, files[0].name));
    return doc && typeof doc.summary === 'string' ? doc.summary : '';
  } catch {
    return '';
  }
}

function handleSessionStart(ctx, enabled) {
  const envOut = {
    EGB_DATA_HOME: dataHome(ctx.env),
    ECC_AGENT_DATA_HOME: dataHome(ctx.env),
    EGB_PLUGIN_ROOT: ctx.pluginRoot || '',
    ECC_PLUGIN_ROOT: ctx.pluginRoot || '',
    EGB_HOOK_PROFILE: hookProfile(ctx.env),
    ECC_HOOK_PROFILE: hookProfile(ctx.env),
  };
  const chunks = [
    `EGB agent data home: ${envOut.EGB_DATA_HOME}`,
  ];
  const summary = latestSessionSummary(ctx.env);
  if (summary) chunks.push(`Previous session summary:\n${summary}`);
  if (enabled && enabled.has('session:clv2-memory')) {
    try {
      const block = clv2.sessionStartContext(ctx);
      if (block) chunks.push(block);
    } catch {
      // CLv2 injection is best-effort
    }
  }
  const warnings = detectDoubleLoad(ctx.projectDir, ctx.env);
  if (warnings.length) {
    chunks.push(`Double-load warning:\n- ${warnings.join('\n- ')}\nRemove the legacy copy or disable third-party EGB hooks.`);
  }
  try {
    writeDataJson(ctx.env, ['hooks', 'last-session-start.json'], {
      conversation_id: conversationKey(ctx.payload),
      generation_id: generationKey(ctx.payload),
      at: Date.now(),
    });
  } catch {
    // state write is best-effort
  }
  let additional = chunks.join('\n\n');
  if (additional.length > 4000) additional = `${additional.slice(0, 3999)}…`;
  return { stdout: { env: envOut, additional_context: additional } };
}

function handleStop(ctx, enabled) {
  try {
    if (seenGeneration(ctx.env, ctx.payload, 'stop-seen')) {
      return { stdout: {} };
    }
  } catch {
    // fail open on unexpected state I/O
  }
  const status = ctx.payload && ctx.payload.status ? String(ctx.payload.status) : 'unknown';
  const loopCount = ctx.payload && Number.isFinite(ctx.payload.loop_count) ? ctx.payload.loop_count : 0;
  const summary = [
    `status=${status}`,
    `loop_count=${loopCount}`,
    `conversation_id=${conversationKey(ctx.payload)}`,
    `generation_id=${generationKey(ctx.payload)}`,
  ].join('\n');
  try {
    writeDataJson(ctx.env, ['session-data', `${conversationKey(ctx.payload) || 'session'}.json`], {
      summary,
      status,
      loop_count: loopCount,
      transcript_path: ctx.payload && ctx.payload.transcript_path ? ctx.payload.transcript_path : null,
      updated_at: Date.now(),
    });
    writeDataJson(ctx.env, ['hooks', 'clv2-stop-foundation.json'], {
      conversation_id: conversationKey(ctx.payload),
      generation_id: generationKey(ctx.payload),
      status,
      loop_count: loopCount,
      ready_for_phase7: true,
    });
  } catch {
    // fail open
  }
  if (enabled && enabled.has('stop:clv2-extract')) {
    try {
      clv2.onStop(ctx);
    } catch {
      // fail open; never emit followup_message
    }
  }
  return { stdout: {} };
}

function handlePreCompact(ctx, enabled) {
  try {
    writeDataJson(ctx.env, ['hooks', 'pre-compact.json'], {
      conversation_id: conversationKey(ctx.payload),
      generation_id: generationKey(ctx.payload),
      at: Date.now(),
    });
  } catch {
    // observe only
  }
  if (enabled && enabled.has('pre:compact:clv2')) {
    try {
      clv2.onPreCompact(ctx);
    } catch {
      // fail open
    }
  }
  return { stdout: {} };
}

function handleSessionEnd(ctx) {
  try {
    writeDataJson(ctx.env, ['hooks', 'session-end.json'], {
      conversation_id: conversationKey(ctx.payload),
      at: Date.now(),
    });
  } catch {
    // ignore
  }
  return { stdout: {} };
}

function handleBeforeShell(ctx, enabled) {
  const command = commandOf(ctx.payload);
  if (enabled.has('pre:bash:block-no-verify') && findGitBypass(command)) {
    return deny('Blocked git hook bypass (--no-verify / core.hooksPath).');
  }
  if (enabled.has('pre:bash:dev-server-block') && findDevServer(command)) {
    return deny('Blocked starting a long-running dev server from the agent shell.');
  }
  if (enabled.has('pre:bash:gateguard-fact-force')) {
    const rm = classifyRmCommand(command);
    if (rm && rm.action === 'deny') {
      return deny('Blocked catastrophic recursive delete of a root, home, or wildcard path.');
    }
    if (rm && rm.action === 'ask') {
      return ask('Recursive delete needs confirmation before it runs.');
    }
  }
  const notes = [];
  if (enabled.has('pre:bash:git-push-reminder') && /\bgit\s+push\b/.test(command)) {
    notes.push('Review git diff origin/main...HEAD before push.');
  }
  if (enabled.has('pre:bash:commit-quality') && /\bgit\s+commit\b/.test(command) && /--amend\b/.test(command)) {
    notes.push('Amend only when the previous commit is yours and unpublished.');
  }
  if (notes.length) {
    return { permission: 'allow', agent_message: notes.join(' ') };
  }
  return allow();
}

function handlePreToolUse(ctx, enabled) {
  const tool = String((ctx.payload && ctx.payload.tool_name) || '');
  const filePath = filePathOf(ctx.payload);
  if (enabled.has('pre:config-protection') && /^(Write|Edit)$/i.test(tool) && PROTECTED_CONFIG_RE.test(filePath)) {
    const abs = path.isAbsolute(filePath) ? filePath : path.join(ctx.projectDir || process.cwd(), filePath);
    if (fs.existsSync(abs)) {
      return deny(`Config protection: edit source instead of weakening ${path.basename(filePath)}.`);
    }
  }
  if (enabled.has('pre:write:doc-file-warning') && /^Write$/i.test(tool) && DOC_FILE_RE.test(filePath)
    && !/(^|[\\/])(README|CHANGELOG|AGENTS|LICENSE)/i.test(filePath)
    && !filePath.replace(/\\/g, '/').includes('/docs/')) {
    return {
      permission: 'allow',
      agent_message: `Documentation file ${filePath} is outside docs/. Prefer the project docs tree.`,
    };
  }
  if (enabled.has('pre:edit-write:gateguard-fact-force') && /^(Write|Edit)$/i.test(tool) && isSensitiveFile(filePath)) {
    return deny(`Blocked edit of secret artifact ${path.basename(filePath)}.`);
  }
  if (enabled.has('pre:observe:continuous-learning')) {
    try {
      writeDataJson(ctx.env, ['hooks', 'observe-marker.json'], {
        conversation_id: conversationKey(ctx.payload),
        generation_id: generationKey(ctx.payload),
        tool_name: tool,
      });
      clv2.observe(ctx);
    } catch {
      // fail open
    }
  }
  return allow();
}

function handleBeforeRead(ctx, enabled) {
  const filePath = filePathOf(ctx.payload);
  if (enabled.has('pre:read:sensitive-file-warning') && isSensitiveFile(filePath)) {
    return {
      permission: 'allow',
      user_message: `Sensitive file read: ${filePath}. Do not expose secrets in outputs.`,
    };
  }
  return allow();
}

function handleBeforePrompt(ctx, enabled) {
  const prompt = promptOf(ctx.payload);
  if (enabled.has('pre:prompt:secret-warning')) {
    for (const pattern of SECRET_PATTERNS) {
      if (pattern.test(prompt)) {
        return {
          continue: false,
          user_message: 'Potential secret detected in the prompt. Remove it and use environment variables.',
          exitCode: 2,
        };
      }
    }
  }
  return { continue: true };
}

function handleTabRead(ctx, enabled) {
  const filePath = filePathOf(ctx.payload);
  if (enabled.has('pre:tab-read:sensitive-file-block') && isSensitiveFile(filePath)) {
    return { permission: 'deny', exitCode: 2 };
  }
  return allow();
}

function handleAfterFileEdit(ctx, enabled) {
  const filePath = filePathOf(ctx.payload);
  const notes = [];
  if (enabled.has('post:edit:console-warn') && filePath) {
    try {
      const abs = path.isAbsolute(filePath) ? filePath : path.join(ctx.projectDir || process.cwd(), filePath);
      if (fs.existsSync(abs) && /\.(js|jsx|ts|tsx|mjs|cjs)$/.test(filePath)) {
        const text = fs.readFileSync(abs, 'utf8');
        if (/\bconsole\.log\s*\(/.test(text)) notes.push(`console.log remains in ${filePath}`);
      }
    } catch {
      // fail open
    }
  }
  if (enabled.has('post:edit:accumulator') && filePath) {
    try {
      const file = assertSafeDataPath(dataHome(ctx.env), containedPath(dataHome(ctx.env), 'hooks', 'edited-files.json'));
      const doc = readJsonSafe(file) || { files: [] };
      if (!doc.files.includes(filePath)) doc.files.push(filePath);
      writeDataJson(ctx.env, ['hooks', 'edited-files.json'], doc);
    } catch {
      // ignore
    }
  }
  if (notes.length) return { stdout: { additional_context: notes.join('\n') } };
  return { stdout: {} };
}

function handleGenericObserve(ctx, label) {
  appendLog(ctx.env, `${label} ${conversationKey(ctx.payload)} ${generationKey(ctx.payload)}`);
  return { stdout: {} };
}

function permissionResult(decision) {
  if (!decision) return permissionAllowResult();
  const stdout = { ...decision };
  const exitCode = stdout.exitCode === 2 || stdout.permission === 'deny' ? 2 : 0;
  delete stdout.exitCode;
  if (!stdout.permission) stdout.permission = 'allow';
  return { stdout, exitCode };
}

function promptResult(decision) {
  if (!decision) return { stdout: { continue: true }, exitCode: 0 };
  const stdout = {
    continue: decision.continue !== false,
  };
  if (decision.user_message) stdout.user_message = decision.user_message;
  const exitCode = decision.exitCode === 2 || stdout.continue === false ? 2 : 0;
  return { stdout, exitCode };
}

function dispatch(ctx) {
  const event = ctx.event;
  const payload = ctx.payload;
  if (!payload) {
    if (event === 'sessionStart') return { stdout: {} };
    if (event === 'beforeSubmitPrompt') return { stdout: { continue: true } };
    if (isPermissionEvent(event)) return permissionAllowResult();
    return { stdout: {} };
  }

  const entries = Array.isArray(ctx.catalog && ctx.catalog.entries) ? ctx.catalog.entries : [];
  const matchValue = eventMatchValue(event, payload);
  const enabled = new Set();
  for (const entry of entries) {
    if (entry.event !== event) continue;
    if (!isHookEnabled(entry, ctx.env)) continue;
    if (entry.matcher && !matcherHits(entry.matcher, matchValue) && event === 'preToolUse') continue;
    enabled.add(entry.id);
  }

  if (!hooksEnabled(ctx.env) || enabled.size === 0) {
    if (event === 'sessionStart') return { stdout: {} };
    if (event === 'beforeSubmitPrompt') return { stdout: { continue: true } };
    if (isPermissionEvent(event)) return permissionAllowResult();
    return { stdout: {} };
  }

  if (event === 'sessionStart') return handleSessionStart(ctx, enabled);
  if (event === 'stop') return handleStop(ctx, enabled);
  if (event === 'preCompact') return handlePreCompact(ctx, enabled);
  if (event === 'sessionEnd') return handleSessionEnd(ctx);
  if (event === 'beforeShellExecution') return permissionResult(handleBeforeShell(ctx, enabled));
  if (event === 'preToolUse') return permissionResult(handlePreToolUse(ctx, enabled));
  if (event === 'beforeReadFile') return permissionResult(handleBeforeRead(ctx, enabled));
  if (event === 'beforeTabFileRead') return permissionResult(handleTabRead(ctx, enabled));
  if (event === 'beforeSubmitPrompt') {
    return promptResult(handleBeforePrompt(ctx, enabled));
  }
  if (event === 'subagentStart') return permissionAllowResult();
  if (event === 'beforeMCPExecution') {
    appendLog(ctx.env, `mcp ${payload.tool_name || payload.server || ''}`);
    return permissionResult(allow());
  }
  if (event === 'afterFileEdit' || (event === 'postToolUse' && /Write|Edit/i.test(payload.tool_name || ''))) {
    if (enabled.has('post:observe:continuous-learning')) {
      try {
        clv2.observe(ctx);
      } catch {
        // fail open
      }
    }
    return handleAfterFileEdit(ctx, enabled);
  }
  if (event === 'postToolUse' && enabled.has('post:observe:continuous-learning')) {
    try {
      clv2.observe(ctx);
    } catch {
      // fail open
    }
  }
  if (event === 'afterAgentResponse' && enabled.has('post:skill:track')) {
    try {
      writeDataJson(ctx.env, ['hooks', 'skill-track.json'], {
        conversation_id: conversationKey(ctx.payload),
        transcript_path: payload.transcript_path || null,
      });
    } catch {
      // ignore
    }
  }
  return handleGenericObserve(ctx, event);
}

module.exports = {
  dispatch,
  dataHome,
  hooksEnabled,
  hookProfile,
  isHookEnabled,
  detectDoubleLoad,
  findGitBypass,
  classifyRmCommand,
  safeId,
  containedPath,
};
