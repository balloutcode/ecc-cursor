#!/usr/bin/env node
'use strict';

/**
 * Link integrity checker for the ecc-cursor build (phase 5: fail mode).
 *
 * Scans every markdown component of the built plugin and reports references
 * to agents / skills / commands / rules / scripts that exist in the upstream
 * repo but are MISSING from the build. Exit code is 1 when any target is
 * broken. Pass --warn to keep the phase-1..4 exit-0 behaviour.
 *
 * Agent references are ecc-<id> only. Bare names are prose: the skill and
 * command transforms rename real references, so a bare token is not a link.
 * An ecc-<id> token resolves iff that exact agent is built.
 *
 * A command stem that collides with a skill is shipped as ecc-<stem>. A
 * remaining /<stem> or bare <stem> token is the skill, which still exists,
 * and is not reported. A slash or token that matches neither the built
 * command, the renamed command, nor a built skill is broken.
 */

const fs = require('fs');
const path = require('path');
const T = require('../lib/cursor-plugin/transforms');
const { loadAgentNameMap } = require('../lib/cursor-plugin/agent-names');

const REPO_ROOT = path.resolve(__dirname, '..', '..');
const PLUGIN_ROOT = path.join(REPO_ROOT, 'build', 'cursor-plugin', 'everything-grok-build');

function namesOf(dir, map) {
  if (!fs.existsSync(dir)) return new Set();
  return new Set(fs.readdirSync(dir).map(map).filter(Boolean));
}

