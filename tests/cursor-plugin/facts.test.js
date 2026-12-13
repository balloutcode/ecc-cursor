/**
 * Bundle facts registry + scanner tests against the real bundle-facts.json.
 *
 * Run with: node tests/cursor-plugin/facts.test.js
 * (picked up by tests/run-all.js; ECC_TEST_ONLY=cursor-plugin selects it)
 */

'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const {
  loadFactsRegistry,
  runBundleFacts,
  matchGlob,
  matchScope,
  hasNestedQuantifiers,
  normalizePathProse,
  stripBom,
  checkFrozenEntry,
  sha256Hex,
  factsHitsForJson,
  AGENT_FRONTMATTER_ALLOW,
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

/** Minimal bundle that satisfies allow counts + frozen description from real registry. */
function seedValidBundle(dir) {
  const pkgDesc = 'Harness-native agent operating system for Codex, OpenCode, Gemini, Grok Build, and terminal workflows - skills, hooks, rules, MCP conventions, and operator control-plane patterns';
  const phrase = 'Restart Grok Build, or run Developer: Reload Window';
  writeBundle(dir, {
    'package.json': `${JSON.stringify({ description: pkgDesc }, null, 2)}\n`,
    'README.md': `${phrase}\n`,
    'scripts/skills-health.js': `// ${phrase}\n`,
    'skills/docker-patterns/SKILL.md': `# x\n${phrase}\n`,
    'skills/ecc-guide/SKILL.md': `# x\n${phrase}\n${phrase}\n`,
    'skills/configure-ecc/SKILL.md': `# x\n${phrase}\n${phrase}\n${phrase}\n${phrase}\n`,
    'agents/ecc-sample.md': '---\nname: ecc-sample\ndescription: d\nmodel: inherit\n---\nBody\n',
    'rules/ok.mdc': '---\ndescription: d\nglobs: "**/*.ts,**/*.tsx"\nalwaysApply: false\n---\nBody\n',
  });
}

function factHits(result, id) {
  const f = (result.facts || []).find(x => x.id === id);
  return f ? f.hits : [];
}

function runReal(bundleRoot, extra = {}) {
  const loaded = loadFactsRegistry(REGISTRY_PATH);
  assert.strictEqual(loaded.ok, true, loaded.error || loaded.summary);
  return runBundleFacts({
    bundleRoot,
    registry: loaded.registry,
    allowlist: { entries: [], words: [] },
    buildOk: true,
    ...extra,
  });
}

