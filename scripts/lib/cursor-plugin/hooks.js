'use strict';

/**
 * Shared Grok Build plugin-hook validation and catalog helpers.
 * Uses JSON.parse only — no hand-rolled JSON parsers.
 */

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const HOOK_ENTRY_KEYS = new Set(['command', 'type', 'timeout', 'loop_limit', 'failClosed', 'matcher']);

const GROK_HOOK_EVENTS = new Set([
  'sessionStart',
  'sessionEnd',
  'preToolUse',
  'postToolUse',
  'postToolUseFailure',
  'subagentStart',
  'subagentStop',
  'beforeShellExecution',
  'afterShellExecution',
  'beforeMCPExecution',
  'afterMCPExecution',
  'beforeReadFile',
  'afterFileEdit',
  'beforeSubmitPrompt',
  'preCompact',
  'stop',
  'afterAgentResponse',
  'afterAgentThought',
  'beforeTabFileRead',
  'afterTabFileEdit',
  'workspaceOpen',
]);

const DISPATCHABLE_STATUSES = new Set(['ported', 'degraded']);

function isSafeRelPath(rel) {
  if (typeof rel !== 'string' || !rel.trim()) return false;
  const posix = rel.replace(/\\/g, '/');
  if (path.isAbsolute(rel) || posix.startsWith('/') || /^[a-zA-Z]:/.test(posix)) return false;
  if (posix.split('/').includes('..')) return false;
  return true;
}

function hookEntryKeyErrors(entry) {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return ['hook entry must be an object'];
  const errors = Object.keys(entry)
    .filter(key => !HOOK_ENTRY_KEYS.has(key))
    .map(key => `disallowed key '${key}'`);
  if (typeof entry.command !== 'string' || entry.command.trim() === '') errors.push('missing command');
  if (Object.prototype.hasOwnProperty.call(entry, 'type') && entry.type !== 'command') {
    errors.push(`type must be "command", got '${entry.type}'`);
  }
  if (Object.prototype.hasOwnProperty.call(entry, 'timeout')
    && (typeof entry.timeout !== 'number' || !Number.isFinite(entry.timeout) || entry.timeout <= 0)) {
    errors.push('timeout must be a positive number');
  }
  if (Object.prototype.hasOwnProperty.call(entry, 'loop_limit')
    && entry.loop_limit !== null
    && (typeof entry.loop_limit !== 'number' || !Number.isInteger(entry.loop_limit) || entry.loop_limit < 0)) {
    errors.push('loop_limit must be a non-negative integer or null');
  }
  if (Object.prototype.hasOwnProperty.call(entry, 'failClosed') && typeof entry.failClosed !== 'boolean') {
    errors.push('failClosed must be a boolean');
  }
  if (Object.prototype.hasOwnProperty.call(entry, 'matcher') && typeof entry.matcher !== 'string') {
    errors.push('matcher must be a string');
  }
  return errors;
}

