#!/usr/bin/env node
'use strict';

/**
 * Generates hooks/hooks.json of the ecc-cursor plugin from
 * cursor-plugin/maps/hook-map.json.
 *
 * Phase 6: dispatchable entries produce one command-form-A dispatcher per
 * Grok Build event. An empty dispatchable set means the plugin ships no
 * hooks: this script does not write hooks.json, and the build omits the
 * manifest hooks field.
 *
 * Idempotent: output depends only on hook-map.json. `--check` regenerates in
 * memory and fails (exit 1) if the built file differs.
 */

const fs = require('fs');
const path = require('path');
const { dispatchableEntries, catalogFromHookMap } = require('../lib/cursor-plugin/hooks');

const REPO_ROOT = path.resolve(__dirname, '..', '..');
const HOOK_MAP_PATH = path.join(REPO_ROOT, 'cursor-plugin', 'maps', 'hook-map.json');
const OUT_PATH = path.join(REPO_ROOT, 'build', 'cursor-plugin', 'everything-grok-build', 'hooks', 'hooks.json');
const CATALOG_PATH = path.join(REPO_ROOT, 'build', 'cursor-plugin', 'everything-grok-build', 'hooks', 'catalog.json');

function loadHookMap(mapPath = HOOK_MAP_PATH) {
  return JSON.parse(fs.readFileSync(mapPath, 'utf8'));
}

function renderCommand(template, entry, event) {
  return template.split('{entry}').join(entry).split('{event}').join(event);
}

function eventRecord(hookMap, event) {
  const defaults = (hookMap.eventDefaults && hookMap.eventDefaults[event]) || {};
  const record = {
    command: renderCommand(hookMap.commandForms.A.template, 'run.js', event),
    type: 'command',
  };
  if (typeof defaults.timeout === 'number') record.timeout = defaults.timeout;
  if (defaults.failClosed === true) record.failClosed = true;
  if (Object.prototype.hasOwnProperty.call(defaults, 'loop_limit')) record.loop_limit = defaults.loop_limit;
  if (typeof defaults.matcher === 'string' && defaults.matcher) record.matcher = defaults.matcher;
  return record;
}

function generateHooksJson(hookMap) {
  const items = dispatchableEntries(hookMap);
  if (items.length === 0) return null;
  const events = [];
  const seen = new Set();
  for (const item of items) {
    if (!item.event || seen.has(item.event)) continue;
    seen.add(item.event);
    events.push(item.event);
  }
  events.sort();
  const hooks = {};
  for (const event of events) {
    hooks[event] = [eventRecord(hookMap, event)];
  }
  return { version: 1, hooks };
}

function serialize(doc) {
  return `${JSON.stringify(doc, null, 2)}\n`;
}

function writeHooksJson(outPath = OUT_PATH, catalogPath = CATALOG_PATH) {
  const hookMap = loadHookMap();
  const doc = generateHooksJson(hookMap);
  if (!doc) {
    if (fs.existsSync(outPath)) fs.rmSync(outPath);
    if (fs.existsSync(catalogPath)) fs.rmSync(catalogPath);
    return null;
  }
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  fs.writeFileSync(outPath, serialize(doc), 'utf8');
  fs.writeFileSync(catalogPath, serialize(catalogFromHookMap(hookMap)), 'utf8');
  return doc;
}

function checkHooksJson(outPath = OUT_PATH) {
  const doc = generateHooksJson(loadHookMap());
  const rel = path.relative(REPO_ROOT, outPath);
  if (!doc) {
    if (fs.existsSync(outPath)) {
      return { ok: false, reason: `${rel} exists but hook-map entries are empty (re-run build)` };
    }
    return { ok: true, omitted: true };
  }
  const expected = serialize(doc);
  if (!fs.existsSync(outPath)) {
    return { ok: false, reason: `missing ${rel} (run build first)` };
  }
  const actual = fs.readFileSync(outPath, 'utf8');
  if (actual !== expected) {
    return { ok: false, reason: `${rel} differs from cursor-plugin/maps/hook-map.json (re-run build)` };
  }
  return { ok: true };
}

function printHelp() {
  console.log(`Usage: node scripts/cursor-plugin/generate-hooks.js [--check]

Generate hooks/hooks.json from cursor-plugin/maps/hook-map.json.

Options:
  --check        Compare the built hooks.json with hook-map.json; do not write
  -h, --help     Show this help

Examples:
  node scripts/cursor-plugin/generate-hooks.js
  node scripts/cursor-plugin/generate-hooks.js --check
`);
}

if (require.main === module) {
  const argv = process.argv.slice(2);
  if (argv.includes('--help') || argv.includes('-h')) {
    printHelp();
    process.exit(0);
  }
  const check = argv.includes('--check');
  if (check) {
    const result = checkHooksJson();
    if (!result.ok) {
      console.error(`generate-hooks --check FAILED: ${result.reason}`);
      process.exit(1);
    }
    const message = result.omitted
      ? 'generate-hooks --check OK (no hooks.json; entries empty)'
      : 'generate-hooks --check OK (hooks.json matches hook-map.json)';
    console.log(message);
  } else {
    const doc = writeHooksJson();
    if (!doc) {
      console.log('hooks.json omitted: hook-map entries are empty');
    } else {
      const events = Object.keys(doc.hooks).sort();
      const total = events.reduce((count, event) => count + doc.hooks[event].length, 0);
      console.log(`hooks.json written: ${events.length} events, ${total} entries -> ${path.relative(REPO_ROOT, OUT_PATH)}`);
    }
  }
}

module.exports = {
  generateHooksJson,
  loadHookMap,
  writeHooksJson,
  checkHooksJson,
  serialize,
  eventRecord,
  OUT_PATH,
  HOOK_MAP_PATH,
  CATALOG_PATH,
};
