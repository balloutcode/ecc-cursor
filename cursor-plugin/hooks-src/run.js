#!/usr/bin/env node
/**
 * everything-grok-build hook dispatcher.
 *
 * Every hooks.json entry calls this dispatcher with the Grok Build event name.
 * - Event name is ALWAYS process.argv.at(-1).
 * - Never depend on cwd: stop/subagentStop run with cwd = workspace root.
 * - Plugin root comes from process.env.CURSOR_PLUGIN_ROOT, then __dirname.
 * - Runtime state is written only under the agent data home (~/.cursor/egb).
 * - Empty or malformed stdin fails open (exit 0) unless a security handler
 *   returns an explicit deny on a parsed payload.
 */

'use strict';

const fs = require('fs');
const path = require('path');

const STDIN_BUDGET_MS = 1500;
const MAX_STDIN_BYTES = 4 * 1024 * 1024;

function resolveEvent(argv) {
  return (argv && argv.length ? argv[argv.length - 1] : '') || '';
}

function normalizeWorkspaceRoot(root) {
  if (typeof root !== 'string' || !root) return root;
  const match = root.match(/^\/([a-zA-Z]:\/.*)$/);
  return match ? match[1] : root;
}

function resolveProjectDir(env, payload, cwd) {
  if (env && typeof env.CURSOR_PROJECT_DIR === 'string' && env.CURSOR_PROJECT_DIR) {
    return env.CURSOR_PROJECT_DIR;
  }
  if (payload && Array.isArray(payload.workspace_roots) && payload.workspace_roots.length > 0) {
    const first = normalizeWorkspaceRoot(payload.workspace_roots[0]);
    if (typeof first === 'string' && first) return first;
  }
  return cwd || process.cwd();
}

function resolvePluginRoot(env, dirname) {
  if (env && typeof env.CURSOR_PLUGIN_ROOT === 'string' && env.CURSOR_PLUGIN_ROOT.trim()) {
    return env.CURSOR_PLUGIN_ROOT.trim();
  }
  if (env && typeof env.EGB_PLUGIN_ROOT === 'string' && env.EGB_PLUGIN_ROOT.trim()) {
    return env.EGB_PLUGIN_ROOT.trim();
  }
  if (env && typeof env.ECC_PLUGIN_ROOT === 'string' && env.ECC_PLUGIN_ROOT.trim()) {
    return env.ECC_PLUGIN_ROOT.trim();
  }
  return path.resolve(dirname || __dirname, '..');
}

function setupEnv(env, projectDir, pluginRoot) {
  if (pluginRoot) {
    env.EGB_PLUGIN_ROOT = pluginRoot;
    env.ECC_PLUGIN_ROOT = pluginRoot;
  }
  if (projectDir) env.CURSOR_PROJECT_DIR = env.CURSOR_PROJECT_DIR || projectDir;
  return { pluginRoot: pluginRoot || null, projectDir: projectDir || null };
}

function readStdin(done) {
  if (process.stdin.isTTY) {
    done('');
    return;
  }
  let data = '';
  let settled = false;
  const finish = () => {
    if (settled) return;
    settled = true;
    clearTimeout(timer);
    done(data);
  };
  const timer = setTimeout(() => {
    try {
      process.stdin.destroy();
    } catch {
      // ignore
    }
    finish();
  }, STDIN_BUDGET_MS);
  timer.unref();
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', chunk => {
    data += chunk;
    if (data.length > MAX_STDIN_BYTES) finish();
  });
  process.stdin.on('end', finish);
  process.stdin.on('error', finish);
  process.stdin.on('close', finish);
}

function parsePayload(raw) {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    return parsed;
  } catch {
    return null;
  }
}

function loadCatalog(pluginRoot) {
  const catalogPath = path.join(pluginRoot, 'hooks', 'catalog.json');
  try {
    return JSON.parse(fs.readFileSync(catalogPath, 'utf8'));
  } catch {
    return { version: 1, entries: [] };
  }
}

function writeStdout(value) {
  if (value == null) return;
  if (typeof value === 'string') {
    process.stdout.write(value);
    return;
  }
  process.stdout.write(`${JSON.stringify(value)}\n`);
}

function failOpenStdout(event) {
  if (
    event === 'preToolUse'
    || event === 'beforeShellExecution'
    || event === 'beforeMCPExecution'
    || event === 'beforeReadFile'
    || event === 'beforeTabFileRead'
    || event === 'subagentStart'
  ) {
    return { permission: 'allow' };
  }
  if (event === 'beforeSubmitPrompt') return { continue: true };
  return {};
}

function main() {
  const event = resolveEvent(process.argv);
  readStdin(raw => {
    let exitCode = 0;
    try {
      const payload = parsePayload(raw);
      const pluginRoot = resolvePluginRoot(process.env, path.resolve(__dirname));
      const projectDir = resolveProjectDir(process.env, payload, process.cwd());
      setupEnv(process.env, projectDir, pluginRoot);
      const adapter = require('./adapter-full');
      const catalog = loadCatalog(pluginRoot);
      const result = adapter.dispatch({
        event,
        payload,
        raw,
        pluginRoot,
        projectDir,
        catalog,
        env: process.env,
      });
      if (result && result.stdout !== undefined) writeStdout(result.stdout);
      if (result && result.exitCode === 2) exitCode = 2;
    } catch {
      writeStdout(failOpenStdout(event));
      exitCode = 0;
    }
    process.exit(exitCode);
  });
}

const requiredFromJs = process.argv.some(a => typeof a === 'string' && a.endsWith('.js') && !a.endsWith('run.js'));
if (require.main === module || !requiredFromJs) {
  main();
}

module.exports = {
  resolveEvent,
  resolveProjectDir,
  normalizeWorkspaceRoot,
  setupEnv,
  parsePayload,
  resolvePluginRoot,
  loadCatalog,
};
