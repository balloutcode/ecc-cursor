#!/usr/bin/env node
'use strict';

/**
 * Installs the built everything-grok-build plugin for local development:
 * copies (never symlinks) build/cursor-plugin/everything-grok-build to
 * $USERPROFILE/.cursor/plugins/local/everything-grok-build, overwriting only that
 * folder. Requires node >= 18 in PATH (plugin runtime scripts run through node).
 * After install: Restart Grok Build, or run Developer: Reload Window.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const REPO_ROOT = path.resolve(__dirname, '..', '..');
const SRC = path.join(REPO_ROOT, 'build', 'cursor-plugin', 'everything-grok-build');
const DEST = path.join(os.homedir(), '.cursor', 'plugins', 'local', 'everything-grok-build');

function checkNode() {
  const result = spawnSync('node', ['--version'], { encoding: 'utf8' });
  if (result.error) {
    console.error('node not found in PATH. Plugin scripts require node >= 18 in PATH.');
    process.exit(1);
  }
  const major = parseInt(String(result.stdout).trim().replace(/^v/, '').split('.')[0], 10);
  if (!Number.isFinite(major) || major < 18) {
    console.error(`node >= 18 required, found ${String(result.stdout).trim()}`);
    process.exit(1);
  }
}

function printHelp() {
  console.log(`Usage: node scripts/cursor-plugin/install-local.js

Copy the built plugin into the local Grok Build plugins folder.

Options:
  -h, --help     Show this help

Examples:
  node scripts/cursor-plugin/install-local.js
`);
}

if (require.main === module) {
  const argv = process.argv.slice(2);
  if (argv.includes('--help') || argv.includes('-h')) {
    printHelp();
    process.exit(0);
  }
  checkNode();
  if (!fs.existsSync(path.join(SRC, '.cursor-plugin', 'plugin.json'))) {
    console.error('build output missing. Run: node scripts/cursor-plugin/build.js');
    process.exit(1);
  }
  fs.rmSync(DEST, { recursive: true, force: true });
  fs.mkdirSync(path.dirname(DEST), { recursive: true });
  fs.cpSync(SRC, DEST, { recursive: true });

  const countFiles = dir => {
    let n = 0;
    const walk = d => {
      for (const e of fs.readdirSync(d, { withFileTypes: true })) {
        if (e.isDirectory()) walk(path.join(d, e.name));
        else if (e.isFile()) n += 1;
      }
    };
    walk(dir);
    return n;
  };
  console.log(`installed everything-grok-build -> ${DEST} (${countFiles(DEST)} files, copy)`);
  console.log('next: Restart Grok Build, or run Developer: Reload Window, then check Customize -> Plugins.');
}

module.exports = { DEST, SRC };
