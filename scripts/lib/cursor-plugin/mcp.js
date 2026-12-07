'use strict';

/**
 * Plugin-owned MCP catalog for the ecc-cursor bundle.
 *
 * Source: cursor-plugin/maps/mcp-servers.json.
 * build.js copies only MCP_ALLOWLIST names.
 * Remote servers ship type "http" and an https url. They cannot include
 * command, args, headers, userinfo, a fragment, query keys such as
 * api_key/token/secret, YOUR_* placeholders, or secrets.
 * Stdio servers ship command, args, and env. command must be exactly npx.
 * args must be ["-y", "<pkg>@<exact>", ...]: nothing before -y, no -c/--call,
 * -p/--package, --registry, --userconfig, or --prefix. Env rejects
 * NODE_OPTIONS and NPM_CONFIG_* / npm_config_* (any case), plus secret keys.
 * Package specs are exact versions, never @latest.
 * A secret-shaped env value may be a single ${VAR} reference; validate.js
 * then requires that name in the manifest variables schema.
 * MCP_ALLOWLIST is empty: the bundle ships no MCP servers while Grok Build's
 * plugin host listing deadline is 1.5s. The validators stay for when that
 * deadline is long enough to put a server back. See docs/cursor-plugin/MCP.md.
 */

const fs = require('fs');
const path = require('path');

const MCP_ALLOWLIST = Object.freeze([]);
const STDIO_FIELDS = new Set(['command', 'args', 'env']);
const REMOTE_FIELDS = new Set(['type', 'url']);
const IGNORED_FIELDS = new Set(['description']);
const SECRET_ENV_KEY = /(^|[_\-])(api[_-]?key|access[_-]?key|private[_-]?key|token|secret|password|credentials?|pat|authorization|key)($|[_\-\d])/i;
const SECRET_FLAG = /^--?(?:api[-_]?key|access[-_]?token|token|secret|password|pat|key)(?:=|$)/i;
const PACKAGE_NAME = /^(?:@[a-z0-9][\w.-]*\/)?[a-z0-9][\w.-]*$/i;
const PLACEHOLDER = /YOUR_[A-Z0-9_]+/;
const SECRET_VALUE = /ghp_[A-Za-z0-9]|github_pat_[A-Za-z0-9]|npm_[A-Za-z0-9]|sk-[A-Za-z0-9]|xox[baprs]-[A-Za-z0-9]|AKIA[0-9A-Z]{16}|Bearer\s+[A-Za-z0-9._-]+|BEGIN (?:RSA |OPENSSH )?PRIVATE KEY/;
const PINNED_VERSION = /^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/;
const VARIABLE_REF = /^\$\{[A-Z_][A-Z0-9_]*\}$/;
const FORBIDDEN_NPX_FLAG = /^(?:-c|--call|-p|--package|--registry|--userconfig|--prefix)$/i;
const SENSITIVE_QUERY = new Set(['apikey', 'key', 'token', 'accesstoken', 'secret', 'auth']);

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

function isRemoteEntry(entry) {
  return Boolean(entry) && typeof entry === 'object' && !Array.isArray(entry) && (
    Object.prototype.hasOwnProperty.call(entry, 'url') || entry.type === 'http'
  );
}

function copyServer(name, entry) {
  if (isRemoteEntry(entry)) return copyRemoteServer(name, entry);
  return copyStdioServer(name, entry);
}

function copyRemoteServer(name, entry) {
  assertRemoteShape(name, entry);
  return { type: 'http', url: entry.url };
}

function copyStdioServer(name, entry) {
  assertStdioShape(name, entry);
  const copy = { command: entry.command, args: entry.args.slice() };
  if (entry.env !== undefined) copy.env = copyEnv(name, entry.env);
  return copy;
}

function assertRemoteShape(name, entry) {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
    throw new Error(`MCP server '${name}' must be an object`);
  }
  if (entry.command !== undefined || entry.args !== undefined) {
    throw new Error(`MCP server '${name}' url server cannot include command or args`);
  }
  if (Object.prototype.hasOwnProperty.call(entry, 'headers')) {
    throw new Error(`MCP server '${name}' Authorization header or token cannot ship in the plugin bundle`);
  }
  for (const key of Object.keys(entry)) {
    if (!REMOTE_FIELDS.has(key) && !IGNORED_FIELDS.has(key)) {
      throw new Error(`MCP server '${name}' field '${key}' cannot ship in the plugin bundle`);
    }
  }
  if (entry.type !== 'http') {
    throw new Error(`MCP server '${name}' remote type must be http`);
  }
  assertHttpsUrl(name, entry.url);
}

