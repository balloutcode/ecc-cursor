#!/usr/bin/env node
'use strict';

/**
 * everything-grok-build plugin builder (phase 9: release).
 *
 * Reads upstream ECC sources (never modifies them), applies the transform
 * set (rules: paths->globs + native .cursor/rules copies + link fixes +
 * agent refs -> ecc-*; agents: agent-emit-cursor.js - name ecc-<id>,
 * model inherit, readonly for the 11 strict tool sets, tools list restated
 * in the body; skills: frontmatter allowlist + paths for language skills,
 * path-map rewrites, agent refs -> ecc-*, mcp__ neutralization, $ARGUMENTS,
 * tool tokens; contexts: ecc-context-* skills; commands: name +
 * description, $ARGUMENTS block, skill-name collisions prefixed ecc-,
 * codeagent-wrapper commands replaced with subagent bodies; markdown:
 * rules/<ns>/<f>.md -> rules/<ns>-<f>.mdc references), and writes a ready
 * Cursor plugin to build/cursor-plugin/everything-grok-build/ plus a build report to
 * build/cursor-plugin/report.json. Also regenerates
 * cursor-plugin/maps/agent-names.json (deterministic; phases 4-5 consume it).
 *
 * Composition: `full` install profile (36 modules, manifests/install-*.json)
 * minus cursor-plugin/maps/exclusions.json, with target overrides from
 * cursor-plugin/maps/module-target-overrides.json applied in our layer only.
 *
 * Runtime scripts are the require-closure of four graph roots, not a list:
 *   (1) plugin hook entry points (cursor-plugin/hooks-src), included only
 *       when hook-map entries are non-empty
 *   (2) node scripts referenced by included skills
 *   (3) node scripts referenced by included commands
 *   (4) node scripts referenced by included agents
 *
 * Deterministic: two runs on the same tree produce byte-identical output
 * (sorted operations, no timestamps/random in report.json).
 */

const fs = require('fs');
const path = require('path');
const { builtinModules } = require('module');

const T = require('../lib/cursor-plugin/transforms');
const R = require('../lib/cursor-plugin/rules');
const E = require('../lib/cursor-plugin/agent-emit-cursor');
const N = require('../lib/cursor-plugin/agent-names');
const S = require('../lib/cursor-plugin/skills');
const C = require('../lib/cursor-plugin/commands');
const { createAgentRefTransform, rewriteDocsLookupAlias } = require('../lib/cursor-plugin/agent-refs');
const { rewriteNestedAgentSpawns } = require('../lib/cursor-plugin/agent-nesting');
const { MCP_ALLOWLIST, loadPluginMcpCatalog, selectPluginMcpServers } = require('../lib/cursor-plugin/mcp');
const { scanClaudeBundle, scanBarePluginRoot, scanUnbalancedMarkdownFences } = require('../lib/cursor-plugin/claude-bundle-scan');
const { parseAllAgents } = require('../lib/agent-ir');
const { generateHooksJson, loadHookMap, serialize } = require('./generate-hooks');
const { catalogFromHookMap, dispatchableEntries } = require('../lib/cursor-plugin/hooks');
const { rebrandBundle } = require('../lib/cursor-plugin/egb-rebrand');
const { applyForeignCleanup } = require('../lib/cursor-plugin/foreign-cleanup');

const REPO_ROOT = path.resolve(__dirname, '..', '..');
const LAYER_ROOT = path.join(REPO_ROOT, 'cursor-plugin');
let OUT_ROOT = path.join(REPO_ROOT, 'build', 'cursor-plugin', 'everything-grok-build');
let REPORT_PATH = path.join(REPO_ROOT, 'build', 'cursor-plugin', 'report.json');
let WRITE_REPORT = true;

const BUILTINS = new Set([...builtinModules, ...builtinModules.map(m => `node:${m}`)]);

// ---------------------------------------------------------------------------
// helpers

function readJson(rel) {
  return JSON.parse(fs.readFileSync(path.join(REPO_ROOT, rel), 'utf8'));
}

function listFilesRecursive(absDir) {
  const out = [];
  if (!fs.existsSync(absDir)) return out;
  const walk = dir => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile()) out.push(T.toPosix(path.relative(absDir, full)));
    }
  };
  walk(absDir);
  return out.sort();
}

function createOp(srcAbs, destRel, transform) {
  return { srcAbs, destRel: T.toPosix(destRel), transform: transform || null };
}

// ---------------------------------------------------------------------------
// composition: full profile + overrides - exclusions

function resolveComposition() {
  const profiles = readJson('manifests/install-profiles.json');
  const modules = readJson('manifests/install-modules.json').modules;
  const overrides = readJson('cursor-plugin/maps/module-target-overrides.json').overrides || {};
  const fullModules = profiles.profiles.full.modules;

  const byId = new Map(modules.map(m => [m.id, m]));
  const skillSet = new Set();
  for (const id of fullModules) {
    const mod = byId.get(id);
    if (!mod) continue;
    for (const p of mod.paths || []) {
      if (p.startsWith('skills/')) skillSet.add(p.slice('skills/'.length));
    }
  }
  const notInProfile = modules.map(m => m.id).filter(id => !fullModules.includes(id)).sort();
  return { fullModules: [...fullModules].sort(), notInProfile, skillSet, overrides };
}

// ---------------------------------------------------------------------------
// collectors (each returns ops + report data)

