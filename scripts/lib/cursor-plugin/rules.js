'use strict';

/**
 * Phase-2 rule transforms for the ecc-cursor build.
 *
 * Upstream rules live in rules/<namespace>/<file>.md with Claude-style
 * frontmatter (`paths:`). The Cursor plugin ships them flattened as
 * rules/<namespace>-<file>.mdc with native Cursor frontmatter
 * (description / globs / alwaysApply), mirroring the naming of
 * createFlatRuleOperations in scripts/lib/install-targets/helpers.js.
 *
 * When a native Cursor copy exists in .cursor/rules/<flat>.md (39 files
 * upstream), it wins: its frontmatter and body are the curated Cursor
 * variant. Body link fixes (relative rule links, .claude path retargets)
 * still apply on top of the native copy.
 *
 * Sources are never modified; all rewriting happens on build content.
 */

const fs = require('fs');
const path = require('path');
const T = require('./transforms');

const NATIVE_RULES_DIR = path.join('.cursor', 'rules');

/** Map of flat rule name (no extension) -> absolute native copy path. */
function listNativeRules(repoRoot) {
  const dir = path.join(repoRoot, NATIVE_RULES_DIR);
  const map = new Map();
  if (!fs.existsSync(dir)) return map;
  for (const f of fs.readdirSync(dir).filter(f => f.endsWith('.md')).sort()) {
    map.set(f.slice(0, -3), path.join(dir, f));
  }
  return map;
}

/** Namespace directories under rules/ (sorted, deterministic). */
function listRuleNamespaces(repoRoot) {
  const dir = path.join(repoRoot, 'rules');
  return fs.readdirSync(dir, { withFileTypes: true })
    .filter(e => e.isDirectory())
    .map(e => e.name)
    .sort();
}

function escapeRegExp(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function globsFieldError(key, detail) {
  throw new Error(`${key}: ${detail}`);
}

/** Strip trailing ` # comment` outside quotes. */
function stripInlineComment(value) {
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < value.length; i += 1) {
    const c = value[i];
    if (c === '"' && !inSingle && value[i - 1] !== '\\') inDouble = !inDouble;
    else if (c === "'" && !inDouble && value[i - 1] !== '\\') inSingle = !inSingle;
    else if (c === '#' && !inSingle && !inDouble) {
      return value.slice(0, i).trimEnd();
    }
  }
  return value;
}

function readQuotedScalar(src, quote, key) {
  let out = '';
  for (let i = 0; i < src.length; i += 1) {
    const c = src[i];
    if (c === '\\' && quote === '"' && i + 1 < src.length) {
      out += src[i + 1];
      i += 1;
      continue;
    }
    if (c === quote) return { value: out, rest: src.slice(i + 1) };
    out += c;
  }
  globsFieldError(key, 'unclosed quoted scalar');
}

function unwrapYamlScalar(raw, key) {
  const s = raw.trim();
  if (s === '""' || s === "''") return '';
  if (s.startsWith('"')) {
    const { value } = readQuotedScalar(s.slice(1), '"', key);
    return value;
  }
  if (s.startsWith("'")) {
    const { value } = readQuotedScalar(s.slice(1), "'", key);
    return value;
  }
  return s;
}

function splitCommaGlobs(scalar, key) {
  const parts = [];
  let buf = '';
  let depth = 0;
  for (let i = 0; i < scalar.length; i += 1) {
    const c = scalar[i];
    if (c === '{') depth += 1;
    else if (c === '}') depth -= 1;
    else if (c === ',' && depth === 0) {
      parts.push(buf);
      buf = '';
      continue;
    }
    buf += c;
  }
  parts.push(buf);
  return parts.map(p => p.trim());
}

function readFlowElement(src, start, key) {
  let i = start;
  while (i < src.length && /\s/.test(src[i])) i += 1;
  if (i >= src.length) globsFieldError(key, 'unclosed flow array');
  const c = src[i];
  if (c === '"' || c === "'") {
    const inner = src.slice(i + 1);
    const { value, rest } = readQuotedScalar(inner, c, key);
    if (value === '') globsFieldError(key, 'empty flow array element');
    return { value, next: i + 1 + (inner.length - rest.length) };
  }
  if (c === ']' || c === ',') globsFieldError(key, 'empty flow array element');
  if (c === '[' || c === '{' || c === '}' || /[0-9]/.test(c)) {
    globsFieldError(key, 'flow array elements must be strings');
  }
  if (/^(?:true|false|null)\b/.test(src.slice(i))) {
    globsFieldError(key, 'flow array elements must be strings');
  }
  let buf = '';
  while (i < src.length && src[i] !== ',' && src[i] !== ']') {
    buf += src[i];
    i += 1;
  }
  const value = buf.trim();
  if (!value) globsFieldError(key, 'empty flow array element');
  return { value, next: i };
}