function assertHttpsUrl(name, url) {
  if (typeof url !== 'string' || url.includes('${')) {
    throw new Error(`MCP server '${name}' url must be https`);
  }
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    throw new Error(`MCP server '${name}' url must be https`);
  }
  if (parsed.protocol !== 'https:') {
    throw new Error(`MCP server '${name}' url must be https`);
  }
  if (parsed.username || parsed.password) {
    throw new Error(`MCP server '${name}' url must not include userinfo`);
  }
  if (parsed.hash) {
    throw new Error(`MCP server '${name}' url must not include a fragment`);
  }
  for (const key of parsed.searchParams.keys()) {
    if (isSensitiveQueryName(key)) {
      throw new Error(`MCP server '${name}' url query '${key}' cannot ship`);
    }
  }
}

function isSensitiveQueryName(key) {
  return SENSITIVE_QUERY.has(String(key).toLowerCase().replace(/[_-]/g, ''));
}

function assertStdioShape(name, entry) {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
    throw new Error(`MCP server '${name}' must be an object`);
  }
  for (const key of Object.keys(entry)) {
    if (!STDIO_FIELDS.has(key) && !IGNORED_FIELDS.has(key)) {
      throw new Error(`MCP server '${name}' field '${key}' cannot ship in the plugin bundle`);
    }
  }
  if (entry.command !== 'npx') {
    throw new Error(`MCP server '${name}' command must be npx, not cmd`);
  }
  if (!Array.isArray(entry.args) || entry.args.some(arg => typeof arg !== 'string')) {
    throw new Error(`MCP server '${name}' args must be an array of strings`);
  }
  if (entry.args.includes('/c')) {
    throw new Error(`MCP server '${name}' args must not include /c`);
  }
}

function copyEnv(name, env) {
  if (!env || typeof env !== 'object' || Array.isArray(env)) {
    throw new Error(`MCP server '${name}' env must be an object of strings`);
  }
  const copy = {};
  for (const key of Object.keys(env).sort()) {
    if (typeof env[key] !== 'string') throw new Error(`MCP server '${name}' env ${key} must be a string`);
    copy[key] = env[key];
  }
  return copy;
}

function assertServerShippable(name, server, sourceText) {
  const text = `${sourceText || ''}\n${JSON.stringify(server)}`;
  if (PLACEHOLDER.test(text)) {
    throw new Error(`MCP server '${name}' contains a YOUR_* placeholder and cannot ship in the plugin bundle`);
  }
  if (text.includes('@latest')) {
    throw new Error(`MCP server '${name}' uses @latest; pin an exact version`);
  }
  if (server.env) assertBlockedEnvNames(name, server.env);
  if (SECRET_VALUE.test(text)) {
    throw new Error(`MCP server '${name}' contains a secret-like value and cannot ship in the plugin bundle`);
  }
  if (server.url) return;
  if (server.command !== 'npx') {
    throw new Error(`MCP server '${name}' command must be npx, not cmd`);
  }
  assertArgsSafe(name, server.args);
  if (server.env) assertEnvShippable(name, server.env);
}

function assertArgsSafe(name, args) {
  if (args[0] !== '-y' || args.length < 2) {
    throw new Error(`MCP server '${name}' args must be ["-y", "<pkg>@<exact>", ...] with nothing before -y`);
  }
  for (const arg of args) {
    if (FORBIDDEN_NPX_FLAG.test(arg.split('=')[0])) {
      throw new Error(`MCP server '${name}' arg '${arg}' is a forbidden npx flag (-c/--call/-p/--package/--registry/--userconfig/--prefix)`);
    }
  }
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (SECRET_FLAG.test(arg)) {
      throw new Error(`MCP server '${name}' arg '${arg}' looks like a secret and cannot ship in the plugin bundle`);
    }
    if (i === 1) {
      if (!isPinnedPackage(arg)) throw new Error(`MCP server '${name}' arg '${arg}' is not pinned to an exact version`);
    } else if (arg.includes('@')) {
      throw new Error(`MCP server '${name}' arg '${arg}' is not the pinned package spec`);
    }
  }
}

function isPinnedPackage(spec) {
  const at = spec.lastIndexOf('@');
  if (at <= 0) return false;
  return PACKAGE_NAME.test(spec.slice(0, at)) && PINNED_VERSION.test(spec.slice(at + 1));
}

function assertBlockedEnvNames(name, env) {
  for (const key of Object.keys(env)) {
    if (/^node_options$/i.test(key) || /^npm_config_/i.test(key)) {
      throw new Error(`MCP server '${name}' env ${key} cannot ship (NODE_OPTIONS and NPM_CONFIG_* are rejected)`);
    }
  }
}

function assertEnvShippable(name, env) {
  assertBlockedEnvNames(name, env);
  for (const [key, value] of Object.entries(env)) {
    if (SECRET_ENV_KEY.test(key) && !VARIABLE_REF.test(value)) {
      throw new Error(`MCP server '${name}' env ${key} looks like a secret and cannot ship in the plugin bundle`);
    }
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
