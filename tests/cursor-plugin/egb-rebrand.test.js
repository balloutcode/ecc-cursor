/**
 * EGB rebrand, link integrity, and runtime fallback tests.
 *
 * Run with: node tests/cursor-plugin/egb-rebrand.test.js
 */

'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const rebrand = require('../../scripts/lib/cursor-plugin/egb-rebrand');

const REPO_ROOT = path.resolve(__dirname, '..', '..');
const OUT_ROOT = path.join(REPO_ROOT, 'build', 'cursor-plugin', 'everything-grok-build');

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

function withTemp(fn) {
  const dir = fs.mkdtempSync(path.join('/tmp', 'ecc-egb-rebrand-'));
  try {
    return fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function runTests() {
  console.log('\n=== cursor-plugin egb rebrand tests ===\n');

  test('brand path segments rename and keccak stays', () => {
    assert.strictEqual(rebrand.rebrandRelPath('commands/ecc-guide.md'), 'commands/egb-guide.md');
    assert.strictEqual(rebrand.rebrandRelPath('skills/configure-ecc/SKILL.md'), 'skills/configure-egb/SKILL.md');
    assert.strictEqual(rebrand.rebrandRelPath('skills/nodejs-keccak256/SKILL.md'), 'skills/nodejs-keccak256/SKILL.md');
    assert.strictEqual(rebrand.isBrandEccSegment('execCmd'), false);
  });

  test('rewrite preserves URLs, packages, keccak, and crypto ECC', () => {
    const text = [
      'See https://github.com/affaan-m/everything-claude-code and https://github.com/balloutcode/ecc-cursor.',
      'Install ecc-agentshield and ecc-universal.',
      'Use keccak256, not ECC when Elliptic Curve Cryptography is meant: ECC P-256.',
      'Run /ecc-guide with ecc-planner.',
      'State lives in ~/.cursor/ecc and ECC_HOOK_PROFILE.',
    ].join('\n');
    const out = rebrand.rewriteBrandText(text);
    assert.ok(out.includes('https://github.com/affaan-m/everything-claude-code'));
    assert.ok(out.includes('https://github.com/balloutcode/ecc-cursor'));
    assert.ok(out.includes('ecc-agentshield'));
    assert.ok(out.includes('ecc-universal'));
    assert.ok(out.includes('keccak256'));
    assert.ok(out.includes('ECC P-256'));
    assert.ok(out.includes('/egb-guide'));
    assert.ok(out.includes('egb-planner'));
    assert.ok(out.includes('~/.cursor/egb'));
    assert.ok(out.includes('EGB_HOOK_PROFILE'));
  });

  test('npm executable ecc stays next to ecc-universal', () => {
    const out = rebrand.rewriteBrandText('in `npx --package ecc-universal ecc`, treat `ecc` as the executable.');
    assert.ok(out.includes('npx --package ecc-universal ecc'), out);
    assert.ok(out.includes('treat `ecc` as the executable'), out);
  });

  test('plugin root resolver keeps ECC fallback', () => {
    const input = 'node "${ECC_PLUGIN_ROOT:-${CURSOR_PLUGIN_ROOT:-$HOME/.cursor/plugins/local/everything-grok-build}}/scripts/x.js"';
    const out = rebrand.rewriteBrandText(input);
    assert.ok(out.includes('${EGB_PLUGIN_ROOT:-${ECC_PLUGIN_ROOT:-${CURSOR_PLUGIN_ROOT:-'), out);
  });

  test('code env reads prefer EGB and keep ECC fallback', () => {
    const out = rebrand.rewriteCodeEnvFallbacks('const profile = env.ECC_HOOK_PROFILE;');
    assert.ok(!out.includes('??'), out);
    assert.ok(out.includes('EGB_HOOK_PROFILE') && out.includes('ECC_HOOK_PROFILE'), out);
    const assigned = rebrand.rewriteCodeEnvFallbacks('env.ECC_PLUGIN_ROOT = root;');
    assert.strictEqual(assigned, 'env.ECC_PLUGIN_ROOT = root;');
  });

  test('filename collision fails closed', () => {
    withTemp(dir => {
      fs.mkdirSync(path.join(dir, 'skills', 'ecc-guide'), { recursive: true });
      fs.mkdirSync(path.join(dir, 'skills', 'egb-guide'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'skills', 'ecc-guide', 'SKILL.md'), '---\nname: ecc-guide\ndescription: x\n---\n');
      fs.writeFileSync(path.join(dir, 'skills', 'egb-guide', 'SKILL.md'), '---\nname: egb-guide\ndescription: x\n---\n');
      assert.throws(() => rebrand.rebrandBundle(dir), /collision/);
    });
  });

  test('symlink, BOM, CRLF, proto, and invalid YAML are handled', () => {
    withTemp(dir => {
      fs.writeFileSync(path.join(dir, 'note.md'), '\uFEFF---\r\nname: ecc-guide\r\ndescription: ok\r\n---\r\nbody\r\n');
      const rewritten = rebrand.rewriteFrontmatterName(
        rebrand.rewriteBrandText(fs.readFileSync(path.join(dir, 'note.md'), 'utf8').replace(/^\uFEFF/, '')),
        'note.md'
      );
      assert.ok(rewritten.includes('name: egb-guide'), rewritten);
      assert.throws(() => rebrand.rewriteFrontmatterName('---\nname: [\n---\n', 'bad.md'), /invalid YAML|frontmatter/);
      const proto = '{"__proto__": {"x": 1}, "name": "ecc-guide"}\n';
      const jsonOut = rebrand.rewriteBrandText(proto);
      assert.ok(jsonOut.includes('egb-guide'));
      fs.symlinkSync(path.join(dir, 'note.md'), path.join(dir, 'link.md'));
      assert.throws(() => rebrand.rebrandBundle(dir), /symlink/);
    });
  });

  test('built bundle has zero ecc filenames and intact links', () => {
    const built = spawnSync(process.execPath, [path.join('scripts', 'cursor-plugin', 'build.js')], {
      cwd: REPO_ROOT,
      encoding: 'utf8',
      timeout: 120000,
    });
    assert.strictEqual(built.status, 0, built.stderr || built.stdout);
    assert.deepStrictEqual(rebrand.listBrandEccNames(OUT_ROOT), []);
    assert.deepStrictEqual(rebrand.inspectEgbBundle(OUT_ROOT), []);
    assert.ok(fs.existsSync(path.join(OUT_ROOT, 'commands', 'egb-egb-guide.md')));
    assert.ok(fs.existsSync(path.join(OUT_ROOT, 'skills', 'egb-guide', 'SKILL.md')));
    assert.ok(fs.existsSync(path.join(OUT_ROOT, 'skills', 'nodejs-keccak256', 'SKILL.md')));
    const mcp = fs.readFileSync(path.join(OUT_ROOT, 'skills', 'mcp-dependency-review', 'SKILL.md'), 'utf8');
    assert.ok(mcp.includes('npx --package ecc-universal ecc'), mcp);
  });

  test('hooks honor EGB env first, ECC fallback, and write under ~/.cursor/egb', () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ecc-egb-home-'));
    try {
      const run = (env) => spawnSync(process.execPath, [path.join(OUT_ROOT, 'hooks', 'run.js'), 'sessionStart'], {
        encoding: 'utf8',
        cwd: REPO_ROOT,
        env: {
          ...process.env,
          HOME: home,
          USERPROFILE: home,
          CURSOR_PLUGIN_ROOT: OUT_ROOT,
          CURSOR_PROJECT_DIR: REPO_ROOT,
          ...env,
        },
        input: JSON.stringify({
          conversation_id: 'c-egb',
          generation_id: 'g-egb',
          hook_event_name: 'sessionStart',
          workspace_roots: [REPO_ROOT],
        }),
        timeout: 15000,
      });
      const primary = run({ EGB_HOOK_PROFILE: 'minimal', ECC_HOOK_PROFILE: 'strict' });
      assert.strictEqual(primary.status, 0, primary.stderr);
      const primaryOut = JSON.parse(primary.stdout);
      assert.strictEqual(primaryOut.env.EGB_HOOK_PROFILE, 'minimal');
      assert.ok(String(primaryOut.env.EGB_DATA_HOME).includes(path.join('.cursor', 'egb')));
      assert.ok(fs.existsSync(path.join(home, '.cursor', 'egb')));
      assert.ok(!fs.existsSync(path.join(home, 'AGENTS.md')));

      const fallbackHome = fs.mkdtempSync(path.join(os.tmpdir(), 'ecc-egb-fallback-'));
      try {
        const fallback = spawnSync(process.execPath, [path.join(OUT_ROOT, 'hooks', 'run.js'), 'sessionStart'], {
          encoding: 'utf8',
          cwd: REPO_ROOT,
          env: {
            ...process.env,
            HOME: fallbackHome,
            USERPROFILE: fallbackHome,
            CURSOR_PLUGIN_ROOT: OUT_ROOT,
            CURSOR_PROJECT_DIR: REPO_ROOT,
            ECC_HOOK_PROFILE: 'strict',
          },
          input: JSON.stringify({
            conversation_id: 'c-fallback',
            generation_id: 'g-fallback',
            hook_event_name: 'sessionStart',
            workspace_roots: [REPO_ROOT],
          }),
          timeout: 15000,
        });
        assert.strictEqual(fallback.status, 0, fallback.stderr);
        const fallbackOut = JSON.parse(fallback.stdout);
        assert.strictEqual(fallbackOut.env.EGB_HOOK_PROFILE, 'strict');
        assert.ok(fs.existsSync(path.join(fallbackHome, '.cursor', 'egb')));
      } finally {
        fs.rmSync(fallbackHome, { recursive: true, force: true });
      }
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  test('empty or whitespace EGB_DATA_HOME and EGB_PLUGIN_ROOT fall back to legacy ECC vars', () => {
    const built = spawnSync(process.execPath, [path.join('scripts', 'cursor-plugin', 'build.js')], {
      cwd: REPO_ROOT,
      encoding: 'utf8',
      timeout: 120000,
    });
    assert.strictEqual(built.status, 0, built.stderr || built.stdout);
    const adapter = require(path.join(OUT_ROOT, 'hooks', 'adapter-full.js'));
    const store = require(path.join(OUT_ROOT, 'hooks', 'clv2-store.js'));
    const run = require(path.join(OUT_ROOT, 'hooks', 'run.js'));
    const dataHomeMod = require(path.join(OUT_ROOT, 'scripts', 'lib', 'agent-data-home.js'));
    const legacyHome = fs.mkdtempSync(path.join(os.tmpdir(), 'ecc-egb-legacy-home-'));
    const legacyRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ecc-egb-legacy-root-'));
    try {
      for (const primary of [undefined, '', '   ']) {
        const env = {
          HOME: legacyHome,
          USERPROFILE: legacyHome,
          ECC_AGENT_DATA_HOME: legacyHome,
          ECC_PLUGIN_ROOT: legacyRoot,
        };
        if (primary !== undefined) {
          env.EGB_DATA_HOME = primary;
          env.EGB_PLUGIN_ROOT = primary;
        }
        assert.strictEqual(adapter.dataHome(env), path.resolve(legacyHome), `adapter dataHome primary=${JSON.stringify(primary)}`);
        assert.strictEqual(store.dataHome(env), path.resolve(legacyHome), `store dataHome primary=${JSON.stringify(primary)}`);
        const previous = { ...process.env };
        for (const key of ['EGB_DATA_HOME', 'ECC_AGENT_DATA_HOME', 'CURSOR_VERSION', 'CURSOR_PROJECT_DIR']) delete process.env[key];
        process.env.HOME = legacyHome;
        process.env.USERPROFILE = legacyHome;
        process.env.ECC_AGENT_DATA_HOME = legacyHome;
        if (primary !== undefined) process.env.EGB_DATA_HOME = primary;
        try {
          assert.strictEqual(
            dataHomeMod.resolveAgentDataHome({ projectDir: legacyHome }),
            path.resolve(legacyHome),
            `agent-data-home primary=${JSON.stringify(primary)}`
          );
        } finally {
          for (const key of Object.keys(process.env)) {
            if (!(key in previous)) delete process.env[key];
          }
          Object.assign(process.env, previous);
        }
        assert.strictEqual(
          run.resolvePluginRoot(env, path.join(OUT_ROOT, 'hooks')),
          legacyRoot,
          `plugin root primary=${JSON.stringify(primary)}`
        );
      }
    } finally {
      fs.rmSync(legacyHome, { recursive: true, force: true });
      fs.rmSync(legacyRoot, { recursive: true, force: true });
    }
  });

  test('built README and plugin.json keep real legacy ECC fallback names', () => {
    const readme = fs.readFileSync(path.join(OUT_ROOT, 'README.md'), 'utf8');
    const manifest = fs.readFileSync(path.join(OUT_ROOT, '.cursor-plugin', 'plugin.json'), 'utf8');
    for (const name of [
      'ECC_HOOK_PROFILE',
      'ECC_DISABLED_HOOKS',
      'ECC_CLV2_MIN_TURNS',
      'ECC_CLV2_MIN_MINUTES',
      'ECC_AGENT_DATA_HOME',
      'ECC_PLUGIN_ROOT',
    ]) {
      assert.ok(readme.includes(name), `README missing legacy ${name}`);
    }
    for (const name of ['ECC_HOOK_PROFILE', 'ECC_DISABLED_HOOKS', 'ECC_CLV2_MIN_TURNS', 'ECC_CLV2_MIN_MINUTES']) {
      assert.ok(manifest.includes(`Legacy ${name}`), `plugin.json missing Legacy ${name}`);
    }
    assert.ok(!/Legacy EGB_/.test(readme), readme);
    assert.ok(!/Legacy EGB_/.test(manifest), manifest);
    assert.ok(!readme.includes('Legacy `EGB_DATA_HOME`'), readme);
    assert.ok(readme.includes('`ECC_PLUGIN_ROOT`'), readme);
  });

  test('built bundle keeps affaan-m/ECC attribution and has zero affaan-m/EGB', () => {
    const hits = [];
    const walk = dir => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) walk(full);
        else if (entry.isFile()) {
          const text = fs.readFileSync(full, 'utf8');
          if (text.includes('affaan-m/EGB')) hits.push(path.relative(OUT_ROOT, full));
        }
      }
    };
    walk(OUT_ROOT);
    assert.deepStrictEqual(hits, []);
    const taste = fs.readFileSync(path.join(OUT_ROOT, 'skills', 'tasteforge-video', 'SKILL.md'), 'utf8');
    const scout = fs.readFileSync(path.join(OUT_ROOT, 'skills', 'skill-scout', 'SKILL.md'), 'utf8');
    const ui = fs.readFileSync(path.join(OUT_ROOT, 'scripts', 'lib', 'plan-canvas', 'ui.js'), 'utf8');
    const changelog = fs.readFileSync(path.join(OUT_ROOT, 'CHANGELOG.md'), 'utf8');
    assert.ok(taste.includes('affaan-m/ECC'), taste);
    assert.ok(scout.includes('affaan-m/ECC'), scout);
    assert.ok(ui.includes('affaan-m/ECC#2702'), ui);
    assert.ok(changelog.includes('affaan-m/ECC@3f14a10'), changelog);
  });

  test('built bundle env fallbacks do not use ?? on EGB primaries', () => {
    const hits = [];
    const walk = dir => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) walk(full);
        else if (/\.(?:js|cjs|mjs)$/.test(entry.name)) {
          const text = fs.readFileSync(full, 'utf8');
          if (/EGB_[A-Z0-9_]+['"\]]?\s*\?\?/.test(text) || /\?\?\s*(?:env|process\.env)(?:\.|\[)ECC_/.test(text)) {
            hits.push(path.relative(OUT_ROOT, full));
          }
        }
      }
    };
    walk(OUT_ROOT);
    assert.deepStrictEqual(hits, []);
  });

  console.log(`\n=== ${passed} passed, ${failed} failed ===\n`);
  process.exit(failed ? 1 : 0);
}

runTests();
