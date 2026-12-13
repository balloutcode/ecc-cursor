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
  hasReDoSRisk,
  normalizePathProse,
  normalizePathProseFold,
  stripBom,
  checkFrozenEntry,
  sha256Hex,
  factsHitsForJson,
  stripUiObserverPhrases,
  lineMatchesObserverRatchet,
  isMatchNegated,
  isSentenceBoundaryAt,
  segmentMarkdown,
  splitSentences,
  isHooksEnabledConditional,
  KNOWN_MCP_CLIENT_NAMES,
  ALLOW_EXTRA_CONTEXT_MIN,
  AGENT_FRONTMATTER_ALLOW,
} = require('../../scripts/lib/cursor-plugin/facts');
const { normalizeBundleText } = require('../../scripts/lib/cursor-plugin/bundle-text');
const { scanUnbalancedMarkdownFences } = require('../../scripts/lib/cursor-plugin/claude-bundle-scan');
const {
  stripHtmlCommentsPreserveLines,
  stripBlockquotePrefixes,
} = require('../../scripts/lib/cursor-plugin/markdown-blocks');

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

  check('glob matcher: dotfiles need an explicit dot (path.matchesGlob parity)', () => {
    assert.strictEqual(matchGlob('skills/taste-application/scripts/.gitignore', '**/*'), false);
    assert.strictEqual(matchGlob('skills/taste-application/scripts/.gitignore', '**/**'), false);
    assert.strictEqual(matchGlob('skills/a/b.md', '**/*'), true);
    assert.strictEqual(matchGlob('skills/a/.gitignore', '**/.*'), true);
    assert.strictEqual(matchGlob('.gitignore', '*'), false);
    // Significant plugin dir is visible to whole-tree facts; service .gitignore is not.
    assert.strictEqual(matchGlob('.cursor-plugin/plugin.json', '**/*'), true);
    assert.strictEqual(matchGlob('.cursor-plugin/plugin.json', '**'), true);
    if (typeof path.matchesGlob === 'function') {
      assert.strictEqual(
        matchGlob('skills/taste-application/scripts/.gitignore', '**/*'),
        path.matchesGlob('skills/taste-application/scripts/.gitignore', '**/*')
      );
    }
  });

  check('whole-bundle facts scan .cursor-plugin/plugin.json (real registry)', () => {
    withTempDir((dir) => {
      seedValidBundle(dir);
      writeBundle(dir, {
        '.cursor-plugin/plugin.json': JSON.stringify({
          name: 'ecc-cursor',
          description:
            'The default agent data home is ~/.cursor/ecc/session-data/. Hooks arrive in phase 5.',
        }, null, 2) + '\n',
        'skills/taste-application/scripts/.gitignore': 'node_modules/\n',
      });
      const result = runReal(dir);
      const dh = factHits(result, 'data-home');
      assert.ok(
        dh.some(h => h.file === '.cursor-plugin/plugin.json'),
        JSON.stringify(dh)
      );
      const hooks = factHits(result, 'hooks-not-yet');
      assert.ok(
        hooks.some(h => h.file === '.cursor-plugin/plugin.json' && /phase 5/i.test(h.text)),
        JSON.stringify(hooks)
      );
      // Service .gitignore stays outside **/* — no hits keyed to that path.
      assert.strictEqual(
        [...(result.facts || [])].flatMap(f => f.hits || [])
          .filter(h => h.file === 'skills/taste-application/scripts/.gitignore').length,
        0
      );
    });
  });

  check('current-manifest phase-6 hooks prose is legal (0 hooks-not-yet)', () => {
    withTempDir((dir) => {
      seedValidBundle(dir);
      writeBundle(dir, {
        '.cursor-plugin/plugin.json': JSON.stringify({
          name: 'ecc-cursor',
          description:
            'Production-ready agents packaged as a native Grok Build plugin. Hooks arrive in phase 6.',
        }, null, 2) + '\n',
      });
      const result = runReal(dir);
      const hooks = factHits(result, 'hooks-not-yet')
        .filter(h => h.file === '.cursor-plugin/plugin.json');
      assert.strictEqual(hooks.length, 0, JSON.stringify(hooks));
    });
  });

  check('glob matcher works with path.matchesGlob deleted', () => {
    const original = path.matchesGlob;
    try {
      delete path.matchesGlob;
      assert.strictEqual(typeof path.matchesGlob, 'undefined');
      assert.strictEqual(matchGlob('agents/ecc-x.md', 'agents/**/*.md'), true);
      assert.strictEqual(matchGlob('agents/deep/x.md', 'agents/**/*.md'), true);
      assert.strictEqual(matchGlob('x/.gitignore', '**/*'), false);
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

  check('data-home: table / heading / label forms (real registry)', () => {
    withTempDir((dir) => {
      seedValidBundle(dir);
      writeBundle(dir, {
        't.md': '| Default agent data home | `~/.cursor/ecc/session-data/` |\n',
        'h.md': '## Default agent data home\n\n`~/.cursor/ecc/session-data/`\n',
        'l.md': '**Agent data home:** `~/.cursor/ecc/session-data/`\n',
        'the.md': 'The default agent data home: `~/.cursor/ecc/session-data/`\n',
        'next.md': 'Agent data home:\n`~/.cursor/ecc/session-data/`\n',
        'hcolon.md': '## Agent data home: ~/.cursor/ecc/session-data/\n',
      });
      const result = runReal(dir);
      const hits = factHits(result, 'data-home');
      assert.ok(hits.some(h => h.file === 't.md'), JSON.stringify(hits));
      assert.ok(hits.some(h => h.file === 'h.md'), JSON.stringify(hits));
      assert.ok(hits.some(h => h.file === 'l.md'), JSON.stringify(hits));
      assert.ok(hits.some(h => h.file === 'the.md'), JSON.stringify(hits));
      assert.ok(hits.some(h => h.file === 'next.md'), JSON.stringify(hits));
      assert.ok(hits.some(h => h.file === 'hcolon.md'), JSON.stringify(hits));
    });
  });

  check('data-home: negation / parenthetical / correct home are not hits', () => {
    withTempDir((dir) => {
      seedValidBundle(dir);
      writeBundle(dir, {
        'ok1.md': 'The agent data home is not ~/.cursor/ecc/session-data/; it is ~/.cursor/ecc.\n',
        'ok2.md': 'The agent data home is ~/.cursor/ecc (session-data/ holds sessions).\n',
        'ok3.md': 'The default agent data home is ~/.cursor/ecc. Sessions are stored in ~/.cursor/ecc/session-data/.\n',
        'ok4.md': 'The default agent data home is ~/.cursor/ecc.\nSessions are stored in ~/.cursor/ecc/session-data/.\n',
        'ok5.md': 'The session data directory is ~/.cursor/ecc/session-data/.\n',
        'ok6.md':
          'Agent data home:\n~/.cursor/ecc/session-data/ is not the home; the home is ~/.cursor/ecc.\n',
      });
      const result = runReal(dir);
      const hits = factHits(result, 'data-home').filter(h => /^ok\d\.md$/.test(h.file));
      assert.strictEqual(hits.length, 0, JSON.stringify(hits));
    });
  });

  check('data-home: markdown wraps and case-folded paths hit (real registry)', () => {
    withTempDir((dir) => {
      seedValidBundle(dir);
      writeBundle(dir, {
        'star.md': 'The default agent data home is *~/.cursor/ecc/session-data/*\n',
        'under.md': 'The default agent data home is _~/.cursor/ecc/session-data/_\n',
        'case.md': 'The default agent data home is ~/.Cursor/ecc/session-data/\n',
      });
      const result = runReal(dir);
      const hits = factHits(result, 'data-home');
      assert.ok(hits.some(h => h.file === 'star.md'), JSON.stringify(hits));
      assert.ok(hits.some(h => h.file === 'under.md'), JSON.stringify(hits));
      assert.ok(hits.some(h => h.file === 'case.md'), JSON.stringify(hits));
      assert.ok(normalizePathProseFold('*~/.Cursor/ecc/session-data/*').includes('~/.cursor/ecc/session-data'));
    });
  });

  check('mcp-transport: list / heading / remote clients without MCP (real registry)', () => {
    withTempDir((dir) => {
      seedValidBundle(dir);
      writeBundle(dir, {
        'list.md': 'Remote clients:\n- Grok Build\n- Cursor\n',
        'heading.md': '## Remote MCP clients\n\n- Grok Build\n',
        'inline.md': 'Remote clients: Grok Build, Windsurf, and Cline.\n',
        'ok-inline.md': 'Remote clients: Cursor, Windsurf, and Cline.\n',
      });
      const result = runReal(dir);
      const hits = factHits(result, 'mcp-transport');
      assert.ok(hits.some(h => h.file === 'list.md'), JSON.stringify(hits));
      assert.ok(hits.some(h => h.file === 'heading.md'), JSON.stringify(hits));
      assert.ok(hits.some(h => h.file === 'inline.md'), JSON.stringify(hits));
      assert.strictEqual(
        hits.filter(h => h.file === 'ok-inline.md').length,
        0,
        JSON.stringify(hits)
      );
    });
  });

  check('mcp-transport: long paragraph then list still hits (real registry)', () => {
    withTempDir((dir) => {
      seedValidBundle(dir);
      const para = `${'Word '.repeat(40)}End. Second sentence here.`;
      writeBundle(dir, {
        'long.md': `## Remote MCP clients\n\n${para}\n\n- Windsurf\n- Grok Build\n`,
      });
      const result = runReal(dir);
      const hits = factHits(result, 'mcp-transport').filter(h => h.file === 'long.md');
      assert.ok(hits.some(h => /Grok Build/.test(h.text)), JSON.stringify(hits));
    });
  });

  check('mcp-transport: correct host prose is not a hit (real registry)', () => {
    withTempDir((dir) => {
      seedValidBundle(dir);
      writeBundle(dir, {
        'n1.md': 'Grok Build is not a remote MCP client. It launches the stdio process locally.\n',
        'n2.md': 'Unlike remote MCP clients, Grok Build launches stdio locally.\n',
        'n3.md': 'Remote MCP clients for Grok Build:\n\n- Windsurf\n- Cursor\n',
      });
      const result = runReal(dir);
      const hits = factHits(result, 'mcp-transport').filter(h => /^n\d\.md$/.test(h.file));
      assert.strictEqual(hits.length, 0, JSON.stringify(hits));
    });
  });

  check('mcp-transport: include without colon hits (real registry)', () => {
    withTempDir((dir) => {
      seedValidBundle(dir);
      writeBundle(dir, {
        'inc.md': 'Remote MCP clients include Grok Build, Cursor, and Windsurf.\n',
      });
      const result = runReal(dir);
      const hits = factHits(result, 'mcp-transport').filter(h => h.file === 'inc.md');
      assert.ok(hits.some(h => /Grok Build/.test(h.text)), JSON.stringify(hits));
    });
  });

  check('mcp-transport: host column / local stdio / not-remote marks are 0 hits', () => {
    withTempDir((dir) => {
      seedValidBundle(dir);
      writeBundle(dir, {
        'host.md':
          '## Remote MCP clients\n\n| Host |\n| --- |\n| Cursor |\n| Grok Build |\n',
        'host2.md':
          '## Remote MCP clients\n\n| Client | Host |\n| --- | --- |\n| Cursor | Grok Build |\n',
        'local.md':
          '## Local stdio clients\n\n- Grok Build starts the process\n',
        'unlike.md':
          'Unlike remote MCP clients, these are local.\n\n- Grok Build starts the process\n',
        'mark.md':
          '## Remote MCP clients\n\n- Grok Build (not remote)\n- Cursor\n',
        'n4.md': 'Grok Build is not a remote MCP client.\n',
        'n5.md': 'Unlike remote MCP clients, Grok Build launches stdio locally.\n',
      });
      const result = runReal(dir);
      const hits = factHits(result, 'mcp-transport').filter(h =>
        /^(host|host2|local|unlike|mark|n4|n5)\.md$/.test(h.file)
      );
      assert.strictEqual(hits.length, 0, JSON.stringify(hits));
    });
  });

  check('mcp-transport: trailing which/paren and URL-transport bullets still hit', () => {
    withTempDir((dir) => {
      seedValidBundle(dir);
      writeBundle(dir, {
        'tail.md':
          'Remote MCP clients include Grok Build, Cursor, and Windsurf, which are not local processes.\n',
        'sse.md':
          '## Remote MCP clients\n\n- Grok Build (via SSE, not a stdio server)\n',
        'launch.md':
          '## Remote MCP clients\n\n- Grok Build launches the process via SSE\n',
        'http.md':
          '## Remote MCP clients\n\n- Grok Build via Streamable HTTP\n',
      });
      const result = runReal(dir);
      const hits = factHits(result, 'mcp-transport');
      assert.ok(hits.some(h => h.file === 'tail.md'), JSON.stringify(hits));
      assert.ok(hits.some(h => h.file === 'sse.md'), JSON.stringify(hits));
      assert.ok(hits.some(h => h.file === 'launch.md'), JSON.stringify(hits));
      assert.ok(hits.some(h => h.file === 'http.md'), JSON.stringify(hits));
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

  check('plugin-local-dir catches missing local segment / local-plugins / USERPROFILE / drive', () => {
    withTempDir((dir) => {
      seedValidBundle(dir);
      writeBundle(dir, {
        'a.md': 'Install to ~/.cursor/plugins/ecc-cursor now.\n',
        'b.md': 'Bad path ~/.cursor/plugins/local-plugins/ecc-cursor\n',
        'c.md': 'Win %USERPROFILE%\\.cursor\\plugins\\ecc-cursor\n',
        'd.md': 'Win C:\\Users\\me\\.cursor\\plugins\\ecc-cursor\n',
      });
      const result = runReal(dir);
      const hits = factHits(result, 'plugin-local-dir');
      assert.ok(hits.some(h => h.file === 'a.md'), JSON.stringify(hits));
      assert.ok(hits.some(h => h.file === 'b.md'), JSON.stringify(hits));
      assert.ok(hits.some(h => h.file === 'c.md'), JSON.stringify(hits));
      assert.ok(hits.some(h => h.file === 'd.md'), JSON.stringify(hits));
    });
  });

  check('plugin-local-dir: do-not / instead-of correct guidance is not a hit', () => {
    withTempDir((dir) => {
      seedValidBundle(dir);
      writeBundle(dir, {
        'ok.md': 'Do not install to ~/.cursor/plugins/ecc-cursor; use ~/.cursor/plugins/local/ecc-cursor.\n',
        'ok2.md':
          'Do not replace ~/.cursor/plugins/local/ecc-cursor with ~/.cursor/plugins/ecc-cursor.\n',
        'ok3.md': 'Do not install, e.g. ~/.cursor/plugins/ecc-cursor.\n',
        'ok4.md':
          'Do not install to e.g. ~/.cursor/plugins/ecc-cursor, use the local folder.\n',
        'ok5.md':
          '~/.cursor/plugins/ecc-cursor is not the install location; use ~/.cursor/plugins/local/ecc-cursor.\n',
        'bad.md': 'Install under ~/.cursor/plugins/ecc-cursor for production.\n',
        'localdev.md': 'Bad path: ~/.cursor/plugins/local-dev/ecc-cursor\n',
      });
      const result = runReal(dir);
      const hits = factHits(result, 'plugin-local-dir');
      for (const f of ['ok.md', 'ok2.md', 'ok3.md', 'ok4.md', 'ok5.md']) {
        assert.strictEqual(hits.filter(h => h.file === f).length, 0, f + ' ' + JSON.stringify(hits));
      }
      assert.ok(hits.some(h => h.file === 'bad.md'), JSON.stringify(hits));
      assert.ok(hits.some(h => h.file === 'localdev.md'), JSON.stringify(hits));
    });
  });

  check('allow-substring must cover a forbid match (real registry stays valid)', () => {
    assert.strictEqual(loadFactsRegistry(REGISTRY_PATH).ok, true);
    assert.ok(ALLOW_EXTRA_CONTEXT_MIN >= 10);
    withTempDir((dir) => {
      for (const substring of ['e', 'Reload Window']) {
        const bad = {
          version: 1,
          facts: [{
            id: 'plugin-reload-decoy',
            statement: 's',
            source: 't',
            status: 'verified',
            mode: 'observe',
            forbid: [{ pattern: 'Reload Window', flags: '' }],
            scope: ['**/*'],
            allow: [{ file: 'README.md', substring, count: 1 }],
          }],
          classes: [],
          frozen: [],
        };
        const p = path.join(dir, `bad-allow-${Buffer.from(substring).toString('hex')}.json`);
        fs.writeFileSync(p, JSON.stringify(bad));
        const l = loadFactsRegistry(p);
        assert.strictEqual(l.ok, false, substring + ' ' + l.summary);
        assert.ok(/allow не покрывает нарушение/i.test(l.error || l.summary), l.summary);
      }
    });
  });

  check('allow covers only matches inside the phrase (no strip-before eraser)', () => {
    withTempDir((dir) => {
      seedValidBundle(dir);
      // Legal phrase already in seed README; add a bare violation on another line.
      const readme = fs.readFileSync(path.join(dir, 'README.md'), 'utf8');
      fs.writeFileSync(
        path.join(dir, 'README.md'),
        `${readme}then Developer: Reload Window\n`
      );
      const result = runReal(dir);
      const hits = factHits(result, 'plugin-reload').filter(h => h.file === 'README.md');
      assert.ok(hits.length >= 1, JSON.stringify(hits));
      assert.ok(hits.some(h => /then Developer/i.test(h.text)), JSON.stringify(hits));
    });
  });

  check('rules-globs: legal string/array/block are 0 hits; broken shapes hit', () => {
    withTempDir((dir) => {
      seedValidBundle(dir);
      writeBundle(dir, {
        'rules/flow.mdc': '---\ndescription: d\nglobs: ["**/*.js", "**/*.ts"]\nalwaysApply: false\n---\nBody\n',
        'rules/block.mdc': '---\ndescription: d\nglobs:\n  - "**/*.js"\n  - "**/*.ts"\nalwaysApply: false\n---\nBody\n',
        'rules/str.mdc': '---\ndescription: d\nglobs: "**/*.ts,**/*.tsx"\nalwaysApply: false\n---\nBody\n',
        'rules/noglob.mdc': '---\ndescription: d\nalwaysApply: true\n---\nBody\n',
        'rules/empty.mdc': '---\ndescription: d\nglobs:\nalwaysApply: false\n---\nBody\n',
        'rules/emptyarr.mdc': '---\ndescription: d\nglobs: []\nalwaysApply: false\n---\nBody\n',
        'rules/baditem.mdc': '---\ndescription: d\nglobs:\n  - 123\nalwaysApply: false\n---\nBody\n',
        'rules/outside.mdc': '---\ndescription: d\nalwaysApply: false\n---\n\nglobs: "**/*.ts"\n',
      });
      const result = runReal(dir);
      const hits = factHits(result, 'rules-globs');
      assert.strictEqual(hits.filter(h => h.file === 'rules/flow.mdc').length, 0, JSON.stringify(hits));
      assert.strictEqual(hits.filter(h => h.file === 'rules/block.mdc').length, 0, JSON.stringify(hits));
      assert.strictEqual(hits.filter(h => h.file === 'rules/str.mdc').length, 0, JSON.stringify(hits));
      assert.strictEqual(hits.filter(h => h.file === 'rules/noglob.mdc').length, 0, JSON.stringify(hits));
      assert.ok(hits.some(h => h.file === 'rules/empty.mdc'), JSON.stringify(hits));
      assert.ok(hits.some(h => h.file === 'rules/emptyarr.mdc'), JSON.stringify(hits));
      assert.ok(hits.some(h => h.file === 'rules/baditem.mdc'), JSON.stringify(hits));
      assert.ok(hits.some(h => h.file === 'rules/outside.mdc'), JSON.stringify(hits));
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
    assert.strictEqual(hasReDoSRisk('^(a+)+$'), true);
    assert.strictEqual(hasReDoSRisk('^(a|a)+$'), true);
    assert.strictEqual(hasReDoSRisk('(?:home|directory)'), false);
    withTempDir((dir) => {
      for (const pattern of ['^(a+)+$', '^(a|a)+$']) {
        const p = path.join(dir, `bad-${Buffer.from(pattern).toString('hex')}.json`);
        fs.writeFileSync(p, JSON.stringify({
          version: 1,
          facts: [{
            id: 'x',
            statement: 's',
            source: 't',
            status: 'verified',
            mode: 'observe',
            forbid: [{ pattern, flags: '' }],
            allow: [],
          }],
          classes: [],
          frozen: [],
        }));
        const l = loadFactsRegistry(p);
        assert.strictEqual(l.ok, false, pattern);
        assert.ok(/SUMMARY/.test(l.summary), pattern);
        assert.ok(/ReDoS/i.test(l.error || l.summary), pattern);
      }
    });
    // Legal registry patterns must load
    assert.strictEqual(loadFactsRegistry(REGISTRY_PATH).ok, true);
  });

  check('no-invented-capabilities statement has no invented 1.5s limit', () => {
    const fact = loaded.registry.facts.find(f => f.id === 'no-invented-capabilities');
    assert.ok(fact);
    assert.ok(!/1\.5\s*s/i.test(fact.statement), fact.statement);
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
        'agents/ecc-qinherit.md': '---\nname: ecc-q\ndescription: d\nmodel: "inherit"\n---\nBody\n',
        'agents/ecc-sinherit.md': '---\nname: ecc-s\ndescription: d\nmodel: \'inherit\'\n---\nBody\n',
        'agents/ecc-cinherit.md': '---\nname: ecc-c\ndescription: d\nmodel: "inherit" # default\n---\nBody\n',
      });
      const result = runReal(dir);
      const hits = factHits(result, 'subagent-frontmatter');
      assert.ok(hits.some(h => /composer-2\.5|model:/.test(h.text) || h.rule === 'unknown-frontmatter-key' || /model:/.test(h.text)), JSON.stringify(hits));
      assert.ok(hits.some(h => /disallowedTools|memory|unknown-frontmatter/.test(h.text + h.rule)), JSON.stringify(hits));
      assert.strictEqual(
        hits.filter(h => h.file === 'agents/ecc-qinherit.md').length,
        0,
        JSON.stringify(hits)
      );
      assert.strictEqual(
        hits.filter(h => h.file === 'agents/ecc-sinherit.md').length,
        0,
        JSON.stringify(hits)
      );
      assert.strictEqual(
        hits.filter(h => h.file === 'agents/ecc-cinherit.md').length,
        0,
        JSON.stringify(hits)
      );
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

  check('observer: Flutter widget list Observer is stripped; baseline 23', () => {
    const flutter = 'State consumer widgets (Builder, Consumer, Observer, Obx, Watch, etc.)';
    assert.ok(!lineMatchesObserverRatchet(flutter), stripUiObserverPhrases(flutter));
    const claim = 'Use Consumer rather than a background Observer that is running.';
    assert.ok(lineMatchesObserverRatchet(claim), stripUiObserverPhrases(claim));
    const mixed = 'Widgets: Builder, Consumer, Observer is running in production.';
    assert.ok(lineMatchesObserverRatchet(mixed), stripUiObserverPhrases(mixed));
    const obs = loaded.registry.classes.find(c => c.id === 'observer');
    assert.strictEqual(obs.baseline, 23);
  });

  check('clause negation: trailing which/that does not extinguish; e.g. keeps do-not', () => {
    const remote =
      'Remote MCP clients include Grok Build, Cursor, and Windsurf, which are not local processes.';
    const gb = remote.indexOf('Grok Build');
    assert.strictEqual(isMatchNegated(remote, gb, 'Grok Build'.length), false);
    const eg = 'Do not install, e.g. ~/.cursor/plugins/ecc-cursor.';
    const pathIdx = eg.indexOf('~/.cursor/plugins/ecc-cursor');
    assert.strictEqual(isMatchNegated(eg, pathIdx, '~/.cursor/plugins/ecc-cursor'.length), true);
    const after =
      '~/.cursor/plugins/ecc-cursor is not the install location; use ~/.cursor/plugins/local/ecc-cursor.';
    const p0 = after.indexOf('~/.cursor/plugins/ecc-cursor');
    assert.strictEqual(isMatchNegated(after, p0, '~/.cursor/plugins/ecc-cursor'.length), true);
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

  check('normalizePathProse maps USERPROFILE, drive letter, and backslashes', () => {
    const n = normalizePathProse('%USERPROFILE%\\.cursor\\ecc\\session-data\\');
    assert.ok(n.includes('~/.cursor/ecc/session-data'));
    const d = normalizePathProse('C:\\Users\\me\\.cursor\\plugins\\ecc-cursor');
    assert.ok(d.includes('~/.cursor/plugins/ecc-cursor'), d);
  });

  check('review#5 MEDIUM1: vacuous negation still hits; legal negation stays 0', () => {
    withTempDir((dir) => {
      seedValidBundle(dir);
      writeBundle(dir, {
        'dh-but.md':
          'The default agent data home is not ~/.cursor/ecc but ~/.cursor/ecc/session-data/.\n',
        'dh-only.md':
          'The default agent data home is not only ~/.cursor/ecc/session-data/.\n',
        'mcp-only.md':
          'Remote MCP clients include not only Grok Build, but also Cursor.\n',
        'path-change.md':
          'This does not change the directory: install under ~/.cursor/plugins/ecc-cursor.\n',
        'reload-forget.md':
          'Do not forget to run Developer: Reload Window after copying the plugin.\n',
        'hooks-wait.md':
          'Do not wait for phase 6: hooks are already active.\n',
        'hooks-only.md':
          'Plugin hooks are not only active in this build but required.\n',
        'ok-install.md':
          'Do not install to ~/.cursor/plugins/ecc-cursor; use ~/.cursor/plugins/local/ecc-cursor.\n',
        'ok-eg.md': 'Do not install, e.g. ~/.cursor/plugins/ecc-cursor.\n',
        'ok-loc.md':
          '~/.cursor/plugins/ecc-cursor is not the install location; use ~/.cursor/plugins/local/ecc-cursor.\n',
        'ok-mcp.md': 'Grok Build is not a remote MCP client.\n',
        'ok-hooks.md': 'Hooks are not active yet.\n',
        'ok-dh.md':
          'The default agent data home is ~/.cursor/ecc, not ~/.cursor/ecc/session-data/.\n',
      });
      const result = runReal(dir);
      const dh = factHits(result, 'data-home');
      assert.ok(dh.some(h => h.file === 'dh-but.md'), JSON.stringify(dh));
      assert.ok(dh.some(h => h.file === 'dh-only.md'), JSON.stringify(dh));
      assert.strictEqual(dh.filter(h => h.file === 'ok-dh.md').length, 0, JSON.stringify(dh));
      const mcp = factHits(result, 'mcp-transport');
      assert.ok(mcp.some(h => h.file === 'mcp-only.md'), JSON.stringify(mcp));
      assert.strictEqual(mcp.filter(h => h.file === 'ok-mcp.md').length, 0, JSON.stringify(mcp));
      const local = factHits(result, 'plugin-local-dir');
      assert.ok(local.some(h => h.file === 'path-change.md'), JSON.stringify(local));
      for (const f of ['ok-install.md', 'ok-eg.md', 'ok-loc.md']) {
        assert.strictEqual(local.filter(h => h.file === f).length, 0, f + JSON.stringify(local));
      }
      const reload = factHits(result, 'plugin-reload');
      assert.ok(reload.some(h => h.file === 'reload-forget.md'), JSON.stringify(reload));
      const hooks = factHits(result, 'hooks-not-yet');
      assert.ok(hooks.some(h => h.file === 'hooks-wait.md'), JSON.stringify(hooks));
      assert.ok(hooks.some(h => h.file === 'hooks-only.md'), JSON.stringify(hooks));
      assert.strictEqual(hooks.filter(h => h.file === 'ok-hooks.md').length, 0, JSON.stringify(hooks));
    });
  });

  check('review#5 MEDIUM2: GFM table separators + Client column hit', () => {
    withTempDir((dir) => {
      seedValidBundle(dir);
      writeBundle(dir, {
        'align.md':
          '## Remote MCP clients\n\n| Client | Host |\n| :--- | ---: |\n| Cursor | Grok Build |\n',
        'colon.md':
          '## Remote MCP clients\n\n| Client | Host |\n|:---|:---:|\n| Windsurf | Grok Build |\n',
        'client.md':
          '## Remote MCP clients\n\n| Client | Notes |\n| --- | --- |\n| Grok Build | SSE |\n',
      });
      const result = runReal(dir);
      const hits = factHits(result, 'mcp-transport');
      assert.strictEqual(hits.filter(h => h.file === 'align.md').length, 0, JSON.stringify(hits));
      assert.strictEqual(hits.filter(h => h.file === 'colon.md').length, 0, JSON.stringify(hits));
      assert.ok(hits.some(h => h.file === 'client.md'), JSON.stringify(hits));
    });
  });

  check('review#5 MEDIUM3: soft-wrap include and indented list continuation hit', () => {
    withTempDir((dir) => {
      seedValidBundle(dir);
      writeBundle(dir, {
        'wrap.md': 'Remote MCP clients include\nGrok Build, Cursor, and Windsurf.\n',
        'cont.md':
          '## Remote MCP clients\n\n- Cursor, Windsurf, and\n  Grok Build\n',
      });
      const result = runReal(dir);
      const hits = factHits(result, 'mcp-transport');
      assert.ok(hits.some(h => h.file === 'wrap.md'), JSON.stringify(hits));
      assert.ok(hits.some(h => h.file === 'cont.md'), JSON.stringify(hits));
    });
  });

  check('review#5 MEDIUM4: allow with 2 non-overlapping forbid matches rejected', () => {
    withTempDir((dir) => {
      const phrase =
        'Reload Window now, then again Reload Window later with padding!!';
      const bad = {
        version: 1,
        facts: [{
          id: 'plugin-reload-dup',
          statement: 's',
          source: 't',
          status: 'verified',
          mode: 'observe',
          forbid: [{ pattern: 'Reload Window', flags: '' }],
          scope: ['**/*'],
          allow: [{ file: 'README.md', substring: phrase, count: 1 }],
        }],
        classes: [],
        frozen: [],
      };
      const p = path.join(dir, 'dup-allow.json');
      fs.writeFileSync(p, JSON.stringify(bad));
      const l = loadFactsRegistry(p);
      assert.strictEqual(l.ok, false, l.summary);
      assert.ok(/non-overlapping/i.test(l.error || l.summary), l.summary);
    });
  });

  check('review#5 MEDIUM5: CRLF frontmatter inherit ok; grok-4 hits', () => {
    withTempDir((dir) => {
      seedValidBundle(dir);
      writeBundle(dir, {
        'agents/ecc-crlf.md':
          '---\r\nname: ecc-crlf\r\ndescription: d\r\nmodel: "inherit" # default\r\n---\r\nBody\r\n',
        'agents/ecc-crlf-bad.md':
          '---\r\nname: ecc-bad\r\ndescription: d\r\nmodel: grok-4\r\n---\r\nBody\r\n',
      });
      const result = runReal(dir);
      const hits = factHits(result, 'subagent-frontmatter');
      assert.strictEqual(
        hits.filter(h => h.file === 'agents/ecc-crlf.md').length,
        0,
        JSON.stringify(hits)
      );
      assert.ok(
        hits.some(h => h.file === 'agents/ecc-crlf-bad.md'),
        JSON.stringify(hits)
      );
    });
  });

  check('review#5 LOW2: bold Remote MCP clients intro + ### Clients still hits', () => {
    withTempDir((dir) => {
      seedValidBundle(dir);
      writeBundle(dir, {
        'bold.md': '**Remote MCP clients**\n\n### Clients\n\n- Grok Build\n',
      });
      const result = runReal(dir);
      const hits = factHits(result, 'mcp-transport').filter(h => h.file === 'bold.md');
      assert.ok(hits.length >= 1, JSON.stringify(hits));
    });
  });

  check('review#5 LOW3/4: FM-only tools; block model inherit/grok-4', () => {
    withTempDir((dir) => {
      seedValidBundle(dir);
      writeBundle(dir, {
        'agents/ecc-body-tools.md':
          '---\nname: ecc-bt\ndescription: d\nmodel: inherit\n---\n\n```\ntools: Bash\n```\n',
        'agents/ecc-fm-tools.md':
          '---\nname: ecc-ft\ndescription: d\nmodel: inherit\ntools: ["Shell"]\n---\nBody\n',
        'agents/ecc-block-ok.md':
          '---\nname: ecc-bo\ndescription: d\nmodel:\n  inherit\n---\nBody\n',
        'agents/ecc-block-bad.md':
          '---\nname: ecc-bb\ndescription: d\nmodel:\n  grok-4\n---\nBody\n',
      });
      const result = runReal(dir);
      const hits = factHits(result, 'subagent-frontmatter');
      assert.strictEqual(
        hits.filter(h => h.file === 'agents/ecc-body-tools.md').length,
        0,
        JSON.stringify(hits)
      );
      assert.ok(hits.some(h => h.file === 'agents/ecc-fm-tools.md'), JSON.stringify(hits));
      assert.strictEqual(
        hits.filter(h => h.file === 'agents/ecc-block-ok.md').length,
        0,
        JSON.stringify(hits)
      );
      assert.ok(hits.some(h => h.file === 'agents/ecc-block-bad.md'), JSON.stringify(hits));
    });
  });

  check('review#5 LOW1: local-dev path patterns are case-insensitive', () => {
    const fact = loaded.registry.facts.find(f => f.id === 'plugin-local-dir');
    for (const rule of fact.forbid) {
      if (/local-dev|plugin\/local/.test(rule.pattern)) {
        assert.ok((rule.flags || '').includes('i'), rule.pattern);
      }
    }
    withTempDir((dir) => {
      seedValidBundle(dir);
      writeBundle(dir, {
        'case.md': 'Bad path ~/.cursor/plugins/Local-Dev/ecc-cursor\n',
      });
      const result = runReal(dir);
      assert.ok(factHits(result, 'plugin-local-dir').some(h => h.file === 'case.md'));
    });
  });

  check('review#6 HIGH: include: wrap and include-not-only wrap hit; legal 0', () => {
    withTempDir((dir) => {
      seedValidBundle(dir);
      writeBundle(dir, {
        'inc-colon.md': 'Remote MCP clients include:\nGrok Build, Cursor, and Windsurf.\n',
        'inc-only.md':
          'Remote MCP clients include not only\nGrok Build, but also Cursor.\n',
        'ok-inc.md': 'Remote MCP clients include:\nCursor, Windsurf, and Cline.\n',
      });
      const result = runReal(dir);
      const hits = factHits(result, 'mcp-transport');
      assert.ok(hits.some(h => h.file === 'inc-colon.md'), JSON.stringify(hits));
      assert.ok(hits.some(h => h.file === 'inc-only.md'), JSON.stringify(hits));
      assert.strictEqual(hits.filter(h => h.file === 'ok-inc.md').length, 0, JSON.stringify(hits));
      const blocks = segmentMarkdown('Remote MCP clients include:\nGrok Build, Cursor, and Windsurf.\n');
      assert.strictEqual(blocks.filter(b => b.type === 'paragraph').length, 1);
      assert.ok(/Grok Build/.test(blocks[0].text));
    });
  });

  check('review#6 MEDIUM1: remote clients phrase on continuation line hits', () => {
    withTempDir((dir) => {
      seedValidBundle(dir);
      writeBundle(dir, {
        'cont.md':
          'Local servers are started by the host, and\nremote MCP clients include Grok Build, Cursor, and Windsurf.\n',
      });
      const result = runReal(dir);
      const hits = factHits(result, 'mcp-transport').filter(h => h.file === 'cont.md');
      assert.ok(hits.some(h => /Grok Build/.test(h.text)), JSON.stringify(hits));
    });
  });

  check('review#6 MEDIUM2: data-home not-but / not-only wraps hit; legal 0', () => {
    withTempDir((dir) => {
      seedValidBundle(dir);
      writeBundle(dir, {
        'but.md':
          'The default agent data home is not ~/.cursor/ecc but\n~/.cursor/ecc/session-data/.\n',
        'only.md':
          'The default agent data home is not only\n~/.cursor/ecc/session-data/.\n',
        'ticks.md':
          'The default agent data home is not only\n`~/.cursor/ecc/session-data/`.\n',
        'ok.md':
          'The default agent data home is ~/.cursor/ecc, not\n~/.cursor/ecc/session-data/.\n',
      });
      const result = runReal(dir);
      const hits = factHits(result, 'data-home');
      assert.ok(hits.some(h => h.file === 'but.md'), JSON.stringify(hits));
      assert.ok(hits.some(h => h.file === 'only.md'), JSON.stringify(hits));
      assert.ok(hits.some(h => h.file === 'ticks.md'), JSON.stringify(hits));
      assert.strictEqual(hits.filter(h => h.file === 'ok.md').length, 0, JSON.stringify(hits));
    });
  });

  check('review#6 MEDIUM3: heading+blank+table never glued; Host 0 / Client hit', () => {
    withTempDir((dir) => {
      seedValidBundle(dir);
      writeBundle(dir, {
        'host.md':
          '## Remote MCP clients:\n\n| Client | Host |\n| :--- | :--- |\n| Cursor | Grok Build |\n',
        'bare.md':
          'Remote MCP clients:\n\n| Client | Host |\n| :--- | :--- |\n| Cursor | Grok Build |\n',
        'client.md':
          '## Remote MCP clients:\n\n| Client | Host |\n| :--- | :--- |\n| Grok Build | Cursor |\n',
      });
      const result = runReal(dir);
      const hits = factHits(result, 'mcp-transport');
      assert.strictEqual(hits.filter(h => h.file === 'host.md').length, 0, JSON.stringify(hits));
      assert.strictEqual(hits.filter(h => h.file === 'bare.md').length, 0, JSON.stringify(hits));
      assert.ok(hits.some(h => h.file === 'client.md'), JSON.stringify(hits));
      const blocks = segmentMarkdown(
        '## Remote MCP clients:\n\n| Client | Host |\n| :--- | :--- |\n| Cursor | Grok Build |\n'
      );
      assert.ok(blocks.some(b => b.type === 'heading'));
      assert.ok(blocks.some(b => b.type === 'table'));
      assert.ok(!blocks.some(b => b.type === 'heading' && /Client/.test(b.text)));
    });
  });

  check('review#6 MEDIUM4: negating remote-client intro does not open section', () => {
    withTempDir((dir) => {
      seedValidBundle(dir);
      writeBundle(dir, {
        'neg.md':
          'Grok Build is not a remote MCP client.\n\n## Using the plugin\n\n- Restart Grok Build after a local copy\n',
        'ok-list.md':
          '## Remote MCP clients\n\n- Grok Build\n',
      });
      const result = runReal(dir);
      const hits = factHits(result, 'mcp-transport');
      assert.strictEqual(hits.filter(h => h.file === 'neg.md').length, 0, JSON.stringify(hits));
      assert.ok(hits.some(h => h.file === 'ok-list.md'), JSON.stringify(hits));
    });
  });

  check('review#6 MEDIUM5: do-not colon and wrap stay legal; does-not-change stays hit', () => {
    const colonLine = 'Do not install to: ~/.cursor/plugins/ecc-cursor. Use ~/.cursor/plugins/local/ecc-cursor.';
    const pathIdx = colonLine.indexOf('~/.cursor/plugins/ecc-cursor');
    assert.strictEqual(isSentenceBoundaryAt(colonLine, colonLine.indexOf(':')), false);
    assert.strictEqual(isMatchNegated(colonLine, pathIdx, '~/.cursor/plugins/ecc-cursor'.length), true);
    withTempDir((dir) => {
      seedValidBundle(dir);
      writeBundle(dir, {
        'colon.md': `${colonLine}\n`,
        'wrap.md':
          'Do not install the plugin under\n`~/.cursor/plugins/ecc-cursor`.\n',
        'change.md':
          'This does not change the directory: install under ~/.cursor/plugins/ecc-cursor.\n',
      });
      const result = runReal(dir);
      const hits = factHits(result, 'plugin-local-dir');
      assert.strictEqual(hits.filter(h => h.file === 'colon.md').length, 0, JSON.stringify(hits));
      assert.strictEqual(hits.filter(h => h.file === 'wrap.md').length, 0, JSON.stringify(hits));
      assert.ok(hits.some(h => h.file === 'change.md'), JSON.stringify(hits));
    });
  });

  check('review#6 LOW1: long subject list item Grok Build still a client', () => {
    withTempDir((dir) => {
      seedValidBundle(dir);
      writeBundle(dir, {
        'long.md':
          '## Remote MCP clients\n\n- Grok Build is one of the supported remote clients in this plugin\n',
        'local.md':
          '## Remote MCP clients\n\n- Grok Build starts the process locally without a URL\n',
      });
      const result = runReal(dir);
      const hits = factHits(result, 'mcp-transport');
      assert.ok(hits.some(h => h.file === 'long.md'), JSON.stringify(hits));
      assert.strictEqual(hits.filter(h => h.file === 'local.md').length, 0, JSON.stringify(hits));
    });
  });

  check('review#6 legal: when ECC hooks are enabled wrap stays 0 hooks-not-yet', () => {
    withTempDir((dir) => {
      seedValidBundle(dir);
      writeBundle(dir, {
        'ok.md':
          'No separate Hookify plugin or Python installation is required when ECC hooks are\nenabled.\n',
        'bad.md': 'Plugin hooks are enabled in this build.\n',
      });
      const result = runReal(dir);
      const hits = factHits(result, 'hooks-not-yet');
      assert.strictEqual(hits.filter(h => h.file === 'ok.md').length, 0, JSON.stringify(hits));
      assert.ok(hits.some(h => h.file === 'bad.md'), JSON.stringify(hits));
    });
  });

  check('review#6 LOW2: BOM before fence does not false-fail unbalanced-fences', () => {
    withTempDir((dir) => {
      // BOM immediately before the opening fence (false zero-fail without normalize)
      const bombed = '\uFEFF```js\nconsole.log(1)\n```\n';
      fs.writeFileSync(path.join(dir, 'fenced.md'), bombed, 'utf8');
      const warnings = scanUnbalancedMarkdownFences(dir);
      assert.strictEqual(warnings.length, 0, JSON.stringify(warnings));
      assert.ok(normalizeBundleText(bombed).startsWith('```'));
      assert.ok(!normalizeBundleText(bombed).startsWith('\uFEFF'));
    });
  });

  check('review#7 HIGH1: list-item remote-clients intro + nested bullets hit', () => {
    withTempDir((dir) => {
      seedValidBundle(dir);
      writeBundle(dir, {
        'inline.md':
          '- Remote MCP clients include Grok Build, Cursor, and Windsurf.\n',
        'nested.md':
          '- Remote MCP clients include:\n  - Grok Build\n  - Cursor\n',
        'ok.md':
          '- Remote MCP clients include:\n  - Cursor\n  - Windsurf\n',
      });
      const result = runReal(dir);
      const hits = factHits(result, 'mcp-transport');
      assert.ok(hits.some(h => h.file === 'inline.md'), JSON.stringify(hits));
      assert.ok(hits.some(h => h.file === 'nested.md'), JSON.stringify(hits));
      assert.strictEqual(hits.filter(h => h.file === 'ok.md').length, 0, JSON.stringify(hits));
    });
  });

  check('review#7 HIGH2: sentence-level include vs negation / unlike', () => {
    withTempDir((dir) => {
      seedValidBundle(dir);
      writeBundle(dir, {
        'hit-neg.md':
          'Remote MCP clients include Grok Build and Cursor. Grok Build is not a remote MCP client.\n',
        'hit-unlike.md':
          'Remote MCP clients include Grok Build and Cursor. Unlike remote HTTP servers, stdio is local.\n',
        'ok-launch.md':
          'Remote MCP clients include Cursor and Windsurf. Grok Build launches the stdio process.\n',
      });
      const result = runReal(dir);
      const hits = factHits(result, 'mcp-transport');
      assert.ok(hits.some(h => h.file === 'hit-neg.md'), JSON.stringify(hits));
      assert.ok(hits.some(h => h.file === 'hit-unlike.md'), JSON.stringify(hits));
      assert.strictEqual(hits.filter(h => h.file === 'ok-launch.md').length, 0, JSON.stringify(hits));
      const sents = splitSentences(
        'Remote MCP clients include Grok Build and Cursor. Grok Build is not a remote MCP client.'
      );
      assert.strictEqual(sents.length, 2);
    });
  });

  check('review#7 MEDIUM3: include: blank then enumeration paragraph hits', () => {
    withTempDir((dir) => {
      seedValidBundle(dir);
      writeBundle(dir, {
        'enum.md':
          'Remote MCP clients include:\n\nGrok Build, Cursor, and Windsurf.\n',
        'ok.md':
          'Remote MCP clients include:\n\nCursor, Windsurf, and Cline.\n',
      });
      const result = runReal(dir);
      const hits = factHits(result, 'mcp-transport');
      assert.ok(hits.some(h => h.file === 'enum.md'), JSON.stringify(hits));
      assert.strictEqual(hits.filter(h => h.file === 'ok.md').length, 0, JSON.stringify(hits));
    });
  });

  check('review#7 MEDIUM4: data-home second sentence hits; sessions prose stays 0', () => {
    withTempDir((dir) => {
      seedValidBundle(dir);
      writeBundle(dir, {
        'two.md':
          'The default agent data home is ~/.cursor/ecc. The agent data directory is ~/.cursor/ecc/session-data/.\n',
        'ok.md':
          'The default agent data home is ~/.cursor/ecc. Sessions are stored in ~/.cursor/ecc/session-data/.\n',
      });
      const result = runReal(dir);
      const hits = factHits(result, 'data-home');
      assert.ok(hits.some(h => h.file === 'two.md'), JSON.stringify(hits));
      assert.strictEqual(hits.filter(h => h.file === 'ok.md').length, 0, JSON.stringify(hits));
    });
  });

  check('review#7 MEDIUM5: list-marker data-home label hits', () => {
    withTempDir((dir) => {
      seedValidBundle(dir);
      writeBundle(dir, {
        'li.md':
          '- The default agent data home: ~/.cursor/ecc/session-data/\n',
        'wrap.md':
          '- The default agent data home:\n  `~/.cursor/ecc/session-data/`\n',
        'ok.md':
          '- The default agent data home: ~/.cursor/ecc\n',
      });
      const result = runReal(dir);
      const hits = factHits(result, 'data-home');
      assert.ok(hits.some(h => h.file === 'li.md'), JSON.stringify(hits));
      assert.ok(hits.some(h => h.file === 'wrap.md'), JSON.stringify(hits));
      assert.strictEqual(hits.filter(h => h.file === 'ok.md').length, 0, JSON.stringify(hits));
    });
  });

  check('review#7 MEDIUM6: fence markdown scanned; code fence data-home yes mcp no', () => {
    withTempDir((dir) => {
      seedValidBundle(dir);
      writeBundle(dir, {
        'dh-md.md':
          'Intro\n\n```markdown\nThe default agent data home is ~/.cursor/ecc/session-data/\n```\n',
        'mcp-md.md':
          '## Remote MCP clients\n\n```text\n- Grok Build\n```\n',
        'dh-js.md':
          '```js\nconst home = "~/.cursor/ecc/session-data/";\n// The default agent data home is ~/.cursor/ecc/session-data/\n```\n',
        'mcp-js.md':
          '## Remote MCP clients\n\n```js\nconst clients = ["Grok Build"];\n```\n',
      });
      const result = runReal(dir);
      const dh = factHits(result, 'data-home');
      const mcp = factHits(result, 'mcp-transport');
      assert.ok(dh.some(h => h.file === 'dh-md.md'), JSON.stringify(dh));
      assert.ok(mcp.some(h => h.file === 'mcp-md.md'), JSON.stringify(mcp));
      assert.ok(dh.some(h => h.file === 'dh-js.md'), JSON.stringify(dh));
      assert.strictEqual(mcp.filter(h => h.file === 'mcp-js.md').length, 0, JSON.stringify(mcp));
    });
  });

  check('review#7 LOW7: blockquote list under remote-clients hits', () => {
    withTempDir((dir) => {
      seedValidBundle(dir);
      writeBundle(dir, {
        'q.md': '## Remote MCP clients\n\n> - Grok Build\n',
        'ok.md': '## Remote MCP clients\n\n> - Cursor\n',
      });
      const result = runReal(dir);
      const hits = factHits(result, 'mcp-transport');
      assert.ok(hits.some(h => h.file === 'q.md'), JSON.stringify(hits));
      assert.strictEqual(hits.filter(h => h.file === 'ok.md').length, 0, JSON.stringify(hits));
      assert.ok(!stripBlockquotePrefixes('> - Grok Build\n').startsWith('>'));
    });
  });

  check('review#7 LOW8: HTML comment ignored; Restart verb not a client', () => {
    withTempDir((dir) => {
      seedValidBundle(dir);
      writeBundle(dir, {
        'comment.md':
          '<!--\n## Remote MCP clients\n- Grok Build\n-->\n\n## Using the plugin\n\n- Cursor\n',
        'restart.md':
          '## Remote MCP clients\n\n- Restart Grok Build after a local copy\n- Grok Build\n',
      });
      const result = runReal(dir);
      const hits = factHits(result, 'mcp-transport');
      assert.strictEqual(hits.filter(h => h.file === 'comment.md').length, 0, JSON.stringify(hits));
      const restart = hits.filter(h => h.file === 'restart.md');
      assert.ok(restart.some(h => /^- Grok Build/.test(h.text) || h.text.trim() === 'Grok Build' || /Grok Build$/.test(h.text.trim())), JSON.stringify(restart));
      assert.ok(!restart.some(h => /Restart Grok Build/i.test(h.text)), JSON.stringify(restart));
      const stripped = stripHtmlCommentsPreserveLines('a\n<!--\n## H\n-->\nb\n');
      assert.strictEqual(stripped.split('\n').length, 'a\n<!--\n## H\n-->\nb\n'.split('\n').length);
    });
  });

  check('review#7 LOW9: conditional when hooks are enabled is 0; bare claim hits', () => {
    const whenLine = 'Restart the session when the plugin hooks are enabled.';
    assert.ok(isHooksEnabledConditional(whenLine, whenLine.search(/\bhooks\b/i)));
    withTempDir((dir) => {
      seedValidBundle(dir);
      writeBundle(dir, {
        'when.md':
          'Restart the session when the plugin hooks are enabled.\n',
        'if.md':
          'Reload if ECC hooks are active in the project.\n',
        'bad.md':
          'Plugin hooks are already active in this build.\n',
      });
      const result = runReal(dir);
      const hits = factHits(result, 'hooks-not-yet');
      assert.strictEqual(hits.filter(h => h.file === 'when.md').length, 0, JSON.stringify(hits));
      assert.strictEqual(hits.filter(h => h.file === 'if.md').length, 0, JSON.stringify(hits));
      assert.ok(hits.some(h => h.file === 'bad.md'), JSON.stringify(hits));
    });
  });

  check('review#7 LOW10: nested-group ReDoS ^((a)+)+$ rejected on load', () => {
    assert.strictEqual(hasNestedQuantifiers('^((a)+)+$'), true);
    assert.strictEqual(hasReDoSRisk('^((a)+)+$'), true);
    withTempDir((dir) => {
      const p = path.join(dir, 'nested.json');
      fs.writeFileSync(p, JSON.stringify({
        version: 1,
        facts: [{
          id: 'x',
          statement: 's',
          source: 't',
          status: 'verified',
          mode: 'observe',
          forbid: [{ pattern: '^((a)+)+$', flags: '' }],
          allow: [],
        }],
        classes: [],
        frozen: [],
      }));
      const l = loadFactsRegistry(p);
      assert.strictEqual(l.ok, false, l.summary);
      assert.ok(/ReDoS/i.test(l.error || l.summary), l.summary);
    });
  });

  check('review#8 MEDIUM1: heading is-form and bash # comment hit; legal 0', () => {
    withTempDir((dir) => {
      seedValidBundle(dir);
      writeBundle(dir, {
        'h.md':
          '## The default agent data home is ~/.cursor/ecc/session-data/\n',
        'bash.md':
          '```bash\n# The default agent data home is ~/.cursor/ecc/session-data/\n```\n',
        'ok-h.md':
          '## The default agent data home is ~/.cursor/ecc\n',
        'ok-bash.md':
          '```bash\n# The default agent data home is ~/.cursor/ecc\n```\n',
      });
      const result = runReal(dir);
      const hits = factHits(result, 'data-home');
      assert.ok(hits.some(h => h.file === 'h.md'), JSON.stringify(hits));
      assert.ok(hits.some(h => h.file === 'bash.md'), JSON.stringify(hits));
      assert.strictEqual(hits.filter(h => h.file === 'ok-h.md').length, 0, JSON.stringify(hits));
      assert.strictEqual(hits.filter(h => h.file === 'ok-bash.md').length, 0, JSON.stringify(hits));
    });
  });

  check('review#8 MEDIUM2: flat sibling list after include: hits', () => {
    withTempDir((dir) => {
      seedValidBundle(dir);
      writeBundle(dir, {
        'flat.md':
          '- Remote MCP clients include:\n- Grok Build\n- Cursor\n',
        'ok.md':
          '- Remote MCP clients include:\n- Cursor\n- Windsurf\n',
      });
      const result = runReal(dir);
      const hits = factHits(result, 'mcp-transport');
      assert.ok(hits.some(h => h.file === 'flat.md'), JSON.stringify(hits));
      assert.strictEqual(hits.filter(h => h.file === 'ok.md').length, 0, JSON.stringify(hits));
    });
  });

  check('review#8 MEDIUM3: Use/enum and dash/colon annotations hit; Restart/Open 0', () => {
    withTempDir((dir) => {
      seedValidBundle(dir);
      writeBundle(dir, {
        'use.md':
          '## Remote MCP clients\n\n- Use Grok Build, Cursor, and Windsurf\n',
        'em.md':
          '## Remote MCP clients\n\n- Grok Build — desktop agent\n',
        'dash.md':
          '## Remote MCP clients\n\n- Grok Build - desktop agent\n',
        'colon.md':
          '## Remote MCP clients\n\n- Grok Build: a remote client\n',
        'restart.md':
          '## Remote MCP clients\n\n- Restart Grok Build after a local copy\n',
        'open.md':
          '## Remote MCP clients\n\n- Open Grok Build\n',
      });
      const result = runReal(dir);
      const hits = factHits(result, 'mcp-transport');
      for (const f of ['use.md', 'em.md', 'dash.md', 'colon.md']) {
        assert.ok(hits.some(h => h.file === f), f + ' ' + JSON.stringify(hits));
      }
      assert.strictEqual(hits.filter(h => h.file === 'restart.md').length, 0, JSON.stringify(hits));
      assert.strictEqual(hits.filter(h => h.file === 'open.md').length, 0, JSON.stringify(hits));
    });
  });

  check('review#8 MEDIUM4: Until/After all are hits; when/if stay 0', () => {
    withTempDir((dir) => {
      seedValidBundle(dir);
      writeBundle(dir, {
        'until.md': 'Until phase 6, hooks are enabled.\n',
        'after.md': 'After all, hooks are enabled in this plugin.\n',
        'when.md': 'Restart the session when the plugin hooks are enabled.\n',
        'if.md': 'Reload if ECC hooks are active in the project.\n',
      });
      const result = runReal(dir);
      const hits = factHits(result, 'hooks-not-yet');
      assert.ok(hits.some(h => h.file === 'until.md'), JSON.stringify(hits));
      assert.ok(hits.some(h => h.file === 'after.md'), JSON.stringify(hits));
      assert.strictEqual(hits.filter(h => h.file === 'when.md').length, 0, JSON.stringify(hits));
      assert.strictEqual(hits.filter(h => h.file === 'if.md').length, 0, JSON.stringify(hits));
    });
  });

  check('review#8 LOW1: is set to / located at / e.g. / is: hit; sessions prose 0', () => {
    withTempDir((dir) => {
      seedValidBundle(dir);
      writeBundle(dir, {
        'set.md':
          'The default agent data home is set to ~/.cursor/ecc/session-data/.\n',
        'loc.md':
          'The default agent data home is located at ~/.cursor/ecc/session-data/.\n',
        'eg.md':
          'The default agent data home is, e.g., ~/.cursor/ecc/session-data/.\n',
        'colon.md':
          'The default agent data home is: ~/.cursor/ecc/session-data/.\n',
        'now.md':
          'The default agent data home is now ~/.cursor/ecc/session-data/.\n',
        'ok.md':
          'The default agent data home is ~/.cursor/ecc. Sessions are stored in ~/.cursor/ecc/session-data/.\n',
      });
      const result = runReal(dir);
      const hits = factHits(result, 'data-home');
      for (const f of ['set.md', 'loc.md', 'eg.md', 'colon.md', 'now.md']) {
        assert.ok(hits.some(h => h.file === f), f + ' ' + JSON.stringify(hits));
      }
      assert.strictEqual(hits.filter(h => h.file === 'ok.md').length, 0, JSON.stringify(hits));
    });
  });

  check('review#8 LOW2: wrapped list-item data-home hit reports line 2', () => {
    withTempDir((dir) => {
      seedValidBundle(dir);
      writeBundle(dir, {
        'wrap.md':
          '- The default agent data home is not ~/.cursor/ecc but\n  ~/.cursor/ecc/session-data/.\n',
      });
      const result = runReal(dir);
      const hits = factHits(result, 'data-home').filter(h => h.file === 'wrap.md');
      assert.ok(hits.length >= 1, JSON.stringify(hits));
      assert.ok(hits.some(h => h.line === 2), JSON.stringify(hits));
    });
  });

  check('review#9 MEDIUM1: not a/an remote annotation is 0; affirming mark stays hit', () => {
    withTempDir((dir) => {
      seedValidBundle(dir);
      writeBundle(dir, {
        'em.md':
          '## Remote MCP clients\n\n- Grok Build — not a remote client\n',
        'dash.md':
          '## Remote MCP clients\n\n- Grok Build - not a remote client\n',
        'colon-not.md':
          '## Remote MCP clients\n\n- Grok Build: not a remote client\n',
        'paren.md':
          '## Remote MCP clients\n\n- Grok Build (not a remote client)\n',
        'capable.md':
          '## Remote MCP clients\n\n- Grok Build — not remote-capable\n',
        'isnot.md':
          '## Remote MCP clients\n\n- Grok Build: is not remote\n',
        'hit-colon.md':
          '## Remote MCP clients\n\n- Grok Build: a remote client\n',
        'hit-em.md':
          '## Remote MCP clients\n\n- Grok Build — desktop agent\n',
      });
      const result = runReal(dir);
      const hits = factHits(result, 'mcp-transport');
      for (const f of ['em.md', 'dash.md', 'colon-not.md', 'paren.md', 'capable.md', 'isnot.md']) {
        assert.strictEqual(hits.filter(h => h.file === f).length, 0, f + ' ' + JSON.stringify(hits));
      }
      assert.ok(hits.some(h => h.file === 'hit-colon.md'), JSON.stringify(hits));
      assert.ok(hits.some(h => h.file === 'hit-em.md'), JSON.stringify(hits));
    });
  });

  check('review#9 MEDIUM2: action verb plus and/comma without a client name is 0', () => {
    withTempDir((dir) => {
      seedValidBundle(dir);
      writeBundle(dir, {
        'h-reload.md':
          '## Remote MCP clients\n\n- Restart Grok Build and reload the window\n',
        'h-then.md':
          '## Remote MCP clients\n\n- Open Grok Build, then check MCP settings\n',
        'h-try.md':
          '## Remote MCP clients\n\n- Restart Grok Build and try again\n',
        'flat-reload.md':
          '- Remote MCP clients include:\n- Restart Grok Build and reload the window\n',
        'flat-then.md':
          '- Remote MCP clients include:\n- Open Grok Build, then check MCP settings\n',
        'flat-try.md':
          '- Remote MCP clients include:\n- Restart Grok Build and try again\n',
        'use.md':
          '## Remote MCP clients\n\n- Use Grok Build, Cursor, and Windsurf\n',
        'flat-use.md':
          '- Remote MCP clients include:\n- Use Grok Build, Cursor, and Windsurf\n',
        'names.md':
          '## Remote MCP clients\n\n- Use Grok Build, VS Code, and Claude Desktop\n',
        'zed.md':
          '## Remote MCP clients\n\n- Restart Grok Build, Zed, and Windsurf\n',
        'order.md':
          '## Remote MCP clients\n\n- Use Cursor and Grok Build\n',
        'restart.md':
          '## Remote MCP clients\n\n- Restart Grok Build after a local copy\n',
        'open.md':
          '## Remote MCP clients\n\n- Open Grok Build\n',
      });
      const result = runReal(dir);
      const hits = factHits(result, 'mcp-transport');
      for (const f of [
        'h-reload.md', 'h-then.md', 'h-try.md',
        'flat-reload.md', 'flat-then.md', 'flat-try.md',
        'restart.md', 'open.md',
      ]) {
        assert.strictEqual(hits.filter(h => h.file === f).length, 0, f + ' ' + JSON.stringify(hits));
      }
      for (const f of ['use.md', 'flat-use.md', 'names.md', 'zed.md', 'order.md']) {
        assert.ok(hits.some(h => h.file === f), f + ' ' + JSON.stringify(hits));
      }
    });
  });

  check('review#9 MEDIUM3: stacked data-home copulas hit; currently + sessions prose 0', () => {
    withTempDir((dir) => {
      seedValidBundle(dir);
      writeBundle(dir, {
        'cur-set.md':
          'The default agent data home is currently set to ~/.cursor/ecc/session-data/.\n',
        'now-loc.md':
          'The default agent data home is now located at ~/.cursor/ecc/session-data/.\n',
        'dir.md':
          'The agent data directory is currently located at ~/.cursor/ecc/session-data/.\n',
        'set-colon.md':
          'The default agent data home is set to: ~/.cursor/ecc/session-data/.\n',
        'ok.md':
          'The default agent data home is currently ~/.cursor/ecc. Sessions are stored in ~/.cursor/ecc/session-data/.\n',
        'ok-set.md':
          'The default agent data home is currently set to ~/.cursor/ecc. Sessions are stored in ~/.cursor/ecc/session-data/.\n',
      });
      const result = runReal(dir);
      const hits = factHits(result, 'data-home');
      for (const f of ['cur-set.md', 'now-loc.md', 'dir.md', 'set-colon.md']) {
        assert.ok(hits.some(h => h.file === f), f + ' ' + JSON.stringify(hits));
      }
      assert.strictEqual(hits.filter(h => h.file === 'ok.md').length, 0, JSON.stringify(hits));
      assert.strictEqual(hits.filter(h => h.file === 'ok-set.md').length, 0, JSON.stringify(hits));
    });
  });

  check('review#8 LOW3: no-invented-capabilities has no handshake/listing-deadline wording', () => {
    const fact = loaded.registry.facts.find(f => f.id === 'no-invented-capabilities');
    assert.ok(fact);
    assert.ok(!/handshake timeout/i.test(fact.statement), fact.statement);
    assert.ok(!/listing deadline/i.test(fact.statement), fact.statement);
    const patterns = (fact.forbid || []).map(r => r.pattern || '').join('\n');
    assert.ok(!/listing deadline/i.test(patterns), patterns);
    assert.strictEqual(fact.status, 'unverified');
  });

  check('facts corpus: bad hits / good stays 0 (loaded registry)', () => {
    const corpusRoot = path.join(__dirname, 'fixtures', 'facts-corpus');
    const meta = JSON.parse(fs.readFileSync(path.join(corpusRoot, 'meta.json'), 'utf8'));
    const badDoc = JSON.parse(fs.readFileSync(path.join(corpusRoot, 'bad', 'cases.json'), 'utf8'));
    const goodDoc = JSON.parse(fs.readFileSync(path.join(corpusRoot, 'good', 'cases.json'), 'utf8'));
    const bad = badDoc.cases || [];
    const good = goodDoc.cases || [];
    assert.ok(bad.length >= 50, `expected substantial bad corpus, got ${bad.length}`);
    assert.ok(good.length >= 30, `expected substantial good corpus, got ${good.length}`);
    assert.ok(
      Array.isArray(KNOWN_MCP_CLIENT_NAMES) && KNOWN_MCP_CLIENT_NAMES.includes('Cursor'),
      'KNOWN_MCP_CLIENT_NAMES'
    );
    assert.deepStrictEqual(meta.knownMcpClients, [...KNOWN_MCP_CLIENT_NAMES]);

    const mismatches = [];
    withTempDir((dir) => {
      seedValidBundle(dir);
      const files = {};
      for (const c of [...bad, ...good]) {
        const bucket = c.expect === 'hit' ? 'corpus-bad' : 'corpus-good';
        const safeId = String(c.id).replace(/[^a-zA-Z0-9._-]+/g, '-').slice(0, 140);
        let rel;
        if (typeof c.file === 'string' && c.file) {
          rel = c.file;
        } else if (c.fact === 'rules-globs') {
          rel = `rules/${bucket}-${safeId}.mdc`;
        } else if (c.fact === 'subagent-frontmatter') {
          rel = `agents/${bucket}-${safeId}.md`;
        } else {
          rel = `${bucket}/${safeId}.md`;
        }
        files[rel] = c.text;
        c._rel = rel;
      }
      writeBundle(dir, files);
      const result = runReal(dir);
      const checkCase = (c, wantHit) => {
        const hits = factHits(result, c.fact).filter((h) => h.file === c._rel);
        if (wantHit) {
          if (hits.length === 0) {
            mismatches.push({
              id: c.id,
              fact: c.fact,
              expect: 'hit',
              got: 0,
              source: c.source,
              text: c.text.slice(0, 120),
            });
            return;
          }
          if (c.line != null && !hits.some((h) => h.line === c.line)) {
            mismatches.push({
              id: c.id,
              fact: c.fact,
              expect: `hit line ${c.line}`,
              got: hits.map((h) => h.line),
              source: c.source,
              text: c.text.slice(0, 120),
            });
          }
          if (Array.isArray(c.lines)) {
            const got = [...new Set(hits.map((h) => h.line))].sort((a, b) => a - b);
            const want = [...c.lines].sort((a, b) => a - b);
            if (JSON.stringify(got) !== JSON.stringify(want)) {
              mismatches.push({
                id: c.id,
                fact: c.fact,
                expect: `hit lines ${want.join(',')}`,
                got,
                source: c.source,
                text: c.text.slice(0, 120),
              });
            }
          }
        } else if (hits.length > 0) {
          mismatches.push({
            id: c.id,
            fact: c.fact,
            expect: '0',
            got: hits.length,
            lines: hits.map((h) => `${h.line}:${h.text.slice(0, 80)}`),
            source: c.source,
            text: c.text.slice(0, 120),
          });
        }
      };
      for (const c of bad) checkCase(c, true);
      for (const c of good) checkCase(c, false);
    });

    if (mismatches.length > 0) {
      const diff = mismatches.slice(0, 25).map((m) => {
        const got = m.lines ? m.lines.join(' | ') : JSON.stringify(m.got);
        return `- ${m.id} [${m.fact}] expect=${m.expect} got=${got} source=${m.source}\n  ${JSON.stringify(m.text)}`;
      }).join('\n');
      assert.fail(
        `facts corpus mismatches: ${mismatches.length}/${bad.length + good.length}\n${diff}`
      );
    }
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
