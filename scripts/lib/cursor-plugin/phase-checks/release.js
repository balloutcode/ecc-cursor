'use strict';

/**
 * Phase 9 docs-reliability-review gate.
 * Checks release docs against code/manifest facts, the built bundle, and
 * the repository. Env names are collected from code only, never from docs.
 */

const fs = require('fs');
const path = require('path');
const { GROK_HOOK_EVENTS } = require('../hooks');
const { validatePluginManifest } = require('../plugin-schema');
const {
  PLUGIN_SLUG,
  PLUGIN_DISPLAY_NAME,
  PLUGIN_VERSION,
  resolveBuiltBundleRoot,
} = require('../plugin-id');
const { unresolvedRelativeLinks } = require('../../../cursor-plugin/check-links');
const { inspectEgbBundle } = require('../egb-rebrand');

const REPO_URL_RE = /https?:\/\/github\.com\/balloutcode\/ecc-cursor(?:\/[^\s)`'"\]]*)?/gi;
const CLI_RE = /scripts\/cursor-plugin\/[A-Za-z0-9._-]+\.js/g;
const ENV_RE = /\b(?:ECC|EGB)_[A-Z0-9_]+\b/g;
const BACKTICK_RE = /`([^`]+)`/g;
const BUNDLE_PATH_RE = /^(?:\.\/)?(?:hooks|rules|agents|skills|commands|assets|\.cursor-plugin)\/[A-Za-z0-9._@+/-]+$|^(?:README\.md|LICENSE|CHANGELOG\.md|package\.json)$/;
const REPO_PATH_RE = /^(?:\.\/)?(?:scripts|docs)\/[A-Za-z0-9._@+/-]+$/;
const CLAUDE_HOOK_EVENTS = new Set([
  'PreToolUse',
  'PostToolUse',
  'UserPromptSubmit',
  'SessionStart',
  'SessionEnd',
  'PreCompact',
  'Stop',
  'Notification',
]);
const CAMEL_EVENT_RE = /\b((?:session|pre|post|before|after|subagent|workspace)[A-Z][A-Za-z0-9]*)\b/g;
const STALE_PHASE_RE = /until phase [67]|is phase [67]|registration is phase 6|has no hooks\/hooks\.json|does not ship hooks\/hooks\.json|hooks\/hooks\.json`? is not in this build|not registered until phase 6|not active in this build/i;
const CODE_EXT_RE = /\.(js|mjs|json)$/i;

function readText(file) {
  return fs.readFileSync(file, 'utf8');
}

function stripRepoUrls(text) {
  return String(text || '').replace(REPO_URL_RE, '');
}

function unique(list) {
  return [...new Set(list)];
}

function walkFiles(root, acc = []) {
  if (!root || !fs.existsSync(root)) return acc;
  const st = fs.lstatSync(root);
  if (st.isFile()) {
    acc.push(root);
    return acc;
  }
  if (!st.isDirectory()) return acc;
  for (const name of fs.readdirSync(root)) {
    walkFiles(path.join(root, name), acc);
  }
  return acc;
}

function collectKnownEnv(repoRoot, pluginRoot) {
  const known = new Set();
  const files = [];
  const manifest = path.join(pluginRoot, '.cursor-plugin', 'plugin.json');
  if (fs.existsSync(manifest)) files.push(manifest);
  for (const root of [
    path.join(repoRoot, 'cursor-plugin', 'hooks-src'),
    path.join(repoRoot, 'scripts'),
    path.join(pluginRoot, 'hooks'),
    path.join(pluginRoot, 'scripts'),
  ]) {
    for (const file of walkFiles(root)) {
      if (CODE_EXT_RE.test(file)) files.push(file);
    }
  }
  for (const file of files) {
    let text;
    try {
      text = readText(file);
    } catch {
      continue;
    }
    ENV_RE.lastIndex = 0;
    let match;
    while ((match = ENV_RE.exec(text)) !== null) known.add(match[0]);
  }
  return known;
}

function collectCliCommands(text) {
  CLI_RE.lastIndex = 0;
  return unique(String(text || '').match(CLI_RE) || []);
}

function collectEnvVars(text) {
  ENV_RE.lastIndex = 0;
  return unique(String(text || '').match(ENV_RE) || []);
}

function shippedHookEvents(pluginRoot) {
  const hooksPath = path.join(pluginRoot, 'hooks', 'hooks.json');
  if (!fs.existsSync(hooksPath)) return new Set();
  const doc = JSON.parse(readText(hooksPath));
  return new Set(Object.keys(doc.hooks || {}));
}

function collectHookEvents(text) {
  const found = new Set();
  const source = String(text || '');
  for (const event of CLAUDE_HOOK_EVENTS) {
    if (new RegExp(`\\b${event}\\b`).test(source)) found.add(event);
  }
  for (const event of GROK_HOOK_EVENTS) {
    if (new RegExp(`\\b${event}\\b`).test(source)) found.add(event);
  }
  CAMEL_EVENT_RE.lastIndex = 0;
  let match;
  while ((match = CAMEL_EVENT_RE.exec(source)) !== null) found.add(match[1]);
  BACKTICK_RE.lastIndex = 0;
  while ((match = BACKTICK_RE.exec(source)) !== null) {
    const token = match[1].trim();
    if (CLAUDE_HOOK_EVENTS.has(token) || GROK_HOOK_EVENTS.has(token) || CAMEL_EVENT_RE.test(token)) {
      found.add(token);
    }
    CAMEL_EVENT_RE.lastIndex = 0;
  }
  return [...found];
}

function collectFilePaths(text) {
  const found = [];
  BACKTICK_RE.lastIndex = 0;
  let match;
  while ((match = BACKTICK_RE.exec(String(text || ''))) !== null) {
    const token = match[1].trim().replace(/\/+$/, '');
    if (BUNDLE_PATH_RE.test(token) || REPO_PATH_RE.test(token)) found.push(token.replace(/^\.\//, ''));
  }
  return unique(found);
}

function isBundlePath(rel) {
  return BUNDLE_PATH_RE.test(rel);
}

function staleSlugHits(text) {
  const stripped = stripRepoUrls(text);
  const hits = [];
  const re = /\becc-cursor\b/g;
  let match;
  while ((match = re.exec(stripped)) !== null) hits.push(match[0]);
  return hits;
}

function inspectInstallLocal(repoRoot) {
  const file = path.join(repoRoot, 'scripts', 'cursor-plugin', 'install-local.js');
  if (!fs.existsSync(file)) return ['install-local.js missing'];
  const src = readText(file);
  const errors = [];
  if (!src.includes("path.join(os.homedir(), '.cursor', 'plugins', 'local', 'everything-grok-build')")) {
    errors.push('install-local.js DEST is not everything-grok-build');
  }
  if (/DEST = path\.join\(os\.homedir\(\), '\.cursor', 'plugins', 'local', 'ecc-cursor'\)/.test(src)) {
    errors.push('install-local.js DEST still targets ecc-cursor');
  }
  return errors;
}

function inspectBundleHygiene(pluginRoot) {
  const errors = [];
  for (const file of walkFiles(pluginRoot)) {
    let text;
    try {
      const buf = fs.readFileSync(file);
      if (buf.includes(0)) continue;
      text = buf.toString('utf8');
    } catch {
      continue;
    }
    if (STALE_PHASE_RE.test(text)) {
      errors.push(`stale phase claim in ${path.relative(pluginRoot, file)}`);
    }
  }
  return errors;
}

function loadDoc(file, overrideText) {
  if (overrideText != null) return String(overrideText);
  return readText(file);
}

function inspectDocs(options = {}) {
  const repoRoot = options.repoRoot;
  const pluginRoot = options.pluginRoot || resolveBuiltBundleRoot(repoRoot);
  const errors = [];
  if (!repoRoot) return { ok: false, errors: ['repoRoot is required'] };
  if (!fs.existsSync(pluginRoot)) return { ok: false, errors: [`missing bundle ${pluginRoot}`] };

  const docs = [
    {
      label: 'README.md',
      file: options.readmePath || path.join(pluginRoot, 'README.md'),
      text: options.readmeText,
      linkRoot: pluginRoot,
    },
    {
      label: 'CHANGELOG.md',
      file: path.join(pluginRoot, 'CHANGELOG.md'),
      text: options.changelogText,
      linkRoot: pluginRoot,
    },
    {
      label: 'docs/cursor-plugin/DIFFERENCES.md',
      file: options.differencesPath || path.join(repoRoot, 'docs', 'cursor-plugin', 'DIFFERENCES.md'),
      text: options.differencesText,
      linkRoot: repoRoot,
    },
    {
      label: 'docs/cursor-plugin/INSTALL.md',
      file: path.join(repoRoot, 'docs', 'cursor-plugin', 'INSTALL.md'),
      text: options.installText,
      linkRoot: repoRoot,
    },
    {
      label: 'docs/cursor-plugin/RELEASE-NOTES.md',
      file: path.join(repoRoot, 'docs', 'cursor-plugin', 'RELEASE-NOTES.md'),
      text: options.releaseNotesText,
      linkRoot: repoRoot,
    },
  ];

  const manifestPath = path.join(pluginRoot, '.cursor-plugin', 'plugin.json');
  if (!fs.existsSync(manifestPath)) errors.push('built plugin.json missing');
  for (const doc of docs) {
    if (doc.text == null && !fs.existsSync(doc.file)) errors.push(`${doc.label} missing`);
  }
  if (errors.length) return { ok: false, errors };

  let manifest;
  try {
    manifest = options.manifest || JSON.parse(readText(manifestPath));
  } catch (err) {
    return { ok: false, errors: [`plugin.json is not valid JSON: ${err.message}`] };
  }

  const schema = validatePluginManifest(manifest, { marketplace: true });
  if (!schema.ok) errors.push(...schema.errors.map(msg => `plugin.json: ${msg}`));
  if (manifest.name !== PLUGIN_SLUG) errors.push(`plugin.json name is ${manifest.name}`);
  if (manifest.displayName !== PLUGIN_DISPLAY_NAME) errors.push(`plugin.json displayName is ${manifest.displayName}`);
  if (manifest.version !== PLUGIN_VERSION) errors.push(`plugin.json version is ${manifest.version}`);

  for (const hit of staleSlugHits(JSON.stringify(manifest))) {
    errors.push(`stale plugin slug in plugin.json: ${hit}`);
  }

  const knownEnv = collectKnownEnv(repoRoot, pluginRoot);
  let shipped;
  try {
    shipped = shippedHookEvents(pluginRoot);
  } catch (err) {
    return { ok: false, errors: [`hooks.json is not valid JSON: ${err.message}`] };
  }

  for (const doc of docs) {
    const text = loadDoc(doc.file, doc.text);
    for (const hit of staleSlugHits(text)) {
      errors.push(`stale plugin slug in ${doc.label}: ${hit}`);
    }
    for (const name of collectEnvVars(text)) {
      if (!knownEnv.has(name)) errors.push(`unknown env var ${name} in ${doc.label}`);
    }
    for (const rel of collectCliCommands(text)) {
      if (!fs.existsSync(path.join(repoRoot, rel))) errors.push(`missing CLI ${rel} in ${doc.label}`);
    }
    for (const event of collectHookEvents(text)) {
      if (CLAUDE_HOOK_EVENTS.has(event) || !GROK_HOOK_EVENTS.has(event)) {
        errors.push(`unknown hook event ${event} in ${doc.label}`);
        continue;
      }
      if (!shipped.has(event)) errors.push(`hook event ${event} is not in built hooks.json`);
    }
    for (const rel of collectFilePaths(text)) {
      if (rel.startsWith('scripts/cursor-plugin/') || rel.startsWith('docs/')) {
        if (!fs.existsSync(path.join(repoRoot, rel))) errors.push(`missing path ${rel} in ${doc.label}`);
        continue;
      }
      if (rel === '.cursor-plugin/marketplace.json') continue;
      if (isBundlePath(rel) && !fs.existsSync(path.join(pluginRoot, rel))) {
        errors.push(`missing bundle path ${rel} in ${doc.label}`);
      }
    }
    for (const hit of unresolvedRelativeLinks(text, doc.file, doc.linkRoot)) {
      errors.push(`${doc.label} broken relative link: ${hit.target} (line ${hit.line})`);
    }
  }

  const docsRoot = path.join(repoRoot, 'docs', 'cursor-plugin');
  for (const file of walkFiles(docsRoot).filter(item => item.endsWith('.md')).sort()) {
    const already = docs.some(doc => path.resolve(doc.file) === path.resolve(file));
    if (already) continue;
    const text = readText(file);
    for (const hit of unresolvedRelativeLinks(text, file, repoRoot)) {
      errors.push(`${path.relative(repoRoot, file)} broken relative link: ${hit.target} (line ${hit.line})`);
    }
  }

  errors.push(...inspectInstallLocal(repoRoot));
  errors.push(...inspectBundleHygiene(pluginRoot));
  errors.push(...inspectEgbBundle(pluginRoot));
  return { ok: errors.length === 0, errors, manifest };
}

function run(ctx) {
  const repoRoot = ctx && ctx.repoRoot;
  if (typeof repoRoot !== 'string' || repoRoot === '') {
    throw new TypeError('release: ctx.repoRoot must be a non-empty string');
  }
  const inspected = inspectDocs({
    repoRoot,
    pluginRoot: ctx.pluginRoot,
    readmeText: ctx.readmeText,
    differencesText: ctx.differencesText,
    differencesPath: ctx.differencesPath,
    readmePath: ctx.readmePath,
    manifest: ctx.manifest,
  });
  if (!inspected.ok) return { ok: false, details: inspected.errors[0] };
  return {
    ok: true,
    details: `docs-reliability-review ok plugin=${PLUGIN_SLUG} version=${PLUGIN_VERSION}`,
  };
}

module.exports = {
  run,
  inspectDocs,
  staleSlugHits,
  collectCliCommands,
  collectEnvVars,
  collectHookEvents,
  collectFilePaths,
  collectKnownEnv,
};
