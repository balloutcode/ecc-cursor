'use strict';

/**
 * Canonical plugin identity for the Everything Grok Build 1.0.2 bundle.
 * Build output lives under build/cursor-plugin/<PLUGIN_SLUG>/.
 * Base commits from before the rebrand still emit the legacy slug; resolvers
 * accept either tree so bundle-diff can compare HEAD to origin/main.
 */

const fs = require('fs');
const path = require('path');

const PLUGIN_SLUG = 'everything-grok-build';
const LEGACY_PLUGIN_SLUG = 'ecc-cursor';
const PLUGIN_DISPLAY_NAME = 'Everything Grok Build';
const PLUGIN_VERSION = '1.0.2';
const PLUGIN_PHASE = 9;
const BUNDLE_PARENT_REL = path.join('build', 'cursor-plugin');
const BUNDLE_REL = path.join(BUNDLE_PARENT_REL, PLUGIN_SLUG);
const LEGACY_BUNDLE_REL = path.join(BUNDLE_PARENT_REL, LEGACY_PLUGIN_SLUG);

function bundleRoot(repoRoot, slug = PLUGIN_SLUG) {
  return path.join(repoRoot, BUNDLE_PARENT_REL, slug);
}

function hasPluginManifest(root) {
  try {
    return fs.existsSync(path.join(root, '.cursor-plugin', 'plugin.json'));
  } catch {
    return false;
  }
}

function resolveBuiltBundleRoot(repoRoot) {
  const current = bundleRoot(repoRoot, PLUGIN_SLUG);
  if (hasPluginManifest(current)) return current;
  const legacy = bundleRoot(repoRoot, LEGACY_PLUGIN_SLUG);
  if (hasPluginManifest(legacy)) return legacy;
  return current;
}

function resolveBuiltBundleRel(repoRoot) {
  const root = resolveBuiltBundleRoot(repoRoot);
  return path.relative(repoRoot, root);
}

module.exports = {
  PLUGIN_SLUG,
  LEGACY_PLUGIN_SLUG,
  PLUGIN_DISPLAY_NAME,
  PLUGIN_VERSION,
  PLUGIN_PHASE,
  BUNDLE_PARENT_REL,
  BUNDLE_REL,
  LEGACY_BUNDLE_REL,
  bundleRoot,
  resolveBuiltBundleRoot,
  resolveBuiltBundleRel,
};