function parseFlowArray(src, key) {
  const s = src.trim();
  if (!s.startsWith('[')) globsFieldError(key, 'expected flow array');
  let i = 1;
  const items = [];
  while (i < s.length) {
    while (i < s.length && /\s/.test(s[i])) i += 1;
    if (s[i] === ']') {
      if (items.length === 0) globsFieldError(key, 'empty flow array');
      i += 1;
      while (i < s.length && /\s/.test(s[i])) i += 1;
      if (i !== s.length) globsFieldError(key, 'trailing content after flow array');
      return items;
    }
    const { value, next } = readFlowElement(s, i, key);
    items.push(value);
    i = next;
    while (i < s.length && /\s/.test(s[i])) i += 1;
    if (s[i] === ']') {
      i += 1;
      while (i < s.length && /\s/.test(s[i])) i += 1;
      if (i !== s.length) globsFieldError(key, 'trailing content after flow array');
      return items;
    }
    if (s[i] !== ',') globsFieldError(key, 'unclosed flow array');
    i += 1;
  }
  globsFieldError(key, 'unclosed flow array');
}

/**
 * Parse a top-level `globs` or `paths` field from YAML-like rule frontmatter.
 * Supports YAML block lists, one-line flow arrays, and comma-separated scalars.
 *
 * @returns {string[]|null} `null` when the key is absent
 */
function parseGlobsField(frontmatter, key = 'globs') {
  if (frontmatter == null || frontmatter === '') return null;
  const lines = frontmatter.replace(/\r\n/g, '\n').split('\n');
  let keyIdx = -1;
  let afterColon = '';
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    const m = line.match(new RegExp(`^${escapeRegExp(key)}:(.*)$`));
    if (m) {
      keyIdx = i;
      afterColon = m[1];
      break;
    }
  }
  if (keyIdx === -1) return null;

  let rest = stripInlineComment(afterColon.trim());

  if (rest === '') {
    const items = [];
    for (let j = keyIdx + 1; j < lines.length; j += 1) {
      const line = lines[j];
      const item = line.match(/^\s+-\s+(.+?)\s*$/);
      if (!item) {
        if (/^\s+/.test(line) && line.trim() !== '') {
          globsFieldError(key, 'invalid block list entry');
        }
        break;
      }
      const raw = stripInlineComment(item[1].trim());
      const value = unwrapYamlScalar(raw, key);
      if (value === '') globsFieldError(key, 'empty block list element');
      items.push(value);
    }
    if (items.length === 0) globsFieldError(key, 'empty value');
    return items;
  }

  if (rest.startsWith('[')) {
    return parseFlowArray(rest, key);
  }

  const trimmed = rest.trim();
  let scalar = trimmed;
  const fullyDouble = trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2;
  const fullySingle = trimmed.startsWith("'") && trimmed.endsWith("'") && trimmed.length >= 2;
  if (fullyDouble || fullySingle) {
    scalar = unwrapYamlScalar(trimmed, key);
    if (scalar === '') globsFieldError(key, 'empty value');
    return splitCommaGlobs(scalar, key);
  }
  const parts = splitCommaGlobs(trimmed, key);
  return parts.map(part => {
    const value = unwrapYamlScalar(part, key);
    if (value === '') globsFieldError(key, 'empty comma-separated element');
    return value;
  });
}

/** Parse a `paths:` YAML list out of Claude-style rule frontmatter. */
function parsePathsList(frontmatter) {
  if (!frontmatter) return [];
  const lines = frontmatter.split(/\r?\n/);
  const globs = [];
  let inPaths = false;
  for (const line of lines) {
    if (/^paths:\s*$/.test(line)) {
      inPaths = true;
      continue;
    }
    if (inPaths) {
      const item = line.match(/^\s+-\s+(.+?)\s*$/);
      if (item) {
        globs.push(item[1].replace(/^"(.*)"$/, '$1').replace(/^'(.*)'$/, '$1'));
        continue;
      }
      break; // next top-level field ends the list
    }
  }
  return globs;
}

