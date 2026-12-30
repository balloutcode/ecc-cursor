#!/usr/bin/env node
'use strict';

/**
 * Validates build/cursor-plugin/ecc-cursor against the Cursor plugin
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

const REPO_ROOT = path.resolve(__dirname, '..', '..');
const DEFAULT_PLUGIN_ROOT = path.join(REPO_ROOT, 'build', 'cursor-plugin', 'ecc-cursor');
let PLUGIN_ROOT = DEFAULT_PLUGIN_ROOT;

const SKILL_FRONTMATTER_ALLOWLIST = S.FRONTMATTER_ALLOWLIST;
const AUTHOR_KEYS = new Set(['name', 'email']);
const HOOK_ENTRY_KEYS = new Set(['command', 'type', 'timeout', 'loop_limit', 'failClosed', 'matcher']);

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

function listMd(dir, ext) {
  if (!fs.existsSync(dir)) return [];
  const out = [];
  const walk = d => {
    for (const e of fs.readdirSync(d, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const full = path.join(d, e.name);
      if (e.isDirectory()) walk(full);
      else if (e.isFile() && e.name.endsWith(ext)) out.push(full);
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

function validateAgents() {
  let count = 0;
  for (const file of listMd(path.join(PLUGIN_ROOT, 'agents'), '.md')) {
    count += 1;
    const content = fs.readFileSync(file, 'utf8');
    const fm = T.splitFrontmatter(content).frontmatter;
    const rel = path.relative(PLUGIN_ROOT, file);
    if (!fm) {
      fail(`agent without frontmatter: ${rel}`);
      continue;
    }
    const name = T.getFrontmatterField(fm, 'name');
    if (!name) fail(`agent without name: ${rel}`);
    // phase 3: plugin agents are ecc-<id>; file name must equal the agent name
    const fileBase = path.basename(file, '.md');
    if (name && name !== fileBase) fail(`agent name '${name}' != filename '${fileBase}': ${rel}`);
    if (name && !name.startsWith('ecc-')) fail(`agent name without ecc- prefix: ${rel}`);
    if (!T.getFrontmatterField(fm, 'description')) fail(`agent without description: ${rel}`);
    if (T.hasForbiddenModel(content)) {
      fail(`agent with Claude model id: ${rel} (must be 'model: inherit')`);
    }
    const model = T.getFrontmatterField(fm, 'model');
    if (model !== 'inherit') fail(`agent model must be 'inherit': ${rel}`);
    // Cursor subagent frontmatter allowlist (cursor.com/docs/subagents):
    // name, description, model, readonly, is_background
    if (/^tools:/m.test(fm)) fail(`agent still has a tools: allowlist (unsupported in Cursor): ${rel}`);
    if (/^color:/m.test(fm)) fail(`agent still has color: (Claude-only): ${rel}`);
    const readonly = T.getFrontmatterField(fm, 'readonly');
    if (readonly !== null && readonly !== 'true' && readonly !== 'false') {
      fail(`agent readonly must be true/false: ${rel}`);
    }
  }
  return count;
}

function validateCommands() {
  let count = 0;
  for (const file of listMd(path.join(PLUGIN_ROOT, 'commands'), '.md')) {
    count += 1;
    const content = fs.readFileSync(file, 'utf8');
    const fm = T.splitFrontmatter(content).frontmatter;
    const rel = path.relative(PLUGIN_ROOT, file);
    const fileBase = path.basename(file, '.md');
    if (!fm || !T.getFrontmatterField(fm, 'description')) {
      fail(`command without frontmatter description: ${rel}`);
    }
    const name = T.getFrontmatterField(fm, 'name');
    if (name !== fileBase) fail(`command name '${name}' != filename '${fileBase}': ${rel}`);
    if (fm) {
      for (const line of fm.split(/\r?\n/)) {
        const key = line.match(/^([A-Za-z][\w-]*):/);
        if (key && key[1] !== 'name' && key[1] !== 'description') {
          fail(`command with unsupported frontmatter key '${key[1]}': ${rel}`);
        }
      }
    }
    if (content.includes('$ARGUMENTS')) fail(`command still contains $ARGUMENTS: ${rel}`);
    if (content.includes('codeagent-wrapper')) fail(`command still contains codeagent-wrapper: ${rel}`);
    if (content.includes('.ccg/prompts')) fail(`command still contains .ccg/prompts: ${rel}`);
  }
  return count;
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
  for (const e of fs.readdirSync(skillsRoot, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    if (!e.isDirectory()) continue;
    count += 1;
    const skillFile = path.join(skillsRoot, e.name, 'SKILL.md');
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
  for (const file of listMd(path.join(pluginRoot, 'rules'), '.mdc')) {
    count += 1;
    const content = fs.readFileSync(file, 'utf8');
    const rel = path.relative(pluginRoot, file);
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
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return ['hook entry must be an object'];
  const errors = Object.keys(entry)
    .filter(key => !HOOK_ENTRY_KEYS.has(key))
    .map(key => `disallowed key '${key}'`);
  if (typeof entry.command !== 'string' || entry.command.trim() === '') errors.push('missing command');
  return errors;
}

function validateHooksFile() {
  const hooksPath = path.join(PLUGIN_ROOT, 'hooks', 'hooks.json');
  if (!fs.existsSync(hooksPath)) return;
  let doc;
  try {
    doc = JSON.parse(fs.readFileSync(hooksPath, 'utf8'));
  } catch (err) {
    fail(`hooks/hooks.json is not valid JSON: ${err.message}`);
    return;
  }
  const hooks = doc && doc.hooks;
  if (!hooks || typeof hooks !== 'object' || Array.isArray(hooks)) {
    fail('hooks/hooks.json hooks must be an object keyed by event');
    return;
  }
  for (const event of Object.keys(hooks)) {
    const entries = hooks[event];
    if (!Array.isArray(entries)) {
      fail(`hooks/hooks.json hooks.${event} must be an array`);
      continue;
    }
    entries.forEach((entry, index) => {
      for (const message of hookEntryKeyErrors(entry)) {
        fail(`hooks/hooks.json hooks.${event}[${index}] ${message}`);
      }
    });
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
  pluginRootFromArgv,
  cliErrorMessage,
  AUTHOR_KEYS,
  HOOK_ENTRY_KEYS,
  SKILL_FRONTMATTER_ALLOWLIST,
};

if (S.same(require.main, module)) {
  try {
    PLUGIN_ROOT = pluginRootFromArgv(process.argv.slice(2));
    validateSymlinks(PLUGIN_ROOT);
    const manifest = validateManifest();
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

    console.log(`ecc-cursor validate: agents ${counts.agents}, commands ${counts.commands}, skills ${counts.skills}, rules ${counts.rules}`);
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
