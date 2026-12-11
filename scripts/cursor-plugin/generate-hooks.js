#!/usr/bin/env node
'use strict';

/**
 * Generates hooks/hooks.json of the ecc-cursor plugin from
 * cursor-plugin/maps/hook-map.json.
 *
 * entries drive the file. An empty entries array means the plugin ships no
 * hooks: this script does not write hooks.json, and the build omits the
 * manifest hooks field. Phase 6 fills entries and dispatches each one through
 * run.js with command form A.
 *
 * Idempotent: output depends only on hook-map.json. `--check` regenerates in
 * memory and fails (exit 1) if the built file differs; used in CI. When
 * entries are empty, `--check` passes only if hooks.json is absent.
 */

const fs = require('fs');
const path = require('path');

const REPO_ROOT = path.resolve(__dirname, '..', '..');
const HOOK_MAP_PATH = path.join(REPO_ROOT, 'cursor-plugin', 'maps', 'hook-map.json');
const OUT_PATH = path.join(REPO_ROOT, 'build', 'cursor-plugin', 'ecc-cursor', 'hooks', 'hooks.json');

function loadHookMap(mapPath = HOOK_MAP_PATH) {
  return JSON.parse(fs.readFileSync(mapPath, 'utf8'));
}

function renderCommand(template, entry, event) {
  return template.split('{entry}').join(entry).split('{event}').join(event);
}

function entryRecord(hookMap, item) {
  // The event is the key in `hooks`. Host entries allow only command, type,
  // timeout, loop_limit, failClosed, and matcher — not event or description.
  // id and description stay in hook-map.json.
  const record = {
    command: renderCommand(hookMap.commandForms.A.template, 'run.js', item.event),
  };
  if (!item.matcher) return record;
  return { ...record, matcher: item.matcher };
}

function generateHooksJson(hookMap) {
  const items = Array.isArray(hookMap.entries) ? hookMap.entries : [];
  if (items.length === 0) return null;
  const hooks = items.reduce((acc, item) => {
    const prev = acc[item.event] || [];
    return { ...acc, [item.event]: [...prev, entryRecord(hookMap, item)] };
  }, {});
  return { version: 1, hooks };
}

function serialize(doc) {
  return `${JSON.stringify(doc, null, 2)}\n`;
}

function writeHooksJson(outPath = OUT_PATH) {
  const doc = generateHooksJson(loadHookMap());
  if (!doc) {
    if (fs.existsSync(outPath)) fs.rmSync(outPath);
    return null;
  }
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  fs.writeFileSync(outPath, serialize(doc), 'utf8');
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

if (require.main === module) {
  const check = process.argv.includes('--check');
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
  OUT_PATH,
  HOOK_MAP_PATH,
};
