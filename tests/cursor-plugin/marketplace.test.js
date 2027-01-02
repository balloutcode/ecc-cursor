/**
 * Marketplace manifest schema and built-bundle checks.
 *
 * Run with: node tests/cursor-plugin/marketplace.test.js
 */

'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const {
  loadMarketplaceSchema,
  compileMarketplaceSchema,
  validateMarketplaceManifest,
  inspectMarketplaceBundle,
} = require('../../scripts/lib/cursor-plugin/marketplace-schema');

const REPO_ROOT = path.resolve(__dirname, '..', '..');
const OUT_ROOT = path.join(REPO_ROOT, 'build', 'cursor-plugin', 'everything-grok-build');
const SCHEMA_PATH = path.join(REPO_ROOT, 'cursor-plugin', 'schemas', 'marketplace.schema.json');
const TEMPLATE_PATH = path.join(REPO_ROOT, 'cursor-plugin', 'marketplace.template.json');

let passed = 0;
let failed = 0;

function test(name, fn) {
  try {
    fn();
    console.log(`  PASS: ${name}`);
    passed += 1;
  } catch (err) {
    console.log(`  FAIL: ${name}`);
    console.log(`    Error: ${err.message}`);
    failed += 1;
  }
}

function ensureBuild() {
  const built = spawnSync(process.execPath, [path.join('scripts', 'cursor-plugin', 'build.js')], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
    timeout: 120000,
  });
  assert.strictEqual(built.status, 0, built.stderr || built.stdout);
}

function runTests() {
  console.log('\n=== cursor-plugin marketplace tests ===\n');
  ensureBuild();

  test('marketplace.schema.json compiles with additionalProperties false', () => {
    assert.ok(fs.existsSync(SCHEMA_PATH));
    const schema = loadMarketplaceSchema();
    assert.strictEqual(schema.additionalProperties, false);
    assert.strictEqual(schema.properties.owner.additionalProperties, false);
    assert.strictEqual(schema.properties.metadata.additionalProperties, false);
    assert.strictEqual(schema.$defs.pluginEntry.additionalProperties, false);
    assert.strictEqual(typeof compileMarketplaceSchema(), 'function');
  });

  test('built marketplace.json validates with 0 errors and matches plugin.json', () => {
    const inspected = inspectMarketplaceBundle(OUT_ROOT);
    assert.strictEqual(inspected.ok, true, inspected.errors.join('; '));
    assert.deepStrictEqual(inspected.errors, []);
    const plugin = JSON.parse(fs.readFileSync(path.join(OUT_ROOT, '.cursor-plugin', 'plugin.json'), 'utf8'));
    assert.strictEqual(inspected.marketplace.plugins[0].name, plugin.name);
    assert.strictEqual(inspected.marketplace.plugins[0].source, '.');
    assert.strictEqual(plugin.version, '1.0.2');
    const template = JSON.parse(fs.readFileSync(TEMPLATE_PATH, 'utf8'));
    assert.deepStrictEqual(inspected.marketplace, template);
  });

  test('schema rejects unknown properties and a mismatched plugin name fails inspect', () => {
    const template = JSON.parse(fs.readFileSync(TEMPLATE_PATH, 'utf8'));
    const extra = validateMarketplaceManifest({ ...template, extraField: true });
    assert.strictEqual(extra.ok, false);
    assert.ok(extra.errors.some(msg => /additional/i.test(msg) || /extraField/.test(msg)), extra.errors.join('; '));

    const dir = fs.mkdtempSync(path.join('/tmp', 'ecc-mkt-'));
    try {
      fs.cpSync(OUT_ROOT, dir, { recursive: true });
      const file = path.join(dir, '.cursor-plugin', 'marketplace.json');
      const doc = JSON.parse(fs.readFileSync(file, 'utf8'));
      doc.plugins[0].name = 'other-plugin';
      fs.writeFileSync(file, `${JSON.stringify(doc, null, 2)}\n`);
      const inspected = inspectMarketplaceBundle(dir);
      assert.strictEqual(inspected.ok, false);
      assert.ok(inspected.errors.some(msg => /does not match plugin.json name/.test(msg)), inspected.errors.join('; '));
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  console.log(`\n=== ${passed} passed, ${failed} failed ===\n`);
  process.exit(failed ? 1 : 0);
}

runTests();
