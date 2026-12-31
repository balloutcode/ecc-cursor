'use strict';

/**
 * Phase 9 docs-reliability-review gate.
 * Checks built README.md and docs/cursor-plugin/DIFFERENCES.md claims against
 * the built bundle and the repository, then confirms plugin identity.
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

const REPO_URL_RE = /https?:\/\/github\.com\/balloutcode\/ecc-cursor(?:\/[^\s)`'"\]]*)?/gi;
const CLI_RE = /scripts\/cursor-plugin\/[A-Za-z0-9._-]+\.js/g;
const ENV_RE = /\bECC_[A-Z0-9_]+\b/g;
const BACKTICK_RE = /`([^`]+)`/g;
const PATHISH_RE = /^(?:\.\/)?(?:hooks|rules|agents|skills|commands|scripts|assets|\.cursor-plugin|docs)\/[A-Za-z0-9._@+/-]+$|^(?:README\.md|LICENSE|CHANGELOG\.md|package\.json)$/;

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
  const roots = [
    pluginRoot,
    path.join(repoRoot, 'cursor-plugin'),
    path.join(repoRoot, 'scripts', 'lib', 'cursor-plugin'),
    path.join(repoRoot, 'scripts', 'cursor-plugin'),
  ];
  for (const root of roots) {
    for (const file of walkFiles(root)) {
      if (!/\.(js|json|md|mdc|py|sh)$/i.test(file)) continue;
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

function collectHookEvents(text) {
  const found = [];
  for (const event of GROK_HOOK_EVENTS) {
    const re = new RegExp(`\\b${event}\\b`);
    if (re.test(text)) found.push(event);
  }
  return found;
}

function collectFilePaths(text) {
  const found = [];
  BACKTICK_RE.lastIndex = 0;
  let match;
  while ((match = BACKTICK_RE.exec(String(text || ''))) !== null) {
    const token = match[1].trim().replace(/\/+$/, '');
    if (PATHISH_RE.test(token) || PATHISH_RE.test(`${token}/x`)) found.push(token.replace(/\/+$/, ''));
  }
  return unique(found);
}

function pathExists(repoRoot, pluginRoot, rel) {
  const cleaned = String(rel || '').replace(/^\.\//, '');
  if (!cleaned) return false;
  const bundlePath = path.join(pluginRoot, cleaned);
  const repoPath = path.join(repoRoot, cleaned);
  return fs.existsSync(bundlePath) || fs.existsSync(repoPath);
}

function staleSlugHits(text) {
  const stripped = stripRepoUrls(text);
  const hits = [];
  const re = /\becc-cursor\b/g;
  let match;
  while ((match = re.exec(stripped)) !== null) hits.push(match[0]);
  return hits;
}

function markdownFiles(dir) {
  return walkFiles(dir).filter(file => file.endsWith('.md')).sort();
}

function inspectDocs(options = {}) {
  const repoRoot = options.repoRoot;
  const pluginRoot = options.pluginRoot || resolveBuiltBundleRoot(repoRoot);
  const errors = [];
  if (!repoRoot) return { ok: false, errors: ['repoRoot is required'] };
  if (!fs.existsSync(pluginRoot)) return { ok: false, errors: [`missing bundle ${pluginRoot}`] };

  const readmePath = path.join(pluginRoot, 'README.md');
  const manifestPath = path.join(pluginRoot, '.cursor-plugin', 'plugin.json');
  const differencesPath = path.join(repoRoot, 'docs', 'cursor-plugin', 'DIFFERENCES.md');
  if (!fs.existsSync(readmePath)) errors.push('built README.md missing');
  if (!fs.existsSync(manifestPath)) errors.push('built plugin.json missing');
  if (!fs.existsSync(differencesPath)) errors.push('docs/cursor-plugin/DIFFERENCES.md missing');
  if (errors.length) return { ok: false, errors };

  const readme = options.readmeText != null ? String(options.readmeText) : readText(readmePath);
  const differences = options.differencesText != null ? String(options.differencesText) : readText(differencesPath);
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

  for (const hit of staleSlugHits(readme)) {
    errors.push(`stale plugin slug in README.md: ${hit}`);
  }
  const manifestText = JSON.stringify(manifest);
  for (const hit of staleSlugHits(manifestText)) {
    errors.push(`stale plugin slug in plugin.json: ${hit}`);
  }

  const docsText = `${readme}\n${differences}`;
  const knownEnv = collectKnownEnv(repoRoot, pluginRoot);
  for (const name of collectEnvVars(docsText)) {
    if (!knownEnv.has(name)) errors.push(`unknown env var ${name}`);
  }
  for (const rel of collectCliCommands(docsText)) {
    if (!fs.existsSync(path.join(repoRoot, rel))) errors.push(`missing CLI ${rel}`);
  }
  for (const event of collectHookEvents(docsText)) {
    if (!GROK_HOOK_EVENTS.has(event)) errors.push(`unknown hook event ${event}`);
    const hooksPath = path.join(pluginRoot, 'hooks', 'hooks.json');
    if (fs.existsSync(hooksPath)) {
      let hooksDoc;
      try {
        hooksDoc = JSON.parse(readText(hooksPath));
      } catch (err) {
        errors.push(`hooks.json is not valid JSON: ${err.message}`);
        break;
      }
      if (!hooksDoc.hooks || !hooksDoc.hooks[event]) {
        errors.push(`hook event ${event} is not in built hooks.json`);
      }
    }
  }
  for (const rel of collectFilePaths(docsText)) {
    if (rel.startsWith('scripts/cursor-plugin/')) continue;
    if (!pathExists(repoRoot, pluginRoot, rel)) errors.push(`missing path ${rel}`);
  }

  const readmeForLinks = options.readmeText != null
    ? path.join(pluginRoot, 'README.md')
    : readmePath;
  if (options.readmeText != null) {
    const tmpReadme = options.readmePath || readmePath;
    for (const hit of unresolvedRelativeLinks(readme, tmpReadme, pluginRoot)) {
      errors.push(`README.md broken relative link: ${hit.target} (line ${hit.line})`);
    }
  } else {
    for (const hit of unresolvedRelativeLinks(readme, readmeForLinks, pluginRoot)) {
      errors.push(`README.md broken relative link: ${hit.target} (line ${hit.line})`);
    }
  }

  const docsRoot = path.join(repoRoot, 'docs', 'cursor-plugin');
  if (options.differencesText != null && options.differencesPath) {
    for (const hit of unresolvedRelativeLinks(differences, options.differencesPath, repoRoot)) {
      errors.push(`DIFFERENCES.md broken relative link: ${hit.target} (line ${hit.line})`);
    }
  }
  for (const file of markdownFiles(docsRoot)) {
    if (options.differencesText != null && path.resolve(file) === path.resolve(differencesPath)) continue;
    const text = readText(file);
    for (const hit of unresolvedRelativeLinks(text, file, repoRoot)) {
      errors.push(`${path.relative(repoRoot, file)} broken relative link: ${hit.target} (line ${hit.line})`);
    }
  }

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
};