function collectRules(warnings, agentRefs, compiledRules, options = {}) {
  const ops = [];
  const skipped = [];
  const rulesRoot = path.join(REPO_ROOT, 'rules');
  const nativeRules = R.listNativeRules(REPO_ROOT);
  const usedNative = new Set();
  const stats = { total: 0, native: 0, upstream: 0, alwaysApplyTrue: 0, withGlobs: 0, withoutSourceFrontmatter: 0, renamedAgentRefs: 0, renamedAgentRefsStructured: 0 };
  const seen = new Map(); // destRel -> source path (collision guard)
  const excludedRules = (options.exclusions && options.exclusions.rules) || {};
  const ruleOverrides = options.ruleOverrides || {};
  const skippedFlats = new Set();
  const entries = fs.readdirSync(rulesRoot, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    if (entry.isFile()) {
      skipped.push({ path: `rules/${entry.name}`, reason: 'documentation file, not a rule' });
      continue;
    }
    if (!entry.isDirectory()) continue;
    const nsRels = listFilesRecursive(path.join(rulesRoot, entry.name));
    // Same-namespace rule basenames that will ship (for bare ](name.md) rewrite).
    const siblingFiles = new Set();
    for (const rel of nsRels) {
      const flat = T.flattenRuleName(entry.name, rel);
      if (!flat) continue;
      const sourceRel = `rules/${entry.name}/${rel}`.split('\\').join('/');
      const flatKey = flat.replace(/\.mdc$/, '');
      if (excludedRules[sourceRel] || excludedRules[`rules/${flat}`] || excludedRules[flatKey]) continue;
      const base = rel.split('/').pop();
      if (/^[\w-]+\.md$/.test(base)) siblingFiles.add(base);
    }
    for (const rel of nsRels) {
      const flat = T.flattenRuleName(entry.name, rel);
      if (!flat) {
        skipped.push({ path: `rules/${entry.name}/${rel}`, reason: 'README, not a rule' });
        continue;
      }
      const srcAbs = path.join(rulesRoot, entry.name, rel);
      const sourceRel = `rules/${entry.name}/${rel}`.split('\\').join('/');
      const flatKey = flat.replace(/\.mdc$/, '');
      const reason = excludedRules[sourceRel] || excludedRules[`rules/${flat}`] || excludedRules[flatKey];
      if (reason) {
        skipped.push({ path: sourceRel, reason });
        skippedFlats.add(flatKey);
        continue;
      }
      const destRel = path.join('rules', flat);
      const prev = seen.get(destRel);
      if (prev) {
        throw new Error(`rule name collision: ${destRel} from rules/${entry.name}/${rel} and ${prev}`);
      }
      seen.set(destRel, `rules/${entry.name}/${rel}`);

      const flatName = flat.replace(/\.mdc$/, '');
      const nativePath = nativeRules.get(flatName) || null;
      const content = fs.readFileSync(srcAbs, 'utf8');
      const nativeContent = nativePath ? fs.readFileSync(nativePath, 'utf8') : null;
      const rendered = R.transformRule({
        namespace: entry.name,
        relFile: rel,
        content,
        nativeContent,
        agentRefs,
        siblingFiles,
      });
      const overrides = ruleOverrides[flatKey] || ruleOverrides[sourceRel] || [];
      for (const ov of overrides) {
        if (!ov || !ov.match || !rendered.content.includes(ov.match)) {
          warnings.push(`rule override '${ov && ov.id}' did not match ${sourceRel}`);
          continue;
        }
      }
      rendered.content = applyScriptRewrites(rendered.content, overrides);
      rendered.content = S.applyPathRulesToDocument(rendered.content, compiledRules || []);
      rendered.content = rendered.content.split('\n').map(line => S.rewriteBashToolLine(line)).join('\n');

      stats.total += 1;
      stats[rendered.meta.source] += 1;
      if (rendered.meta.alwaysApply) stats.alwaysApplyTrue += 1;
      if (rendered.meta.globs) stats.withGlobs += 1;
      if (nativePath) usedNative.add(flatName);
      if (!nativePath && rendered.meta.hadFrontmatter === false) stats.withoutSourceFrontmatter += 1;
      stats.renamedAgentRefs += rendered.meta.agentRefReplacements || 0;
      stats.renamedAgentRefsStructured += rendered.meta.agentRefStructured || 0;

      ops.push(createOp(srcAbs, destRel, () => rendered.content));
    }
  }
  const unmatchedNative = [...nativeRules.keys()].filter(n => !usedNative.has(n) && !skippedFlats.has(n)).sort();
  if (unmatchedNative.length > 0) {
    warnings.push(`rules: ${unmatchedNative.length} native .cursor/rules copies match no upstream rule: ${unmatchedNative.join(', ')}`);
  }
  return { ops, skipped, stats };
}

function applyAgentOverrides(body, groups, agentId) {
  const lists = agentId
    ? [groups && groups[agentId]].filter(Boolean)
    : Object.values(groups || {});
  let out = body;
  for (const list of lists) {
    for (const ov of list) {
      if (!ov.match || !out.includes(ov.match)) continue;
      out = out.split(ov.match).join(ov.replace);
    }
  }
  return out;
}

function collectAgents(warnings, ruleRefs, agentRefs, nameMap, agentOverrides, compiledRules) {
  const irs = parseAllAgents(path.join(REPO_ROOT, 'agents')).map(ir => ({
    ...ir,
    description: S.rewriteBashToolLine(S.applyPathRulesToLine(ir.description || '', compiledRules || []).out),
  }));
  let renamedRefs = 0;
  let structuredRefs = 0;
  const transformBody = (body, ir) => {
    const overridden = applyAgentOverrides(body, agentOverrides, ir && ir.id);
    const rewritten = S.applyPathRulesToDocument(overridden, compiledRules || []);
    const tooled = rewritten.split('\n').map(line => S.rewriteBashToolLine(line)).join('\n');
    const renamed = agentRefs(ruleRefs(tooled));
    const aliased = rewriteDocsLookupAlias(renamed.content);
    renamedRefs += renamed.replacements + aliased.replacements;
    structuredRefs += renamed.structuredReplacements || 0;
    return rewriteNestedAgentSpawns(T.stripClaudeModelPins(aliased.content), { hasFrontmatter: false });
  };
  const { results, warnings: emitWarnings, stats } = E.emitAllCursorAgents(irs, { nameMap, transformBody });
  warnings.push(...emitWarnings);
  const ops = results.map(r => createOp(
    path.join(REPO_ROOT, 'agents', `${r.id}.md`),
    path.join('agents', `${r.name}.md`),
    () => r.markdown
  ));
  return { ops, stats: { ...stats, renamedRefs, structuredRefs } };
}

function collectSkills(skillSet, exclusions, skillTransform, codeRewriter) {
  const ops = [];
  const skipped = [];
  const included = [...skillSet].filter(s => !exclusions.skills[s]).sort();
  for (const name of Object.keys(exclusions.skills).sort()) {
    if (skillSet.has(name)) skipped.push({ path: `skills/${name}`, reason: exclusions.skills[name] });
  }
  const stats = {
    total: included.length,
    pathRewrites: 0,
    toolTokens: 0,
    overridesApplied: 0,
    droppedKeys: 0,
    allowedToolsRestated: 0,
    pathsAdded: 0,
    agentRefsRenamed: 0,
    agentRefsStructured: 0,
    mcpNeutralized: 0,
    argumentsRewritten: 0,
  };
  // op transforms run lazily at write time, so per-skill flags are collected
  // in sets (their sizes are read by the report after the write loop)
  const changedSkills = new Set();
  const pathSkills = new Set();
  const excludedFiles = (exclusions && exclusions.files) || {};
  for (const name of included) {
    const skillDir = path.join(REPO_ROOT, 'skills', name);
    for (const rel of listFilesRecursive(skillDir)) {
      if (rel.split('/').includes('__pycache__') || rel.endsWith('.pyc')) continue;
      const repoRel = `skills/${name}/${rel.split('\\').join('/')}`;
      if (excludedFiles[repoRel]) {
        skipped.push({ path: repoRel, reason: excludedFiles[repoRel] });
        continue;
      }
      const isMarkdown = rel.endsWith('.md');
      const isCode = Boolean(codeRewriter) && S.isSkillCodeRel(rel);
      let rendered = null;
      const transform = isMarkdown
        ? () => {
            if (rendered != null) return rendered;
            const r = skillTransform(fs.readFileSync(path.join(skillDir, rel), 'utf8'), { skillName: name, isSkillMd: rel === 'SKILL.md' });
            stats.pathRewrites += r.meta.pathRewrites;
            stats.toolTokens += r.meta.toolTokens;
            stats.overridesApplied += r.meta.overridesApplied;
            stats.droppedKeys += r.meta.droppedKeys.length;
            stats.allowedToolsRestated += r.meta.allowedToolsRestated ? 1 : 0;
            stats.pathsAdded += r.meta.pathsAdded;
            stats.agentRefsRenamed += r.meta.agentRefsRenamed;
            stats.agentRefsStructured += r.meta.agentRefsStructured || 0;
            stats.mcpNeutralized += r.meta.mcpNeutralized;
            stats.argumentsRewritten += r.meta.argumentsRewritten;
            if (r.meta.changed) changedSkills.add(name);
            if (r.meta.pathsAdded > 0) pathSkills.add(name);
            rendered = r.content;
            return rendered;
          }
        : (isCode
          ? () => codeRewriter(fs.readFileSync(path.join(skillDir, rel), 'utf8'), { skillName: name, rel })
          : null);
      const op = createOp(path.join(skillDir, rel), path.join('skills', name, rel), transform);
      if (isMarkdown) op.rendered = transform();
      ops.push(op);
    }
  }
  return { ops, skipped, included, stats, changedSkills, pathSkills };
}

