'use strict';

/**
 * Phase-4 skill transforms for the ecc-cursor build.
 *
 * Upstream skills live in skills/<name>/ (SKILL.md plus nested markdown and
 * assets) with Claude-style frontmatter (allowed-tools, tools, argument-hint,
 * license, ...) and Claude paths in the body (.claude/, ${CLAUDE_PLUGIN_ROOT},
 * $ARGUMENTS). The Cursor plugin ships them as skills/<name>/... with native
 * Cursor frontmatter (name = folder, description, paths,
 * disable-model-invocation, metadata — cursor.com/docs/context/skills).
 *
 * The transform (SKILL.md and every nested .md):
 *   1. frontmatter: allowlist name/description/paths/disable-model-invocation/
 *      argument-hint/user-invocable/metadata; `allowed-tools` is restated in the body as a
 *      recommendation paragraph; `paths:` is injected for language/framework
 *      skills from the globs of the corresponding rules (PLAN.md section 2
 *      mitigation for ~325 skills in context). `argument-hint` is kept and
 *      re-emitted as a double-quoted YAML scalar.
 *   2. body: per-skill literal overrides -> ordered path rules from
 *      cursor-plugin/maps/path-map.json (line-wise, skipping lines covered by
 *      the map's claudeAllowlist) -> rules/<ns>/<f>.md link flattening
 *      (phase 2) -> agent references -> ecc-* (phase 3, agent-refs.js) ->
 *      mcp__server__tool neutralization (phase 3, tool-map.js) -> Claude tool
 *      tokens (TodoWrite, MultiEdit, NotebookEdit, `Bash`) -> $ARGUMENTS.
 *
 * Sources are never modified; all rewriting happens on build content.
 */

const fs = require('fs');
const path = require('path');
const yaml = require('js-yaml');
const T = require('./transforms');
const R = require('./rules');
const { neutralizeMcpRefs, rewriteBashToolLine } = require('./tool-map');

const FRONTMATTER_ALLOWLIST = new Set([
  'name',
  'description',
  'paths',
  'disable-model-invocation',
  'argument-hint',
  'user-invocable',
  'metadata',
]);
const ARGUMENTS_REPLACEMENT = 'the text after the skill name';
const SKILL_NAME_RE = /^[a-z0-9][a-z0-9-]*$/;

/**
 * Grok Build built-in slash-command / built-in skill names that a plugin
 * skill must not reuse (docs.grok.com/build: skills + modes-and-commands).
 * `deep-research` is a documented TUI command and also a shipped ECC skill,
 * so it is omitted here to keep the live bundle collision-free.
 */
const BUILTIN_SLASH_COMMAND_NAMES = Object.freeze([
  'add-dir',
  'agents',
  'always-approve',
  'auto-review',
  'automate',
  'autopilot',
  'btw',
  'canvas',
  'changelog',
  'clear',
  'compact',
  'compact-mode',
  'compress',
  'config',
  'config-agents',
  'connectors',
  'context',
  'copy',
  'cost',
  'create-hook',
  'create-rule',
  'create-skill',
  'create-subagent',
  'create-workflow',
  'cursor-blame',
  'dashboard',
  'debug',
  'density',
  'doctor',
  'dream',
  'effort',
  'exit',
  'export',
  'feedback',
  'find',
  'flush',
  'fork',
  'goal',
  'help',
  'history',
  'home',
  'hooks',
  'hooks-trust',
  'ide',
  'imagine',
  'imagine-video',
  'import-claude',
  'init',
  'learn',
  'login',
  'logout',
  'loop',
  'm',
  'marketplace',
  'mcp',
  'mcps',
  'mem',
  'memory',
  'migrate-to-skills',
  'ml',
  'model',
  'models',
  'multiline',
  'new',
  'personas',
  'plan',
  'plugin',
  'plugins',
  'pr-comments',
  'privacy',
  'queue',
  'quit',
  'release-notes',
  'remember',
  'rename',
  'resume',
  'resume-claude',
  'resume-codex',
  'review',
  'review-bugbot',
  'review-security',
  'rewind',
  'rules',
  'sdk',
  'session-info',
  'sessions',
  'settings',
  'share',
  'shell',
  'skills',
  'split-to-prs',
  'status',
  't',
  'tasks',
  'terminal-setup',
  'theme',
  'timestamps',
  'title',
  'todos',
  'transcript',
  'update-cursor-settings',
  'usage',
  'view-plan',
  'vim',
  'vim-mode',
  'workflow',
  'workflows',
]);
const BUILTIN_SLASH_COMMANDS = new Set(BUILTIN_SLASH_COMMAND_NAMES);

