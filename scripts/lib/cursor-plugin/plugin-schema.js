'use strict';

/**
 * Official Grok Build / Cursor plugin manifest validation.
 * Compiles cursor-plugin/schemas/plugin.schema.json with Ajv.
 * Registers lightweight uri/email formats so Ajv 8 strict mode does not
 * require the optional ajv-formats package.
 */

const fs = require('fs');
const path = require('path');
const Ajv = require('ajv');

const REPO_ROOT = path.resolve(__dirname, '..', '..', '..');
const SCHEMA_PATH = path.join(REPO_ROOT, 'cursor-plugin', 'schemas', 'plugin.schema.json');

const SEMVER_RE = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*)(?:\.(?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*))*))?$/;

function isUri(value) {
  if (typeof value !== 'string' || value.trim() === '') return false;
  try {
    const parsed = new URL(value);
    return Boolean(parsed.protocol);
  } catch {
    return false;
  }
}

function isEmail(value) {
  if (typeof value !== 'string' || value.length > 254) return false;
  return /^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]+@[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)+$/.test(value);
}

function loadPluginSchema(schemaPath = SCHEMA_PATH) {
  return JSON.parse(fs.readFileSync(schemaPath, 'utf8'));
}

function createPluginAjv() {
  const ajv = new Ajv({ allErrors: true, strict: true, validateFormats: true });
  ajv.addFormat('uri', { type: 'string', validate: isUri });
  ajv.addFormat('email', { type: 'string', validate: isEmail });
  return ajv;
}

let cachedValidate = null;

function compilePluginSchema(schemaPath = SCHEMA_PATH) {
  if (cachedValidate && schemaPath === SCHEMA_PATH) return cachedValidate;
  const ajv = createPluginAjv();
  const validate = ajv.compile(loadPluginSchema(schemaPath));
  if (schemaPath === SCHEMA_PATH) cachedValidate = validate;
  return validate;
}

function formatAjvErrors(errors) {
  return (errors || []).map(err => {
    const where = err.instancePath || '/';
    const extra = err.params && err.params.additionalProperty
      ? ` (${err.params.additionalProperty})`
      : '';
    return `${where} ${err.message}${extra}`.trim();
  });
}

function isStrictSemver(value) {
  return typeof value === 'string' && SEMVER_RE.test(value);
}

/**
 * Validate a parsed plugin.json object against the official schema.
 * When marketplace is true, also require strict semver and submission fields.
 */
function validatePluginManifest(manifest, options = {}) {
  const errors = [];
  if (manifest == null || typeof manifest !== 'object' || Array.isArray(manifest)) {
    return { ok: false, errors: ['plugin.json must be an object'] };
  }
  let validate;
  try {
    validate = compilePluginSchema(options.schemaPath || SCHEMA_PATH);
  } catch (err) {
    return { ok: false, errors: [`plugin.schema.json compile failed: ${err.message}`] };
  }
  const valid = validate(manifest);
  if (!valid) errors.push(...formatAjvErrors(validate.errors));

  if (Object.prototype.hasOwnProperty.call(manifest, 'version') && !isStrictSemver(manifest.version)) {
    errors.push(`version is not strict semver: ${manifest.version}`);
  }

  if (options.marketplace) {
    for (const key of ['displayName', 'description', 'license', 'repository']) {
      if (typeof manifest[key] !== 'string' || manifest[key].trim() === '') {
        errors.push(`marketplace field ${key} must be a non-empty string`);
      }
    }
    if (!manifest.author || typeof manifest.author !== 'object' || typeof manifest.author.name !== 'string' || manifest.author.name.trim() === '') {
      errors.push('marketplace field author.name must be a non-empty string');
    }
    if (!isStrictSemver(manifest.version)) {
      errors.push('marketplace field version must be strict semver');
    }
  }

  return { ok: errors.length === 0, errors };
}

module.exports = {
  SCHEMA_PATH,
  SEMVER_RE,
  isUri,
  isEmail,
  isStrictSemver,
  loadPluginSchema,
  createPluginAjv,
  compilePluginSchema,
  validatePluginManifest,
  formatAjvErrors,
};
