'use strict';

const fs = require('fs');
const path = require('path');
const { inspectPlugin } = require('../agents-commands');

const PLUGIN_REL = ['build', 'cursor-plugin', 'ecc-cursor'];

function pluginRoot(repoRoot) {
  return path.join(repoRoot, ...PLUGIN_REL);
}

function run(ctx) {
  const repoRoot = ctx && ctx.repoRoot;
  if (typeof repoRoot !== 'string' || repoRoot === '') {
    throw new TypeError('agents-commands: ctx.repoRoot must be a non-empty string');
  }
  const root = pluginRoot(repoRoot);
  let rootStat;
  try {
    rootStat = fs.lstatSync(root);
  } catch (err) {
    if (err.code === 'ENOENT') {
      return { ok: false, details: 'no built plugin under build/cursor-plugin/ecc-cursor' };
    }
    return { ok: false, details: `plugin root unreadable: ${err.message}` };
  }
  if (rootStat.isSymbolicLink()) {
    return { ok: false, details: 'symlink in plugin bundle: .' };
  }
  if (!rootStat.isDirectory()) {
    return { ok: false, details: 'no built plugin under build/cursor-plugin/ecc-cursor' };
  }
  const result = inspectPlugin(root);
  if (result.counts.agents === 0) {
    return { ok: false, details: 'no built agents under build/cursor-plugin/ecc-cursor/agents' };
  }
  if (result.counts.commands === 0) {
    return { ok: false, details: 'no built commands under build/cursor-plugin/ecc-cursor/commands' };
  }
  if (result.failures.length) {
    return { ok: false, details: result.failures[0] };
  }
  return {
    ok: true,
    details: `agents=${result.counts.agents} commands=${result.counts.commands} skills=${result.counts.skills} collisions=0 refs=0 nesting=0`,
  };
}

module.exports = { run, inspectPlugin };