function collidesWithBuiltinSlashCommand(name) {
  return typeof name === 'string' && name !== '' && BUILTIN_SLASH_COMMANDS.has(name.toLowerCase());
}

function isLowercaseSkillName(name) {
  return typeof name === 'string' && SKILL_NAME_RE.test(name);
}

function isNonEmptyTrimmedString(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

function isValidSkillPaths(value) {
  if (typeof value === 'string') return value.trim().length > 0;
  if (!Array.isArray(value) || value.length === 0) return false;
  return value.every(item => typeof item === 'string' && item.trim().length > 0);
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function same(a, b) {
  return a === b;
}

function notSame(a, b) {
  return a !== b;
}

function hasOwn(obj, key) {
  return Object.hasOwn(obj, key);
}

function sortNames(names) {
  return names.slice().sort();
}

function quotedScalarEnd(value) {
  if (value == null) return -1;
  const quote = value[0];
  if (notSame(quote, '"') && notSame(quote, "'")) return -1;
  const n = value.length;
  if (same(quote, "'")) {
    let i = 1;
    while (notSame(i, n)) {
      if (notSame(value[i], "'")) {
        i += 1;
        continue;
      }
      const next = i + 1;
      if (same(value[next], "'")) {
        i = next + 1;
        continue;
      }
      return i;
    }
    return -1;
  }
  let i = 1;
  while (notSame(i, n)) {
    if (same(value[i], '\\')) {
      i += 1;
      if (same(i, n)) return -1;
      i += 1;
      continue;
    }
    if (same(value[i], '"')) return i;
    i += 1;
  }
  return -1;
}

/**
 * True when `value` has `#` outside closed quotes and the `#` is at the start
 * or preceded by whitespace. Closed `'...'` / `"..."` regions (including inside
 * `[...]` / `{...}`) are skipped; an unclosed quote does not hide a later `#`.
 */
function unquotedHashInValue(value) {
  const n = value.length;
  let i = 0;
  while (notSame(i, n)) {
    const end = quotedScalarEnd(value.slice(i));
    if (end > -1) {
      i = i + end + 1;
      continue;
    }
    if (same(value[i], '#') && (same(i, 0) || same(value[i - 1], ' ') || same(value[i - 1], '\t'))) return true;
    i += 1;
  }
  return false;
}

function stripTrailingYamlComment(value) {
  const at = value.search(/\s+#/);
  if (at === -1) return value;
  return value.slice(0, at);
}

function isYamlBlockScalarIndicator(value) {
  const indicator = stripTrailingYamlComment(value).trim();
  return /^(?:(?:&[^\s]+|![^\s]*)\s+)*[|>](?:[+-]?\d*|\d[+-])?$/.test(indicator);
}

function stripLeadingBom(text) {
  const s = String(text == null ? '' : text);
  return same(s.charCodeAt(0), 0xFEFF) ? s.slice(1) : s;
}

function quotedCloseIndex(text, quote, start) {
  const n = text.length;
  let i = start;
  if (same(quote, "'")) {
    while (notSame(i, n)) {
      if (notSame(text[i], "'")) {
        i += 1;
        continue;
      }
      const next = i + 1;
      if (same(text[next], "'")) {
        i = next + 1;
        continue;
      }
      return i;
    }
    return -1;
  }
  while (notSame(i, n)) {
    if (same(text[i], '\\')) {
      i += 1;
      if (same(i, n)) return -1;
      i += 1;
      continue;
    }
    if (same(text[i], '"')) return i;
    i += 1;
  }
  return -1;
}

function openQuoteAtEol(value) {
  if (value == null || same(value, '')) return null;
  const quote = value[0];
  if (notSame(quote, '"') && notSame(quote, "'")) return null;
  if (quotedScalarEnd(value) > -1) return null;
  return quote;
}

function afterClosedQuoteFootgun(rest) {
  const trimmed = String(rest).trim();
  if (same(trimmed, '') || trimmed.startsWith('#')) return false;
  return notSame(hashFootgunInValue(trimmed), false);
}

function hashFootgunInValue(value) {
  const end = quotedScalarEnd(value);
  if (end > -1) {
    const rest = value.slice(end + 1).trim();
    if (rest.startsWith('#')) return false;
  }
  return same(unquotedHashInValue(value), true);
}

function indentedYamlValue(line) {
  const trimmed = line.trim();
  if (trimmed.startsWith('-')) return trimmed.slice(1).trim();
  return trimmed.slice(trimmed.indexOf(':') + 1).trim();
}

function leadingYamlIndent(line) {
  let n = 0;
  while (n < line.length && (same(line[n], ' ') || same(line[n], '\t'))) n += 1;
  return n;
}

function unquotedHashFootgun(frontmatter) {
  let currentKey = '';
  let blockScalarIndent = null;
  let openQuote = null;
  for (let line of stripLeadingBom(frontmatter).split(/\r?\n/)) {
    line = stripLeadingBom(line);
    if (line.indexOf('\r') > -1) continue;
    if (openQuote) {
      if (same(line, '')) continue;
      const closeAt = quotedCloseIndex(line, openQuote, 0);
      if (same(closeAt, -1)) continue;
      openQuote = null;
      if (afterClosedQuoteFootgun(line.slice(closeAt + 1))) return currentKey;
      continue;
    }
    if (same(line, '')) continue;
    const indent = leadingYamlIndent(line);
    const trimmed = line.trim();
    if (blockScalarIndent !== null) {
      if (same(trimmed, '')) continue;
      if (indent > blockScalarIndent) continue;
      blockScalarIndent = null;
    }
    if (trimmed.startsWith('#')) continue;
    if (/^[ \t]/.test(line)) {
      if (same(currentKey, '')) continue;
      const indentedValue = indentedYamlValue(line);
      if (isYamlBlockScalarIndicator(indentedValue)) {
        blockScalarIndent = indent;
        continue;
      }
      if (notSame(hashFootgunInValue(indentedValue), false)) return currentKey;
      openQuote = openQuoteAtEol(indentedValue);
      continue;
    }
    if (!/^[A-Za-z][\w-]*:/.test(line)) {
      currentKey = '';
      continue;
    }
    const colon = line.indexOf(':');
    const key = line.slice(0, colon);
    const value = line.slice(colon + 1).trimStart();
    currentKey = key;
    if (isYamlBlockScalarIndicator(value)) {
      blockScalarIndent = indent;
      continue;
    }
    if (notSame(hashFootgunInValue(value), false)) return key;
    openQuote = openQuoteAtEol(value);
  }
  return null;
}

/** YAML double-quoted scalar for skill frontmatter values. */
function quoteSkillYamlScalar(value) {
  return `"${String(value).replace(/[\\\u0000-\u001F\u2028\u2029"]/g, ch => {
    if (ch === '\\') return '\\\\';
    if (ch === '"') return '\\"';
    if (ch === '\n') return '\\n';
    if (ch === '\r') return '\\r';
    if (ch === '\t') return '\\t';
    return '\\u' + ch.charCodeAt(0).toString(16).padStart(4, '0');
  })}"`;
}

/** True when `key: raw` parses as the same YAML string as the unquoted value. */
function skillScalarYamlSafe(key, raw, unquoted) {
  const text = String(raw == null ? '' : raw).trim();
  const quoted = text.startsWith("'") || text.startsWith('"');
  // Unquoted ` #` is a YAML comment, so the parsed value can match while the
  // emitted line still fails the unquoted-hash check.
  if (!quoted && /\s#/.test(text)) return false;
  try {
    const doc = yaml.load(`${key}: ${raw}`, { schema: yaml.JSON_SCHEMA });
    return Boolean(doc) && doc[key] === unquoted;
  } catch {
    return false;
  }
}

/** Quote name/description/argument-hint when the emitted scalar is not valid YAML. */
function ensureQuotedSkillScalars(frontmatter) {
  const lines = String(frontmatter).split('\n');
  const kept = [];
  for (let i = 0; i < lines.length; i += 1) {
    const m = lines[i].match(/^(name|description|argument-hint):[ \t]*(.*)$/);
    if (!m) {
      kept.push(lines[i]);
      continue;
    }
    const next = lines[i + 1];
    if (next && /^\s/.test(next)) {
      kept.push(lines[i]);
      continue;
    }
    const key = m[1];
    const raw = m[2];
    if (/^[>|]/.test(String(raw).trim())) {
      kept.push(lines[i]);
      continue;
    }
    const unquoted = unquoteSkillYamlScalar(raw);
    if (key === 'argument-hint') {
      if (String(unquoted).trim() === '') continue;
      kept.push(`argument-hint: ${quoteSkillYamlScalar(unquoted)}`);
      continue;
    }
    if (!skillScalarYamlSafe(key, raw, unquoted)) {
      kept.push(`${key}: ${quoteSkillYamlScalar(unquoted)}`);
    } else {
      kept.push(lines[i]);
    }
  }
  return kept.join('\n');
}

/**
 * Parse a single-line YAML scalar with js-yaml so trailing comments and
 * escapes (`\uXXXX`, `\n`, `\"`, ...) round-trip. Non-string YAML (lists,
 * numbers) keeps the raw text so argument-hint can still be quoted as a string.
 */
function unquoteSkillYamlScalar(value) {
  const raw = String(value == null ? '' : value).trim();
  if (raw === '') return '';
  try {
    const loaded = yaml.load(raw, { schema: yaml.JSON_SCHEMA });
    if (typeof loaded === 'string') return loaded;
  } catch {
    // keep the raw scalar when YAML cannot parse it
  }
  return raw;
}

/**
 * Language/framework skill -> rule namespace mapping for `paths:` injection
 * (PLAN.md section 2: globs of the corresponding rules). Resolution order:
 * denylist -> exact alias -> prefix alias -> longest rule-namespace prefix.
 */
const SKILL_PATH_DENYLIST = new Set([
  // prefix-matches the `web` namespace but is a security-audit skill, not a
  // web-language skill
  'web-perimeter-owasp-2025-audit',
]);

const SKILL_PATH_EXACT = {
  'frontend-patterns': 'react',
  'frontend-a11y': 'react',
  'frontend-slides': 'web',
  'frontend-design-direction': 'web',
  'bun-runtime': 'typescript',
  'vite-patterns': 'typescript',
  'backend-patterns': 'typescript',
  'nodejs-keccak256': 'typescript',
  'nuxt4-patterns': 'nuxt',
  'nextjs-turbopack': 'react',
  'android-clean-architecture': 'kotlin',
  'compose-multiplatform-patterns': 'kotlin',
  'flutter-dart-code-review': 'dart',
};

const SKILL_PATH_PREFIX = {
  'django-': 'python',
  'fastapi-': 'python',
  'pytorch-': 'python',
  'laravel-': 'php',
  'rails-': 'ruby',
  'springboot-': 'java',
  'quarkus-': 'java',
  'motion-': 'react',
};

function loadPathMap(repoRoot) {
  return JSON.parse(fs.readFileSync(path.join(repoRoot, 'cursor-plugin', 'maps', 'path-map.json'), 'utf8'));
}

/** Union of `paths:` globs across every rule in each rules/<ns>/ namespace. */
function collectNamespaceGlobs(repoRoot) {
  const map = {};
  for (const ns of R.listRuleNamespaces(repoRoot)) {
    const dir = path.join(repoRoot, 'rules', ns);
    const globs = new Set();
    const walk = d => {
      for (const e of fs.readdirSync(d, { withFileTypes: true })) {
        const full = path.join(d, e.name);
        if (e.isDirectory()) walk(full);
        else if (e.isFile() && e.name.endsWith('.md')) {
          const parts = T.splitFrontmatter(fs.readFileSync(full, 'utf8'));
          for (const g of R.parsePathsList(parts.frontmatter)) globs.add(g);
        }
      }
    };
    walk(dir);
    map[ns] = [...globs].sort();
  }
  return map;
}

/** Rule namespace whose globs apply to a skill, or null. */
function skillNamespace(skillName, namespaces) {
  if (SKILL_PATH_DENYLIST.has(skillName)) return null;
  if (SKILL_PATH_EXACT[skillName]) return SKILL_PATH_EXACT[skillName];
  for (const prefix of Object.keys(SKILL_PATH_PREFIX).sort((a, b) => b.length - a.length)) {
    if (skillName.startsWith(prefix)) return SKILL_PATH_PREFIX[prefix];
  }
  let best = null;
  for (const ns of namespaces) {
    if (skillName.startsWith(`${ns}-`) && (!best || ns.length > best.length)) best = ns;
  }
  return best;
}

/**
 * Remove frontmatter keys outside the Cursor allowlist, restating
 * `allowed-tools` for a body paragraph. Keys are top-level `key:` lines;
 * indented continuation lines belong to the preceding key (metadata blocks,
 * folded descriptions). When `paths` is non-empty it is injected right after
 * the description block.
 */
function sanitizeFrontmatter(frontmatter, { paths, keepModelAsInherit }) {
  const lines = frontmatter.split(/\r?\n/);
  const kept = [];
  const dropped = [];
  let allowedTools = null;
  let pathsInjected = false;
  // pre-scan: never duplicate an existing paths: block (idempotency)
  const hasExistingPaths = lines.some(l => /^paths:[ \t]/.test(l) || /^paths:\s*$/.test(l));
  let i = 0;
  while (i < lines.length) {
    const m = lines[i].match(/^([A-Za-z][\w-]*):[ \t]*(.*)$/);
    if (!m) {
      kept.push(lines[i]);
      i += 1;
      continue;
    }
    const key = m[1];
    let j = i + 1;
    while (j < lines.length && /^\s/.test(lines[j])) j += 1;
    if (key === 'allowed-tools') {
      allowedTools = m[2].trim();
      dropped.push(key);
    } else if (keepModelAsInherit && key === 'model') {
      kept.push('model: inherit');
    } else if (FRONTMATTER_ALLOWLIST.has(key)) {
      if (key === 'argument-hint' && j === i + 1) {
        const hint = unquoteSkillYamlScalar(m[2]);
        if (String(hint).trim() === '') {
          dropped.push(key);
        } else {
          kept.push(`argument-hint: ${quoteSkillYamlScalar(hint)}`);
        }
      } else {
        kept.push(...lines.slice(i, j));
      }
      if (key === 'description' && paths && paths.length > 0 && !pathsInjected && !hasExistingPaths) {
        kept.push('paths:');
        for (const g of paths) kept.push(`  - "${String(g).replace(/"/g, '\\"')}"`);
        pathsInjected = true;
      }
    } else {
      dropped.push(key);
    }
    i = j;
  }
  return { frontmatter: kept.join('\n'), dropped, allowedTools };
}

/** Restate a Claude allowed-tools list with Cursor-equivalent tool names. */
function restateAllowedTools(raw, kind) {
  const mapped = String(raw)
    .replace(/\bAskUserQuestion\b/g, '')
    .replace(/\bBash\b/g, 'Shell')
    .replace(/\bMultiEdit\b/g, 'Edit')
    .replace(/\bNotebookEdit\b/g, 'Edit');
  const unique = [];
  for (const part of mapped.split(',')) {
    const tool = part.trim();
    if (!tool || unique.includes(tool)) continue;
    unique.push(tool);
  }
  const noun = kind === 'command' ? 'command' : 'skill';
  return [
    '',
    '',
    '## Recommended tools',
    '',
    `The source ${noun} declared an \`allowed-tools\` list (a key Grok Build does not read). Treat it as guidance, not enforcement: ${unique.join(', ')}.`,
    '',
  ].join('\n');
}

function applyLiteral(content, from, to) {
  if (!from || !content.includes(from)) return { content, count: 0 };
  const count = content.split(from).length - 1;
  return { content: content.split(from).join(to), count };
}

/** Compiled path-map rules. `builtSkills` is closed over for builtSkillsOnly. */
function compilePathRules(pathMap, builtSkills) {
  return (pathMap.rules || []).map(rule => ({
    ...rule,
    re: rule.regex ? new RegExp(rule.regex, 'g') : null,
    builtSkills,
  }));
}

function ruleReplacement(rule, code) {
  if (code && typeof rule.codeReplace === 'string') return rule.codeReplace;
  return rule.replace;
}

function applyPathRulesToLine(line, compiledRules, options = {}) {
  const code = options.code === true;
  let out = line;
  let replacements = 0;
  for (const rule of compiledRules) {
    const replacement = ruleReplacement(rule, code);
    if (rule.re) {
      rule.re.lastIndex = 0;
      out = out.replace(rule.re, (whole, ...groups) => {
        if (rule.builtSkillsOnly && !rule.builtSkills.has(groups[0])) return whole;
        replacements += 1;
        return replacement.replace(/\$(\d)/g, (m, idx) => groups[Number(idx) - 1]);
      });
    } else {
      const res = applyLiteral(out, rule.match, replacement);
      out = res.content;
      replacements += res.count;
    }
  }
  return { out, replacements };
}

const SKILL_CODE_EXTS = new Set(['.sh', '.py', '.mjs', '.js', '.cjs', '.json']);

/**
 * Path-map rewrite for non-markdown skill files. `code: true` selects
 * `codeReplace` (a concrete ~/.cursor/ecc path) instead of the prose
 * `<ECC_AGENT_DATA_HOME>` placeholder, which shell and Python do not expand.
 */
function applyListedRewrites(content, rewrites) {
  return (rewrites || []).reduce((out, rule) => {
    if (!rule || !rule.match || !out.includes(rule.match)) return out;
    if (rule.replaceEntireFile === true) return rule.replace;
    return out.split(rule.match).join(rule.replace);
  }, content);
}

/** Line-wise path rules. Fenced blocks use codeReplace. */
function applyPathRulesToDocument(content, compiledRules) {
  const lines = String(content).split('\n');
  let inCode = false;
  for (let i = 0; i < lines.length; i += 1) {
    if (/^\s*```/.test(lines[i])) {
      inCode = !inCode;
      continue;
    }
    lines[i] = applyPathRulesToLine(lines[i], compiledRules, { code: inCode }).out;
  }
  return lines.join('\n');
}

/** Rules flagged marker:true. Safe to apply to bundled scripts after file rewrites. */
function applyMarkedRules(content, compiledRules) {
  const rules = (compiledRules || []).filter(rule => rule.marker === true);
  if (!rules.length) return String(content);
  return String(content).split('\n').map(line => applyPathRulesToLine(line, rules, { code: true }).out).join('\n');
}

function createSkillCodeRewriter({ pathMap, builtSkills }) {
  const rules = compilePathRules(pathMap, builtSkills);
  const allowlist = pathMap.claudeAllowlist || {};
  const rewrites = pathMap.scriptRewrites || [];
  return function rewriteSkillCode(content, ctx = {}) {
    const skillName = ctx.skillName;
    const rel = String(ctx.rel || '').split('\\').join('/');
    const repoRel = rel ? `skills/${skillName}/${rel}` : '';
    const fileRewrites = rewrites.filter(rule => rule.file === repoRel);
    const lines = applyListedRewrites(String(content), fileRewrites).split('\n');
    for (let i = 0; i < lines.length; i += 1) {
      if (lineSkippedByAllowlist(allowlist, skillName, lines[i])) continue;
      lines[i] = rewriteBashToolLine(applyPathRulesToLine(lines[i], rules, { code: true }).out);
    }
    return T.stripClaudeModelPins(lines.join('\n'));
  };
}

function isSkillCodeRel(rel) {
  const ext = path.extname(rel).toLowerCase();
  return SKILL_CODE_EXTS.has(ext);
}

// Word-bounded tool names. Spaced `| Edit |` is markdown table syntax.
// Bare `|Token|Token|` is also treated as table cells (compact tables), not a
// tool list. Backslash is never a tool-list separator (Windows paths like
// Edit\Edit). Adjacent Edit|Edit / Edit/Edit still collapse via pairwise replace.
const TOOL_TOKEN = String.raw`\`?\b(?:Edit|Write|Shell)\b\`?`;
const TOOL_SEP = String.raw`(?:\/|,\s*|\s+or\s+)`;
const TOOL_TOKEN_LIST_RE = new RegExp(
  String.raw`${TOOL_TOKEN}(?:\s*${TOOL_SEP}\s*${TOOL_TOKEN})+`,
  'g'
);
const TOOL_SEP_SPLIT_RE = /\s*(?:\/|,\s*|\s+or\s+)\s*/;

/** Collapse duplicate Edit/Write/Shell tokens in a delimited list. */
function collapseToolTokenList(text) {
  return String(text).replace(TOOL_TOKEN_LIST_RE, (whole) => {
    const parts = whole.split(TOOL_SEP_SPLIT_RE).map(part => part.trim()).filter(Boolean);
    const seen = new Set();
    const unique = [];
    for (const part of parts) {
      if (seen.has(part)) continue;
      seen.add(part);
      unique.push(part);
    }
    // No duplicates: keep the original punctuation (e.g. Edit/Write, Shell).
    if (unique.length === parts.length) return whole;
    const sepMatch = whole.match(/\s+or\s+/) || whole.match(/,\s*/) || whole.match(/\//);
    const sep = sepMatch
      ? (/or/.test(sepMatch[0])
        ? ' or '
        : sepMatch[0].includes(',')
          ? ', '
          : '/')
      : '/';
    return unique.join(sep);
  });
}

function applyToolTokens(line) {
  const bashRewritten = rewriteBashToolLine(line);
  let out = bashRewritten;
  let replacements = line.split('Bash').length - bashRewritten.split('Bash').length;
  if (replacements < 0) replacements = 0;
  out = out.replace(/\bTodoWrite\b/g, () => { replacements += 1; return 'the agent task list'; });
  out = out.replace(/\bNotebookEdit\b/g, () => { replacements += 1; return 'Edit'; });
  out = out.replace(/\bMultiEdit\b/g, () => { replacements += 1; return 'Edit'; });
  out = out.replace(/`Bash`/g, () => { replacements += 1; return '`Shell`'; });
  let prev = null;
  while (prev !== out) {
    prev = out;
    // Edit|Edit / Edit/Edit must become Edit, not Edit| or Edit/.
    // Do not treat Edit\Edit as a tool list (Windows path fragment).
    out = out.replace(/\bEdit([/|])Edit\b/g, 'Edit');
    out = out.replace(/\bEdit,\s+or\s+Edit\b/g, 'Edit');
    out = out.replace(/\bEdit\s+or\s+Edit\b/g, 'Edit');
    out = out.replace(/\bEdit,\s+Edit\b/g, 'Edit');
    out = collapseToolTokenList(out);
  }
  return { out, replacements };
}

function lineSkippedByAllowlist(allowlist, componentName, line) {
  const entry = allowlist && allowlist[componentName];
  if (!entry || !Array.isArray(entry.patterns)) return false;
  // A "*" pattern is not a mask. It does not skip the rest of the file.
  return entry.patterns.some(pattern => pattern && pattern !== '*' && line.includes(pattern));
}

/**
 * Create the skill markdown transform.
 *
 * @param {object} opts
 * @param {object} opts.pathMap cursor-plugin/maps/path-map.json content
 * @param {Set<string>} opts.builtSkills skill names present in the build
 * @param {Object<string,string[]>} opts.namespaceGlobs ns -> sorted globs
 * @param {string[]} opts.namespaces rule namespaces (longest-prefix match)
 * @param {(c: string) => string} opts.ruleRefs phase-2 rule link transform
 * @param {(c: string) => { content: string, replacements: number }} opts.agentRefs phase-3 transform
 * @returns {(content: string, ctx: { skillName: string, isSkillMd: boolean }) => { content: string, meta: object }}
 */
function createSkillTransform({ pathMap, builtSkills, namespaceGlobs, namespaces, ruleRefs, agentRefs }) {
  const rules = compilePathRules(pathMap, builtSkills);
  const overridesBySkill = new Map();
  for (const [skill, list] of Object.entries(pathMap.skillOverrides || {})) {
    overridesBySkill.set(skill, list);
  }
  const allowlist = pathMap.claudeAllowlist || {};

  return function transformSkillMarkdown(content, { skillName, isSkillMd }) {
    const meta = {
      changed: false,
      pathRewrites: 0,
      toolTokens: 0,
      overridesApplied: 0,
      droppedKeys: [],
      allowedToolsRestated: false,
      pathsAdded: 0,
      agentRefsRenamed: 0,
      agentRefsStructured: 0,
      mcpNeutralized: 0,
      argumentsRewritten: 0,
    };

    // 1. per-skill literal overrides on the whole file, including description
    let source = content;
    for (const ov of overridesBySkill.get(skillName) || []) {
      const res = applyLiteral(source, ov.match, ov.replace);
      source = res.content;
      meta.overridesApplied += res.count;
    }

    // 2. frontmatter, then the same path rules as the body
    const parts = T.splitFrontmatter(source);
    let body = parts.frontmatter ? parts.body.replace(/^\r?\n/, '') : source;
    let frontmatter = parts.frontmatter;
    let allowedTools = null;
    if (frontmatter !== null && frontmatter !== undefined) {
      const skillPaths = isSkillMd ? (namespaceGlobs[skillNamespace(skillName, namespaces)] || []) : [];
      const clean = sanitizeFrontmatter(frontmatter, { paths: skillPaths, keepModelAsInherit: !isSkillMd });
      frontmatter = clean.frontmatter;
      meta.droppedKeys = clean.dropped;
      allowedTools = clean.allowedTools;
      meta.allowedToolsRestated = Boolean(allowedTools);
      meta.pathsAdded = skillPaths.length;
      const fmLines = frontmatter.split('\n');
      for (let i = 0; i < fmLines.length; i += 1) {
        if (lineSkippedByAllowlist(allowlist, skillName, fmLines[i])) continue;
        const rewritten = applyPathRulesToLine(fmLines[i], rules);
        meta.pathRewrites += rewritten.replacements;
        fmLines[i] = rewritten.out;
      }
      frontmatter = ensureQuotedSkillScalars(fmLines.join('\n'));
    }

    // 3. ordered path rules + tool tokens, line-wise with allowlist skips.
    // Fenced shell is executable: use the concrete Cursor path (codeReplace),
    // not the prose <ECC_AGENT_DATA_HOME> placeholder, which bash treats as a redirect.
    const lines = body.split('\n');
    let inCodeFence = false;
    for (let i = 0; i < lines.length; i += 1) {
      const fenceLine = /^\s*```/.test(lines[i]);
      if (fenceLine) inCodeFence = !inCodeFence;
      if (lineSkippedByAllowlist(allowlist, skillName, lines[i])) continue;
      const inCode = inCodeFence && !fenceLine;
      const p = applyPathRulesToLine(lines[i], rules, { code: inCode });
      const t = applyToolTokens(p.out);
      meta.pathRewrites += p.replacements;
      meta.toolTokens += t.replacements;
      lines[i] = t.out;
    }
    body = lines.join('\n');

    // 4. shared cross-component transforms (phases 2-3)
    body = ruleRefs(body);
    const renamed = agentRefs(body);
    body = renamed.content;
    meta.agentRefsRenamed += renamed.replacements;
    meta.agentRefsStructured += renamed.structuredReplacements || 0;
    const mcpCount = (body.match(/\bmcp__[a-z0-9-]+__[a-z0-9_-]+/gi) || []).length;
    body = neutralizeMcpRefs(body);
    meta.mcpNeutralized += mcpCount;

    // 5. $ARGUMENTS (Cursor does not substitute it)
    const args = applyLiteral(body, '$ARGUMENTS', ARGUMENTS_REPLACEMENT);
    body = args.content;
    meta.argumentsRewritten += args.count;

    if (allowedTools) {
      body = body.replace(/\s*$/, '') + restateAllowedTools(allowedTools);
    }

    let out = frontmatter !== null && frontmatter !== undefined
      ? `---\n${frontmatter}\n---\n${body}`
      : body;
    out = T.stripClaudeModelPins(out);
    meta.changed = out !== content;
    return { content: out, meta };
  };
}

module.exports = {
  FRONTMATTER_ALLOWLIST,
  BUILTIN_SLASH_COMMAND_NAMES,
  BUILTIN_SLASH_COMMANDS,
  SKILL_NAME_RE,
  collidesWithBuiltinSlashCommand,
  isLowercaseSkillName,
  isNonEmptyTrimmedString,
  isValidSkillPaths,
  isPlainObject,
  same,
  notSame,
  hasOwn,
  sortNames,
  quoteSkillYamlScalar,
  unquoteSkillYamlScalar,
  quotedScalarEnd,
  unquotedHashInValue,
  unquotedHashFootgun,
  skillScalarYamlSafe,
  ensureQuotedSkillScalars,
  ARGUMENTS_REPLACEMENT,
  SKILL_PATH_DENYLIST,
  SKILL_PATH_EXACT,
  SKILL_PATH_PREFIX,
  loadPathMap,
  collectNamespaceGlobs,
  skillNamespace,
  sanitizeFrontmatter,
  restateAllowedTools,
  applyLiteral,
  compilePathRules,
  applyPathRulesToLine,
  applyPathRulesToDocument,
  applyMarkedRules,
  collapseToolTokenList,
  applyToolTokens,
  rewriteBashToolLine,
  lineSkippedByAllowlist,
  createSkillTransform,
  createSkillCodeRewriter,
  isSkillCodeRel,
  SKILL_CODE_EXTS,
};
