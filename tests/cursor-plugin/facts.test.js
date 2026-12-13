/**
 * Bundle facts registry + scanner tests (mini-bundles in os.tmpdir()).
 *
 * Run with: node tests/cursor-plugin/facts.test.js
 * (picked up by tests/run-all.js; ECC_TEST_ONLY=cursor-plugin selects it)
 */

'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

const {
  loadFactsRegistry,
  runBundleFacts,
  sha256Hex,
  matchScope,
} = require('../../scripts/lib/cursor-plugin/facts');

const REPO_ROOT = path.resolve(__dirname, '..', '..');
const REGISTRY_PATH = path.join(REPO_ROOT, 'cursor-plugin', 'maps', 'bundle-facts.json');

function test(name, fn) {
  try {
    fn();
    console.log(`  PASS: ${name}`);
    return true;
  } catch (err) {
    console.log(`  FAIL: ${name}`);
    console.log(`    Error: ${err.message}`);
    if (err.stack) console.log(`    ${err.stack.split('\n')[1] || ''}`);
    return false;
  }
}

function withTempDir(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ecc-facts-test-'));
  try {
    return fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function writeBundle(root, files) {
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(root, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content, 'utf8');
  }
}

function minimalRegistry(overrides = {}) {
  const description = 'frozen-desc-v1';
  const base = {
    version: 1,
    facts: [
      {
        id: 'data-home',
        statement: 'data home is ~/.cursor/ecc',
        source: 'test',
        status: 'verified',
        mode: 'observe',
        forbid: [
          { pattern: 'agent data home is\\s+~/.cursor/ecc/session-data', flags: 'i' },
          { pattern: 'default agent data home is\\s+~/.cursor/ecc/session-data', flags: 'i' },
        ],
        scope: ['**/*'],
        allow: [],
      },
      {
        id: 'mcp-transport',
        statement: 'Grok Build is not a remote MCP client',
        source: 'test',
        status: 'verified',
        mode: 'observe',
        forbid: [
          { pattern: 'remote clients?[^\n]{0,120}Grok Build', flags: 'i' },
          { pattern: 'Grok Build[^\n]{0,80}remote (?:MCP )?clients?', flags: 'i' },
        ],
        scope: ['**/*'],
        allow: [],
      },
      {
        id: 'plugin-reload',
        statement: 'exact reload phrase',
        source: 'test',
        status: 'verified',
        mode: 'observe',
        forbid: [{ pattern: 'Reload Window', flags: '' }],
        scope: ['**/*'],
        allow: [
          {
            file: 'README.md',
            substring: 'Restart Grok Build, or run Developer: Reload Window',
            count: 1,
          },
        ],
      },
      {
        id: 'block-demo',
        statement: 'block mode demo',
        source: 'test',
        status: 'verified',
        mode: 'block',
        forbid: [{ pattern: 'BLOCK_ME_PLEASE', flags: '' }],
        scope: ['**/*'],
        allow: [],
      },
    ],
    classes: [
      {
        id: 'bare-plugin-root',
        description: 'bare root',
        kind: 'zero',
        source: 'scanBarePluginRoot',
      },
      {
        id: 'unbalanced-fences',
        description: 'fences',
        kind: 'zero',
        source: 'scanUnbalancedMarkdownFences',
      },
      {
        id: 'install-local-in-bundle',
        description: 'no install-local',
        kind: 'zero',
        source: 'install-local-filename',
      },
      {
        id: 'claude-path-warnings',
        description: 'claude warnings',
        kind: 'zero',
        source: 'scanClaudeBundle.warnings',
      },
      {
        id: 'marketplace',
        description: 'marketplace ratchet',
        kind: 'ratchet',
        baseline: 0,
        pattern: 'marketplace',
        flags: 'i',
        countHow: 'test',
      },
    ],
    frozen: [
      {
        id: 'bundle-package-description',
        file: 'package.json',
        field: 'description',
        sha256: sha256Hex(description),
        until: '8',
        reason: 'test freeze',
        date: '2026-12-13',
      },
    ],
  };
  return {
    ...base,
    ...overrides,
    facts: overrides.facts || base.facts,
    classes: overrides.classes || base.classes,
    frozen: overrides.frozen || base.frozen,
  };
}

function writeRegistry(dir, doc) {
  const p = path.join(dir, 'bundle-facts.json');
  fs.writeFileSync(p, `${JSON.stringify(doc, null, 2)}\n`, 'utf8');
  return p;
}

function runWithRegistry(bundleRoot, registryDoc, extra = {}) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ecc-facts-reg-'));
  try {
    const registryPath = writeRegistry(tmp, registryDoc);
    const loaded = loadFactsRegistry(registryPath);
    assert.strictEqual(loaded.ok, true, loaded.error || loaded.summary);
    return runBundleFacts({
      bundleRoot,
      registry: loaded.registry,
      allowlist: { entries: [], words: [] },
      ...extra,
    });
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

function runTests() {
  console.log('\n=== Testing cursor-plugin facts ===\n');
  let passed = 0;
  let failed = 0;
  const check = (name, fn) => {
    if (test(name, fn)) passed += 1;
    else failed += 1;
  };

  check('loads real bundle-facts.json', () => {
    const loaded = loadFactsRegistry(REGISTRY_PATH);
    assert.strictEqual(loaded.ok, true, loaded.error || loaded.summary);
    assert.ok(loaded.registry.facts.length >= 12);
    assert.ok(loaded.registry.classes.some(c => c.id === 'bare-plugin-root'));
    assert.ok(loaded.registry.frozen.some(f => f.id === 'bundle-package-description'));
  });

  check('matchScope globs', () => {
    assert.strictEqual(matchScope('agents/ecc-x.md', ['agents/**']), true);
    assert.strictEqual(matchScope('skills/a/SKILL.md', ['agents/**']), false);
    assert.strictEqual(matchScope('rules/x.mdc', ['**/*.mdc']), true);
  });

  check('fix #16 data-home sample triggers data-home', () => {
    withTempDir((dir) => {
      writeBundle(dir, {
        'package.json': JSON.stringify({ description: 'frozen-desc-v1' }),
        'README.md': 'Restart Grok Build, or run Developer: Reload Window.\n',
        'notes.md': 'The default agent data home is ~/.cursor/ecc/session-data/\n',
      });
      const result = runWithRegistry(dir, minimalRegistry());
      const fact = result.facts.find(f => f.id === 'data-home');
      assert.ok(fact);
      assert.ok(fact.hits.length >= 1, JSON.stringify(fact.hits));
      assert.ok(fact.hits.some(h => /session-data/.test(h.text)));
      assert.strictEqual(fact.mode, 'observe');
      assert.strictEqual(result.ok, true, result.details);
    });
  });

  check('fix #16 mcp-transport remote clients sample triggers', () => {
    withTempDir((dir) => {
      writeBundle(dir, {
        'package.json': JSON.stringify({ description: 'frozen-desc-v1' }),
        'README.md': 'Restart Grok Build, or run Developer: Reload Window.\n',
        'skills/mcp-server-patterns/SKILL.md': [
          '# MCP',
          '',
          'Remote clients include desktop hosts and Grok Build in the same list.',
          'Grok Build should not appear among remote MCP clients.',
          '',
        ].join('\n'),
      });
      const result = runWithRegistry(dir, minimalRegistry());
      const fact = result.facts.find(f => f.id === 'mcp-transport');
      assert.ok(fact.hits.length >= 1, JSON.stringify(fact.hits));
      assert.strictEqual(result.ok, true, result.details);
    });
  });

  check('changed package.json description → frozen FAIL', () => {
    withTempDir((dir) => {
      writeBundle(dir, {
        'package.json': JSON.stringify({ description: 'CHANGED DESCRIPTION' }),
        'README.md': 'ok\n',
      });
      const result = runWithRegistry(dir, minimalRegistry());
      assert.strictEqual(result.ok, false, result.details);
      const fr = result.frozen.find(f => f.id === 'bundle-package-description');
      assert.ok(fr);
      assert.strictEqual(fr.ok, false);
    });
  });

  check('Reload Window exact phrase does not fire plugin-reload', () => {
    withTempDir((dir) => {
      writeBundle(dir, {
        'package.json': JSON.stringify({ description: 'frozen-desc-v1' }),
        'README.md': 'Then Restart Grok Build, or run Developer: Reload Window.\n',
      });
      const result = runWithRegistry(dir, minimalRegistry());
      const fact = result.facts.find(f => f.id === 'plugin-reload');
      assert.strictEqual(fact.hits.length, 0, JSON.stringify(fact.hits));
      assert.strictEqual(result.ok, true, result.details);
    });
  });

  check('observe hits do not fail; block hits fail', () => {
    withTempDir((dir) => {
      writeBundle(dir, {
        'package.json': JSON.stringify({ description: 'frozen-desc-v1' }),
        'README.md': 'Restart Grok Build, or run Developer: Reload Window.\n',
        'bad.md': 'The default agent data home is ~/.cursor/ecc/session-data/\n',
      });
      const observeOnly = runWithRegistry(dir, minimalRegistry());
      assert.strictEqual(observeOnly.ok, true, observeOnly.details);
      assert.ok(observeOnly.facts.find(f => f.id === 'data-home').hits.length >= 1);

      writeBundle(dir, {
        'package.json': JSON.stringify({ description: 'frozen-desc-v1' }),
        'README.md': 'Restart Grok Build, or run Developer: Reload Window.\n',
        'bad.md': 'BLOCK_ME_PLEASE in this file\n',
      });
      const blocked = runWithRegistry(dir, minimalRegistry());
      assert.strictEqual(blocked.ok, false, blocked.details);
      assert.ok(/block facts/.test(blocked.details));
    });
  });

  check('allow count overflow and stale allow FAIL', () => {
    withTempDir((dir) => {
      writeBundle(dir, {
        'package.json': JSON.stringify({ description: 'frozen-desc-v1' }),
        'README.md': [
          'Restart Grok Build, or run Developer: Reload Window',
          'Restart Grok Build, or run Developer: Reload Window',
          '',
        ].join('\n'),
      });
      const overflow = runWithRegistry(dir, minimalRegistry());
      assert.strictEqual(overflow.ok, false, overflow.details);
      assert.ok(overflow.allowProblems.some(p => p.type === 'allow-overflow'));

      writeBundle(dir, {
        'package.json': JSON.stringify({ description: 'frozen-desc-v1' }),
        'README.md': 'no phrase here\n',
      });
      const stale = runWithRegistry(dir, minimalRegistry());
      assert.strictEqual(stale.ok, false, stale.details);
      assert.ok(stale.allowProblems.some(p => p.type === 'stale-allow'));
    });
  });

  check('broken schema / bad regex → FAIL summary', () => {
    withTempDir((dir) => {
      const badSchema = path.join(dir, 'bad.json');
      fs.writeFileSync(badSchema, JSON.stringify({
        version: 1,
        facts: [{ id: 'x', statement: 's', source: 't', status: 'verified', mode: 'observe', forbid: [], unknownKey: true }],
        classes: [],
        frozen: [],
      }), 'utf8');
      const loaded = loadFactsRegistry(badSchema);
      assert.strictEqual(loaded.ok, false);
      assert.ok(/SUMMARY/.test(loaded.summary));
      assert.ok(/unknown key|need forbid/i.test(loaded.error || loaded.summary));

      const badRe = path.join(dir, 'badre.json');
      fs.writeFileSync(badRe, JSON.stringify({
        version: 1,
        facts: [{
          id: 'x',
          statement: 's',
          source: 't',
          status: 'verified',
          mode: 'observe',
          forbid: [{ pattern: '(unclosed', flags: '' }],
          allow: [],
        }],
        classes: [],
        frozen: [],
      }), 'utf8');
      const loadedRe = loadFactsRegistry(badRe);
      assert.strictEqual(loadedRe.ok, false);
      assert.ok(/invalid regex|SUMMARY/.test(loadedRe.summary));
    });
  });

  check('duplicate id FAIL', () => {
    withTempDir((dir) => {
      const p = path.join(dir, 'dup.json');
      const doc = minimalRegistry();
      doc.facts.push({ ...doc.facts[0] });
      fs.writeFileSync(p, JSON.stringify(doc), 'utf8');
      const loaded = loadFactsRegistry(p);
      assert.strictEqual(loaded.ok, false);
      assert.ok(/duplicate fact id/.test(loaded.error || loaded.summary));
    });
  });

  check('zero class install-local-in-bundle FAIL when present', () => {
    withTempDir((dir) => {
      writeBundle(dir, {
        'package.json': JSON.stringify({ description: 'frozen-desc-v1' }),
        'README.md': 'Restart Grok Build, or run Developer: Reload Window.\n',
        'scripts/install-local.js': 'console.log(1)\n',
      });
      const result = runWithRegistry(dir, minimalRegistry());
      assert.strictEqual(result.ok, false, result.details);
      assert.ok(result.zeroFails.some(c => c.id === 'install-local-in-bundle'));
    });
  });

  check('zero bare-plugin-root FAIL on bare $ECC_PLUGIN_ROOT', () => {
    withTempDir((dir) => {
      writeBundle(dir, {
        'package.json': JSON.stringify({ description: 'frozen-desc-v1' }),
        'README.md': 'Restart Grok Build, or run Developer: Reload Window.\n',
        'cmd.md': 'node "$ECC_PLUGIN_ROOT/scripts/x.js"\n',
      });
      const result = runWithRegistry(dir, minimalRegistry());
      assert.strictEqual(result.ok, false, result.details);
      assert.ok(result.zeroFails.some(c => c.id === 'bare-plugin-root'));
    });
  });

  check('ratchet above baseline FAIL; at baseline ok', () => {
    withTempDir((dir) => {
      writeBundle(dir, {
        'package.json': JSON.stringify({ description: 'frozen-desc-v1' }),
        'README.md': 'Restart Grok Build, or run Developer: Reload Window.\nmarketplace one\n',
      });
      const fail = runWithRegistry(dir, minimalRegistry());
      assert.strictEqual(fail.ok, false, fail.details);
      assert.ok(fail.ratchetFails.some(c => c.id === 'marketplace'));

      const reg = minimalRegistry();
      reg.classes = reg.classes.map(c => (
        c.id === 'marketplace' ? { ...c, baseline: 1 } : c
      ));
      const ok = runWithRegistry(dir, reg);
      assert.strictEqual(ok.ok, true, ok.details);
    });
  });

  check('unbalanced fences zero-class FAIL', () => {
    withTempDir((dir) => {
      writeBundle(dir, {
        'package.json': JSON.stringify({ description: 'frozen-desc-v1' }),
        'README.md': 'Restart Grok Build, or run Developer: Reload Window.\n',
        'doc.md': '# Title\n\n```js\nconst x = 1;\n',
      });
      const result = runWithRegistry(dir, minimalRegistry());
      assert.strictEqual(result.ok, false, result.details);
      assert.ok(result.zeroFails.some(c => c.id === 'unbalanced-fences'));
    });
  });

  console.log(`\n=== ${passed} passed, ${failed} failed ===\n`);
  console.log(`Results: ${passed} passed, ${failed} failed.`);
  console.log(`Passed: ${passed}, Failed: ${failed}`);
  return failed === 0 ? 0 : 1;
}

if (require.main === module) {
  process.exit(runTests());
}

module.exports = { runTests };
