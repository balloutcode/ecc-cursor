/**
 * Phase 8 packaging, official plugin.schema.json, and CLI --help tests.
 *
 * Run with: node tests/cursor-plugin/packaging.test.js
 */

'use strict';

const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const {
  validatePluginManifest,
  compilePluginSchema,
  loadPluginSchema,
} = require('../../scripts/lib/cursor-plugin/plugin-schema');
const packaging = require('../../scripts/lib/cursor-plugin/phase-checks/packaging');

const REPO_ROOT = path.resolve(__dirname, '..', '..');
const OUT_ROOT = path.join(REPO_ROOT, 'build', 'cursor-plugin', 'everything-grok-build');
const SCHEMA_PATH = path.join(REPO_ROOT, 'cursor-plugin', 'schemas', 'plugin.schema.json');
const CLI_DIR = path.join(REPO_ROOT, 'scripts', 'cursor-plugin');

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

function runNode(args, options = {}) {
  return spawnSync(process.execPath, args, {
    encoding: 'utf8',
    cwd: options.cwd || REPO_ROOT,
    env: { ...process.env, ...(options.env || {}) },
    timeout: options.timeout || 120000,
  });
}

function ensureBuild() {
  const manifest = path.join(OUT_ROOT, '.cursor-plugin', 'plugin.json');
  if (fs.existsSync(manifest)) return;
  const built = runNode([path.join('scripts', 'cursor-plugin', 'build.js')]);
  assert.strictEqual(built.status, 0, `build failed:\n${built.stderr}\n${built.stdout}`);
}

function readManifest() {
  return JSON.parse(fs.readFileSync(path.join(OUT_ROOT, '.cursor-plugin', 'plugin.json'), 'utf8'));
}

function cloneBundle(label) {
  const dir = fs.mkdtempSync(path.join('/tmp', `ecc-pack-${label}-`));
  fs.cpSync(OUT_ROOT, dir, { recursive: true });
  return dir;
}

function gitStatus() {
  const result = spawnSync('git', ['status', '--porcelain', '-uall'], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
  });
  return String(result.stdout || '');
}

