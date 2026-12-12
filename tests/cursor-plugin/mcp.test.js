/**
 * Plugin MCP catalog: empty bundle, https urls only, no stdio.
 *
 * Run with: node tests/cursor-plugin/mcp.test.js
 * (picked up by tests/run-all.js; ECC_TEST_ONLY=cursor-plugin selects it)
 */

const assert = require('assert');
const fs = require('fs');
const path = require('path');

const REPO_ROOT = path.resolve(__dirname, '..', '..');
const {
  MCP_ALLOWLIST,
  loadPluginMcpCatalog,
  pluginMcpCatalogPath,
  selectPluginMcpServers,
  renderPluginMcp
} = require('../../scripts/lib/cursor-plugin/mcp');
const { undeclaredMcpVariables } = require('../../scripts/cursor-plugin/validate');
const { emitCursorAgent } = require('../../scripts/lib/cursor-plugin/agent-emit-cursor');

const CONTEXT7_URL = 'https://mcp.context7.com/mcp';
const SECRET_TEXT = /YOUR_|@latest|ghp_[A-Za-z0-9]|github_pat_[A-Za-z0-9]|npm_[A-Za-z0-9]|sk-[A-Za-z0-9]|xox[baprs]-[A-Za-z0-9]|AKIA[0-9A-Z]{16}|Bearer\s+[A-Za-z0-9]/;

function test(name, fn) {
  try {
    fn();
    console.log(`  PASS: ${name}`);
    return true;
  } catch (err) {
    console.log(`  FAIL: ${name}`);
    console.log(`    Error: ${err.message}`);
    return false;
  }
}

function context7Entry(extra = {}) {
  return {
    type: 'http',
    url: CONTEXT7_URL,
    ...extra
  };
}

function catalogWith(servers) {
  return { mcpServers: servers };
}

