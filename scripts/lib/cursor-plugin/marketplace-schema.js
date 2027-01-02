'use strict';

/**
 * Grok Build marketplace.json validation.
 * Compiles cursor-plugin/schemas/marketplace.schema.json with Ajv
 * (additionalProperties: false) and checks that plugins[0] resolves to the
 * bundle root that contains .cursor-plugin/plugin.json.
 */

const fs = require('fs');
const path = require('path');
const { createPluginAjv, formatAjvErrors } = require('./plugin-schema');

const REPO_ROOT = path.resolve(__dirname, '..', '..', '..');
const SCHEMA_PATH = path.join(REPO_ROOT, 'cursor-plugin', 'schemas', 'marketplace.schema.json');
const MARKETPLACE_REL = path.join('.cursor-plugin', 'marketplace.json');

function loadMarketplaceSchema(schemaPath = SCHEMA_PATH) {
  return JSON.parse(fs.readFileSync(schemaPath, 'utf8'));
}

let cachedValidate = null;

function compileMarketplaceSchema(schemaPath = SCHEMA_PATH) {
  if (cachedValidate && schemaPath === SCHEMA_PATH) return cachedValidate;
  const ajv = createPluginAjv();
  const validate = ajv.compile(loadMarketplaceSchema(schemaPath));
  if (schemaPath === SCHEMA_PATH) cachedValidate = validate;
  return validate;
}

function sourcePath(entry) {
  if (!entry || typeof entry !== 'object') return null;
  if (typeof entry.source === 'string') return entry.source;
  if (entry.source && typeof entry.source === 'object' && typeof entry.source.path === 'string') {
    return entry.source.path;
  }
  return null;
}

function resolvePluginSource(pluginRoot, source) {
  if (typeof source !== 'string' || source.trim() === '') return null;
  if (path.isAbsolute(source)) return null;
  if (source.split(/[\\/]/).includes('..')) return null;
  return path.resolve(pluginRoot, source);
}

function validateMarketplaceManifest(manifest, options = {}) {
  const errors = [];
  if (manifest == null || typeof manifest !== 'object' || Array.isArray(manifest)) {
    return { ok: false, errors: ['marketplace.json must be an object'] };
  }
  let validate;
  try {
    validate = compileMarketplaceSchema(options.schemaPath || SCHEMA_PATH);
  } catch (err) {
    return { ok: false, errors: [`marketplace.schema.json compile failed: ${err.message}`] };
  }
  const valid = validate(manifest);
  if (!valid) errors.push(...formatAjvErrors(validate.errors));
  return { ok: errors.length === 0, errors };
}

function inspectMarketplaceBundle(pluginRoot, options = {}) {
  const errors = [];
  if (!pluginRoot || !fs.existsSync(pluginRoot)) {
    return { ok: false, errors: ['marketplace plugin root missing'] };
  }
  const marketplacePath = path.join(pluginRoot, MARKETPLACE_REL);
  if (!fs.existsSync(marketplacePath)) {
    return { ok: false, errors: ['.cursor-plugin/marketplace.json missing'] };
  }
  let marketplace;
  try {
    marketplace = JSON.parse(fs.readFileSync(marketplacePath, 'utf8'));
  } catch (err) {
    return { ok: false, errors: [`marketplace.json is not valid JSON: ${err.message}`] };
  }
  const schema = validateMarketplaceManifest(marketplace, options);
  if (!schema.ok) errors.push(...schema.errors.map(msg => `marketplace.json: ${msg}`));

  const pluginJsonPath = path.join(pluginRoot, '.cursor-plugin', 'plugin.json');
  if (!fs.existsSync(pluginJsonPath)) {
    errors.push('marketplace source check: .cursor-plugin/plugin.json missing');
    return { ok: false, errors, marketplace };
  }
  let plugin;
  try {
    plugin = JSON.parse(fs.readFileSync(pluginJsonPath, 'utf8'));
  } catch (err) {
    errors.push(`plugin.json is not valid JSON: ${err.message}`);
    return { ok: false, errors, marketplace };
  }

  const entry = Array.isArray(marketplace.plugins) ? marketplace.plugins[0] : null;
  if (!entry) {
    errors.push('marketplace.json plugins[0] is missing');
    return { ok: errors.length === 0, errors, marketplace, plugin };
  }
  if (entry.name !== plugin.name) {
    errors.push(`marketplace plugins[0].name ${entry.name} does not match plugin.json name ${plugin.name}`);
  }
  const resolved = resolvePluginSource(pluginRoot, sourcePath(entry) || '');
  if (!resolved) {
    errors.push('marketplace plugins[0].source must be a relative path without ..');
  } else if (path.resolve(resolved) !== path.resolve(pluginRoot)) {
    errors.push(`marketplace plugins[0].source ${sourcePath(entry)} does not resolve to the bundle root`);
  } else if (!fs.existsSync(path.join(resolved, '.cursor-plugin', 'plugin.json'))) {
    errors.push('marketplace plugins[0].source does not contain .cursor-plugin/plugin.json');
  }
  return { ok: errors.length === 0, errors, marketplace, plugin };
}

module.exports = {
  SCHEMA_PATH,
  MARKETPLACE_REL,
  loadMarketplaceSchema,
  compileMarketplaceSchema,
  validateMarketplaceManifest,
  inspectMarketplaceBundle,
  resolvePluginSource,
  sourcePath,
};
