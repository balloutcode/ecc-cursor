#!/usr/bin/env node
'use strict';

/**
 * Validates build/cursor-plugin/everything-grok-build against the Cursor plugin
 * checklist (cursor.com/docs/reference/plugins; PLAN.md section 3):
 *   - .cursor-plugin/plugin.json with kebab-case name
 *   - component paths relative, no '..', existing (hooks is optional;
 *     when the field is omitted, hooks/hooks.json must be absent too,
 *     otherwise the host autodiscovers it)
 *   - valid frontmatter on every component (agents/commands/skills/rules:
 *     fail; rules must carry description + alwaysApply, no `paths:`, no
 *     `.claude/` references - phase 2 transform guarantees this)
 *   - no Claude model ids in agents (hard rule)
 *   - README.md present. validateMcp checks only that every ${VAR} in mcp.json
 *     is declared. Canonical https and the stdio ban are enforced by
 *     selectPluginMcpServers while the bundle is built, not here.
 * Exit 0 when there are no failures (warnings are reported but tolerated).
 */

const fs = require('fs');
const path = require('path');
const yaml = require('js-yaml');
const T = require('../lib/cursor-plugin/transforms');
const R = require('../lib/cursor-plugin/rules');
const S = require('../lib/cursor-plugin/skills');
const H = require('../lib/cursor-plugin/hooks');
const AC = require('../lib/cursor-plugin/agents-commands');
const { validatePluginManifest } = require('../lib/cursor-plugin/plugin-schema');
const { inspectMarketplaceBundle } = require('../lib/cursor-plugin/marketplace-schema');
const { inspectEgbBundle } = require('../lib/cursor-plugin/egb-rebrand');

const REPO_ROOT = path.resolve(__dirname, '..', '..');
const DEFAULT_PLUGIN_ROOT = path.join(REPO_ROOT, 'build', 'cursor-plugin', 'everything-grok-build');
let PLUGIN_ROOT = DEFAULT_PLUGIN_ROOT;

const SKILL_FRONTMATTER_ALLOWLIST = S.FRONTMATTER_ALLOWLIST;
const AUTHOR_KEYS = new Set(['name', 'email']);
const HOOK_ENTRY_KEYS = H.HOOK_ENTRY_KEYS;

const failures = [];
const warnings = [];
const fail = msg => failures.push(msg);

function toPosixRel(root, full) {
  return path.relative(root, full).split(path.sep).join('/');
}

/**
 * Recursive bundle walk using lstat so symlink directories are not followed.
 * Returns posix relative paths of every symlink under pluginRoot.
 */
function findBundleSymlinks(pluginRoot) {
  const found = [];
  if (!pluginRoot) return found;
  let rootStat;
  try {
    rootStat = fs.lstatSync(pluginRoot);
  } catch {
    return found;
  }
  if (rootStat.isSymbolicLink()) {
    found.push('.');
    return found;
  }
  const walk = dir => {
    let names;
    try {
      names = fs.readdirSync(dir).sort((a, b) => a.localeCompare(b));
    } catch {
      return;
    }
    for (const name of names) {
      const full = path.join(dir, name);
      let st;
      try {
        st = fs.lstatSync(full);
      } catch {
        continue;
      }
      if (st.isSymbolicLink()) {
        found.push(toPosixRel(pluginRoot, full));
        continue;
      }
      if (st.isDirectory()) walk(full);
    }
  };
  walk(pluginRoot);
  return found;
}

function validateSymlinks(pluginRoot = PLUGIN_ROOT, failFn = fail) {
  const hits = findBundleSymlinks(pluginRoot);
  for (const rel of hits) {
    failFn(`symlink in plugin bundle: ${rel}`);
  }
  return hits;
}