function runTests() {
  console.log('\n=== Testing cursor-plugin MCP catalog ===\n');
  let passed = 0;
  let failed = 0;
  const t = (name, fn) => (test(name, fn) ? passed++ : failed++);

  t('allowlist is empty', () => {
    assert.deepStrictEqual([...MCP_ALLOWLIST], []);
  });

  t('catalog file is the plugin map, not the root config or upstream catalog', () => {
    const rel = path.relative(REPO_ROOT, pluginMcpCatalogPath(REPO_ROOT)).replace(/\\/g, '/');
    assert.strictEqual(rel, 'cursor-plugin/maps/mcp-servers.json');
    const buildSrc = fs.readFileSync(path.join(REPO_ROOT, 'scripts', 'cursor-plugin', 'build.js'), 'utf8');
    assert.ok(!/readJson\(\s*['"]\.mcp\.json['"]\s*\)/.test(buildSrc), 'build.js still reads the root .mcp.json');
    assert.ok(!buildSrc.includes('mcp-configs/'), 'build.js still references mcp-configs/');
    assert.ok(buildSrc.includes('loadPluginMcpCatalog'), 'build.js does not load the plugin MCP catalog');
  });

  t('shipped catalog has no servers', () => {
    const raw = fs.readFileSync(pluginMcpCatalogPath(REPO_ROOT), 'utf8');
    assert.ok(!raw.includes('context7'), 'catalog still names context7');
    assert.ok(!raw.includes('chrome-devtools'), 'catalog still names chrome-devtools');
    assert.ok(!raw.includes('@latest'), 'catalog contains @latest');
    assert.ok(!raw.includes('YOUR_'), 'catalog contains a YOUR_* placeholder');
    assert.ok(!SECRET_TEXT.test(raw), 'catalog contains a secret-like value');
    assert.ok(!/"command"\s*:\s*"cmd"/.test(raw), 'catalog wraps npx in cmd');
    assert.ok(!raw.includes('"/c"'), 'catalog passes /c to cmd');
    const catalog = loadPluginMcpCatalog(REPO_ROOT);
    const selected = selectPluginMcpServers(catalog);
    assert.deepStrictEqual(selected.mcpServers, {});
    assert.deepStrictEqual(Object.keys(catalog.mcpServers), []);
    assert.strictEqual(renderPluginMcp(catalog).endsWith('\n'), true);
    assert.deepStrictEqual(JSON.parse(renderPluginMcp(catalog)), selected);
    assert.deepStrictEqual(undeclaredMcpVariables(selected, {}), []);
  });

  t('allowlist drops every other server and does not mutate the catalog', () => {
    const catalog = catalogWith({
      github: {
        command: 'npx',
        args: ['-y', '@modelcontextprotocol/server-github'],
        env: { GITHUB_PERSONAL_ACCESS_TOKEN: 'YOUR_GITHUB_PAT_HERE' }
      },
      context7: context7Entry({ description: 'docs lookup' }),
      'chrome-devtools': { command: 'npx', args: ['-y', 'chrome-devtools-mcp@1.15.0'] }
    });
    const selected = selectPluginMcpServers(catalog, ['context7']);
    assert.deepStrictEqual(Object.keys(selected.mcpServers), ['context7']);
    assert.strictEqual(selected.mcpServers['chrome-devtools'], undefined);
    assert.deepStrictEqual(selected.mcpServers.context7, context7Entry());
    assert.ok(!selected.mcpServers.context7.description, 'description must not ship');
    selected.mcpServers.context7.url = `${CONTEXT7_URL}/mutated`;
    assert.strictEqual(catalog.mcpServers.context7.url, CONTEXT7_URL);
    assert.strictEqual(catalog.mcpServers.github.env.GITHUB_PERSONAL_ACCESS_TOKEN, 'YOUR_GITHUB_PAT_HERE');
  });

  t('remote placeholders and a missing allowlist name fail closed', () => {
    assert.throws(
      () => selectPluginMcpServers(catalogWith({
        context7: context7Entry({ description: 'replace YOUR_KEY before use' })
      }), ['context7']),
      /YOUR_/
    );
    assert.throws(
      () => selectPluginMcpServers(catalogWith({}), ['context7']),
      /missing/
    );
  });

  t('stdio entry is rejected', () => {
    const entries = [
      { command: 'npx', args: ['-y', 'chrome-devtools-mcp@1.15.0'] },
      { command: 'npx', args: ['npm@10.9.8', 'exec', '-yc', 'pkg@1.2.3'] },
      { command: 'node', args: ['server.js'] },
      { args: ['-y', 'pkg@1.2.3'] },
      { env: { FOO: '1' } }
    ];
    for (const entry of entries) {
      assert.throws(
        () => selectPluginMcpServers(catalogWith({ local: entry }), ['local']),
        (err) => {
          assert.match(err.message, /stdio MCP servers are not allowed/);
          assert.match(err.message, /%USERPROFILE%\\\.cursor\\mcp\.json/);
          return true;
        }
      );
    }
  });

  t('url must be a canonical https string', () => {
    const reject = (entry, re) => assert.throws(
      () => selectPluginMcpServers(catalogWith({ context7: entry }), ['context7']),
      re
    );
    const badUrls = [
      ['https:///user:pass@evil.example/mcp', /forbidden character \("@"\)/],
      ['https:////user:pass@evil.example/mcp', /forbidden character \("@"\)/],
      ['https://\\/user:pass@evil.example/mcp', /forbidden character \("\\\\"\)/],
      [`https://\t/user:pass@evil.example/mcp`, /forbidden character \(U\+0009\)/],
      [`https://\r/user:pass@evil.example/mcp`, /forbidden character \(U\+000D\)/],
      [`https://\n/user:pass@evil.example/mcp`, /forbidden character \(U\+000A\)/],
      ['https://user:pass@[::1]/mcp', /forbidden character \("@"\)/],
      ['https:///token:secret@localhost/mcp', /forbidden character \("@"\)/],
      ['https:///@evil.example/mcp', /forbidden character \("@"\)/],
      ['HTTPS://mcp.context7.com/mcp', /must start with https:\/\/ followed by a host/],
      ['https://MCP.context7.com/mcp', /url must be canonical \(got https:\/\/MCP\.context7\.com\/mcp, expected https:\/\/mcp\.context7\.com\/mcp\)/],
      ['https://host/mcp?', /forbidden character \("\?"\)/],
      ['https://host/mcp?password=x', /forbidden character \("\?"\)/],
      ['https://host/mcp#', /forbidden character \("#"\)/],
      ['https://host/mcp#token=abc', /forbidden character \("#"\)/],
      ['http://mcp.context7.com/mcp', /must start with https:\/\/ followed by a host/],
      ['https://host/${TOKEN}/mcp', /must not include \$\{/],
      ['https://', /must start with https:\/\/ followed by a host/],
      ['https:///', /must start with https:\/\/ followed by a host/],
      ['https://[', /parseable https URL/]
    ];
    for (const [url, re] of badUrls) reject({ type: 'http', url }, re);
    reject({ url: 12 }, /url must be a string/);
    reject({ url: CONTEXT7_URL, placement: 'user' }, /field 'placement' cannot ship/);
    reject({ type: 'sse', url: CONTEXT7_URL }, /remote type must be http/);
    reject(null, /must be an object/);
    reject(['https://mcp.context7.com/mcp'], /must be an object/);
  });

  t('percent-encoded @ in the path is canonical and ships', () => {
    const url = 'https://host/mcp%40x';
    const selected = selectPluginMcpServers(catalogWith({
      encoded: { url }
    }), ['encoded']);
    assert.deepStrictEqual(selected.mcpServers.encoded, { url });
  });

  t('https context7 url ships with or without type', () => {
    const typed = selectPluginMcpServers(catalogWith({
      context7: { type: 'http', url: CONTEXT7_URL }
    }), ['context7']);
    assert.deepStrictEqual(typed.mcpServers.context7, { type: 'http', url: CONTEXT7_URL });
    const bare = selectPluginMcpServers(catalogWith({
      context7: { url: CONTEXT7_URL }
    }), ['context7']);
    assert.deepStrictEqual(bare.mcpServers.context7, { url: CONTEXT7_URL });
  });

  t('validateMcp accepts JSON Schema variables and rejects undeclared names', () => {
    const mcp = { mcpServers: { example: { env: { TOKEN: '${API_TOKEN}' } } } };
    const schema = { variables: { type: 'object', properties: { API_TOKEN: { type: 'string' } }, required: ['API_TOKEN'] } };
    assert.deepStrictEqual(undeclaredMcpVariables(mcp, schema), []);
    assert.deepStrictEqual(undeclaredMcpVariables(mcp, {}), ['API_TOKEN']);
    assert.deepStrictEqual(undeclaredMcpVariables({ mcpServers: { a: { command: '${CURSOR_PLUGIN_ROOT}/bin' } } }, {}), []);
  });

  t('agent emitter points MCP requirements at the repo MCP.md URL', () => {
    const emitted = emitCursorAgent({
      id: 'docs-lookup',
      name: 'docs-lookup',
      description: 'Lookup docs',
      tools: ['mcp__context7__resolve-library-id', 'mcp__context7__query-docs'],
      body: 'Look up the library.'
    }, { nameMap: { 'docs-lookup': 'ecc-docs-lookup' } });
    assert.ok(emitted.markdown.includes('%USERPROFILE%\\.cursor\\mcp.json'));
    assert.ok(emitted.markdown.includes('https://github.com/balloutcode/ecc-cursor/blob/main/docs/cursor-plugin/MCP.md'));
    assert.ok(!emitted.markdown.includes('`docs/cursor-plugin/MCP.md`'));
    assert.ok(!emitted.markdown.includes("project's `.cursor/mcp.json`"));
    assert.ok(!emitted.markdown.includes('reference doc ships with the plugin docs phase'));
    assert.ok(!emitted.markdown.includes('mcp-configs/mcp-servers.json'));
  });

  console.log(`\n=== ${passed} passed, ${failed} failed ===\n`);
  process.exit(failed > 0 ? 1 : 0);
}

runTests();
