/**
 * Phase 9 release, rebrand, and docs-reliability-review tests.
 *
 * Run with: node tests/cursor-plugin/release.test.js
 */

'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const { validatePluginManifest } = require('../../scripts/lib/cursor-plugin/plugin-schema');
const release = require('../../scripts/lib/cursor-plugin/phase-checks/release');
const {
  PLUGIN_SLUG,
  PLUGIN_DISPLAY_NAME,
  PLUGIN_VERSION,
} = require('../../scripts/lib/cursor-plugin/plugin-id');

const REPO_ROOT = path.resolve(__dirname, '..', '..');
const OUT_ROOT = path.join(REPO_ROOT, 'build', 'cursor-plugin', 'everything-grok-build');
const REPORT_PATH = path.join(REPO_ROOT, 'build', 'cursor-plugin', 'report.json');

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
    input: options.input,
    timeout: options.timeout || 120000,
  });
}

function ensureBuild() {
  const built = runNode([path.join('scripts', 'cursor-plugin', 'build.js')]);
  assert.strictEqual(built.status, 0, `build failed:\n${built.stderr}\n${built.stdout}`);
}

function withTemp(label, fn) {
  const dir = fs.mkdtempSync(path.join('/tmp', `ecc-rel-${label}-`));
  try {
    return fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function runTests() {
  console.log('\n=== cursor-plugin release tests ===\n');
  ensureBuild();

  test('built bundle identity matches everything-grok-build 1.0.0 and official schema', () => {
    assert.ok(fs.existsSync(OUT_ROOT), 'missing build/cursor-plugin/everything-grok-build');
    assert.ok(!fs.existsSync(path.join(REPO_ROOT, 'build', 'cursor-plugin', 'ecc-cursor')), 'stale ecc-cursor build dir');
    const manifest = JSON.parse(fs.readFileSync(path.join(OUT_ROOT, '.cursor-plugin', 'plugin.json'), 'utf8'));
    assert.strictEqual(manifest.name, PLUGIN_SLUG);
    assert.strictEqual(manifest.displayName, PLUGIN_DISPLAY_NAME);
    assert.strictEqual(manifest.version, PLUGIN_VERSION);
    const schema = validatePluginManifest(manifest, { marketplace: true });
    assert.ok(schema.ok, schema.errors.join('; '));
    const report = JSON.parse(fs.readFileSync(REPORT_PATH, 'utf8'));
    assert.strictEqual(report.phase, 9);
    assert.strictEqual(report.plugin, 'everything-grok-build');
  });

  test('docs-reliability-review passes on the real built bundle', () => {
    const outcome = release.run({ repoRoot: REPO_ROOT });
    assert.strictEqual(outcome.ok, true, outcome.details);
  });

  test('docs-reliability-review fails on injected broken doc claims', () => {
    const readme = fs.readFileSync(path.join(OUT_ROOT, 'README.md'), 'utf8');
    const differences = fs.readFileSync(path.join(REPO_ROOT, 'docs', 'cursor-plugin', 'DIFFERENCES.md'), 'utf8');

    const envFail = release.inspectDocs({
      repoRoot: REPO_ROOT,
      pluginRoot: OUT_ROOT,
      readmeText: `${readme}\nUses ECC_NOT_A_REAL_VAR.\n`,
    });
    assert.strictEqual(envFail.ok, false);
    assert.ok(envFail.errors.some(msg => /ECC_NOT_A_REAL_VAR/.test(msg)), envFail.errors.join('; '));

    const eventFail = release.inspectDocs({
      repoRoot: REPO_ROOT,
      pluginRoot: OUT_ROOT,
      differencesText: `${differences}\nMentions hook event workspaceOpen.\n`,
    });
    assert.strictEqual(eventFail.ok, false);
    assert.ok(eventFail.errors.some(msg => /workspaceOpen/.test(msg)), eventFail.errors.join('; '));

    const slugFail = release.inspectDocs({
      repoRoot: REPO_ROOT,
      pluginRoot: OUT_ROOT,
      readmeText: `${readme}\nInstall the ecc-cursor plugin.\n`,
    });
    assert.strictEqual(slugFail.ok, false);
    assert.ok(slugFail.errors.some(msg => /stale plugin slug/.test(msg)), slugFail.errors.join('; '));

    withTemp('link', dir => {
      const broken = path.join(dir, 'DIFFERENCES.md');
      fs.writeFileSync(broken, `${differences}\nSee [missing](./no-such-release-doc.md).\n`);
      const linkFail = release.inspectDocs({
        repoRoot: REPO_ROOT,
        pluginRoot: OUT_ROOT,
        differencesText: fs.readFileSync(broken, 'utf8'),
        differencesPath: broken,
      });
      assert.strictEqual(linkFail.ok, false);
      assert.ok(linkFail.errors.some(msg => /broken relative link/.test(msg)), linkFail.errors.join('; '));
    });
  });

  test('docs-reliability-review rejects disk README mutations for bogus env and Claude hook names', () => {
    withTemp('disk', dir => {
      fs.cpSync(OUT_ROOT, dir, { recursive: true });
      const readmePath = path.join(dir, 'README.md');
      const original = fs.readFileSync(readmePath, 'utf8');

      fs.writeFileSync(readmePath, `${original}\nUses ECC_TOTALLY_BOGUS_VAR_12345.\n`);
      const envFail = release.inspectDocs({ repoRoot: REPO_ROOT, pluginRoot: dir });
      assert.strictEqual(envFail.ok, false, envFail.errors.join('; '));
      assert.ok(envFail.errors.some(msg => /ECC_TOTALLY_BOGUS_VAR_12345/.test(msg)), envFail.errors.join('; '));

      fs.writeFileSync(readmePath, `${original}\nClaude hook \`PreToolUse\` is not a Grok Build event.\n`);
      const eventFail = release.inspectDocs({ repoRoot: REPO_ROOT, pluginRoot: dir });
      assert.strictEqual(eventFail.ok, false, eventFail.errors.join('; '));
      assert.ok(eventFail.errors.some(msg => /PreToolUse/.test(msg)), eventFail.errors.join('; '));
    });
  });

  test('install-local DEST is everything-grok-build and bundle uses that local fallback', () => {
    const installer = fs.readFileSync(path.join(REPO_ROOT, 'scripts', 'cursor-plugin', 'install-local.js'), 'utf8');
    assert.ok(installer.includes("path.join(os.homedir(), '.cursor', 'plugins', 'local', 'everything-grok-build')"));
    assert.ok(!/DEST = path\.join\(os\.homedir\(\), '\.cursor', 'plugins', 'local', 'ecc-cursor'\)/.test(installer));
    const resolver = fs.readFileSync(path.join(OUT_ROOT, 'commands', 'egb-sessions.md'), 'utf8');
    assert.ok(resolver.includes("plugins','local','everything-grok-build'"));
    const audit = fs.readFileSync(path.join(OUT_ROOT, 'scripts', 'harness-audit.js'), 'utf8');
    assert.ok(audit.includes("local', 'everything-grok-build'"));
  });

  test('built bundle has no stale phase 6/7 inactive claims', () => {
    const stale = /until phase [67]|is phase [67]|registration is phase 6|has no hooks\/hooks\.json|does not ship hooks\/hooks\.json|hooks\/hooks\.json`? is not in this build|not registered until phase 6|not active in this build/i;
    const hits = [];
    const walk = dir => {
      for (const name of fs.readdirSync(dir)) {
        const full = path.join(dir, name);
        const st = fs.lstatSync(full);
        if (st.isDirectory()) walk(full);
        else if (st.isFile()) {
          const text = fs.readFileSync(full, 'utf8');
          if (stale.test(text)) hits.push(path.relative(OUT_ROOT, full));
        }
      }
    };
    walk(OUT_ROOT);
    assert.deepStrictEqual(hits, []);
  });

  test('docs-reliability-review fails when a bundle file claims hooks/hooks.json is missing', () => {
    withTemp('hooks-missing', dir => {
      fs.cpSync(OUT_ROOT, dir, { recursive: true });
      fs.appendFileSync(path.join(dir, 'README.md'), '\nThis build has no hooks/hooks.json\n');
      const outcome = release.inspectDocs({ repoRoot: REPO_ROOT, pluginRoot: dir });
      assert.strictEqual(outcome.ok, false, outcome.errors.join('; '));
      assert.ok(outcome.errors.some(msg => /stale phase claim/.test(msg)), outcome.errors.join('; '));
    });
  });

  test('live smoke check of built hooks/run.js and hooks/clv2-cli.js', () => {
    withTemp('smoke', home => {
      const env = {
        HOME: home,
        USERPROFILE: home,
        CURSOR_PLUGIN_ROOT: OUT_ROOT,
        ECC_PLUGIN_ROOT: OUT_ROOT,
        CURSOR_PROJECT_DIR: REPO_ROOT,
        ECC_HOOK_PROFILE: 'standard',
      };
      const start = spawnSync(process.execPath, [path.join(OUT_ROOT, 'hooks', 'run.js'), 'sessionStart'], {
        encoding: 'utf8',
        cwd: REPO_ROOT,
        env: { ...process.env, ...env },
        input: JSON.stringify({
          conversation_id: 'rel-smoke',
          generation_id: 'rel-smoke-1',
          hook_event_name: 'sessionStart',
          workspace_roots: [REPO_ROOT],
        }),
        timeout: 15000,
      });
      assert.strictEqual(start.status, 0, start.stderr || start.stdout);
      const cli = spawnSync(process.execPath, [path.join(OUT_ROOT, 'hooks', 'clv2-cli.js'), 'status'], {
        encoding: 'utf8',
        cwd: REPO_ROOT,
        env: { ...process.env, ...env },
        timeout: 15000,
      });
      assert.strictEqual(cli.status, 0, cli.stderr || cli.stdout);
    });
  });

  console.log(`\n=== ${passed} passed, ${failed} failed ===\n`);
  process.exit(failed > 0 ? 1 : 0);
}

runTests();
