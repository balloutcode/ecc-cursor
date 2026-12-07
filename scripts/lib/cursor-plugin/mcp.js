'use strict';

/**
 * Plugin-owned MCP catalog for the ecc-cursor bundle.
 *
 * Source: cursor-plugin/maps/mcp-servers.json.
 * build.js copies only MCP_ALLOWLIST names.
 * The bundle accepts remote servers only: type "http" (or no type) and a
 * canonical https url. The raw string must equal new URL(url).href, start
 * with "https://", and contain no "@", "\", "?", "#", space, control, or
 * non-ASCII character. No command, args, env, or headers. Stdio belongs in
 * %USERPROFILE%\.cursor\mcp.json.
 * YOUR_* placeholders and secret-like values cannot ship.
 * MCP_ALLOWLIST is empty: the bundle ships no MCP servers while Grok Build's
 * plugin host listing deadline is 1.5s. See docs/cursor-plugin/MCP.md.
 */

const fs = require('fs');
const path = require('path');

const MCP_ALLOWLIST = Object.freeze([]);
const REMOTE_FIELDS = new Set(['type', 'url']);
const IGNORED_FIELDS = new Set(['description']);
const PLACEHOLDER = /YOUR_[A-Z0-9_]+/;
const SECRET_VALUE = /ghp_[A-Za-z0-9]|github_pat_[A-Za-z0-9]|npm_[A-Za-z0-9]|sk-[A-Za-z0-9]|xox[baprs]-[A-Za-z0-9]|AKIA[0-9A-Z]{16}|Bearer\s+[A-Za-z0-9._-]+|BEGIN (?:RSA |OPENSSH )?PRIVATE KEY/;
const STDIO_FIELDS = ['command', 'args', 'env'];

function pluginMcpCatalogPath(repoRoot) {
  return path.join(repoRoot, 'cursor-plugin', 'maps', 'mcp-servers.json');
}

function loadPluginMcpCatalog(repoRoot) {
  const file = pluginMcpCatalogPath(repoRoot);
  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (error) {
    throw new Error(`Cannot read plugin MCP catalog ${file}: ${error.message}`);
  }
  if (!parsed || typeof parsed.mcpServers !== 'object' || parsed.mcpServers === null || Array.isArray(parsed.mcpServers)) {
    throw new Error('plugin MCP catalog has no mcpServers object');
  }
  return parsed;
}

function selectPluginMcpServers(catalog, allowlist = MCP_ALLOWLIST) {
  const servers = catalog && catalog.mcpServers;
  if (!servers || typeof servers !== 'object' || Array.isArray(servers)) {
    throw new Error('plugin MCP catalog has no mcpServers object');
  }
  const selected = {};
  for (const name of allowlist) {
    if (!Object.prototype.hasOwnProperty.call(servers, name)) {
      throw new Error(`allowlisted MCP server '${name}' is missing from cursor-plugin/maps/mcp-servers.json`);
    }
    const source = servers[name];
    const copy = copyServer(name, source);
    assertServerShippable(name, copy, JSON.stringify(source));
    selected[name] = copy;
  }
  return { mcpServers: selected };
}

function copyServer(name, entry) {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
    throw new Error(`MCP server '${name}' must be an object`);
  }
  if (STDIO_FIELDS.some(key => entry[key] !== undefined)) {
    throw new Error(`MCP server '${name}': stdio MCP servers are not allowed in the plugin bundle; configure them in %USERPROFILE%\\.cursor\\mcp.json`);
  }
  assertRemoteShape(name, entry);
  if (entry.type === undefined) return { url: entry.url };
  return { type: 'http', url: entry.url };
}

function assertRemoteShape(name, entry) {
  if (Object.prototype.hasOwnProperty.call(entry, 'headers')) {
    throw new Error(`MCP server '${name}' headers cannot ship in the plugin bundle`);
  }
  for (const key of Object.keys(entry)) {
    if (!REMOTE_FIELDS.has(key) && !IGNORED_FIELDS.has(key)) {
      throw new Error(`MCP server '${name}' field '${key}' cannot ship in the plugin bundle`);
    }
  }
  if (entry.type !== undefined && entry.type !== 'http') {
    throw new Error(`MCP server '${name}' remote type must be http`);
  }
  assertHttpsUrl(name, entry.url);
}

function assertHttpsUrl(name, url) {
  if (typeof url !== 'string') {
    throw new Error(`MCP server '${name}' url must be a string`);
  }
  if (url.includes('${')) {
    throw new Error(`MCP server '${name}' url must not include \${`);
  }
  const forbidden = forbiddenUrlCharacter(url);
  if (forbidden) {
    throw new Error(`MCP server '${name}' url contains a forbidden character (${forbidden})`);
  }
  if (!url.startsWith('https://') || url.length === 'https://'.length || url.charAt('https://'.length) === '/') {
    throw new Error(`MCP server '${name}' url must start with https:// followed by a host`);
  }
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    throw new Error(`MCP server '${name}' url must be a parseable https URL`);
  }
  if (parsed.protocol !== 'https:' || parsed.hostname === '' || parsed.username !== '' || parsed.password !== '' || parsed.search !== '' || parsed.hash !== '') {
    throw new Error(`MCP server '${name}' url must be https without userinfo, query, or fragment`);
  }
  if (url !== parsed.href) {
    throw new Error(`MCP server '${name}' url must be canonical (got ${url}, expected ${parsed.href})`);
  }
}

function forbiddenUrlCharacter(url) {
  for (let i = 0; i < url.length; i++) {
    const code = url.charCodeAt(i);
    const ch = url[i];
    if (ch === '@' || ch === '\\' || ch === '?' || ch === '#' || ch === ' ') return JSON.stringify(ch);
    if (code < 0x20 || code === 0x7f) return `U+${code.toString(16).toUpperCase().padStart(4, '0')}`;
    if (code > 0x7e) return 'non-ASCII';
  }
  return '';
}

function assertServerShippable(name, server, sourceText) {
  const text = `${sourceText || ''}\n${JSON.stringify(server)}`;
  if (PLACEHOLDER.test(text)) {
    throw new Error(`MCP server '${name}' contains a YOUR_* placeholder and cannot ship in the plugin bundle`);
  }
  if (SECRET_VALUE.test(text)) {
    throw new Error(`MCP server '${name}' contains a secret-like value and cannot ship in the plugin bundle`);
  }
}

function renderPluginMcp(catalog, allowlist = MCP_ALLOWLIST) {
  return `${JSON.stringify(selectPluginMcpServers(catalog, allowlist), null, 2)}\n`;
}

module.exports = {
  MCP_ALLOWLIST,
  pluginMcpCatalogPath,
  loadPluginMcpCatalog,
  selectPluginMcpServers,
  renderPluginMcp
};
