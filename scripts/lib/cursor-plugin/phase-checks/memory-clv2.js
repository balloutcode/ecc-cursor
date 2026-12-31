'use strict';

const fs = require('fs');
const path = require('path');

const PLUGIN_REL = ['build', 'cursor-plugin', 'everything-grok-build'];
const REQUIRED = [
  'hooks/clv2-store.js',
  'hooks/clv2-gate.js',
  'hooks/clv2-cli.js',
  'hooks/adapter-full.js',
  'hooks/run.js',
];

function pluginRoot(repoRoot) {
  return path.join(repoRoot, ...PLUGIN_REL);
}

function lineCount(file) {
  return fs.readFileSync(file, 'utf8').split(/\n/).length;
}

function run(ctx) {
  const repoRoot = ctx && ctx.repoRoot;
  if (typeof repoRoot !== 'string' || repoRoot === '') {
    throw new TypeError('memory-clv2: ctx.repoRoot must be a non-empty string');
  }
  const root = pluginRoot(repoRoot);
  for (const rel of REQUIRED) {
    const file = path.join(root, rel);
    if (!fs.existsSync(file)) return { ok: false, details: `missing ${rel}` };
    if (lineCount(file) >= 1000) return { ok: false, details: `${rel} exceeds 1000 lines` };
  }

  const adapter = fs.readFileSync(path.join(root, 'hooks', 'adapter-full.js'), 'utf8');
  if (!adapter.includes("require('./clv2-gate')")) {
    return { ok: false, details: 'adapter-full.js does not load clv2-gate' };
  }
  if (/followup_message\s*:/.test(adapter) || /['"]followup_message['"]/.test(adapter)) {
    return { ok: false, details: 'adapter-full.js must not emit followup_message' };
  }

  const gate = fs.readFileSync(path.join(root, 'hooks', 'clv2-gate.js'), 'utf8');
  if (!gate.includes('EGB_CLV2_MIN_TURNS') || !gate.includes('EGB_CLV2_MIN_MINUTES')) {
    return { ok: false, details: 'clv2-gate.js missing cadence env overrides' };
  }
  if (!gate.includes('ECC_CLV2_MIN_TURNS') || !gate.includes('ECC_CLV2_MIN_MINUTES')) {
    return { ok: false, details: 'clv2-gate.js missing legacy ECC cadence fallbacks' };
  }
  if (/followup_message\s*:/.test(gate) || /['"]followup_message['"]/.test(gate)) {
    return { ok: false, details: 'clv2-gate.js must not emit followup_message' };
  }

  const store = fs.readFileSync(path.join(root, 'hooks', 'clv2-store.js'), 'utf8');
  if (!store.includes('lstatSync') || !store.includes('realpathSync')) {
    return { ok: false, details: 'clv2-store.js missing symlink containment guard' };
  }
  if (store.includes('AGENTS.md')) {
    return { ok: false, details: 'clv2-store.js must not mention AGENTS.md writes' };
  }

  const mapPath = path.join(repoRoot, 'cursor-plugin', 'maps', 'hook-map.json');
  let hookMap;
  try {
    hookMap = JSON.parse(fs.readFileSync(mapPath, 'utf8'));
  } catch (err) {
    return { ok: false, details: `hook-map.json invalid JSON: ${err.message}` };
  }
  const ids = new Set((hookMap.entries || []).map(item => item.id));
  for (const id of ['session:clv2-memory', 'stop:clv2-extract', 'pre:compact:clv2']) {
    if (!ids.has(id)) return { ok: false, details: `hook-map missing ${id}` };
  }

  return {
    ok: true,
    details: 'clv2=store+gate+cli hooks=sessionStart,stop,preCompact followup=0',
  };
}

module.exports = { run };