function collectContexts() {
  const ops = [];
  const contextsRoot = path.join(REPO_ROOT, 'contexts');
  const ids = [];
  for (const f of fs.readdirSync(contextsRoot).filter(f => f.endsWith('.md')).sort()) {
    const id = f.slice(0, -3);
    const name = `ecc-context-${id}`;
    const content = R.buildContextSkill(id, fs.readFileSync(path.join(contextsRoot, f), 'utf8'));
    ids.push(id);
    ops.push(createOp(path.join(contextsRoot, f), path.join('skills', name, 'SKILL.md'), () => content));
  }
  return { ops, ids };
}

function markdownSeedText(srcAbs) {
  const upstreamCommandsDir = `${path.join(REPO_ROOT, 'commands')}${path.sep}`;
  if (!srcAbs.startsWith(upstreamCommandsDir)) return fs.readFileSync(srcAbs, 'utf8');
  const replacement = C.loadReplacement(REPO_ROOT, path.basename(srcAbs, '.md'));
  return replacement || fs.readFileSync(srcAbs, 'utf8');
}

function prepareCommands({ pathMap, builtSkills, ruleRefs, agentRefs, commandExclusions }) {
  const commandStats = {
    pathRewrites: 0,
    toolTokens: 0,
    overridesApplied: 0,
    droppedKeys: 0,
    argumentHintsFolded: 0,
    argumentsRewritten: 0,
    agentRefsRenamed: 0,
    agentRefsStructured: 0,
    mcpNeutralized: 0,
    slashRewrites: 0,
    allowedToolsRestated: 0,
  };
  const commandNames = fs.readdirSync(path.join(REPO_ROOT, 'commands'))
    .filter(f => f.endsWith('.md'))
    .map(f => f.slice(0, -3));
  const overrideRoot = path.join(LAYER_ROOT, 'overrides', 'commands');
  if (fs.existsSync(overrideRoot)) {
    for (const f of fs.readdirSync(overrideRoot).filter(name => name.endsWith('.md'))) {
      commandNames.push(f.slice(0, -3));
    }
  }
  const allRenames = C.commandRenames(commandNames, builtSkills);
  const renames = {};
  for (const [stem, plugin] of Object.entries(allRenames)) {
    if (builtSkills.has(stem)) renames[stem] = plugin;
  }
  const commandTransform = C.createCommandTransform({
    repoRoot: REPO_ROOT,
    pathMap,
    builtSkills,
    ruleRefs,
    agentRefs,
    renames,
  });
  const commands = collectCommands(commandTransform, builtSkills, commandStats, commandExclusions);
  return { commands, commandStats, renames: allRenames };
}

function collectCommands(commandTransform, skillNames, stats, commandExclusions) {
  const ops = [];
  const seen = new Set();
  const collisions = [];
  const changed = new Set();
  const bodiesReplaced = new Set();
  const skipped = [];
  const excludedCommands = commandExclusions || {};
  const add = (srcAbs, stem, sourceKind) => {
    const pluginName = C.pluginCommandName(stem, skillNames);
    const destRel = `commands/${pluginName}.md`;
    if (seen.has(destRel)) throw new Error(`command name collision: ${destRel}`);
    seen.add(destRel);
    if (pluginName !== stem) collisions.push({ from: stem, to: pluginName });
    const raw = fs.readFileSync(srcAbs, 'utf8');
    const result = commandTransform(raw, { commandName: stem, pluginName, sourceKind });
    const meta = result.meta;
    stats.pathRewrites += meta.pathRewrites;
    stats.toolTokens += meta.toolTokens;
    stats.overridesApplied += meta.overridesApplied;
    stats.droppedKeys += meta.droppedKeys.length;
    stats.argumentHintsFolded += meta.argumentHintsFolded;
    stats.argumentsRewritten += meta.argumentsRewritten;
    stats.agentRefsRenamed += meta.agentRefsRenamed;
    stats.agentRefsStructured += meta.agentRefsStructured;
    stats.mcpNeutralized += meta.mcpNeutralized;
    stats.slashRewrites += meta.slashRewrites;
    stats.allowedToolsRestated += meta.allowedToolsRestated ? 1 : 0;
    if (meta.changed) changed.add(pluginName);
    if (meta.bodyReplaced) bodiesReplaced.add(stem);
    const op = createOp(srcAbs, destRel, () => result.content);
    op.rendered = result.content;
    ops.push(op);
  };
  const commandsRoot = path.join(REPO_ROOT, 'commands');
  for (const f of fs.readdirSync(commandsRoot).filter(f => f.endsWith('.md')).sort()) {
    const stem = f.slice(0, -3);
    if (excludedCommands[stem] || excludedCommands[`commands/${f}`]) {
      skipped.push({ path: `commands/${f}`, reason: excludedCommands[stem] || excludedCommands[`commands/${f}`] });
      continue;
    }
    add(path.join(commandsRoot, f), stem, 'upstream');
  }
  const upstreamCount = ops.length;
  const overrideRoot = path.join(LAYER_ROOT, 'overrides', 'commands');
  const overrideNames = [];
  if (fs.existsSync(overrideRoot)) {
    for (const f of fs.readdirSync(overrideRoot).filter(f => f.endsWith('.md')).sort()) {
      add(path.join(overrideRoot, f), f.slice(0, -3), 'shim');
      overrideNames.push(f);
    }
  }
  return {
    ops,
    upstreamCount,
    overrideNames,
    collisions: collisions.sort((a, b) => a.from.localeCompare(b.from)),
    changed,
    bodiesReplaced,
    skipped,
  };
}

function collectHooks(hookMap, hooksSrc = path.join(LAYER_ROOT, 'hooks-src')) {
  const items = dispatchableEntries(hookMap);
  // Empty dispatchable entries: no hooks.json and no hooks/ files. build()
  // drops the manifest hooks field when hooksJson is null.
  if (items.length === 0) return { ops: [], hooksJson: null, catalogJson: null };
  const doc = generateHooksJson(hookMap);
  if (!doc) return { ops: [], hooksJson: null, catalogJson: null };
  const ops = [];
  if (!fs.existsSync(hooksSrc)) {
    return { ops, hooksJson: serialize(doc), catalogJson: serialize(catalogFromHookMap(hookMap)) };
  }
  for (const name of fs.readdirSync(hooksSrc).filter(file => file.endsWith('.js')).sort()) {
    ops.push(createOp(path.join(hooksSrc, name), path.join('hooks', name)));
  }
  return { ops, hooksJson: serialize(doc), catalogJson: serialize(catalogFromHookMap(hookMap)) };
}

// ---------------------------------------------------------------------------
// script require-closure

