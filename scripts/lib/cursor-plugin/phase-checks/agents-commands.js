'use strict';

const fs = require('fs');
const path = require('path');
const { inspectPlugin } = require('../agents-commands');

const PLUGIN_REL = ['build', 'cursor-plugin', 'everything-grok-build'];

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
      return { ok: false, details: 'no built plugin under build/cursor-plugin/everything-grok-build' };
    }
    return { ok: false, details: `plugin root unreadable: ${err.message}` };
  }
  if (rootStat.isSymbolicLink()) {
    return { ok: false, details: 'symlink in plugin bundle: .' };
  }
  if (!rootStat.isDirectory()) {
    return { ok: false, details: 'no built plugin under build/cursor-plugin/everything-grok-build' };
  }
  const result = inspectPlugin(root);
  if (result.failures.length) {
    return { ok: false, details: result.failures[0] };
  }
  if (result.counts.agents === 0) {
    return { ok: false, details: 'no built agents under build/cursor-plugin/everything-grok-build/agents' };
  }
  if (result.counts.commands === 0) {
    return { ok: false, details: 'no built commands under build/cursor-plugin/everything-grok-build/commands' };
  }
  return {
    ok: true,
    details: `agents=${result.counts.agents} commands=${result.counts.commands} skills=${result.counts.skills} collisions=0 refs=0 nesting=0`,
  };
}

module.exports = { run, inspectPlugin };