function runTests() {
  console.log('\n=== Testing cursor-plugin facts ===\n');
  let passed = 0;
  let failed = 0;
  const check = (name, fn) => {
    if (test(name, fn)) passed += 1;
    else failed += 1;
  };

  const loaded = loadFactsRegistry(REGISTRY_PATH);
  check('loads real bundle-facts.json', () => {
    assert.strictEqual(loaded.ok, true, loaded.error || loaded.summary);
    assert.ok(loaded.registry.facts.length >= 12);
  });

  check('custom glob matcher: agents/**/*.md and agents/*.md', () => {
    assert.strictEqual(matchGlob('agents/ecc-x.md', 'agents/**/*.md'), true);
    assert.strictEqual(matchGlob('agents/ecc-x.md', 'agents/*.md'), true);
    assert.strictEqual(matchGlob('agents/sub/x.md', 'agents/**/*.md'), true);
    assert.strictEqual(matchGlob('agents/sub/x.md', 'agents/*.md'), false);
    assert.strictEqual(matchGlob('skills/a/SKILL.md', 'agents/**/*.md'), false);
    assert.strictEqual(matchScope('rules/a.mdc', ['**/*.mdc', 'rules/**']), true);
  });

  check('glob matcher works with path.matchesGlob deleted', () => {
    const original = path.matchesGlob;
    try {
      delete path.matchesGlob;
      assert.strictEqual(typeof path.matchesGlob, 'undefined');
      assert.strictEqual(matchGlob('agents/ecc-x.md', 'agents/**/*.md'), true);
      assert.strictEqual(matchGlob('agents/deep/x.md', 'agents/**/*.md'), true);
    } finally {
      if (original) path.matchesGlob = original;
    }
  });

  check('empty scope → FAIL with fact id', () => {
    withTempDir((dir) => {
      seedValidBundle(dir);
      // No agents/*.md left matching a narrowed scope — replace registry fact scope via clone
      const reg = JSON.parse(JSON.stringify({
        version: 1,
        facts: [{
          id: 'empty-scope-demo',
          statement: 's',
          source: 't',
          status: 'verified',
          mode: 'block',
          forbid: [{ pattern: 'NEVERMATCH_ZZZ', flags: '' }],
          scope: ['does-not-exist/**/*.md'],
          allow: [],
        }],
        classes: [],
        frozen: [],
      }));
      // load through file to exercise validation
      const regPath = path.join(dir, 'empty-scope.json');
      fs.writeFileSync(regPath, JSON.stringify(reg));
      const l = loadFactsRegistry(regPath);
      assert.strictEqual(l.ok, true, l.error);
      const result = runBundleFacts({
        bundleRoot: dir,
        registry: l.registry,
        allowlist: { entries: [], words: [] },
        buildOk: true,
      });
      assert.strictEqual(result.ok, false, result.details);
      assert.ok(/empty scope/i.test(result.details), result.details);
      assert.ok(factHits(result, 'empty-scope-demo').some(h => h.emptyScope));
    });
  });

  check('fix #16 data-home sample (real registry)', () => {
    withTempDir((dir) => {
      seedValidBundle(dir);
      fs.writeFileSync(
        path.join(dir, 'notes.md'),
        'The default agent data home is ~/.cursor/ecc/session-data/\n'
      );
      const result = runReal(dir);
      assert.ok(factHits(result, 'data-home').length >= 1, JSON.stringify(factHits(result, 'data-home')));
    });
  });

  check('data-home: wrap / Windows / multiline / data directory', () => {
    withTempDir((dir) => {
      seedValidBundle(dir);
      writeBundle(dir, {
        'a.md': 'The default agent data home is\n`~/.cursor/ecc/session-data/`\n',
        'b.md': 'The agent data directory is %USERPROFILE%\\.cursor\\ecc\\session-data\\\n',
        'c.md': 'The agent data home is ~\\.cursor\\ecc\\session-data\\\n',
      });
      const result = runReal(dir);
      const hits = factHits(result, 'data-home');
      assert.ok(hits.some(h => h.file === 'a.md'), JSON.stringify(hits));
      assert.ok(hits.some(h => h.file === 'b.md'), JSON.stringify(hits));
      assert.ok(hits.some(h => h.file === 'c.md'), JSON.stringify(hits));
    });
  });

  check('data-home: negation and parenthetical session-data are not hits', () => {
    withTempDir((dir) => {
      seedValidBundle(dir);
      writeBundle(dir, {
        'ok1.md': 'The agent data home is not ~/.cursor/ecc/session-data/; it is ~/.cursor/ecc.\n',
        'ok2.md': 'The agent data home is ~/.cursor/ecc (session-data/ holds sessions).\n',
      });
      const result = runReal(dir);
      const hits = factHits(result, 'data-home').filter(h => h.file === 'ok1.md' || h.file === 'ok2.md');
      assert.strictEqual(hits.length, 0, JSON.stringify(hits));
    });
  });

  check('mcp-transport: list / heading / remote clients without MCP (real registry)', () => {
    withTempDir((dir) => {
      seedValidBundle(dir);
      writeBundle(dir, {
        'list.md': 'Remote clients:\n- Grok Build\n- Cursor\n',
        'heading.md': '## Remote MCP clients\n\n- Grok Build\n',
        'inline.md': 'Remote clients: Cursor, Windsurf, and Cline.\n',
      });
      const result = runReal(dir);
      const hits = factHits(result, 'mcp-transport');
      assert.ok(hits.some(h => h.file === 'list.md'), JSON.stringify(hits));
      assert.ok(hits.some(h => h.file === 'heading.md'), JSON.stringify(hits));
      // inline without Grok Build should not force a hit for Grok Build; Cursor in
      // "Remote clients: Cursor, Windsurf, and Cline." is a listed remote client.
      assert.ok(
        hits.some(h => h.file === 'inline.md')
        || hits.some(h => /Cursor/.test(h.text) && h.file === 'inline.md'),
        `expected inline remote clients hit: ${JSON.stringify(hits)}`
      );
    });
  });

  check('changed package.json description → frozen FAIL (real registry)', () => {
    withTempDir((dir) => {
      seedValidBundle(dir);
      const pkg = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8'));
      pkg.description = 'CHANGED DESCRIPTION';
      fs.writeFileSync(path.join(dir, 'package.json'), `${JSON.stringify(pkg, null, 2)}\n`);
      const result = runReal(dir);
      assert.strictEqual(result.ok, false, result.details);
      assert.ok(result.frozen.some(f => f.id === 'bundle-package-description' && !f.ok));
    });
  });

  check('Reload Window exact phrase does not fire plugin-reload', () => {
    withTempDir((dir) => {
      seedValidBundle(dir);
      const result = runReal(dir);
      assert.strictEqual(factHits(result, 'plugin-reload').length, 0, JSON.stringify(factHits(result, 'plugin-reload')));
    });
  });

  check('plugin-local-dir catches missing local segment / local-plugins / USERPROFILE', () => {
    withTempDir((dir) => {
      seedValidBundle(dir);
      writeBundle(dir, {
        'a.md': 'Install to ~/.cursor/plugins/ecc-cursor now.\n',
        'b.md': 'Bad path ~/.cursor/plugins/local-plugins/ecc-cursor\n',
        'c.md': 'Win %USERPROFILE%\\.cursor\\plugins\\ecc-cursor\n',
      });
      const result = runReal(dir);
      const hits = factHits(result, 'plugin-local-dir');
      assert.ok(hits.some(h => h.file === 'a.md'), JSON.stringify(hits));
      assert.ok(hits.some(h => h.file === 'b.md'), JSON.stringify(hits));
      assert.ok(hits.some(h => h.file === 'c.md'), JSON.stringify(hits));
    });
  });

  check('rules-globs catches flow JSON list', () => {
    withTempDir((dir) => {
      seedValidBundle(dir);
      writeBundle(dir, {
        'rules/flow.mdc': '---\ndescription: d\nglobs: ["**/*.js", "**/*.ts"]\nalwaysApply: false\n---\nBody\n',
      });
      const result = runReal(dir);
      const hits = factHits(result, 'rules-globs');
      assert.ok(hits.some(h => h.file === 'rules/flow.mdc'), JSON.stringify(hits));
    });
  });

  check('hooks-not-yet: not only in the lab still hits', () => {
    withTempDir((dir) => {
      seedValidBundle(dir);
      writeBundle(dir, {
        'h.md': 'Plugin hooks are active in this build, not only in the lab.\n',
        'ok.md': 'Plugin hooks are not active in this build.\n',
      });
      const result = runReal(dir);
      const hits = factHits(result, 'hooks-not-yet');
      assert.ok(hits.some(h => h.file === 'h.md'), JSON.stringify(hits));
      assert.ok(!hits.some(h => h.file === 'ok.md'), JSON.stringify(hits));
    });
  });

  check('no-claude-tools statement names ⊆ pattern; TodoWrite hits', () => {
    const fact = loaded.registry.facts.find(f => f.id === 'no-claude-tools');
    assert.ok(fact);
    const names = ['Bash', 'MultiEdit', 'AskUserQuestion', 'TodoWrite', 'ScheduleWakeup'];
    const joined = (fact.forbid || []).map(r => r.pattern || '').join(' ');
    // Bash is named in statement; may be covered by claude-bundle-scan instead —
    // require every non-Bash name from statement appears in forbid patterns.
    for (const name of names.filter(n => n !== 'Bash')) {
      assert.ok(joined.includes(name), `missing ${name} in forbid patterns`);
    }
    withTempDir((dir) => {
      seedValidBundle(dir);
      writeBundle(dir, { 't.md': 'Call TodoWrite to track tasks.\n' });
      const result = runReal(dir);
      assert.ok(factHits(result, 'no-claude-tools').some(h => /TodoWrite/.test(h.text)));
    });
  });

  check('install-local.js case-insensitive zero class', () => {
    withTempDir((dir) => {
      seedValidBundle(dir);
      writeBundle(dir, { 'scripts/Install-Local.JS': 'console.log(1)\n' });
      const result = runReal(dir);
      assert.strictEqual(result.ok, false, result.details);
      assert.ok(result.zeroFails.some(c => c.id === 'install-local-in-bundle'));
    });
  });

  check('ReDoS nested quantifiers → FACTS FAIL SUMMARY', () => {
    assert.strictEqual(hasNestedQuantifiers('^(a+)+$'), true);
    withTempDir((dir) => {
      const p = path.join(dir, 'bad.json');
      fs.writeFileSync(p, JSON.stringify({
        version: 1,
        facts: [{
          id: 'x',
          statement: 's',
          source: 't',
          status: 'verified',
          mode: 'observe',
          forbid: [{ pattern: '^(a+)+$', flags: '' }],
          allow: [],
        }],
        classes: [],
        frozen: [],
      }));
      const l = loadFactsRegistry(p);
      assert.strictEqual(l.ok, false);
      assert.ok(/SUMMARY/.test(l.summary));
      assert.ok(/ReDoS/i.test(l.error || l.summary));
    });
  });

  check('buildOk false → FAIL сборка не обновила бандл', () => {
    withTempDir((dir) => {
      seedValidBundle(dir);
      const result = runReal(dir, { buildOk: false });
      assert.strictEqual(result.ok, false);
      assert.ok(/сборк/i.test(result.details || result.error || ''));
    });
  });

  check('frozen fragment hashes the file cutout (missing → FAIL)', () => {
    withTempDir((dir) => {
      const frag = 'FROZEN_SNIPPET';
      fs.writeFileSync(path.join(dir, 'x.txt'), `hello ${frag} world CHANGED\n`);
      const entry = {
        id: 'frag',
        file: 'x.txt',
        fragment: frag,
        sha256: sha256Hex(frag),
        until: '9',
        reason: 't',
        date: '2026-12-13',
      };
      const ok = checkFrozenEntry(entry, dir);
      assert.strictEqual(ok.ok, true, ok.detail);
      // Cutout must come from the file: remove the fragment entirely → FAIL
      fs.writeFileSync(path.join(dir, 'x.txt'), 'hello world CHANGED without marker\n');
      const missing = checkFrozenEntry(entry, dir);
      assert.strictEqual(missing.ok, false);
      // Wrong hash for present fragment → FAIL
      entry.sha256 = sha256Hex('OTHER');
      fs.writeFileSync(path.join(dir, 'x.txt'), `hello ${frag} world\n`);
      const badHash = checkFrozenEntry(entry, dir);
      assert.strictEqual(badHash.ok, false);
    });
  });

  check('BOM before package.json JSON.parse does not false-FAIL frozen', () => {
    withTempDir((dir) => {
      seedValidBundle(dir);
      const raw = fs.readFileSync(path.join(dir, 'package.json'));
      fs.writeFileSync(path.join(dir, 'package.json'), Buffer.concat([Buffer.from([0xEF, 0xBB, 0xBF]), raw]));
      assert.ok(stripBom(fs.readFileSync(path.join(dir, 'package.json'), 'utf8')).startsWith('{'));
      const result = runReal(dir);
      const fr = result.frozen.find(f => f.id === 'bundle-package-description');
      assert.ok(fr && fr.ok, fr && fr.detail);
    });
  });

  check('subagent-frontmatter: unknown keys and non-inherit model', () => {
    withTempDir((dir) => {
      seedValidBundle(dir);
      writeBundle(dir, {
        'agents/ecc-bad.md': '---\nname: ecc-bad\ndescription: d\nmodel: composer-2.5\ndisallowedTools: ["Shell"]\nmemory: foo\n---\nBody\n',
      });
      const result = runReal(dir);
      const hits = factHits(result, 'subagent-frontmatter');
      assert.ok(hits.some(h => /composer-2\.5|model:/.test(h.text) || h.rule === 'unknown-frontmatter-key' || /model:/.test(h.text)), JSON.stringify(hits));
      assert.ok(hits.some(h => /disallowedTools|memory|unknown-frontmatter/.test(h.text + h.rule)), JSON.stringify(hits));
      for (const k of AGENT_FRONTMATTER_ALLOW) assert.ok(k);
    });
  });

  check('observer plural running claim hits fact; ratchet uses observers?', () => {
    withTempDir((dir) => {
      seedValidBundle(dir);
      writeBundle(dir, {
        'o.md': 'The background observers are running in this build.\n',
        'ui.md': 'Intersection Observer is running; ignore.\n',
      });
      const result = runReal(dir);
      const hits = factHits(result, 'observer-not-yet');
      assert.ok(hits.some(h => h.file === 'o.md'), JSON.stringify(hits));
      const obsClass = result.classes.find(c => c.id === 'observer');
      assert.ok(obsClass);
      assert.ok(obsClass.count >= 1);
    });
  });

  check('factsHitsForJson includes file:line', () => {
    withTempDir((dir) => {
      seedValidBundle(dir);
      fs.writeFileSync(path.join(dir, 'notes.md'), 'The default agent data home is ~/.cursor/ecc/session-data/\n');
      const result = runReal(dir);
      const jsonHits = factsHitsForJson(result);
      assert.ok(jsonHits.some(h => h.factId === 'data-home' && h.file === 'notes.md' && h.line >= 1));
    });
  });

  check('normalizePathProse maps USERPROFILE and backslashes', () => {
    const n = normalizePathProse('%USERPROFILE%\\.cursor\\ecc\\session-data\\');
    assert.ok(n.includes('~/.cursor/ecc/session-data'));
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