function hashFile(file) {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

function runTests() {
  console.log('\n=== cursor-plugin packaging tests ===\n');
  ensureBuild();

  test('official plugin.schema.json is present and compiles with Ajv formats', () => {
    assert.ok(fs.existsSync(SCHEMA_PATH), 'missing cursor-plugin/schemas/plugin.schema.json');
    const schema = loadPluginSchema();
    assert.strictEqual(schema.additionalProperties, false);
    assert.strictEqual(schema.$id, 'https://cursor.com/schemas/cursor-plugin/plugin.json');
    const validate = compilePluginSchema();
    assert.strictEqual(typeof validate, 'function');
  });

  test('built plugin.json passes official schema and marketplace fields', () => {
    const manifest = readManifest();
    const result = validatePluginManifest(manifest, { marketplace: true });
    assert.ok(result.ok, result.errors.join('; '));
    assert.strictEqual(manifest.name, 'everything-grok-build');
    assert.strictEqual(manifest.displayName, 'Everything Grok Build');
    assert.strictEqual(manifest.version, '1.0.1');
    assert.ok(manifest.displayName);
    assert.ok(manifest.tags && manifest.tags.length > 0);
    assert.strictEqual(manifest.variables.type, 'object');
    for (const key of ['EGB_HOOK_PROFILE', 'EGB_DISABLED_HOOKS', 'EGB_CLV2_MIN_TURNS', 'EGB_CLV2_MIN_MINUTES']) {
      assert.ok(manifest.variables.properties[key], `missing variable ${key}`);
    }
  });

  test('schema rejects unknown properties, invalid name, semver, variables, and author', () => {
    const base = readManifest();
    const unknown = validatePluginManifest({ ...base, extraField: true });
    assert.strictEqual(unknown.ok, false);
    assert.ok(unknown.errors.some(msg => /additional/i.test(msg) || /extraField/.test(msg)), unknown.errors.join('; '));

    const badName = validatePluginManifest({ ...base, name: 'ECC_Cursor' });
    assert.strictEqual(badName.ok, false);

    const badSemver = validatePluginManifest({ ...base, version: '1.2' });
    assert.strictEqual(badSemver.ok, false);
    assert.ok(badSemver.errors.some(msg => /semver/.test(msg)), badSemver.errors.join('; '));

    const badVars = validatePluginManifest({ ...base, variables: { type: 'array' } });
    assert.strictEqual(badVars.ok, false);

    const badAuthor = validatePluginManifest({ ...base, author: { name: 'balloutcode', url: 'https://example.com' } });
    assert.strictEqual(badAuthor.ok, false);

    const missingAuthor = validatePluginManifest({ ...base, author: { email: 'dev@example.com' } });
    assert.strictEqual(missingAuthor.ok, false);
  });

  test('review-plugin-submission passes on the built bundle', () => {
    const outcome = packaging.run({ repoRoot: REPO_ROOT, skipRepro: true });
    assert.strictEqual(outcome.ok, true, outcome.details);
  });

  test('placeholder Linux home /home/user/example is allowed', () => {
    const dir = cloneBundle('linuxplaceholder');
    try {
      fs.appendFileSync(path.join(dir, 'README.md'), '\nexample /home/user/example\n');
      const inspected = packaging.inspectBundle({ repoRoot: REPO_ROOT, pluginRoot: dir });
      assert.strictEqual(inspected.ok, true, inspected.errors.join('; '));
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('review-plugin-submission fails on injected hygiene violations', () => {
    const cases = [
      {
        label: 'symlink',
        mutate(dir) {
          fs.symlinkSync(path.join(dir, 'README.md'), path.join(dir, 'ecc-link.md'));
        },
        needle: /symlink/,
      },
      {
        label: 'dsstore',
        mutate(dir) {
          fs.writeFileSync(path.join(dir, '.DS_Store'), 'junk');
        },
        needle: /\.DS_Store|forbidden/,
      },
      {
        label: 'homepath',
        mutate(dir) {
          fs.appendFileSync(path.join(dir, 'README.md'), '\nleaked /Users/alice/secret-project\n');
        },
        needle: /hardcoded user-machine path|\/Users\/alice/,
      },
      {
        label: 'linuxhome',
        mutate(dir) {
          fs.appendFileSync(path.join(dir, 'README.md'), '\nleaked /home/ubuntu/secret-project\n');
        },
        needle: /hardcoded user-machine path|\/home\/ubuntu/,
      },
      {
        label: 'unknown-key',
        mutate(dir) {
          const file = path.join(dir, '.cursor-plugin', 'plugin.json');
          const doc = JSON.parse(fs.readFileSync(file, 'utf8'));
          doc.notInSchema = true;
          fs.writeFileSync(file, `${JSON.stringify(doc, null, 2)}\n`);
        },
        needle: /additional|notInSchema|schema/,
      },
    ];

    for (const item of cases) {
      const dir = cloneBundle(item.label);
      try {
        item.mutate(dir);
        const inspected = packaging.inspectBundle({ repoRoot: REPO_ROOT, pluginRoot: dir });
        assert.strictEqual(inspected.ok, false, `${item.label} should fail`);
        assert.ok(inspected.errors.some(msg => item.needle.test(msg)), `${item.label}: ${inspected.errors.join('; ')}`);
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    }
  });

  test('reproducible build determinism check passes and cleans /tmp/ecc-repro-*', () => {
    const before = new Set(fs.readdirSync('/tmp').filter(name => name.startsWith('ecc-repro-')));
    const result = packaging.checkReproducibleBuild(REPO_ROOT);
    assert.strictEqual(result.ok, true, result.details);
    const after = fs.readdirSync('/tmp').filter(name => name.startsWith('ecc-repro-'));
    for (const name of after) {
      assert.ok(before.has(name), `leftover ${name}`);
    }
  });

  test('every scripts/cursor-plugin/*.js except install-local.js handles --help safely', () => {
    const beforeStatus = gitStatus();
    const hooksJson = path.join(OUT_ROOT, 'hooks', 'hooks.json');
    const hooksHash = fs.existsSync(hooksJson) ? hashFile(hooksJson) : null;
    const scripts = fs.readdirSync(CLI_DIR).filter(name => name.endsWith('.js')).sort();
    assert.ok(scripts.includes('generate-hooks.js'));
    assert.ok(scripts.includes('install-local.js'));

    for (const name of scripts) {
      // Never execute install-local.js in tests or in the cloud, including --help.
      if (name === 'install-local.js') continue;
      for (const flag of ['--help', '-h']) {
        const result = runNode([path.join('scripts', 'cursor-plugin', name), flag], { timeout: 15000 });
        const text = `${result.stdout}${result.stderr}`;
        assert.strictEqual(result.status, 0, `${name} ${flag} exit ${result.status}: ${text}`);
        assert.ok(/Usage:/i.test(text), `${name} ${flag} missing Usage`);
        assert.ok(/Examples:/i.test(text), `${name} ${flag} missing Examples`);
      }
    }

    assert.strictEqual(gitStatus(), beforeStatus, ' --help mutated the repo');
    if (hooksHash) assert.strictEqual(hashFile(hooksJson), hooksHash, 'generate-hooks --help rewrote hooks.json');
  });

  test('install-local.js --help is safe by static inspection only', () => {
    // Never execute install-local.js in tests or in the cloud.
    const src = fs.readFileSync(path.join(CLI_DIR, 'install-local.js'), 'utf8');
    const mainAt = src.indexOf('if (require.main === module)');
    assert.ok(mainAt >= 0, 'install-local.js missing CLI main');
    const main = src.slice(mainAt);
    const helpAt = main.search(/--help/);
    const dashH = main.search(/['"]-h['"]/);
    const checkNodeAt = main.indexOf('checkNode()');
    const rmAt = main.indexOf('fs.rmSync');
    const cpAt = main.indexOf('fs.cpSync');
    assert.ok(helpAt >= 0 && dashH >= 0, 'install-local.js must handle --help and -h');
    assert.ok(/Examples:/.test(src), 'install-local.js --help must print Examples');
    assert.ok(helpAt < checkNodeAt, '--help must be handled before checkNode');
    assert.ok(helpAt < rmAt, '--help must be handled before rmSync');
    assert.ok(helpAt < cpAt, '--help must be handled before cpSync');
    const helpExit = main.indexOf('process.exit(0)');
    assert.ok(helpExit >= 0 && helpExit < checkNodeAt, 'help branch must exit 0 before install side effects');
  });

  console.log(`\n=== ${passed} passed, ${failed} failed ===\n`);
  process.exit(failed > 0 ? 1 : 0);
}

runTests();