function listMd(dir, ext, onError) {
  if (!fs.existsSync(dir)) return [];
  const out = [];
  const walk = d => {
    try {
    for (const e of fs.readdirSync(d, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const full = path.join(d, e.name);
      if (e.isDirectory()) walk(full);
      else if (e.isFile() && e.name.endsWith(ext)) out.push(full);
    }
    } catch (err) {
      if (onError) onError(d, err);
      else throw err;
    }
  };
  walk(dir);
  return out;
}

function assertManifestPath(manifest, key) {
  const value = manifest[key];
  if (typeof value !== 'string' || !value) {
    fail(`plugin.json path '${key}' must be a non-empty relative path string`);
    return;
  }
  if (path.isAbsolute(value) || value.split(/[\\/]/).includes('..')) {
    fail(`plugin.json path '${key}' must be relative without '..': ${value}`);
    return;
  }
  if (!fs.existsSync(path.join(PLUGIN_ROOT, value))) {
    fail(`plugin.json path '${key}' does not exist in the build: ${value}`);
  }
}

function validateManifest() {
  const manifestPath = path.join(PLUGIN_ROOT, '.cursor-plugin', 'plugin.json');
  if (!fs.existsSync(manifestPath)) {
    fail('.cursor-plugin/plugin.json missing (run build first)');
    return null;
  }
  let manifest;
  try {
    manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  } catch (err) {
    fail(`plugin.json is not valid JSON: ${err.message}`);
    return null;
  }
  const schemaResult = validatePluginManifest(manifest);
  if (!schemaResult.ok) {
    for (const msg of schemaResult.errors) fail(`plugin.json schema: ${msg}`);
  }
  if (!/^[a-z0-9]+(-[a-z0-9]+)*$/.test(manifest.name || '')) {
    fail(`plugin.json name must be kebab-case, got '${manifest.name}'`);
  }
  for (const key of authorKeyErrors(manifest.author)) {
    if (key === 'author.name') fail('plugin.json author.name is required');
    else if (key === 'author') fail('plugin.json author is required');
    else fail(`plugin.json ${key} is not allowed (author permits only name and email)`);
  }
  for (const key of ['rules', 'agents', 'skills', 'commands']) {
    assertManifestPath(manifest, key);
  }
  if (Object.prototype.hasOwnProperty.call(manifest, 'hooks')) {
    assertManifestPath(manifest, 'hooks');
  } else if (fs.existsSync(path.join(PLUGIN_ROOT, 'hooks', 'hooks.json'))) {
    fail('hooks/hooks.json is present but plugin.json has no hooks field (autodiscovery would load it)');
  }
  if (Object.prototype.hasOwnProperty.call(manifest, 'mcpServers')) {
    assertManifestPath(manifest, 'mcpServers');
  }
  return manifest;
}

function validateMarketplace() {
  const inspected = inspectMarketplaceBundle(PLUGIN_ROOT);
  if (!inspected.ok) {
    for (const msg of inspected.errors) fail(msg);
  }
}

function inspectFailureFor(msg, prefixes) {
  return prefixes.some(prefix => (
    msg === prefix || msg.startsWith(`${prefix}/`) || msg.startsWith(`${prefix}:`)
  ));
}

function validateAgents() {
  const result = AC.inspectPlugin(PLUGIN_ROOT);
  for (const msg of result.failures.filter(item => inspectFailureFor(item, ['agents']))) fail(msg);
  let files = [];
  try {
    files = listMd(path.join(PLUGIN_ROOT, 'agents'), '.md', () => {});
  } catch {
    files = [];
  }
  for (const file of files) {
    let content;
    try {
      content = fs.readFileSync(file, 'utf8');
    } catch {
      continue;
    }
    const rel = path.relative(PLUGIN_ROOT, file);
    if (T.hasForbiddenModel(content)) {
      fail(`agent with Claude model id: ${rel} (must be 'model: inherit')`);
    }
  }
  return result.counts.agents;
}

function validateCommands() {
  const result = AC.inspectPlugin(PLUGIN_ROOT);
  for (const msg of result.failures.filter(item => inspectFailureFor(item, ['commands', 'skills']))) fail(msg);
  let files = [];
  try {
    files = listMd(path.join(PLUGIN_ROOT, 'commands'), '.md', () => {});
  } catch {
    files = [];
  }
  for (const file of files) {
    let content;
    try {
      content = fs.readFileSync(file, 'utf8');
    } catch {
      continue;
    }
    const rel = path.relative(PLUGIN_ROOT, file);
    if (content.includes('$ARGUMENTS')) fail(`command still contains $ARGUMENTS: ${rel}`);
    if (content.includes('codeagent-wrapper')) fail(`command still contains codeagent-wrapper: ${rel}`);
    if (content.includes('.ccg/prompts')) fail(`command still contains .ccg/prompts: ${rel}`);
  }
  return result.counts.commands;
}

function validateSkillFrontmatterDoc(doc, dirName, failFn) {
  const rel = `skills/${dirName}`;
  if (doc == null || S.notSame(typeof doc, 'object') || Array.isArray(doc)) {
    failFn(`skill frontmatter must be a mapping: ${rel}`);
    return;
  }
  for (const key of Object.keys(doc)) {
    if (!SKILL_FRONTMATTER_ALLOWLIST.has(key)) {
      failFn(`skill with unsupported frontmatter key '${key}': ${rel}`);
    }
  }
  if (!S.isNonEmptyTrimmedString(doc.name)) {
    failFn(`skill without name in frontmatter: ${rel}`);
  } else {
    if (!S.isLowercaseSkillName(doc.name)) {
      failFn(`skill name must be lowercase: ${rel}`);
    }
    if (S.notSame(doc.name, dirName)) {
      failFn(`skill name '${doc.name}' != folder '${dirName}'`);
    }
  }
  if (!S.isLowercaseSkillName(dirName)) {
    failFn(`skill folder must be lowercase: ${rel}`);
  }
  if (S.collidesWithBuiltinSlashCommand(dirName) || S.collidesWithBuiltinSlashCommand(doc.name)) {
    failFn(`skill collides with built-in slash command: ${rel}`);
  }
  if (!S.isNonEmptyTrimmedString(doc.description)) {
    failFn(`skill without description: ${rel}`);
  }
  if (S.hasOwn(doc, 'argument-hint')) {
    if (S.notSame(typeof doc['argument-hint'], 'string')) {
      failFn(`skill argument-hint must be a string: ${rel}`);
    } else if (S.same(doc['argument-hint'].trim().length, 0)) {
      failFn(`skill argument-hint must be a non-empty string: ${rel}`);
    }
  }
  if (S.hasOwn(doc, 'disable-model-invocation')
    && S.notSame(typeof doc['disable-model-invocation'], 'boolean')) {
    failFn(`skill disable-model-invocation must be a boolean: ${rel}`);
  }
  if (S.hasOwn(doc, 'user-invocable')
    && S.notSame(typeof doc['user-invocable'], 'boolean')) {
    failFn(`skill user-invocable must be a boolean: ${rel}`);
  }
  if (S.hasOwn(doc, 'paths') && !S.isValidSkillPaths(doc.paths)) {
    failFn(`skill paths must be a non-empty string or a non-empty array of non-empty strings: ${rel}`);
  }
  if (S.hasOwn(doc, 'metadata') && !S.isPlainObject(doc.metadata)) {
    failFn(`skill metadata must be a plain object: ${rel}`);
  }
}

function validateSkills(pluginRoot = PLUGIN_ROOT, failFn = fail) {
  let count = 0;
  const skillsRoot = path.join(pluginRoot, 'skills');
  if (!fs.existsSync(skillsRoot)) return 0;
  let skillEntries;
  try {
    skillEntries = fs.readdirSync(skillsRoot, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
  } catch (err) {
    failFn(`skills/: unreadable (${err.code || err.message})`);
    return 0;
  }
  for (const e of skillEntries) {
    if (!e.isDirectory()) continue;
    count += 1;
    const skillDir = path.join(skillsRoot, e.name);
    const skillFile = path.join(skillDir, 'SKILL.md');
    try {
      fs.readdirSync(skillDir);
    } catch (err) {
      failFn(`skills/${e.name}: unreadable (${err.code || err.message})`);
      continue;
    }
    if (!fs.existsSync(skillFile)) {
      failFn(`skill without SKILL.md: skills/${e.name}`);
      continue;
    }
    let skillStat;
    try {
      skillStat = fs.lstatSync(skillFile);
    } catch (err) {
      failFn(`skill SKILL.md unreadable: skills/${e.name} (${err.code || err.message})`);
      continue;
    }
    if (!skillStat.isFile()) {
      failFn(`skill SKILL.md is not a file: skills/${e.name}`);
      continue;
    }
    let skillText;
    try {
      skillText = fs.readFileSync(skillFile, 'utf8');
    } catch (err) {
      failFn(`skill SKILL.md unreadable: skills/${e.name} (${err.code || err.message})`);
      continue;
    }
    const fm = T.splitFrontmatter(skillText).frontmatter;
    if (!fm) {
      failFn(`skill without name in frontmatter: skills/${e.name}`);
      failFn(`skill without description: skills/${e.name}`);
      continue;
    }
    let doc;
    try {
      doc = yaml.load(fm, { schema: yaml.JSON_SCHEMA });
    } catch {
      failFn(`skill invalid YAML frontmatter: skills/${e.name}`);
      continue;
    }
    validateSkillFrontmatterDoc(doc, e.name, failFn);
    const hashKey = S.unquotedHashFootgun(fm);
    if (S.same(typeof hashKey, 'string')) {
      failFn(`skill unquoted YAML # in '${hashKey}': skills/${e.name}`);
    }
  }
  return count;
}

function validateRules(pluginRoot = PLUGIN_ROOT, failFn = fail) {
  let count = 0;
  const rulesRoot = path.join(pluginRoot, 'rules');
  const onUnreadable = (d, err) => {
    failFn(`${toPosixRel(pluginRoot, d)}: unreadable (${err.code || err.message})`);
  };
  for (const file of listMd(rulesRoot, '.mdc', onUnreadable)) {
    count += 1;
    const rel = path.relative(pluginRoot, file);
    let content;
    try {
      content = fs.readFileSync(file, 'utf8');
    } catch (err) {
      failFn(`${rel}: unreadable (${err.code || err.message})`);
      continue;
    }
    const fm = T.splitFrontmatter(content).frontmatter;
    if (!fm) {
      failFn(`rule without frontmatter: ${rel}`);
      continue;
    }
    if (!T.getFrontmatterField(fm, 'description')) failFn(`rule without description: ${rel}`);
    if (T.getFrontmatterField(fm, 'alwaysApply') === null) failFn(`rule without alwaysApply: ${rel}`);
    if (T.getFrontmatterField(fm, 'alwaysApply') === 'false' && !/^globs[ \t]*:/m.test(fm)) {
      failFn(`rule with alwaysApply: false but no globs: ${rel}`);
    }
    if (/^globs[ \t]*:/m.test(fm)) {
      try {
        const parsed = R.parseGlobsField(fm);
        if (parsed == null) failFn(`rule globs field empty or invalid: ${rel}`);
      } catch (err) {
        failFn(`rule globs field empty or invalid: ${rel} (${err.message})`);
      }
    }
    if (/^paths:/m.test(fm)) failFn(`rule still has Claude-style paths: ${rel}`);
    if (content.includes('.claude/')) failFn(`rule references .claude/: ${rel}`);
  }
  return count;
}

/** Names from Cursor's variables JSON Schema (`properties`), or top-level keys of a flat map. */
function declaredVariableNames(manifest) {
  const variables = manifest && manifest.variables;
  if (!variables || typeof variables !== 'object' || Array.isArray(variables)) return new Set();
  const properties = variables.properties;
  if (properties && typeof properties === 'object' && !Array.isArray(properties)) {
    return new Set(Object.keys(properties));
  }
  return new Set(Object.keys(variables));
}

function undeclaredMcpVariables(mcp, manifest) {
  const declared = declaredVariableNames(manifest);
  const varRe = /\$\{([A-Z_][A-Z0-9_]*)\}/g;
  const text = JSON.stringify(mcp);
  const missing = [];
  let match;
  while ((match = varRe.exec(text)) !== null) {
    const name = match[1];
    if (name === 'CURSOR_PLUGIN_ROOT' || name === 'CLAUDE_PLUGIN_ROOT') continue;
    if (!declared.has(name)) missing.push(name);
  }
  return missing;
}

function authorKeyErrors(author) {
  if (author == null) return ['author'];
  if (typeof author !== 'object' || Array.isArray(author)) return ['author'];
  const errors = Object.keys(author).filter(key => !AUTHOR_KEYS.has(key)).map(key => `author.${key}`);
  if (typeof author.name !== 'string' || author.name.trim() === '') errors.push('author.name');
  return errors;
}

function hookEntryKeyErrors(entry) {
  return H.hookEntryKeyErrors(entry);
}

function validateHooksFile(pluginRoot = PLUGIN_ROOT, failFn = fail) {
  const hooksPath = path.join(pluginRoot, 'hooks', 'hooks.json');
  if (!fs.existsSync(hooksPath)) return;
  let doc;
  try {
    doc = JSON.parse(fs.readFileSync(hooksPath, 'utf8'));
  } catch (err) {
    failFn(`hooks/hooks.json is not valid JSON: ${err.message}`);
    return;
  }
  for (const message of H.validateHooksDocument(doc, pluginRoot)) {
    failFn(message);
  }
  const catalogPath = path.join(pluginRoot, 'hooks', 'catalog.json');
  if (fs.existsSync(catalogPath)) {
    try {
      JSON.parse(fs.readFileSync(catalogPath, 'utf8'));
    } catch (err) {
      failFn(`hooks/catalog.json is not valid JSON: ${err.message}`);
    }
  }
}

function validateMcp(manifest) {
  const mcpPath = path.join(PLUGIN_ROOT, 'mcp.json');
  if (!fs.existsSync(mcpPath)) return;
  const mcp = JSON.parse(fs.readFileSync(mcpPath, 'utf8'));
  for (const name of undeclaredMcpVariables(mcp, manifest)) {
    fail(`mcp.json uses \${${name}} but plugin.json declares no such variable`);
  }
}

function cliErrorMessage(err) {
  if (err && err.message) return String(err.message).split('\n')[0];
  return String(err);
}

function pluginRootFromArgv(argv) {
  const list = argv || [];
  for (let i = 0; i < list.length; i += 1) {
    const a = list[i];
    if (S.same(a, '--root')) {
      const value = list[i + 1];
      if (!value) throw new Error('Missing --root value');
      return path.resolve(value);
    }
    if (S.same(typeof a, 'string') && a.startsWith('--root=')) {
      const value = a.slice('--root='.length);
      if (!value) throw new Error('Missing --root value');
      return path.resolve(value);
    }
  }
  return DEFAULT_PLUGIN_ROOT;
}

module.exports = {
  validateManifest,
  validateRules,
  validateSkills,
  validateSkillFrontmatterDoc,
  validateSymlinks,
  findBundleSymlinks,
  validateMcp,
  undeclaredMcpVariables,
  authorKeyErrors,
  hookEntryKeyErrors,
  validateHooksFile,
  pluginRootFromArgv,
  cliErrorMessage,
  inspectFailureFor,
  AUTHOR_KEYS,
  HOOK_ENTRY_KEYS,
  SKILL_FRONTMATTER_ALLOWLIST,
};

function printHelp() {
  console.log(`Usage: node scripts/cursor-plugin/validate.js [--root <plugin-dir>]

Validate the built everything-grok-build plugin bundle.

Options:
  --root <dir>   Plugin root (default: build/cursor-plugin/everything-grok-build)
  -h, --help     Show this help

Examples:
  node scripts/cursor-plugin/validate.js
  node scripts/cursor-plugin/validate.js --root build/cursor-plugin/everything-grok-build
`);
}

if (S.same(require.main, module)) {
  try {
    const argv = process.argv.slice(2);
    if (argv.includes('--help') || argv.includes('-h')) {
      printHelp();
      process.exit(0);
    }
    PLUGIN_ROOT = pluginRootFromArgv(argv);
    validateSymlinks(PLUGIN_ROOT);
    const manifest = validateManifest();
    validateMarketplace();
    if (!fs.existsSync(path.join(PLUGIN_ROOT, 'README.md'))) fail('README.md missing');
    if (!fs.existsSync(path.join(PLUGIN_ROOT, 'LICENSE'))) fail('LICENSE missing');
    const counts = {
      agents: validateAgents(),
      commands: validateCommands(),
      skills: validateSkills(),
      rules: validateRules(),
    };
    if (manifest) validateMcp(manifest);
    validateHooksFile();
    try {
      for (const message of inspectEgbBundle(PLUGIN_ROOT)) fail(message);
    } catch (err) {
      fail(`egb rebrand inspect failed: ${cliErrorMessage(err)}`);
    }

    console.log(`everything-grok-build validate: agents ${counts.agents}, commands ${counts.commands}, skills ${counts.skills}, rules ${counts.rules}`);
    for (const w of warnings) console.log(`  WARN: ${w}`);
    for (const f of failures) console.error(`  FAIL: ${f}`);
    if (failures.length > 0) {
      console.error(`validate FAILED: ${failures.length} failure(s), ${warnings.length} warning(s)`);
      process.exit(1);
    }
    console.log(`validate OK (${warnings.length} warning(s))`);
  } catch (err) {
    console.error(cliErrorMessage(err));
    process.exit(1);
  }
}
