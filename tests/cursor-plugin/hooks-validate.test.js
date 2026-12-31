/**
 * validate.js rejection tests for plugin hooks.json.
 *
 * Run with: node tests/cursor-plugin/hooks-validate.test.js
 */

'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const { validateHooksDocument } = require('../../scripts/lib/cursor-plugin/hooks');
const { validateHooksFile } = require('../../scripts/cursor-plugin/validate');

const REPO_ROOT = path.resolve(__dirname, '..', '..');

let passed = 0;
let failed = 0;

function t(name, fn) {
  try {
    fn();
    passed += 1;
    console.log(`  ✓ ${name}`);
  } catch (err) {
    failed += 1;
    console.log(`  ✗ ${name}`);
    console.log(`    ${err && err.message ? err.message : err}`);
  }
}

function writePlugin(root, hooksDoc, files = {}) {
  fs.mkdirSync(path.join(root, 'hooks'), { recursive: true });
  fs.writeFileSync(path.join(root, 'hooks', 'hooks.json'), `${JSON.stringify(hooksDoc, null, 2)}\n`);
  fs.writeFileSync(path.join(root, 'hooks', 'run.js'), 'module.exports = {};\n');
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(root, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content);
  }
}

function runTests() {
  console.log('\n=== cursor-plugin hooks validate tests ===\n');

  t('rejects missing version', () => {
    const errors = validateHooksDocument({ hooks: { stop: [{ command: 'node hooks/run.js stop', type: 'command' }] } }, null, { checkSyntax: false });
    assert.ok(errors.some(e => /version must be 1/.test(e)), errors.join('; '));
  });

  t('rejects unknown event names', () => {
    const errors = validateHooksDocument({
      version: 1,
      hooks: { PreToolUse: [{ command: 'node hooks/run.js stop', type: 'command' }] },
    }, null, { checkSyntax: false });
    assert.ok(errors.some(e => /unknown event/.test(e)), errors.join('; '));
  });

  t('rejects disallowed entry fields', () => {
    const errors = validateHooksDocument({
      version: 1,
      hooks: { stop: [{ command: 'node hooks/run.js stop', event: 'stop' }] },
    }, null, { checkSyntax: false });
    assert.ok(errors.some(e => /disallowed key 'event'/.test(e)), errors.join('; '));
  });

  t('rejects traversal and absolute script paths', () => {
    const traversal = validateHooksDocument({
      version: 1,
      hooks: { stop: [{ command: 'node hooks/../secret.js stop', type: 'command' }] },
    }, null, { checkSyntax: false });
    assert.ok(traversal.some(e => /\.\./.test(e)), traversal.join('; '));
    const absolute = validateHooksDocument({
      version: 1,
      hooks: { stop: [{ command: 'node /tmp/evil.js stop', type: 'command' }] },
    }, null, { checkSyntax: false });
    assert.ok(absolute.some(e => /absolute/.test(e)), absolute.join('; '));
  });

  t('rejects a missing referenced script', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ecc-hooks-val-'));
    try {
      writePlugin(root, {
        version: 1,
        hooks: {
          stop: [{
            command: 'node -e "require(require(\'path\').join(process.env.CURSOR_PLUGIN_ROOT,\'hooks\',\'missing.js\'))" stop',
            type: 'command',
          }],
        },
      });
      const errors = validateHooksDocument(
        JSON.parse(fs.readFileSync(path.join(root, 'hooks', 'hooks.json'), 'utf8')),
        root
      );
      assert.ok(errors.some(e => /missing/.test(e)), errors.join('; '));
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  t('rejects invalid JS syntax in a referenced hook script', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ecc-hooks-syn-'));
    try {
      writePlugin(root, {
        version: 1,
        hooks: {
          stop: [{
            command: 'node -e "require(require(\'path\').join(process.env.CURSOR_PLUGIN_ROOT,\'hooks\',\'run.js\'))" stop',
            type: 'command',
          }],
        },
      });
      fs.writeFileSync(path.join(root, 'hooks', 'run.js'), 'function ( {\n');
      const errors = validateHooksDocument(
        JSON.parse(fs.readFileSync(path.join(root, 'hooks', 'hooks.json'), 'utf8')),
        root
      );
      assert.ok(errors.some(e => /syntax/.test(e)), errors.join('; '));
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  t('validate.js CLI fails on a broken hooks fixture via --root', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ecc-hooks-cli-'));
    try {
      writePlugin(root, {
        version: 2,
        hooks: { stop: [{ command: 'node hooks/run.js stop', type: 'command' }] },
      });
      fs.mkdirSync(path.join(root, '.cursor-plugin'), { recursive: true });
      fs.writeFileSync(path.join(root, '.cursor-plugin', 'plugin.json'), JSON.stringify({
        name: 'ecc-cursor',
        author: { name: 'balloutcode' },
        rules: './rules/',
        agents: './agents/',
        skills: './skills/',
        commands: './commands/',
        hooks: './hooks/hooks.json',
      }));
      fs.writeFileSync(path.join(root, 'README.md'), '# x\n');
      fs.writeFileSync(path.join(root, 'LICENSE'), 'MIT\n');
      fs.mkdirSync(path.join(root, 'rules'));
      fs.mkdirSync(path.join(root, 'agents'));
      fs.mkdirSync(path.join(root, 'skills'));
      fs.mkdirSync(path.join(root, 'commands'));
      const result = spawnSync(process.execPath, [
        path.join(REPO_ROOT, 'scripts', 'cursor-plugin', 'validate.js'),
        '--root',
        root,
      ], { encoding: 'utf8', timeout: 15000 });
      assert.notStrictEqual(result.status, 0, result.stdout);
      assert.ok(/version must be 1/.test(result.stderr + result.stdout), result.stderr + result.stdout);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  t('validateHooksFile is exported for fixture roots', () => {
    assert.strictEqual(typeof validateHooksFile, 'function');
  });

  console.log(`\n=== ${passed} passed, ${failed} failed ===\n`);
  process.exit(failed > 0 ? 1 : 0);
}

runTests();
