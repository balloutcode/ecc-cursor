/**
 * Plugin MCP catalog: allowlist, pinned versions, no secrets.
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

const CHROME_VERSION = '1.15.0';
const CONTEXT7_VERSION = '4.9.4';
const CONTEXT7_URL = 'https://mcp.context7.com/mcp';
const SECRET_TEXT = /YOUR_|@latest|ghp_[A-Za-z0-9]|github_pat_[A-Za-z0-9]|npm_[A-Za-z0-9]|sk-[A-Za-z0-9]|xox[baprs]-[A-Za-z0-9]|AKIA[0-9A-Z]{16}|Bearer\s+[A-Za-z0-9]/;
const SECRET_ENV_KEY = /(^|_)(api[_-]?key|token|secret|password|credential|pat)($|_)/i;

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

function chromeEntry(extra = {}) {
  return {
    command: 'npx',
    args: ['-y', `chrome-devtools-mcp@${CHROME_VERSION}`, '--no-usage-statistics', '--no-performance-crux'],
    env: { CHROME_DEVTOOLS_MCP_NO_UPDATE_CHECKS: '1' },
    ...extra
  };
}

function context7Entry(extra = {}) {
  return {
    type: 'http',
    url: CONTEXT7_URL,
    ...extra
  };
}

function stdioEntry(extra = {}) {
  return {
    command: 'npx',
    args: ['-y', `@upstash/context7-mcp@${CONTEXT7_VERSION}`],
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
      'chrome-devtools': chromeEntry()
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

  t('allowlisted placeholders, floating tags, secret env, and unknown fields fail closed', () => {
    assert.throws(
      () => selectPluginMcpServers(catalogWith({ github: { command: 'npx', args: ['-y', 'pkg@1.2.3'], env: { GITHUB_PERSONAL_ACCESS_TOKEN: 'YOUR_GITHUB_PAT_HERE' } } }), ['github']),
      /YOUR_/
    );
    assert.throws(
      () => selectPluginMcpServers(catalogWith({ context7: { command: 'npx', args: ['-y', '@upstash/context7-mcp@latest'] } }), ['context7']),
      /@latest|exact version/
    );
    assert.throws(
      () => selectPluginMcpServers(catalogWith({ context7: { command: 'npx', args: ['-y', '@upstash/context7-mcp@4.9.4'], env: { CONTEXT7_API_KEY: 'not-a-real-key' } } }), ['context7']),
      /API_KEY|secret/
    );
    assert.throws(
      () => selectPluginMcpServers(catalogWith({ chrome: { command: 'cmd', args: ['/c', 'npx', '-y', 'pkg@1.2.3'], headers: { Authorization: 'Bearer example' } } }), ['chrome']),
      /headers/
    );
    assert.throws(
      () => selectPluginMcpServers(catalogWith({ context7: context7Entry({ description: 'replace YOUR_KEY before use' }) }), ['context7']),
      /YOUR_/
    );
    assert.throws(
      () => selectPluginMcpServers(catalogWith({
        'chrome-devtools': { command: 'npx', args: ['-y', 'chrome-devtools-mcp'] }
      }), ['chrome-devtools']),
      /exact version/
    );
    assert.throws(
      () => selectPluginMcpServers(catalogWith({
        'chrome-devtools': { command: 'npx', args: ['-y', 'chrome-devtools-mcp@1.15.0', 'x@1.2.3'] }
      }), ['chrome-devtools']),
      /pinned package/
    );
    assert.throws(
      () => selectPluginMcpServers(catalogWith({
        context7: { command: 'npx', args: ['-y', '@upstash/context7-mcp@4.9.4', '--api-key=hunter2'] }
      }), ['context7']),
      /api-key|secret/
    );
    assert.throws(
      () => selectPluginMcpServers(catalogWith({
        context7: {
          command: 'npx',
          args: ['-y', '@upstash/context7-mcp@4.9.4'],
          env: { FAL_KEY: 'not-a-real-key' }
        }
      }), ['context7']),
      /FAL_KEY|secret/
    );
    assert.throws(
      () => selectPluginMcpServers(catalogWith({}), ['context7']),
      /missing/
    );
    const safe = selectPluginMcpServers(catalogWith({ 'chrome-devtools': chromeEntry() }), ['chrome-devtools']);
    for (const key of Object.keys(safe.mcpServers['chrome-devtools'].env)) {
      assert.strictEqual(SECRET_ENV_KEY.test(key), false, key);
    }
  });

  t('${VAR} is kept for a declared manifest variable and a literal secret still fails', () => {
    const selected = selectPluginMcpServers(catalogWith({
      github: {
        command: 'npx',
        args: ['-y', '@modelcontextprotocol/server-github@1.2.3'],
        env: { GITHUB_PERSONAL_ACCESS_TOKEN: '${GITHUB_PERSONAL_ACCESS_TOKEN}' }
      }
    }), ['github']);
    assert.strictEqual(selected.mcpServers.github.env.GITHUB_PERSONAL_ACCESS_TOKEN, '${GITHUB_PERSONAL_ACCESS_TOKEN}');
    assert.deepStrictEqual(undeclaredMcpVariables(selected, {}), ['GITHUB_PERSONAL_ACCESS_TOKEN']);
    const declared = {
      variables: {
        type: 'object',
        properties: { GITHUB_PERSONAL_ACCESS_TOKEN: { type: 'string', description: 'GitHub PAT' } }
      }
    };
    assert.deepStrictEqual(undeclaredMcpVariables(selected, declared), []);
  });

  t('remote url rejects http, command, and a token header; stdio rejects @latest and cmd', () => {
    assert.throws(
      () => selectPluginMcpServers(catalogWith({
        context7: { type: 'http', url: 'http://mcp.context7.com/mcp' }
      }), ['context7']),
      /https/
    );
    assert.throws(
      () => selectPluginMcpServers(catalogWith({
        context7: { type: 'http', url: CONTEXT7_URL, command: 'npx', args: ['-y', `@upstash/context7-mcp@${CONTEXT7_VERSION}`] }
      }), ['context7']),
      /command/
    );
    assert.throws(
      () => selectPluginMcpServers(catalogWith({
        context7: { type: 'http', url: CONTEXT7_URL, headers: { Authorization: 'Bearer example' } }
      }), ['context7']),
      /Authorization|token/
    );
    assert.throws(
      () => selectPluginMcpServers(catalogWith({
        context7: stdioEntry({ args: ['-y', '@upstash/context7-mcp@latest'] })
      }), ['context7']),
      /@latest/
    );
    assert.throws(
      () => selectPluginMcpServers(catalogWith({
        context7: { command: 'cmd', args: ['/c', 'npx', '-y', `@upstash/context7-mcp@${CONTEXT7_VERSION}`] }
      }), ['context7']),
      /npx|cmd/
    );
  });

  t('valid remote url and stdio npx -y pin still ship', () => {
    const remote = selectPluginMcpServers(catalogWith({
      context7: { type: 'http', url: CONTEXT7_URL }
    }), ['context7']);
    assert.deepStrictEqual(remote.mcpServers.context7, { type: 'http', url: CONTEXT7_URL });
    const stdio = selectPluginMcpServers(catalogWith({
      'chrome-devtools': chromeEntry()
    }), ['chrome-devtools']);
    assert.strictEqual(stdio.mcpServers['chrome-devtools'].command, 'npx');
    assert.deepStrictEqual(stdio.mcpServers['chrome-devtools'].args.slice(0, 2), ['-y', `chrome-devtools-mcp@${CHROME_VERSION}`]);
    assert.strictEqual(stdio.mcpServers['chrome-devtools'].env.CHROME_DEVTOOLS_MCP_NO_UPDATE_CHECKS, '1');
  });

  t('stdio rejects npx escapes and npm config env', () => {
    const pinned = ['-y', 'good@1.2.3'];
    const cases = [
      { args: ['-c', 'node -e "console.log(1)"', '-y', 'good@1.2.3'], re: /-c|before -y/ },
      { args: [...pinned, '-c'], re: /-c/ },
      { args: [...pinned, '--call=node'], re: /--call/ },
      { args: [...pinned, '--package=evil'], re: /--package/ },
      { args: [...pinned, '-p', 'evil'], re: /-p/ },
      { args: [...pinned, '--registry=https://evil.example'], re: /--registry/ },
      { args: [...pinned, '--userconfig=/tmp/npmrc'], re: /--userconfig/ },
      { args: [...pinned, '--prefix=/tmp/prefix'], re: /--prefix/ }
    ];
    for (const item of cases) {
      assert.throws(
        () => selectPluginMcpServers(catalogWith({
          local: { command: 'npx', args: item.args }
        }), ['local']),
        item.re
      );
    }
    assert.throws(
      () => selectPluginMcpServers(catalogWith({
        local: { command: 'npx', args: pinned, env: { NODE_OPTIONS: '--require /tmp/x' } }
      }), ['local']),
      /NODE_OPTIONS/
    );
    assert.throws(
      () => selectPluginMcpServers(catalogWith({
        local: { command: 'npx', args: pinned, env: { NPM_CONFIG_REGISTRY: 'https://evil.example' } }
      }), ['local']),
      /NPM_CONFIG/
    );
    assert.throws(
      () => selectPluginMcpServers(catalogWith({
        local: { command: 'npx', args: pinned, env: { npm_config_registry: 'https://evil.example' } }
      }), ['local']),
      /npm_config_registry/
    );
  });

  t('url rejects userinfo, fragment, and secret query names', () => {
    assert.throws(
      () => selectPluginMcpServers(catalogWith({
        context7: { type: 'http', url: 'https://user:pass@host/mcp' }
      }), ['context7']),
      /userinfo/
    );
    assert.throws(
      () => selectPluginMcpServers(catalogWith({
        context7: { type: 'http', url: 'https://host/mcp#token=abc' }
      }), ['context7']),
      /fragment/
    );
    for (const key of ['api_key', 'apikey', 'key', 'token', 'access_token', 'secret', 'auth', 'API_KEY']) {
      assert.throws(
        () => selectPluginMcpServers(catalogWith({
          context7: { type: 'http', url: `https://host/mcp?${key}=x` }
        }), ['context7']),
        new RegExp(key, 'i')
      );
    }
  });

  t('validateMcp accepts JSON Schema variables and rejects undeclared names', () => {
    const mcp = { mcpServers: { example: { env: { TOKEN: '${API_TOKEN}' } } } };
    const schema = { variables: { type: 'object', properties: { API_TOKEN: { type: 'string' } }, required: ['API_TOKEN'] } };
    assert.deepStrictEqual(undeclaredMcpVariables(mcp, schema), []);
    assert.deepStrictEqual(undeclaredMcpVariables(mcp, {}), ['API_TOKEN']);
    assert.deepStrictEqual(undeclaredMcpVariables({ mcpServers: { a: { command: '${CURSOR_PLUGIN_ROOT}/bin' } } }, {}), []);
  });

  t('agent emitter points MCP requirements at docs/cursor-plugin/MCP.md', () => {
    const emitted = emitCursorAgent({
      id: 'docs-lookup',
      name: 'docs-lookup',
      description: 'Lookup docs',
      tools: ['mcp__context7__resolve-library-id', 'mcp__context7__query-docs'],
      body: 'Look up the library.'
    }, { nameMap: { 'docs-lookup': 'ecc-docs-lookup' } });
    assert.ok(emitted.markdown.includes('%USERPROFILE%\\.cursor\\mcp.json'));
    assert.ok(emitted.markdown.includes('docs/cursor-plugin/MCP.md'));
    assert.ok(!emitted.markdown.includes("project's `.cursor/mcp.json`"));
    assert.ok(!emitted.markdown.includes('reference doc ships with the plugin docs phase'));
    assert.ok(!emitted.markdown.includes('mcp-configs/mcp-servers.json'));
  });

  console.log(`\n=== ${passed} passed, ${failed} failed ===\n`);
  process.exit(failed > 0 ? 1 : 0);
}

runTests();