function extractCommandScripts(command) {
  const text = String(command || '');
  const found = new Set();
  const quoted = /['"]((?:hooks|scripts)\/[^'"]+\.(?:js|cjs|mjs))['"]/g;
  let match;
  while ((match = quoted.exec(text)) !== null) found.add(match[1].replace(/\\/g, '/'));
  const joined = /['"]hooks['"]\s*,\s*['"]([^'"]+\.js)['"]/g;
  while ((match = joined.exec(text)) !== null) found.add(`hooks/${match[1]}`);
  const bare = /(?:^|[\s"'`=])((?:\.\/)?(?:hooks|scripts)\/[\w.+@/-]+\.(?:js|cjs|mjs))/g;
  while ((match = bare.exec(text)) !== null) found.add(match[1].replace(/^\.\//, ''));
  return [...found];
}

function commandPathErrors(command) {
  const text = String(command || '');
  const errors = [];
  if (text.includes('..')) errors.push('command must not contain ..');
  const abs = /(?:^|[\s"'=])(\/(?:[^/\s"']+\/)*[^/\s"']+|[A-Za-z]:[\\/][^\s"']+)/;
  if (abs.test(text) && !text.includes('CURSOR_PLUGIN_ROOT')) {
    errors.push('command must not use an absolute path');
  }
  return errors;
}

function checkJsSyntax(absPath) {
  const result = spawnSync(process.execPath, ['--check', absPath], {
    encoding: 'utf8',
    timeout: 15000,
  });
  if (result.status === 0) return null;
  const detail = String(result.stderr || result.stdout || 'syntax error').split('\n')[0];
  return detail;
}

function validateHooksDocument(doc, pluginRoot, options = {}) {
  const errors = [];
  const checkSyntax = options.checkSyntax !== false;
  if (!doc || typeof doc !== 'object' || Array.isArray(doc)) {
    return ['hooks/hooks.json must be an object'];
  }
  if (doc.version !== 1) errors.push(`hooks/hooks.json version must be 1, got ${JSON.stringify(doc.version)}`);
  const hooks = doc.hooks;
  if (!hooks || typeof hooks !== 'object' || Array.isArray(hooks)) {
    errors.push('hooks/hooks.json hooks must be an object keyed by event');
    return errors;
  }
  for (const event of Object.keys(hooks)) {
    if (!GROK_HOOK_EVENTS.has(event)) {
      errors.push(`hooks/hooks.json unknown event '${event}'`);
    }
    const entries = hooks[event];
    if (!Array.isArray(entries)) {
      errors.push(`hooks/hooks.json hooks.${event} must be an array`);
      continue;
    }
    entries.forEach((entry, index) => {
      const prefix = `hooks/hooks.json hooks.${event}[${index}]`;
      for (const message of hookEntryKeyErrors(entry)) errors.push(`${prefix} ${message}`);
      if (!entry || typeof entry.command !== 'string') return;
      for (const message of commandPathErrors(entry.command)) errors.push(`${prefix} ${message}`);
      const scripts = extractCommandScripts(entry.command);
      if (scripts.length === 0 && /run\.js/.test(entry.command)) scripts.push('hooks/run.js');
      for (const rel of scripts) {
        if (!isSafeRelPath(rel)) {
          errors.push(`${prefix} script path is not relative inside the plugin: ${rel}`);
          continue;
        }
        if (!pluginRoot) continue;
        const abs = path.join(pluginRoot, rel);
        if (!fs.existsSync(abs)) {
          errors.push(`${prefix} referenced script missing: ${rel}`);
          continue;
        }
        if (checkSyntax && /\.(js|cjs|mjs)$/.test(rel)) {
          const syntax = checkJsSyntax(abs);
          if (syntax) errors.push(`${prefix} invalid JS syntax in ${rel}: ${syntax}`);
        }
      }
    });
  }
  return errors;
}

function loadHookMap(mapPath) {
  return JSON.parse(fs.readFileSync(mapPath, 'utf8'));
}

function dispatchableEntries(hookMap) {
  const items = Array.isArray(hookMap && hookMap.entries) ? hookMap.entries : [];
  return items.filter(item => item && DISPATCHABLE_STATUSES.has(item.status || 'ported'));
}

function catalogFromHookMap(hookMap) {
  return {
    version: 1,
    entries: dispatchableEntries(hookMap).map(item => ({
      id: item.id,
      event: item.event,
      matcher: item.matcher || '',
      profiles: Array.isArray(item.profiles) ? item.profiles : ['standard', 'strict'],
      status: item.status || 'ported',
      win32: item.win32 !== false,
    })),
    impossible: Array.isArray(hookMap && hookMap.impossible) ? hookMap.impossible : [],
  };
}

module.exports = {
  HOOK_ENTRY_KEYS,
  GROK_HOOK_EVENTS,
  DISPATCHABLE_STATUSES,
  isSafeRelPath,
  hookEntryKeyErrors,
  extractCommandScripts,
  commandPathErrors,
  validateHooksDocument,
  loadHookMap,
  dispatchableEntries,
  catalogFromHookMap,
};
