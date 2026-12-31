'use strict';

const fs = require('fs');
const path = require('path');
const {
  validateHooksDocument,
  dispatchableEntries,
  GROK_HOOK_EVENTS,
} = require('../hooks');

const PLUGIN_REL = ['build', 'cursor-plugin', 'everything-grok-build'];

function pluginRoot(repoRoot) {
  return path.join(repoRoot, ...PLUGIN_REL);
}

function run(ctx) {
  const repoRoot = ctx.repoRoot;
  if (typeof repoRoot !== 'string' || repoRoot === '') {
    throw new TypeError('hooks: ctx.repoRoot must be a non-empty string');
  }
  const root = pluginRoot(repoRoot);
  const hooksPath = path.join(root, 'hooks', 'hooks.json');
  const catalogPath = path.join(root, 'hooks', 'catalog.json');
  const runPath = path.join(root, 'hooks', 'run.js');
  const adapterPath = path.join(root, 'hooks', 'adapter-full.js');
  const mapPath = path.join(repoRoot, 'cursor-plugin', 'maps', 'hook-map.json');

  if (!fs.existsSync(hooksPath)) {
    return { ok: false, details: 'missing build/cursor-plugin/everything-grok-build/hooks/hooks.json' };
  }
  for (const [label, file] of [
    ['hooks/run.js', runPath],
    ['hooks/adapter-full.js', adapterPath],
    ['hooks/catalog.json', catalogPath],
  ]) {
    if (!fs.existsSync(file)) return { ok: false, details: `missing ${label}` };
  }

  let doc;
  try {
    doc = JSON.parse(fs.readFileSync(hooksPath, 'utf8'));
  } catch (err) {
    return { ok: false, details: `hooks.json invalid JSON: ${err.message}` };
  }
  const errors = validateHooksDocument(doc, root);
  if (errors.length) return { ok: false, details: errors[0] };

  let hookMap;
  try {
    hookMap = JSON.parse(fs.readFileSync(mapPath, 'utf8'));
  } catch (err) {
    return { ok: false, details: `hook-map.json invalid JSON: ${err.message}` };
  }
  const dispatchable = dispatchableEntries(hookMap);
  const expectedEvents = [...new Set(dispatchable.map(item => item.event))].sort();
  const actualEvents = Object.keys(doc.hooks || {}).sort();
  if (expectedEvents.join(',') !== actualEvents.join(',')) {
    return {
      ok: false,
      details: `hooks events mismatch: built ${actualEvents.join('|')} expected ${expectedEvents.join('|')}`,
    };
  }
  for (const event of actualEvents) {
    if (!GROK_HOOK_EVENTS.has(event)) {
      return { ok: false, details: `unknown event ${event}` };
    }
    const entries = doc.hooks[event];
    if (!Array.isArray(entries) || entries.length !== 1) {
      return { ok: false, details: `hooks.${event} must contain exactly one dispatcher` };
    }
    if (!String(entries[0].command || '').includes(event)) {
      return { ok: false, details: `hooks.${event} command does not pass the event name` };
    }
  }

  let catalog;
  try {
    catalog = JSON.parse(fs.readFileSync(catalogPath, 'utf8'));
  } catch (err) {
    return { ok: false, details: `catalog.json invalid JSON: ${err.message}` };
  }
  const catalogIds = new Set((catalog.entries || []).map(item => item.id));
  for (const item of dispatchable) {
    if (!catalogIds.has(item.id)) {
      return { ok: false, details: `catalog missing hook-id ${item.id}` };
    }
  }

  const manifestPath = path.join(root, '.cursor-plugin', 'plugin.json');
  let manifest;
  try {
    manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  } catch (err) {
    return { ok: false, details: `plugin.json invalid JSON: ${err.message}` };
  }
  if (manifest.hooks !== './hooks/hooks.json' && manifest.hooks !== 'hooks/hooks.json') {
    return { ok: false, details: `plugin.json hooks field must point at hooks/hooks.json, got ${manifest.hooks}` };
  }

  const ids = dispatchable.length;
  const impossible = Array.isArray(hookMap.impossible) ? hookMap.impossible.length : 0;
  return {
    ok: true,
    details: `hooks=${actualEvents.length}/${ids} impossible=${impossible} dispatchers=${actualEvents.length}`,
  };
}

module.exports = { run };