const SCRIPT_REF_RE = /(?:^|[\s"'`(=])((?:\.{1,2}\/)?scripts\/[\w@+.,~/-]+\.(?:js|cjs|mjs))\b/gm;
const SHELL_ROOT_SCRIPT_RE = new RegExp(
  `(?:\\$(?:ECC_ROOT|PLUGIN_ROOT)|${T.PLUGIN_ROOT_SHELL_PATTERN})\\/(scripts\\/[\\w@+.,~/-]+\\.(?:js|cjs|mjs|py|sh))`,
  'g'
);
const CONCAT_REQUIRE_RE = /require\(\s*_r\s*\+\s*['"]\/(scripts\/[\w@+.,~/-]+)['"]\s*\)/g;
const REQUIRE_RE = /require\(\s*['"`]([^'"`]+)['"`]\s*\)/g;

function resolveRepoScript(rel) {
  const relPosix = String(rel).replace(/\\/g, '/').replace(/^\.\//, '');
  if (relPosix.startsWith('../')) return null;
  const abs = path.join(REPO_ROOT, relPosix);
  const candidates = [abs];
  if (!/\.(?:js|cjs|mjs|py|sh|json)$/.test(relPosix)) {
    candidates.push(`${abs}.js`, `${abs}.cjs`, `${abs}.mjs`, path.join(abs, 'index.js'));
  }
  for (const candidate of candidates) {
    if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
      return T.toPosix(path.relative(REPO_ROOT, candidate));
    }
  }
  return relPosix;
}

function extractScriptRefs(content) {
  const refs = new Set();
  const add = rel => {
    const resolved = resolveRepoScript(rel);
    if (resolved) refs.add(resolved);
  };
  let m;
  SCRIPT_REF_RE.lastIndex = 0;
  while ((m = SCRIPT_REF_RE.exec(content)) !== null) {
    let ref = m[1];
    if (ref.startsWith('./')) ref = ref.slice(2);
    if (ref.startsWith('../')) continue;
    add(ref);
  }
  SHELL_ROOT_SCRIPT_RE.lastIndex = 0;
  while ((m = SHELL_ROOT_SCRIPT_RE.exec(content)) !== null) add(m[1]);
  CONCAT_REQUIRE_RE.lastIndex = 0;
  while ((m = CONCAT_REQUIRE_RE.exec(content)) !== null) add(m[1]);
  return refs;
}

function resolveRequire(fromFile, spec) {
  if (!spec.startsWith('./') && !spec.startsWith('../')) return null; // package or builtin
  const base = path.resolve(path.dirname(fromFile), spec);
  const candidates = [base, `${base}.js`, `${base}.cjs`, `${base}.mjs`, `${base}.json`, path.join(base, 'index.js')];
  for (const c of candidates) {
    if (fs.existsSync(c) && fs.statSync(c).isFile()) return c;
  }
  return null;
}

function exclusionMatcher(scriptPatterns) {
  const regexes = Object.keys(scriptPatterns).map(pattern => ({
    pattern,
    reason: scriptPatterns[pattern],
    re: new RegExp(`^${pattern.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*')}$`),
  }));
  return rel => regexes.find(r => r.re.test(rel)) || null;
}

const KEPT_OUT_RE = /^(?:scripts\/(?:build-opencode|build-pi-core|grok-install|gemini-adapt-agents|qwen-adapt-agents)\.js|scripts\/codex(?:-git-hooks)?\/)/;

function blockedScriptReason(relRepo, matchesExclusion) {
  if (KEPT_OUT_RE.test(relRepo)) return 'platform script stays out of the Cursor plugin';
  const excluded = matchesExclusion(relRepo);
  return excluded ? excluded.reason : null;
}

function requireIsCaught(content, index) {
  const before = content.slice(Math.max(0, index - 500), index);
  const tryAt = before.lastIndexOf('try');
  if (tryAt < 0) return false;
  const between = before.slice(tryAt);
  if (!/try\s*\{/.test(between) || /catch\s*\(/.test(between)) return false;
  return /catch\s*\(/.test(content.slice(index, index + 500));
}

/** Relative require() targets that are not in `files`. A require inside try/catch may miss. */
function relativeRequireGaps(files) {
  const present = new Set(files.map(file => path.resolve(file)));
  const gaps = [];
  for (const file of present) {
    if (!/\.(?:js|cjs|mjs)$/.test(file)) continue;
    const content = fs.readFileSync(file, 'utf8');
    let match;
    REQUIRE_RE.lastIndex = 0;
    while ((match = REQUIRE_RE.exec(content)) !== null) {
      const spec = match[1];
      if (!spec.startsWith('./') && !spec.startsWith('../')) continue;
      if (requireIsCaught(content, match.index)) continue;
      const resolved = resolveRequire(file, spec);
      const key = resolved && path.resolve(resolved);
      if (!key || !present.has(key)) gaps.push(`${T.toPosix(file)} -> ${spec}`);
    }
  }
  return gaps.sort();
}

function commandClosureViolations(seeds, matchesExclusion) {
  const violations = [];
  for (const seed of seeds) {
    const seen = new Set();
    const queue = [path.resolve(seed)];
    while (queue.length) {
      const file = queue.shift();
      if (seen.has(file) || !fs.existsSync(file) || !/\.(?:js|cjs|mjs)$/.test(file)) continue;
      seen.add(file);
      const relRepo = T.toPosix(path.relative(REPO_ROOT, file));
      const reason = relRepo.startsWith('scripts/') ? blockedScriptReason(relRepo, matchesExclusion) : null;
      if (reason && file !== path.resolve(seed)) {
        violations.push({ seed: T.toPosix(path.relative(REPO_ROOT, seed)), blocked: relRepo, reason });
        continue;
      }
      const content = fs.readFileSync(file, 'utf8');
      let match;
      REQUIRE_RE.lastIndex = 0;
      while ((match = REQUIRE_RE.exec(content)) !== null) {
        const spec = match[1];
        if (!spec.startsWith('./') && !spec.startsWith('../')) continue;
        const resolved = resolveRequire(file, spec);
        if (resolved) queue.push(path.resolve(resolved));
      }
    }
  }
  return violations;
}

function applyScriptRewrites(content, rewrites) {
  return rewrites.reduce((out, rule) => {
    if (!rule.match || !out.includes(rule.match)) return out;
    if (rule.replaceEntireFile === true) return rule.replace;
    return out.split(rule.match).join(rule.replace);
  }, content);
}

function claudeScanExitCode(scanWarnings) {
  return scanWarnings && scanWarnings.length ? 1 : 0;
}

function finishBuild(report, out = console) {
  const warnings = report.warnings || [];
  if (warnings.length > 0) {
    for (const warning of warnings) out.error(warning);
    out.error(`everything-grok-build build failed: ${warnings.length} warning(s)`);
    return 1;
  }
  out.log('everything-grok-build build OK (phase 9: release)');
  return 0;
}

function packageEntryExists(entry, present) {
  const norm = String(entry).replace(/\\/g, '/').replace(/\/+$/, '');
  if (!norm || norm.split('/').includes('..')) return false;
  if (present.has(norm)) return true;
  const prefix = `${norm}/`;
  for (const rel of present) {
    if (rel.startsWith(prefix)) return true;
  }
  return false;
}

function packageCommandPaths(command) {
  const tokens = new Set();
  const text = String(command || '');
  const fileRe = /(?:^|[\s"'`=])((?:\.\/)?(?:[\w.+@-]+\/)+[\w.+@-]+\.[A-Za-z0-9]+)(?![\w/])/g;
  const dirRe = /(?:^|[\s"'`=])((?:\.\/)?(?:scripts|skills|tests|docker|docs|hooks|commands|rules|agents|src)\/[\w.+@/-]*)/g;
  for (const re of [fileRe, dirRe]) {
    re.lastIndex = 0;
    let match;
    while ((match = re.exec(text)) !== null) {
      const token = match[1].replace(/^\.\//, '').replace(/\/+$/, '');
      if (!token || token.includes('*') || token.split('/').includes('..')) continue;
      tokens.add(token);
    }
  }
  return [...tokens];
}

function packageTargetToken(value) {
  const text = String(value || '').trim();
  if (!text || /^[a-z][a-z0-9+.-]*:/i.test(text)) return '';
  const token = text.replace(/^\.\//, '').replace(/\/+$/, '');
  if (!token || token.includes('*') || token.split('/').includes('..')) return '';
  return token;
}

function filterPackageTarget(value, present) {
  if (typeof value === 'string') {
    const token = packageTargetToken(value);
    if (!token) return null;
    return packageEntryExists(token, present) ? value : null;
  }
  if (Array.isArray(value)) {
    const kept = value.map(item => filterPackageTarget(item, present)).filter(item => item !== null);
    return kept.length ? kept : null;
  }
  if (value && typeof value === 'object') {
    const out = {};
    for (const [key, child] of Object.entries(value)) {
      const kept = filterPackageTarget(child, present);
      if (kept !== null) out[key] = kept;
    }
    return Object.keys(out).length ? out : null;
  }
  return null;
}

function referencedNpmScripts(command) {
  const names = [];
  const re = /\b(?:npm|pnpm|yarn)\s+run\s+([A-Za-z0-9:_-]+)/g;
  let match;
  while ((match = re.exec(String(command))) !== null) names.push(match[1]);
  if (/\bnpm\s+test\b/.test(command)) names.push('test');
  return names;
}

function filterPackageScripts(scripts, present) {
  const next = {};
  for (const [name, command] of Object.entries(scripts)) {
    if (typeof command !== 'string') continue;
    // catalog.js reads the upstream repository catalog (README.md, AGENTS.md,
    // SOUL.md, .gemini, zh-CN docs, marketplace.json). Those files are not in
    // this plugin, so the script exits 1 from the bundle root. The file itself
    // can still be present because ecc-guide references it.
    if (name.startsWith('catalog:')) continue;
    const missing = packageCommandPaths(command).filter(token => !packageEntryExists(token, present));
    if (missing.length === 0) next[name] = command;
  }
  let changed = true;
  while (changed) {
    changed = false;
    for (const [name, command] of Object.entries(next)) {
      if (referencedNpmScripts(command).some(target => !Object.prototype.hasOwnProperty.call(next, target))) {
        delete next[name];
        changed = true;
      }
    }
  }
  return next;
}

function filterPackageJsonToBundle(text, present) {
  const pkg = JSON.parse(text);
  if (Array.isArray(pkg.files)) {
    pkg.files = pkg.files.filter(entry => packageEntryExists(entry, present));
  }
  for (const key of ['main', 'types']) {
    if (typeof pkg[key] !== 'string') continue;
    if (filterPackageTarget(pkg[key], present) === null) delete pkg[key];
  }
  if (pkg.exports && typeof pkg.exports === 'object') {
    const exportsField = filterPackageTarget(pkg.exports, present);
    if (exportsField) pkg.exports = exportsField;
    else delete pkg.exports;
  }
  if (pkg.bin && typeof pkg.bin === 'object') {
    const bin = {};
    for (const [name, target] of Object.entries(pkg.bin)) {
      if (typeof target === 'string' && filterPackageTarget(target, present) !== null) bin[name] = target;
    }
    if (Object.keys(bin).length) pkg.bin = bin;
    else delete pkg.bin;
  } else if (typeof pkg.bin === 'string' && filterPackageTarget(pkg.bin, present) === null) {
    delete pkg.bin;
  }
  if (pkg.scripts && typeof pkg.scripts === 'object') {
    pkg.scripts = filterPackageScripts(pkg.scripts, present);
  }
  if (pkg.pi && typeof pkg.pi === 'object') {
    const pi = filterPackageTarget(pkg.pi, present);
    if (pi) pkg.pi = pi;
    else delete pkg.pi;
  }
  return `${JSON.stringify(pkg, null, 2)}\n`;
}

function sanitizeBundledPackageJson(text, exclusions) {
  const pkg = JSON.parse(text);
  const skillNames = Object.keys((exclusions && exclusions.skills) || {});
  const scriptKeys = Object.keys((exclusions && exclusions.scripts) || {});
  const platformKeys = Object.keys((exclusions && exclusions.platformDirs) || {});
  const ruleKeys = Object.keys((exclusions && exclusions.rules) || {});
  const bannedChain = ['validate-skill-host-compat.js', 'scripts/claw.js'];
  const listed = entry => {
    const norm = String(entry).replace(/\\/g, '/');
    const trimmed = norm.replace(/\/+$/, '');
    if (skillNames.some(name => trimmed === `skills/${name}` || norm.startsWith(`skills/${name}/`))) return true;
    if (scriptKeys.some(key => {
      const pattern = key.replace(/\\/g, '/').replace(/\/+$/, '');
      if (pattern.includes('*')) {
        const prefix = pattern.slice(0, pattern.indexOf('*'));
        return norm.startsWith(prefix);
      }
      return trimmed === pattern || norm.startsWith(`${pattern}/`);
    })) return true;
    if (platformKeys.some(key => {
      const pattern = key.replace(/\\/g, '/').replace(/\/+$/, '');
      return trimmed === pattern || norm.startsWith(`${pattern}/`);
    })) return true;
    if (ruleKeys.some(key => trimmed === key.replace(/\\/g, '/').replace(/\/+$/, ''))) return true;
    if (norm.includes('validate-skill-host-compat.js') || trimmed === 'scripts/claw.js') return true;
    return false;
  };
  if (Array.isArray(pkg.files)) pkg.files = pkg.files.filter(entry => !listed(entry));
  if (pkg.scripts && typeof pkg.scripts === 'object') {
    delete pkg.scripts.claw;
    delete pkg.scripts.welcome;
    // eslint.config.* is not bundled; ESLint 9+ exits immediately without it.
    delete pkg.scripts.lint;
    for (const key of ['test', 'test:validators']) {
      if (typeof pkg.scripts[key] !== 'string') continue;
      pkg.scripts[key] = pkg.scripts[key]
        .split(' && ')
        .map(part => part.trim())
        .filter(part => !bannedChain.some(banned => part.includes(banned)))
        .join(' && ');
    }
  }
  return `${JSON.stringify(pkg, null, 2)}\n`;
}

function collectScripts(seedFiles, warnings, exclusions, scriptRewrites, compiledRules) {
  const scriptsRoot = path.join(REPO_ROOT, 'scripts');
  const included = new Map(); // absPath -> rel posix under scripts/
  const externalDeps = new Set();
  const skipped = [];
  const matchesExclusion = exclusionMatcher(exclusions.scripts || {});
  const queue = [];
  const walked = new Set();

  const enqueue = abs => {
    if (walked.has(abs)) return;
    walked.add(abs);
    const relRepo = T.toPosix(path.relative(REPO_ROOT, abs));
    if (relRepo === 'package.json') {
      // version reads (plan-canvas.js, terminal-welcome.js) resolve to the
      // plugin root - harmless, ship it.
      included.set(abs, 'package.json');
      queue.push(abs);
      return;
    }
    if (relRepo.startsWith('cursor-plugin/')) {
      // hook entry points are already shipped under hooks/; still walk their
      // requires so phase-6 dispatcher dependencies are bundled.
      queue.push(abs);
      return;
    }
    const rel = T.toPosix(path.relative(scriptsRoot, abs));
    if (rel.startsWith('..') || path.isAbsolute(rel)) {
      warnings.push(`script outside scripts/ is not bundled: ${relRepo}`);
      return;
    }
    const reason = blockedScriptReason(relRepo, matchesExclusion);
    if (reason) {
      skipped.push({ path: relRepo, reason });
      return;
    }
    if (included.has(abs)) return;
    included.set(abs, rel);
    queue.push(abs);
  };

  for (const seed of seedFiles) {
    if (fs.existsSync(seed)) enqueue(seed);
  }

  while (queue.length) {
    const file = queue.shift();
    if (!/\.(js|cjs|mjs)$/.test(file)) continue; // .json and assets: copied, not parsed
    const content = fs.readFileSync(file, 'utf8');
    let m;
    REQUIRE_RE.lastIndex = 0;
    while ((m = REQUIRE_RE.exec(content)) !== null) {
      const spec = m[1];
      if (!spec.startsWith('./') && !spec.startsWith('../')) {
        const pkg = spec.startsWith('node:') ? spec : spec.split('/')[0];
        if (!BUILTINS.has(spec) && !BUILTINS.has(pkg)) externalDeps.add(pkg);
        continue;
      }
      const resolved = resolveRequire(file, spec);
      if (!resolved) {
        warnings.push(`unresolved require '${spec}' in ${T.toPosix(path.relative(REPO_ROOT, file))}`);
        continue;
      }
      enqueue(resolved);
    }
    // path.join(__dirname, 'sibling.js') is a launch path require() does not see.
    const SAME_DIR_JOIN_RE = /path\.join\(\s*__dirname\s*,\s*['"]([^'"/]+\.(?:js|cjs|mjs|sh|py))['"]\s*\)/g;
    SAME_DIR_JOIN_RE.lastIndex = 0;
    while ((m = SAME_DIR_JOIN_RE.exec(content)) !== null) {
      const sibling = path.join(path.dirname(file), m[1]);
      if (fs.existsSync(sibling) && fs.statSync(sibling).isFile()) enqueue(sibling);
    }
  }

  const ops = [...included.entries()]
    .map(([abs, rel]) => {
      const repoRel = rel === 'package.json' ? 'package.json' : `scripts/${rel}`;
      const fileRewrites = (scriptRewrites || []).filter(rule => rule.file === repoRel);
      const raw = fileRewrites.length ? fs.readFileSync(abs, 'utf8') : '';
      for (const rule of fileRewrites) {
        if (!raw.includes(rule.match)) warnings.push(`script rewrite '${rule.id}' did not match ${repoRel}`);
      }
      const transform = () => {
        const text = fs.readFileSync(abs, 'utf8');
        const rewritten = fileRewrites.length ? applyScriptRewrites(text, fileRewrites) : text;
        const marked = S.applyMarkedRules(rewritten, compiledRules);
        return rel === 'package.json' ? sanitizeBundledPackageJson(marked, exclusions) : marked;
      };
      return createOp(abs, rel === 'package.json' ? 'package.json' : path.join('scripts', rel), transform);
    })
    .sort((a, b) => a.destRel.localeCompare(b.destRel));
  return { ops, files: [...included.values()].sort(), externalDeps: [...externalDeps].sort(), skipped, absPaths: [...included.keys()] };
}

// ---------------------------------------------------------------------------
// main build

function build() {
  const exclusions = readJson('cursor-plugin/maps/exclusions.json');
  const hookMap = loadHookMap();
  const template = readJson('cursor-plugin/plugin.template.json');
  const composition = resolveComposition();

  const warnings = [];
  const skipped = [];

  // phase 3: agent-names.json (deterministic regeneration; `changed` flags
  // upstream drift to be reviewed and committed, PLAN.md section 10)
  const nameMapResult = N.writeAgentNameMap(REPO_ROOT);
  const nameMap = nameMapResult.agents;
  const agentRefs = createAgentRefTransform(nameMap);

  const ruleRefs = R.createRuleRefTransform(R.listRuleNamespaces(REPO_ROOT));
  const pathMap = S.loadPathMap(REPO_ROOT);
  for (const rule of pathMap.scriptRewrites || []) {
    if (!rule.file || !rule.file.startsWith('skills/')) continue;
    const abs = path.join(REPO_ROOT, rule.file);
    const raw = fs.existsSync(abs) ? fs.readFileSync(abs, 'utf8') : '';
    if (!raw.includes(rule.match)) warnings.push(`script rewrite '${rule.id}' did not match ${rule.file}`);
  }
  const namespaces = R.listRuleNamespaces(REPO_ROOT);
  const contextIds = fs.readdirSync(path.join(REPO_ROOT, 'contexts'))
    .filter(f => f.endsWith('.md')).map(f => `ecc-context-${f.slice(0, -3)}`);
  const builtSkills = new Set([
    ...[...composition.skillSet].filter(s => !exclusions.skills[s]),
    ...contextIds,
  ]);
  const compiledRules = S.compilePathRules(pathMap, builtSkills);
  const rules = collectRules(warnings, agentRefs, compiledRules, {
    exclusions,
    ruleOverrides: pathMap.ruleOverrides || {},
  });
  const agents = collectAgents(warnings, ruleRefs, agentRefs, nameMap, pathMap.agentOverrides, compiledRules);

  // phase 4: skill transform (path-map, frontmatter allowlist, ecc-* refs)
  const namespaceGlobs = S.collectNamespaceGlobs(REPO_ROOT);
  for (const alias of [...Object.keys(S.SKILL_PATH_EXACT), ...Object.keys(S.SKILL_PATH_PREFIX)]) {
    const hit = [...builtSkills].some(s => s === alias || s.startsWith(alias));
    if (!hit) warnings.push(`skills: path alias '${alias}' matches no included skill (upstream drift?)`);
  }
  const skillTransform = S.createSkillTransform({
    pathMap,
    builtSkills,
    namespaceGlobs,
    namespaces,
    ruleRefs,
    agentRefs,
  });
  const codeRewriter = S.createSkillCodeRewriter({ pathMap, builtSkills });
  const skills = collectSkills(composition.skillSet, exclusions, skillTransform, codeRewriter);
  const contexts = collectContexts();
  const { commands, commandStats, renames: commandRenames } = prepareCommands({
    pathMap,
    builtSkills,
    ruleRefs,
    agentRefs,
    commandExclusions: exclusions.commands || {},
  });
  const builtinSlash = C.createBuiltinSlashRewriter(commandRenames);
  const hooks = collectHooks(hookMap);
  skipped.push(...rules.skipped, ...skills.skipped, ...(commands.skipped || []));

  // script refs from included markdown (roots 2-4) + hook entry points (root 1)
  const seedFiles = new Set();
  const commandScriptSeeds = new Set();
  for (const op of [...skills.ops, ...commands.ops]) {
    if (!op.srcAbs.endsWith('.md')) continue;
    const seedText = op.rendered != null ? op.rendered : markdownSeedText(op.srcAbs);
    for (const ref of extractScriptRefs(seedText)) {
      const abs = path.resolve(REPO_ROOT, ref);
      seedFiles.add(abs);
      if (op.rendered != null) commandScriptSeeds.add(abs);
    }
  }
  for (const f of fs.readdirSync(path.join(REPO_ROOT, 'agents')).filter(f => f.endsWith('.md')).sort()) {
    for (const ref of extractScriptRefs(fs.readFileSync(path.join(REPO_ROOT, 'agents', f), 'utf8'))) {
      seedFiles.add(path.join(REPO_ROOT, ref));
    }
  }
  for (const op of hooks.ops) seedFiles.add(op.srcAbs);
  const seedList = [...seedFiles]
    .map(f => T.toPosix(path.relative(REPO_ROOT, f)))
    .sort();

  const closureViolations = commandClosureViolations([...commandScriptSeeds], exclusionMatcher(exclusions.scripts || {}));
  if (closureViolations.length) {
    const lines = closureViolations.map(item => `  ${item.seed} -> ${item.blocked} (${item.reason})`);
    throw new Error(`Command scripts require excluded modules:\n${lines.join('\n')}`);
  }
  const scripts = collectScripts([...seedFiles], warnings, exclusions, pathMap.scriptRewrites, compiledRules);
  skipped.push(...scripts.skipped);
  const requireGaps = relativeRequireGaps(scripts.absPaths);
  if (requireGaps.length) {
    throw new Error(`Bundled scripts require modules that are not in the build:\n${requireGaps.join('\n')}`);
  }

  // mcp.json: MCP_ALLOWLIST only. An empty allowlist omits mcp.json and the
  // manifest mcpServers path. selectPluginMcpServers accepts only a canonical
  // https url (raw string === new URL(url).href; no userinfo, query, fragment,
  // command, args, env, or headers). Stdio is not allowed. validateMcp checks
  // undeclared ${VAR} names only.
  const mcpSelected = selectPluginMcpServers(loadPluginMcpCatalog(REPO_ROOT), MCP_ALLOWLIST);
  const mcpJson = Object.keys(mcpSelected.mcpServers).length === 0
    ? null
    : `${JSON.stringify(mcpSelected, null, 2)}\n`;
  const manifest = { ...template };
  if (!mcpJson) delete manifest.mcpServers;
  // Empty entries: omit the field so the host does not autodiscover hooks/hooks.json.
  if (!hooks.hooksJson) delete manifest.hooks;

  const skillsCount = skills.included.length + contexts.ops.length;
  const renderReadme = (content) => String(content)
    .replace(/\{\{RULES_COUNT\}\}/g, String(rules.ops.length))
    .replace(/\{\{AGENTS_COUNT\}\}/g, String(agents.ops.length))
    .replace(/\{\{SKILLS_COUNT\}\}/g, String(skillsCount))
    .replace(/\{\{COMMANDS_TOTAL\}\}/g, String(commands.ops.length))
    .replace(/\{\{COMMANDS_UPSTREAM\}\}/g, String(commands.upstreamCount))
    .replace(/\{\{COMMANDS_OVERRIDES\}\}/g, String(commands.overrideNames.length))
    .replace(/\{\{SCRIPTS_COUNT\}\}/g, String(scripts.files.length))
    .replace(/\{\{HOOKS_EVENTS\}\}/g, String(hooks.hooksJson ? Object.keys(JSON.parse(hooks.hooksJson).hooks).length : 0));

  // static files
  const staticOps = [
    createOp(path.join(REPO_ROOT, 'LICENSE'), 'LICENSE'),
    createOp(path.join(LAYER_ROOT, 'README.template.md'), 'README.md', renderReadme),
    createOp(path.join(LAYER_ROOT, 'CHANGELOG.template.md'), 'CHANGELOG.md'),
    createOp(path.join(LAYER_ROOT, 'assets', 'logo.svg'), path.join('assets', 'logo.svg')),
  ];

  const allOps = [...rules.ops, ...agents.ops, ...skills.ops, ...contexts.ops, ...commands.ops, ...hooks.ops, ...scripts.ops, ...staticOps]
    .sort((a, b) => a.destRel.localeCompare(b.destRel));

  const present = new Set(allOps.map(op => T.toPosix(op.destRel)));
  present.add('.cursor-plugin/plugin.json');
  present.add('.cursor-plugin/marketplace.json');
  if (hooks.hooksJson) present.add('hooks/hooks.json');
  if (hooks.catalogJson) present.add('hooks/catalog.json');
  if (mcpJson) present.add('mcp.json');
  for (const op of allOps) {
    if (T.toPosix(op.destRel) !== 'package.json' || typeof op.transform !== 'function') continue;
    const inner = op.transform;
    op.transform = () => filterPackageJsonToBundle(inner(), present);
  }

  // Replace the bundle so a previous hooks/hooks.json cannot survive an empty entries map.
  fs.rmSync(OUT_ROOT, { recursive: true, force: true });
  const legacyRoot = path.join(REPO_ROOT, 'build', 'cursor-plugin', 'ecc-cursor');
  if (path.resolve(OUT_ROOT) !== path.resolve(legacyRoot)) {
    fs.rmSync(legacyRoot, { recursive: true, force: true });
  }
  fs.mkdirSync(OUT_ROOT, { recursive: true });
  let bytes = 0;
  for (const op of allOps) {
    const dest = path.join(OUT_ROOT, op.destRel);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    let content = op.transform ? op.transform(fs.readFileSync(op.srcAbs, 'utf8')) : fs.readFileSync(op.srcAbs);
    if (typeof content === 'string' && /\.(md|mdc)$/i.test(op.destRel)) {
      content = builtinSlash(content).content;
      if (T.toPosix(op.destRel) === 'commands/ecc-memory.md') {
        content = content.split('`/ecc-memory` (alias `/mem`)').join('the built-in memories command (alias `/mem`)');
      }
    }
    fs.writeFileSync(dest, content);
    bytes += typeof content === 'string' ? Buffer.byteLength(content) : content.length;
  }
  const writeRaw = (rel, content) => {
    const dest = path.join(OUT_ROOT, rel);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest, content);
    bytes += Buffer.byteLength(content);
  };
  writeRaw(path.join('.cursor-plugin', 'plugin.json'), `${JSON.stringify(manifest, null, 2)}\n`);
  if (hooks.hooksJson) writeRaw(path.join('hooks', 'hooks.json'), hooks.hooksJson);
  if (hooks.catalogJson) writeRaw(path.join('hooks', 'catalog.json'), hooks.catalogJson);
  if (mcpJson) writeRaw('mcp.json', mcpJson);

  const rebrand = rebrandBundle(OUT_ROOT);
  const marketplace = readJson('cursor-plugin/marketplace.template.json');
  writeRaw(path.join('.cursor-plugin', 'marketplace.json'), `${JSON.stringify(marketplace, null, 2)}\n`);
  applyForeignCleanup(OUT_ROOT);

  const claudeScan = scanClaudeBundle(OUT_ROOT, readJson('cursor-plugin/maps/claude-bundle-allowlist.json'));
  warnings.push(...claudeScan.warnings);
  const barePluginRootWarnings = scanBarePluginRoot(OUT_ROOT);
  warnings.push(...barePluginRootWarnings);
  const markdownFenceWarnings = scanUnbalancedMarkdownFences(OUT_ROOT);
  warnings.push(...markdownFenceWarnings);

  const rawFiles = 2 + (hooks.hooksJson ? 1 : 0) + (hooks.catalogJson ? 1 : 0) + (mcpJson ? 1 : 0);
  const totalFiles = allOps.length + rawFiles;
  const hookDoc = hooks.hooksJson ? JSON.parse(hooks.hooksJson) : null;
  const hookEvents = hookDoc ? Object.keys(hookDoc.hooks).length : 0;
  const hookEntries = hookDoc
    ? Object.keys(hookDoc.hooks).reduce((count, event) => count + hookDoc.hooks[event].length, 0)
    : 0;

  const platformDirsPresent = Object.keys(exclusions.platformDirs)
    .filter(d => fs.existsSync(path.join(REPO_ROOT, d)))
    .sort();

  const report = {
    phase: 9,
    plugin: 'everything-grok-build',
    profile: 'full',
    modules: {
      included: composition.fullModules,
      notInProfile: composition.notInProfile,
      targetOverrides: Object.fromEntries(Object.entries(composition.overrides).map(([k, v]) => [k, { addTargets: v.addTargets || [] }])),
    },
    counts: {
      rules: rules.ops.length,
      agents: agents.ops.length,
      skills: skills.included.length + contexts.ops.length,
      commands: { upstream: commands.upstreamCount, overrides: commands.overrideNames.length, total: commands.ops.length },
      hooks: { events: hookEvents, entries: hookEntries },
      scripts: scripts.files.length,
      files: totalFiles,
      bytes,
    },
    rules: {
      total: rules.stats.total,
      withNativeFrontmatter: rules.stats.native,
      fromUpstream: rules.stats.upstream,
      alwaysApplyTrue: rules.stats.alwaysApplyTrue,
      withGlobs: rules.stats.withGlobs,
      withoutSourceFrontmatter: rules.stats.withoutSourceFrontmatter,
      renamedAgentRefs: rules.stats.renamedAgentRefs,
      renamedAgentRefsStructured: rules.stats.renamedAgentRefsStructured,
    },
    contextSkills: contexts.ids.map(id => `egb-context-${id}`).sort(),
    rebrand: {
      renamed: rebrand.renamed.length,
      rewritten: rebrand.rewritten.length,
    },
    skills: {
      total: skills.included.length,
      transformed: skills.changedSkills.size,
      pathRewrites: skills.stats.pathRewrites,
      toolTokens: skills.stats.toolTokens,
      overridesApplied: skills.stats.overridesApplied,
      droppedKeys: skills.stats.droppedKeys,
      allowedToolsRestated: skills.stats.allowedToolsRestated,
      pathsAdded: skills.stats.pathsAdded,
      langSkillsWithPaths: skills.pathSkills.size,
      langSkillNames: [...skills.pathSkills].sort(),
      agentRefsRenamed: skills.stats.agentRefsRenamed,
      agentRefsStructured: skills.stats.agentRefsStructured,
      mcpNeutralized: skills.stats.mcpNeutralized,
      argumentsRewritten: skills.stats.argumentsRewritten,
      pathMapRules: pathMap.rules.length,
      allowlisted: Object.keys(pathMap.claudeAllowlist || {}).sort(),
    },
    agents: {
      total: agents.stats.total,
      readonly: agents.stats.readonly,
      readonlyAgents: agents.stats.readonlyAgents,
      mcpServers: agents.stats.mcpServers,
      modelTiers: agents.stats.modelTiers,
      renamedRefs: agents.stats.renamedRefs,
      renamedRefsStructured: agents.stats.structuredRefs,
      nameMapChanged: nameMapResult.changed,
    },
    commands: {
      upstream: commands.upstreamCount,
      overrides: commands.overrideNames.length,
      total: commands.ops.length,
      transformed: commands.changed.size,
      pathRewrites: commandStats.pathRewrites,
      toolTokens: commandStats.toolTokens,
      overridesApplied: commandStats.overridesApplied,
      droppedKeys: commandStats.droppedKeys,
      argumentHintsFolded: commandStats.argumentHintsFolded,
      argumentsRewritten: commandStats.argumentsRewritten,
      agentRefsRenamed: commandStats.agentRefsRenamed,
      agentRefsStructured: commandStats.agentRefsStructured,
      mcpNeutralized: commandStats.mcpNeutralized,
      slashRewrites: commandStats.slashRewrites,
      allowedToolsRestated: commandStats.allowedToolsRestated,
      collisions: commands.collisions,
      bodiesReplaced: [...commands.bodiesReplaced].sort(),
      legacyShims: commands.overrideNames.map(name => name.replace(/\.md$/, '')).sort(),
    },
    excluded: {
      skills: Object.fromEntries(Object.entries(exclusions.skills).sort((a, b) => a[0].localeCompare(b[0]))),
      commands: Object.fromEntries(Object.entries(exclusions.commands || {}).sort((a, b) => a[0].localeCompare(b[0]))),
      rules: Object.fromEntries(Object.entries(exclusions.rules || {}).sort((a, b) => a[0].localeCompare(b[0]))),
      platformDirsPresent,
      scripts: Object.keys(exclusions.scripts).sort(),
    },
    skipped: skipped.sort((a, b) => a.path.localeCompare(b.path)),
    scriptClosure: {
      roots: ['hooks entry points', 'skill markdown refs', 'command markdown refs', 'agent markdown refs'],
      seeds: seedList,
      files: scripts.files,
      externalDeps: scripts.externalDeps,
    },
    warnings: warnings.sort(),
    claudeScanWarnings: claudeScan.warnings.length,
  };

  if (WRITE_REPORT) {
    fs.mkdirSync(path.dirname(REPORT_PATH), { recursive: true });
    fs.writeFileSync(REPORT_PATH, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
  }
  return report;
}

function printHelp() {
  console.log(`Usage: node scripts/cursor-plugin/build.js [--out <plugin-dir>]

Build the everything-grok-build plugin bundle.

Options:
  --out <dir>    Write the plugin bundle to <dir> (default: build/cursor-plugin/everything-grok-build)
  -h, --help     Show this help

Examples:
  node scripts/cursor-plugin/build.js
  node scripts/cursor-plugin/build.js --out /tmp/ecc-repro-example
`);
}

function parseBuildArgv(argv) {
  const args = { help: false, out: null };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--help' || a === '-h') args.help = true;
    else if (a === '--out') {
      const value = argv[++i];
      if (!value) throw new Error('Missing --out value');
      args.out = value;
    } else if (typeof a === 'string' && a.startsWith('--out=')) {
      const value = a.slice('--out='.length);
      if (!value) throw new Error('Missing --out value');
      args.out = value;
    } else {
      throw new Error(`Unknown argument: ${a}`);
    }
  }
  return args;
}

if (require.main === module) {
  let parsed;
  try {
    parsed = parseBuildArgv(process.argv.slice(2));
  } catch (err) {
    console.error(String(err.message || err).split('\n')[0]);
    process.exit(1);
  }
  if (parsed.help) {
    printHelp();
    process.exit(0);
  }
  if (parsed.out) {
    OUT_ROOT = path.resolve(parsed.out);
    WRITE_REPORT = false;
  }
  const report = build();
  const code = finishBuild(report);
  if (code !== 0) process.exit(code);
  const c = report.counts;
  const agentRefTotal = report.rules.renamedAgentRefs + report.agents.renamedRefs + report.skills.agentRefsRenamed + report.commands.agentRefsRenamed;
  const agentRefStructured = report.rules.renamedAgentRefsStructured + report.agents.renamedRefsStructured + report.skills.agentRefsStructured + report.commands.agentRefsStructured;
  console.log(`  rules:    ${c.rules} (native frontmatter: ${report.rules.withNativeFrontmatter}/${report.rules.total}, alwaysApply true: ${report.rules.alwaysApplyTrue}, agent refs renamed: ${report.rules.renamedAgentRefs}, structured: ${report.rules.renamedAgentRefsStructured})`);
  console.log(`  agents:   ${c.agents} (readonly: ${report.agents.readonly}, agent refs renamed: ${report.agents.renamedRefs}, structured: ${report.agents.renamedRefsStructured}, name map ${report.agents.nameMapChanged ? 'UPDATED' : 'unchanged'})`);
  console.log(`  skills:   ${c.skills} (${report.contextSkills.length} context skills; transformed ${report.skills.transformed}, path rewrites ${report.skills.pathRewrites}, agent refs renamed ${report.skills.agentRefsRenamed}, structured ${report.skills.agentRefsStructured}, lang skills with paths ${report.skills.langSkillsWithPaths})`);
  console.log(`  commands: ${c.commands.total} (upstream ${c.commands.upstream} + overrides ${c.commands.overrides}; transformed ${report.commands.transformed}, path rewrites ${report.commands.pathRewrites}, agent refs ${report.commands.agentRefsRenamed}, structured ${report.commands.agentRefsStructured}, collisions ${report.commands.collisions.length}, arguments ${report.commands.argumentsRewritten})`);
  console.log(`  agent refs renamed: ${agentRefTotal} (structured contexts: ${agentRefStructured})`);
  console.log(`  hooks:    ${c.hooks.events} events, ${c.hooks.entries} entries`);
  console.log(`  scripts:  ${c.scripts} (require-closure, ${report.scriptClosure.seeds.length} seeds)`);
  console.log(`  files:    ${c.files}, ${(c.bytes / 1024 / 1024).toFixed(2)} MiB`);
  console.log(`  warnings: ${report.warnings.length}`);
  console.log(`  -> ${path.relative(REPO_ROOT, OUT_ROOT)}`);
  console.log(`  report -> ${path.relative(REPO_ROOT, REPORT_PATH)}`);
}

module.exports = {
  build,
  extractScriptRefs,
  relativeRequireGaps,
  collectHooks,
  claudeScanExitCode,
  finishBuild,
  sanitizeBundledPackageJson,
  filterPackageJsonToBundle,
  packageEntryExists,
  packageCommandPaths,
  OUT_ROOT,
  REPORT_PATH,
  REPO_ROOT,
};