/** First markdown H1 text, or null. */
function extractH1(body) {
  const m = body.match(/^#\s+(.+?)\s*$/m);
  return m ? m[1].replace(/[#*`[\]]/g, '').trim() : null;
}

/** YAML double-quoted scalar. */
function yamlQuote(value) {
  return `"${String(value).replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
}

/**
 * Rewrite rule-body references that break once rules are flattened into
 * the plugin's rules/ directory:
 *   ](../common/<f>.md)      -> ](common-<f>.mdc)
 *   ](../<ns>/<f>.md)        -> ](<ns>-<f>.mdc)
 *   ](./<f>.md)              -> ](<ns>-<f>.mdc)   (same-namespace sibling)
 *   ](<f>.md) / ](<f>.md#a)  -> ](<ns>-<f>.mdc[#a]) when <f>.md is a sibling
 *   ](../../skills/<rest>)   -> ](../skills/<rest>)  (plugin layout depth)
 *   `~/.claude/settings.json` -> `~/.cursor/ecc/setup.json` (hook config)
 *   `.claude/settings.json`   -> `.cursor/hooks.json` (project hook config)
 *   `~/.claude/agents/`       -> plugin agents directory
 *   ~/.claude/rules/ecc/<ns>/<f>.md -> <ns>-<f> rule name
 *
 * `siblingFiles` is the set of same-namespace rule basenames (e.g. testing.md).
 * Bare ](name.md) links rewrite only when name.md is in that set; external
 * URLs, absolute paths, anchors-only, and non-sibling targets are untouched.
 */
function transformRuleBody(body, namespace, siblingFiles) {
  const siblings = siblingFiles instanceof Set
    ? siblingFiles
    : new Set(siblingFiles || []);
  const flatSibling = (file, hash) =>
    `](${namespace}-${file.replace(/\.md$/, '.mdc')}${hash || ''})`;
  let out = body;
  out = out.replace(/\]\(\.\.\/([\w-]+)\/([\w-]+\.md)(#[^)\s]*)?\)/g, (m, ns, f, hash) =>
    `](${ns}-${f.replace(/\.md$/, '.mdc')}${hash || ''})`);
  out = out.replace(/\]\(\.\/([\w-]+\.md)(#[^)\s]*)?\)/g, (m, f, hash) => flatSibling(f, hash));
  // Bare same-namespace sibling: ](name.md) or ](name.md#anchor). Whole-target
  // match only — no scheme, slash, or ./../ prefix — so foreign URLs and paths stay.
  out = out.replace(/\]\(([\w-]+\.md)(#[^)\s]*)?\)/g, (m, f, hash) =>
    (siblings.has(f) ? flatSibling(f, hash) : m));
  out = out.replace(/\]\(\.\.\/\.\.\/skills\//g, '](../skills/');
  out = out.replace(/~\/\.claude\/settings\.json/g, '~/.cursor/ecc/setup.json');
  out = out.replace(/(?<!~\/)`?\.claude\/settings\.json`?/g, '`.cursor/hooks.json`');
  out = out.replace(/`~\/\.claude\/agents\/`/g, "the plugin's `agents/` directory");
  out = out.replace(/~\/\.claude\/agents\//g, "the plugin's agents/ directory");
  out = out.replace(/~?\.claude\/rules\/ecc\/([\w-]+)\/([\w-]+)\.md/g, (m, ns, f) => `${ns}-${f}`);
  out = out.replace(/\.claude\/rules\/([\w-]+)\/([\w-]+)\.md/g, (m, ns, f) => `${ns}-${f}`);
  return out;
}

/**
 * Build a Cursor-format rule document from an upstream rule.
 * Returns { content, meta } where meta carries report data.
 *
 * `agentRefs` (phase 3): optional transform from agent-refs.js applied to the
 * rule body (native copies included - the native common-agents copy uses bare
 * names) after the phase-2 link fixes. Bare agent references are renamed to
 * the plugin's ecc-* agents; the replacement count lands in meta.
 */
function transformRule({ namespace, relFile, content, nativeContent, agentRefs, siblingFiles }) {
  const applyAgentRefs = body => {
    if (!agentRefs) return { body, agentRefReplacements: 0, agentRefStructured: 0 };
    const r = agentRefs(body);
    return {
      body: r.content,
      agentRefReplacements: r.replacements,
      agentRefStructured: r.structuredReplacements || 0,
    };
  };

  if (nativeContent !== null && nativeContent !== undefined) {
    const parts = T.splitFrontmatter(nativeContent);
    const frontmatter = parts.frontmatter || '';
    const renamed = applyAgentRefs(transformRuleBody(
      parts.frontmatter ? parts.body.replace(/^\r?\n/, '') : nativeContent,
      namespace,
      siblingFiles
    ));
    const alwaysApply = T.getFrontmatterField(frontmatter, 'alwaysApply') === 'true';
    return {
      content: `---\n${frontmatter}\n---\n${renamed.body}`,
      meta: {
        source: 'native',
        description: T.getFrontmatterField(frontmatter, 'description'),
        alwaysApply,
        globs: parsePathsList(frontmatter.replace(/^globs:/m, 'paths:')).length || null,
        agentRefReplacements: renamed.agentRefReplacements,
        agentRefStructured: renamed.agentRefStructured,
      },
    };
  }

  const parts = T.splitFrontmatter(content);
  const globs = parsePathsList(parts.frontmatter);
  const renamed = applyAgentRefs(transformRuleBody(
    parts.frontmatter ? parts.body.replace(/^\r?\n/, '') : content,
    namespace,
    siblingFiles
  ));
  const h1 = extractH1(renamed.body);
  const description = h1 || `ECC ${namespace} rules (${relFile.replace(/\.md$/, '')})`;
  // PLAN.md section 2: alwaysApply true for the 10 common rules (as in
  // .cursor/rules); false whenever globs are present.
  const alwaysApply = namespace === 'common';

  const lines = ['---', `description: ${yamlQuote(description)}`];
  if (globs.length > 0) {
    lines.push('globs:');
    for (const g of globs) lines.push(`  - ${yamlQuote(g)}`);
  }
  lines.push(`alwaysApply: ${alwaysApply}`);
  lines.push('---', '');

  return {
    content: `${lines.join('\n')}${renamed.body}`,
    meta: {
      source: 'upstream',
      description,
      alwaysApply,
      globs: globs.length,
      hadFrontmatter: Boolean(parts.frontmatter),
      agentRefReplacements: renamed.agentRefReplacements,
      agentRefStructured: renamed.agentRefStructured,
    },
  };
}

/**
 * Rewrite `rules/<ns>/<file>.md` references inside any built markdown
 * component (skills, commands, agents) to the flattened plugin name
 * `rules/<ns>-<file>.mdc`. Relative prefixes (../, ../../) are kept: the
 * plugin ships rules/ at its root, exactly like the repo.
 */
function createRuleRefTransform(namespaces) {
  const nsAlt = namespaces.map(n => n.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|');
  // Boundary: a preceding '/' is fine (relative prefixes like ../../rules/),
  // only word chars / hyphen must not precede (avoids matching longer names).
  const re = new RegExp(`(?<![\\w-])rules\\/(${nsAlt})\\/([\\w-]+)\\.md\\b`, 'g');
  return content => content.replace(re, (m, ns, f) => `rules/${ns}-${f}.mdc`);
}

/**
 * Generate a context skill (skills/ecc-context-<id>/SKILL.md) from
 * contexts/<id>.md. In Claude Code contexts load via --system-prompt; in
 * Cursor they ship as explicitly-invoked skills (Custom Mode emulation).
 */
function buildContextSkill(id, content) {
  const name = `ecc-context-${id}`;
  const titles = { dev: 'development', research: 'research', review: 'code review' };
  const title = titles[id] || id;
  let body = content.replace(/\r\n/g, '\n').replace(/\n+$/, '\n');
  // Minimal tool-name neutralization for Cursor (full pass is phases 4-5).
  body = body.replace(/^- Bash for /m, '- Shell for ');
  body = body.replace(/^- Task with Explore agent for /m, '- Subagent delegation (explore-type) for ');
  return [
    '---',
    `name: ${name}`,
    `description: ${yamlQuote(`ECC ${title} mode context (port of contexts/${id}.md). Invoke explicitly with /${name} to switch the agent into this working mode.`)}`,
    'disable-model-invocation: true',
    '---',
    '',
    body,
  ].join('\n');
}

module.exports = {
  listNativeRules,
  listRuleNamespaces,
  parseGlobsField,
  parsePathsList,
  extractH1,
  transformRuleBody,
  transformRule,
  createRuleRefTransform,
  buildContextSkill,
};