function collectMarkdown(root) {
  const out = [];
  const walk = d => {
    if (!fs.existsSync(d)) return;
    for (const e of fs.readdirSync(d, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const full = path.join(d, e.name);
      if (e.isDirectory()) walk(full);
      else if (e.isFile() && /\.(md|mdc)$/.test(e.name)) out.push(full);
    }
  };
  walk(root);
  return out;
}

function tokenize(content) {
  return new Set(content.split(/[^a-z0-9-]+/i).filter(Boolean));
}

const SCRIPT_REF_RE = /(?:^|[\s"'`(=])((?:\.{1,2}\/)?scripts\/[\w@+.,~/-]+\.(?:js|cjs|mjs|py|sh))\b/gm;
const PLUGIN_SKILL_SCRIPT_RE = new RegExp(
  `${T.PLUGIN_ROOT_SHELL_PATTERN}\\/skills\\/([a-z0-9-]+)\\/(scripts\\/[\\w@+.,~/-]+\\.(?:js|cjs|mjs|py|sh))`,
  'g'
);
const SHELL_VAR_SCRIPT_RE = new RegExp(
  `(?:\\$(ECC_ROOT|PLUGIN_ROOT)|${T.PLUGIN_ROOT_SHELL_PATTERN})\\/(scripts\\/[\\w@+.,~/-]+\\.(?:js|cjs|mjs|py|sh))`,
  'g'
);
const CONCAT_LIB_REQUIRE_RE = /require\(\s*_r\s*\+\s*['"]\/(scripts\/[\w@+.,~/-]+)['"]\s*\)/g;
const WORKFLOW_REF_RE = /(?<![\w.-])workflows\/([\w.-]+\.workflow\.js)\b/g;
const WORKFLOW_GLOB_RE = /(?<![\w.-])workflows\/\*\.workflow\.js\b/g;
const SLASH_REF_RE = /(?:^|[\s`"(])\/([a-z][a-z0-9-]{1,40})\b/gm;
// Rule references: upstream form rules/<ns>/<file>.md (resolves to the
// flattened <ns>-<file> name) and built form rules/<ns>-<file>.mdc.
// Lookbehind boundary: a preceding '/' is fine (../../rules/... links).
const RULE_NS_REF_RE = /(?<![\w-])rules\/([\w-]+)\/([\w-]+)\.md\b/gm;
const RULE_FLAT_REF_RE = /(?<![\w-])rules\/([\w-]+)\.mdc\b/gm;

function builtScriptExists(rel, builtScripts) {
  const candidates = [rel];
  if (!/\.(?:js|cjs|mjs|py|sh)$/.test(rel)) {
    candidates.push(`${rel}.js`, `${rel}.cjs`, `${rel}.mjs`, `${rel}/index.js`);
  }
  return candidates.some(candidate => builtScripts.has(candidate));
}

function missingWorkflowTargets(content, builtWorkflows) {
  const missing = [];
  const seen = new Set();
  WORKFLOW_REF_RE.lastIndex = 0;
  let match;
  while ((match = WORKFLOW_REF_RE.exec(content)) !== null) {
    const ref = `workflows/${match[1]}`;
    if (builtWorkflows.has(ref) || seen.has(ref)) continue;
    seen.add(ref);
    missing.push(ref);
  }
  WORKFLOW_GLOB_RE.lastIndex = 0;
  if (WORKFLOW_GLOB_RE.test(content) && builtWorkflows.size === 0 && !seen.has('workflows/*.workflow.js')) {
    missing.push('workflows/*.workflow.js');
  }
  return missing;
}

function collectBuiltWorkflows(root) {
  const found = new Set();
  const walk = dir => {
    if (!fs.existsSync(dir)) return;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile() && entry.name.endsWith('.workflow.js')) {
        found.add(T.toPosix(path.relative(root, full)));
      }
    }
  };
  walk(path.join(root, 'workflows'));
  return found;
}

function commandRenamedToSkill(name, ctx) {
  return ctx.builtSkills.has(name) && (ctx.builtCommands.has(`egb-${name}`) || ctx.builtCommands.has(`ecc-${name}`));
}

function commandRenamedAway(name, ctx) {
  return (ctx.builtCommands.has(`egb-${name}`) || ctx.builtCommands.has(`ecc-${name}`)) && !ctx.builtCommands.has(name);
}

function scanTokenRefs(tokens, file, ctx) {
  for (const eccName of ctx.eccAgentNames) {
    if (tokens.has(eccName) && !ctx.builtAgents.has(eccName)) ctx.add('agents', eccName, file);
  }
  for (const name of ctx.repoSkills) {
    if (tokens.has(name) && !ctx.builtSkills.has(name)) ctx.add('skills', name, file);
  }
  for (const name of ctx.repoCommands) {
    if (!tokens.has(name) || ctx.builtCommands.has(name)) continue;
    if (commandRenamedToSkill(name, ctx) || commandRenamedAway(name, ctx)) continue;
    ctx.add('commands', name, file);
  }
}

function scanPathRefs(content, file, ctx) {
  let m;
  SCRIPT_REF_RE.lastIndex = 0;
  while ((m = SCRIPT_REF_RE.exec(content)) !== null) {
    let ref = m[1];
    if (ref.startsWith('./')) ref = ref.slice(2);
    if (ref.startsWith('../')) {
      const abs = path.resolve(path.dirname(file), ref);
      const relToRoot = path.relative(PLUGIN_ROOT, abs);
      if (relToRoot.startsWith('..') || path.isAbsolute(relToRoot) || !fs.existsSync(abs)) {
        ctx.add('scripts', ref, file);
      }
      continue;
    }
    if (ctx.builtScripts.has(ref)) continue;
    // intra-skill reference: skills/<name>/ often ships its own scripts/
    // directory (e.g. story-lifecycle/scripts/ledger.js); phase 4 resolves
    // these against the skill folder before calling the link broken.
    const rel = T.toPosix(path.relative(PLUGIN_ROOT, file));
    if (rel.startsWith('skills/')) {
      const skillName = rel.split('/')[1];
      if (fs.existsSync(path.join(PLUGIN_ROOT, 'skills', skillName, ref))) continue;
    }
    ctx.add('scripts', ref, file);
  }

  const relFile = T.toPosix(path.relative(PLUGIN_ROOT, file));
  const inCommands = relFile.startsWith('commands/');
  SLASH_REF_RE.lastIndex = 0;
  while ((m = SLASH_REF_RE.exec(content)) !== null) {
    const name = m[1];
    if (!ctx.repoCommands.has(name) || ctx.builtCommands.has(name)) continue;
    // Inside commands, a collision slash (/plan-canvas, /ecc-guide) must
    // already have been rewritten to the plugin command name.
    if (inCommands && (ctx.builtCommands.has(`egb-${name}`) || ctx.builtCommands.has(`ecc-${name}`))) {
      ctx.add('commands', `/${name}`, file);
      continue;
    }
    if (commandRenamedToSkill(name, ctx)) continue;
    ctx.add('commands', `/${name}`, file);
  }

  PLUGIN_SKILL_SCRIPT_RE.lastIndex = 0;
  while ((m = PLUGIN_SKILL_SCRIPT_RE.exec(content)) !== null) {
    const skill = m[1];
    const relScript = m[2];
    if (!ctx.builtSkills.has(skill)) {
      ctx.add('skills', skill, file);
      continue;
    }
    if (!fs.existsSync(path.join(PLUGIN_ROOT, 'skills', skill, relScript))) {
      ctx.add('scripts', `${T.PLUGIN_ROOT_SHELL_RESOLVER}/skills/${skill}/${relScript}`, file);
    }
  }

  SHELL_VAR_SCRIPT_RE.lastIndex = 0;
  while ((m = SHELL_VAR_SCRIPT_RE.exec(content)) !== null) {
    const variable = m[1];
    const ref = m[2];
    const label = variable ? `$${variable}` : T.PLUGIN_ROOT_SHELL_RESOLVER;
    if (!builtScriptExists(ref, ctx.builtScripts)) ctx.add('scripts', `${label}/${ref}`, file);
  }

  CONCAT_LIB_REQUIRE_RE.lastIndex = 0;
  while ((m = CONCAT_LIB_REQUIRE_RE.exec(content)) !== null) {
    const ref = m[1];
    if (!builtScriptExists(ref, ctx.builtScripts)) ctx.add('scripts', `require(_r + '/${ref}')`, file);
  }

  RULE_NS_REF_RE.lastIndex = 0;
  while ((m = RULE_NS_REF_RE.exec(content)) !== null) {
    const flat = `${m[1]}-${m[2]}`;
    if (!ctx.builtRules.has(flat)) ctx.add('rules', `rules/${m[1]}/${m[2]}.md`, file);
  }
  RULE_FLAT_REF_RE.lastIndex = 0;
  while ((m = RULE_FLAT_REF_RE.exec(content)) !== null) {
    if (!ctx.builtRules.has(m[1])) ctx.add('rules', `rules/${m[1]}.mdc`, file);
  }

  for (const ref of missingWorkflowTargets(content, ctx.builtWorkflows)) {
    ctx.add('workflows', ref, file);
  }

  for (const hit of unresolvedRelativeLinks(content, file, PLUGIN_ROOT)) {
    ctx.add('links', `${hit.target} (line ${hit.line})`, file);
  }
}

/**
 * Markdown links whose target is relative and does not exist under root.
 * Relative means `./`, `../`, or a bare path like `name.md` / `dir/name.md`
 * (no scheme, no leading `/` or `#`). Fenced examples are not links in the
 * plugin. http(s), mailto, absolute paths, and bare anchors are skipped.
 */
function unresolvedRelativeLinks(content, fileAbs, root) {
  const missing = [];
  const lines = String(content).split('\n');
  const linkRe = /\[[^\]]*\]\(([^)\s]+)\)/g;
  let fenced = false;
  lines.forEach((line, index) => {
    if (/^\s*```/.test(line)) {
      fenced = !fenced;
      return;
    }
    if (fenced) return;
    linkRe.lastIndex = 0;
    let match;
    while ((match = linkRe.exec(line)) !== null) {
      let target = match[1].trim();
      if (target.startsWith('<') && target.endsWith('>')) target = target.slice(1, -1);
      const hash = target.search(/[?#]/);
      if (hash >= 0) target = target.slice(0, hash);
      // Skip empty, hash-only, scheme URLs, and absolute paths. Bare
      // name.md / dir/name.md are relative (resolved from the file's dir).
      if (!target || target.startsWith('#') || /^[a-z][a-z0-9+.-]*:/i.test(target)) continue;
      if (target.startsWith('/')) continue;
      const abs = path.resolve(path.dirname(fileAbs), target);
      const relToRoot = path.relative(root, abs);
      if (relToRoot.startsWith('..') || path.isAbsolute(relToRoot) || !fs.existsSync(abs)) {
        missing.push({ target, line: index + 1 });
      }
    }
  });
  return missing;
}

const COMMAND_LINE_RE = /(?:^|[^A-Za-z0-9_])(?:node|nodejs|bash|sh)\s|(?:^|[^A-Za-z0-9_])docker(?:\s+compose)?\s/;
const COMMAND_PATH_RE = /(?:^|[\s"'`=(])((?:\.\.\/|\.\/)*(?:scripts|examples|docker|tests)\/[A-Za-z0-9_@+.,~/-]*[A-Za-z0-9_@+-])/g;
const SPAWN_LINE_RE = /(?:spawn(?:Sync)?|execFile(?:Sync)?|execSync|subprocess(?:\.run)?|Popen|os\.system)\b/;
const QUOTED_PATH_RE = /['"]((?:scripts|examples|docker|tests)\/[^'"]+)['"]/g;
const JOIN_CALL_RE = /(?:^|[^\w.])(?:(?:os\.)?path\.join|path\.resolve)\s*\(/g;
const SCRIPT_SIBLING_EXT_RE = /\.(?:js|mjs|cjs|py|sh)$/i;
const OUTPUT_DIR_RE = /(?:^|\/)(?:dist|build|out|output|coverage|\.next|node_modules)(?:\/|$)/i;

function bundleRel(abs, root) {
  const rel = path.relative(root, abs);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return '';
  return T.toPosix(rel);
}

function isTrackedCommandPath(rel) {
  return /^(?:scripts|examples|docker|tests)\//.test(rel);
}

function commandTargetExists(rel, fileAbs, root) {
  const candidates = [
    path.join(root, rel),
    path.resolve(path.dirname(fileAbs), rel),
  ];
  const relFile = T.toPosix(path.relative(root, fileAbs));
  if (relFile.startsWith('skills/')) {
    candidates.push(path.join(root, 'skills', relFile.split('/')[1], rel));
  }
  return candidates.some(abs => bundleRel(abs, root) && fs.existsSync(abs));
}

function cleanCommandToken(raw) {
  const token = String(raw || '').replace(/[),.;:]+$/, '').replace(/^['"`]+|['"`]+$/g, '').replace(/\/+$/, '');
  if (!token || /[$*<>{}|`]/.test(token) || token.includes('*')) return '';
  return token;
}

function joinContinued(content) {
  return String(content).replace(/\\\r?\n/g, ' ');
}

/**
 * Paths scripts/…, examples/…, docker/…, and tests/… used as node, bash, sh,
 * or docker command arguments, plus path.join / spawn targets with those
 * prefixes. path.join(__dirname, 'file') is checked when that sibling is
 * absent. A path may live at the bundle root or, for a skill file, under
 * that skill.
 */
function missingCommandPaths(content, fileAbs, root) {
  const text = String(content);
  const missing = [];
  const seen = new Set();
  const add = (token, line, force = false) => {
    const key = `${token}@${line}`;
    if (!token || seen.has(key)) return;
    seen.add(key);
    if (!force && !isTrackedCommandPath(token)) return;
    if (commandTargetExists(token, fileAbs, root)) return;
    missing.push({ token, line });
  };

  const joined = joinContinued(text);
  joined.split('\n').forEach((line, index) => {
    const stripped = line.replace(/https?:\/\/\S+/g, '');
    if (!COMMAND_LINE_RE.test(stripped)) return;
    COMMAND_PATH_RE.lastIndex = 0;
    let match;
    while ((match = COMMAND_PATH_RE.exec(stripped)) !== null) {
      const token = cleanCommandToken(match[1]);
      if (!token) continue;
      if (token.split('/').includes('..')) {
        const abs = path.resolve(path.dirname(fileAbs), token);
        add(bundleRel(abs, root), index + 1);
        continue;
      }
      add(token.replace(/^\.\//, ''), index + 1);
    }
  });

  const lines = text.split('\n');
  lines.forEach((line, index) => {
    if (!SPAWN_LINE_RE.test(line)) return;
    QUOTED_PATH_RE.lastIndex = 0;
    let match;
    while ((match = QUOTED_PATH_RE.exec(line)) !== null) {
      const token = cleanCommandToken(match[1]);
      if (token) add(token, index + 1);
    }
  });

  for (const joinCall of findPathJoinCalls(text)) {
    const rel = joinedBundlePath(joinCall.inner, fileAbs, root);
    if (!rel) continue;
    const line = text.slice(0, joinCall.index).split('\n').length;
    add(rel, line, true);
  }
  return missing;
}

/** path.join / os.path.join calls, including nested dirname(__file__) args. */
function findPathJoinCalls(text) {
  const out = [];
  const source = String(text);
  JOIN_CALL_RE.lastIndex = 0;
  let match;
  while ((match = JOIN_CALL_RE.exec(source)) !== null) {
    const openAt = match.index + match[0].length - 1;
    const closed = extractBalancedArgs(source, openAt);
    if (!closed) continue;
    out.push({ index: match.index, inner: closed.inner });
    JOIN_CALL_RE.lastIndex = closed.end;
  }
  return out;
}

function extractBalancedArgs(text, openParenIndex) {
  if (text[openParenIndex] !== '(') return null;
  let depth = 0;
  let inSingle = false;
  let inDouble = false;
  let escape = false;
  for (let i = openParenIndex; i < text.length; i += 1) {
    const ch = text[i];
    if (escape) {
      escape = false;
      continue;
    }
    if (ch === '\\' && (inSingle || inDouble)) {
      escape = true;
      continue;
    }
    if (inSingle) {
      if (ch === "'") inSingle = false;
      continue;
    }
    if (inDouble) {
      if (ch === '"') inDouble = false;
      continue;
    }
    if (ch === "'") {
      inSingle = true;
      continue;
    }
    if (ch === '"') {
      inDouble = true;
      continue;
    }
    if (ch === '(') depth += 1;
    else if (ch === ')') {
      depth -= 1;
      if (depth === 0) {
        return { inner: text.slice(openParenIndex + 1, i), end: i + 1 };
      }
    }
  }
  return null;
}

function isDirnameAnchor(token) {
  return token === '__dirname'
    || /^os\.path\.dirname\s*\(\s*__file__\s*\)$/.test(token)
    || /^path\.dirname\s*\(\s*__file__\s*\)$/.test(token)
    || /^os\.path\.dirname\s*\(\s*os\.path\.abspath\s*\(\s*__file__\s*\)\s*\)$/.test(token)
    || /^path\.dirname\s*\(\s*(?:path\.)?abspath\s*\(\s*__file__\s*\)\s*\)$/.test(token);
}

function isOutputBundleRel(rel) {
  return OUTPUT_DIR_RE.test(String(rel || '').replace(/\\/g, '/'));
}

function joinedBundlePath(inner, fileAbs, root) {
  if (inner.includes('__filename')) return '';
  const pieces = [];
  const re = /__dirname|os\.path\.dirname\s*\(\s*os\.path\.abspath\s*\(\s*__file__\s*\)\s*\)|path\.dirname\s*\(\s*(?:path\.)?abspath\s*\(\s*__file__\s*\)\s*\)|os\.path\.dirname\s*\(\s*__file__\s*\)|path\.dirname\s*\(\s*__file__\s*\)|'([^'\\]*)'|"([^"\\]*)"/g;
  let match;
  let last = 0;
  while ((match = re.exec(inner)) !== null) {
    if (!/^[\s,]*$/.test(inner.slice(last, match.index))) return '';
    last = match.index + match[0].length;
    if (isDirnameAnchor(match[0])) pieces.push(path.dirname(fileAbs));
    else pieces.push(match[1] != null ? match[1] : match[2]);
  }
  if (!pieces.length || !/^[\s,]*$/.test(inner.slice(last))) return '';
  const namesCommandRoot = piece => /^(?:scripts|examples|docker|tests)(?:\/|$)/.test(String(piece).replace(/\\/g, '/').replace(/^\.\//, ''));
  const dirnameFirst = pieces[0] === path.dirname(fileAbs);
  const siblingFile = dirnameFirst
    && pieces.length === 2
    && typeof pieces[1] === 'string'
    && /^[^/\\]+$/.test(pieces[1])
    && pieces[1] !== '.'
    && pieces[1] !== '..';
  // Output siblings such as out.json are not shipped inputs; only script-like
  // siblings and tracked command roots are checked.
  const scriptSibling = siblingFile && SCRIPT_SIBLING_EXT_RE.test(pieces[1]);
  const abs = dirnameFirst ? path.resolve(...pieces) : path.resolve(path.dirname(fileAbs), ...pieces);
  const rel = bundleRel(abs, root);
  if (!rel) return '';
  // Markdown samples are copied into another project. Only a real script's
  // sibling join is a bundle path.
  if (scriptSibling && !pieces.some(namesCommandRoot) && /\.(?:md|mdc)$/i.test(fileAbs)) return '';
  if (scriptSibling) return rel;
  // Explicit scripts|examples|docker|tests segment in the join.
  if (pieces.some(namesCommandRoot) && isTrackedCommandPath(rel)) return rel;
  // Nested or parent-relative script joins under the file dir (lib/x.js,
  // ../lib/x.js). Skip build-output trees such as dist/bundle.js and
  // non-script config files that happen to resolve under scripts/.
  if (dirnameFirst
    && SCRIPT_SIBLING_EXT_RE.test(path.basename(rel))
    && !isOutputBundleRel(rel)
    && !/\.(?:md|mdc)$/i.test(fileAbs)) {
    return rel;
  }
  return '';
}

function scanMarkdownFile(file, ctx) {
  const content = fs.readFileSync(file, 'utf8');
  scanTokenRefs(tokenize(content), file, ctx);
  scanPathRefs(content, file, ctx);
}

const COMMAND_PATH_EXT_RE = /\.(?:md|mdc|js|mjs|cjs|sh|py|json|yml|yaml|bash)$/i;

function collectCommandPathFiles(root) {
  const out = [];
  const walk = dir => {
    if (!fs.existsSync(dir)) return;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile() && COMMAND_PATH_EXT_RE.test(entry.name)) out.push(full);
    }
  };
  walk(root);
  return out;
}

function checkLinks() {
  // Name spaces from the UPSTREAM repo (what a reference could mean)...
  const repoSkills = new Set(fs.readdirSync(path.join(REPO_ROOT, 'skills'), { withFileTypes: true }).filter(d => d.isDirectory()).map(d => d.name));
  const repoCommands = namesOf(path.join(REPO_ROOT, 'commands'), f => f.endsWith('.md') && f.slice(0, -3));

  // ...and what the BUILD actually contains.
  const builtAgents = namesOf(path.join(PLUGIN_ROOT, 'agents'), f => f.endsWith('.md') && f.slice(0, -3));
  const builtSkills = new Set(fs.readdirSync(path.join(PLUGIN_ROOT, 'skills'), { withFileTypes: true }).filter(d => d.isDirectory()).map(d => d.name));
  const builtCommands = namesOf(path.join(PLUGIN_ROOT, 'commands'), f => f.endsWith('.md') && f.slice(0, -3));
  const builtRules = namesOf(path.join(PLUGIN_ROOT, 'rules'), f => f.endsWith('.mdc') && f.slice(0, -4));
  const builtScripts = new Set();
  const scriptsRoot = path.join(PLUGIN_ROOT, 'scripts');
  const walkScripts = d => {
    if (!fs.existsSync(d)) return;
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const full = path.join(d, e.name);
      if (e.isDirectory()) walkScripts(full);
      else if (e.isFile()) builtScripts.add(T.toPosix(path.relative(PLUGIN_ROOT, full)));
    }
  };
  walkScripts(scriptsRoot);

  const broken = { agents: new Map(), skills: new Map(), commands: new Map(), rules: new Map(), scripts: new Map(), workflows: new Map(), links: new Map(), commandPaths: new Map() };
  const add = (type, name, from) => {
    const rel = T.toPosix(path.relative(PLUGIN_ROOT, from));
    if (!broken[type].has(name)) broken[type].set(name, new Set());
    broken[type].get(name).add(rel);
  };

  const agentNameMap = loadAgentNameMap(REPO_ROOT);
  const eccAgentNames = new Set(Object.values(agentNameMap).map(name => String(name).replace(/^ecc-/, 'egb-')));
  const builtWorkflows = collectBuiltWorkflows(PLUGIN_ROOT);
  const scanCtx = { repoSkills, repoCommands, builtAgents, builtSkills, builtCommands, builtRules, builtScripts, builtWorkflows, eccAgentNames, add };
  for (const file of collectMarkdown(PLUGIN_ROOT)) {
    scanMarkdownFile(file, scanCtx);
  }
  for (const file of collectCommandPathFiles(PLUGIN_ROOT)) {
    const content = fs.readFileSync(file, 'utf8');
    for (const hit of missingCommandPaths(content, file, PLUGIN_ROOT)) {
      add('commandPaths', `${hit.token} (line ${hit.line})`, file);
    }
  }

  const summary = {};
  let total = 0;
  for (const [type, map] of Object.entries(broken)) {
    summary[type] = { targets: map.size, references: [...map.values()].reduce((n, s) => n + s.size, 0) };
    total += map.size;
  }
  return { broken, summary, total };
}

function printHelp() {
  console.log(`Usage: node scripts/cursor-plugin/check-links.js [--warn]

Check built plugin markdown for broken component and relative links.

Options:
  --warn         Report broken links but exit 0
  -h, --help     Show this help

Examples:
  node scripts/cursor-plugin/check-links.js
  node scripts/cursor-plugin/check-links.js --warn
`);
}

if (require.main === module) {
  const argv = process.argv.slice(2);
  if (argv.includes('--help') || argv.includes('-h')) {
    printHelp();
    process.exit(0);
  }
  const warnMode = argv.includes('--warn');
  const { broken, summary, total } = checkLinks();
  console.log(`everything-grok-build check-links (${warnMode ? 'warn' : 'fail'} mode)`);
  for (const [type, s] of Object.entries(summary)) {
    console.log(`  ${type.padEnd(13)} broken targets: ${String(s.targets).padStart(4)}, reference sites: ${s.references}`);
  }
  const show = (type, limit) => {
    const entries = [...broken[type].entries()].sort((a, b) => b[1].size - a[1].size).slice(0, limit);
    for (const [name, files] of entries) {
      const sample = [...files].sort().slice(0, 2).join(', ');
      console.log(`    ${type}: ${name}  <- ${files.size} file(s): ${sample}${files.size > 2 ? ', ...' : ''}`);
    }
  };
  for (const type of ['skills', 'agents', 'commands', 'rules', 'scripts', 'workflows', 'links', 'commandPaths']) show(type, 8);
  console.log(`  total broken targets: ${total}`);
  if (!warnMode && total > 0) process.exit(1);
}

module.exports = { checkLinks, missingWorkflowTargets, unresolvedRelativeLinks, missingCommandPaths, commandRenamedAway, scanTokenRefs };
