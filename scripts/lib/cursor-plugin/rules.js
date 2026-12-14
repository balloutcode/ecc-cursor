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
const yaml = require('js-yaml');
const T = require('./transforms');

const NATIVE_RULES_DIR = path.join('.cursor', 'rules');
const YAML_GLOBS_SCHEMA = yaml.JSON_SCHEMA;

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

/** Commas at brace depth 0. A `}` that would make depth negative is an error. */
function splitComma(scalar, key) {
  const parts = [];
  let buf = '';
  let depth = 0;
  for (let i = 0; i < scalar.length; i += 1) {
    const c = scalar[i];
    if (c === '{') depth += 1;
    else if (c === '}') {
      depth -= 1;
      if (depth < 0) globsFieldError(key, 'unbalanced brace');
    } else if (c === ',' && depth === 0) {
      parts.push(buf);
      buf = '';
      continue;
    }
    buf += c;
  }
  parts.push(buf);
  if (depth > 0) globsFieldError(key, 'unbalanced brace');
  return parts;
}

function isYamlIndicator(token) {
  return token.startsWith('#')
    || token.startsWith('|')
    || token.startsWith('>')
    || token.startsWith('&')
    || token.startsWith('!')
    || token.startsWith('?')
    || (token[0] === '-' && (token.length === 1 || token[1] === ' ' || token[1] === '\t'))
    || token.startsWith(']')
    || token.startsWith('{')
    || token.startsWith('@')
    || token.startsWith('`');
}

function isReservedPlain(token) {
  const lower = token.toLowerCase();
  if (lower === '~' || lower === 'null' || lower === 'true' || lower === 'false') return true;
  return /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?$/.test(token);
}

function rejectPlain(token, key) {
  if (token === '') globsFieldError(key, 'empty comma-separated element');
  if (isReservedPlain(token) || isYamlIndicator(token)) {
    globsFieldError(key, 'invalid glob scalar');
  }
  return token;
}

function nonemptyCommaParts(scalar, key) {
  return splitComma(scalar, key).map(part => {
    const token = part.trim();
    if (token === '') globsFieldError(key, 'empty comma-separated element');
    if (/[\n\r]/.test(token)) globsFieldError(key, 'glob contains newline');
    return token;
  });
}

/**
 * Key line plus following lines that are empty, space- or tab-indented,
 * or comments (`#` in any column, including 0). Stops before the next
 * top-level line. Tabs are kept so js-yaml rejects tab indentation and a
 * tab inside quotes survives.
 */
function collectFragment(lines, start) {
  const out = [lines[start]];
  for (let i = start + 1; i < lines.length; i += 1) {
    const line = lines[i];
    if (line === '' || line.startsWith(' ') || line.startsWith('\t') || line.startsWith('#')) {
      out.push(line);
      continue;
    }
    break;
  }
  return out.join('\n');
}

function globsFromLoaded(value, key, flow) {
  if (typeof value === 'string') {
    if (value === '') globsFieldError(key, 'empty value');
    return nonemptyCommaParts(value, key);
  }
  if (Array.isArray(value)) {
    if (value.length === 0) globsFieldError(key, flow ? 'empty flow array' : 'empty value');
    const emptyItem = flow ? 'empty flow array element' : 'empty block list element';
    const typeItem = flow ? 'flow array elements must be strings' : 'block list elements must be strings';
    return value.map(el => {
      if (typeof el !== 'string') globsFieldError(key, typeItem);
      if (el.trim() === '') globsFieldError(key, emptyItem);
      if (/[\n\r]/.test(el)) globsFieldError(key, 'glob contains newline');
      return el;
    });
  }
  globsFieldError(key, 'invalid glob scalar');
}

function globsFromYaml(fragment, key, flow) {
  let doc;
  try {
    doc = yaml.load(fragment, { schema: YAML_GLOBS_SCHEMA });
  } catch (e) {
    globsFieldError(key, String(e.message).split('\n')[0]);
  }
  if (doc === null || typeof doc !== 'object' || Array.isArray(doc) || !Object.prototype.hasOwnProperty.call(doc, key)) globsFieldError(key, 'invalid glob scalar');
  return globsFromLoaded(doc[key], key, flow);
}

function globsFromPlain(raw, key) {
  const hashAt = raw.search(/[ \t]#/);
  const scalar = (hashAt === -1 ? raw : raw.slice(0, hashAt)).trim();
  if (scalar === '') globsFieldError(key, 'empty value');
  return splitComma(scalar, key).map(part => rejectPlain(part.trim(), key));
}

/**
 * Parse a top-level `globs` or `paths` field. Narrow contract, fail-closed.
 * `[`, `"`, `'`, or an empty key line (block) go to js-yaml JSON_SCHEMA.
 * Anything else is a plain scalar on that line, or an Error named with `key`.
 * No top-level key → null. A second top-level key is `duplicate key`.
 *
 * @returns {string[]|null}
 */
function parseGlobsField(frontmatter, key = 'globs') {
  if (frontmatter == null) return null;
  const text = frontmatter.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
  const lines = text.split('\n');
  const re = new RegExp(`^${escapeRegExp(key)}[ \\t]*:(.*)$`);
  const hits = [];
  for (let i = 0; i < lines.length; i += 1) {
    const m = lines[i].match(re);
    if (!m || (m[1] !== '' && m[1][0] !== ' ' && m[1][0] !== '\t' && m[1][0] !== '[')) continue;
    hits.push({ i, after: m[1] });
  }
  if (hits.length === 0) return null;
  if (hits.length > 1) globsFieldError(key, 'duplicate key');
  const { i, after } = hits[0];
  const trimmed = after.trim();
  if (trimmed === '' || trimmed.startsWith('[') || trimmed.startsWith('"') || trimmed.startsWith("'")) {
    return globsFromYaml(collectFragment(lines, i), key, trimmed.startsWith('['));
  }
  return globsFromPlain(after, key);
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

/** YAML double-quoted scalar. Controls are escapes so the value stays one line. */
function yamlQuote(value) {
  return `"${String(value).replace(/[\\\u0000-\u001F\u2028\u2029"]/g, ch => {
    if (ch === '\\') return '\\\\';
    if (ch === '"') return '\\"';
    if (ch === '\n') return '\\n';
    if (ch === '\r') return '\\r';
    if (ch === '\t') return '\\t';
    return '\\u' + ch.charCodeAt(0).toString(16).padStart(4, '0');
  })}"`;
}

/** Whether a single glob can appear in the canonical comma-joined scalar. */
function assertGlobCanonElement(glob, fileLabel) {
  const label = fileLabel || 'rule';
  if (/[\n\r]/.test(glob)) throw new Error(`${label}: glob contains newline`);
  if (/["\\]/.test(glob)) throw new Error(`${label}: glob cannot be emitted in canonical form: ${glob}`);
  let depth = 0;
  for (const c of glob) {
    if (c === '{') depth += 1;
    else if (c === '}') {
      depth -= 1;
      if (depth < 0) throw new Error(`${label}: unbalanced brace in glob: ${glob}`);
    } else if (c === ',' && depth === 0) {
      throw new Error(`${label}: glob contains comma outside braces: ${glob}`);
    }
  }
  if (depth > 0) throw new Error(`${label}: unbalanced brace in glob: ${glob}`);
}

/**
 * Build `globs: "a,b,c"` line (or null when the list is empty).
 * @param {string[]} globs
 * @param {string} [fileLabel] — for errors
 * @returns {string|null}
 */
function formatCanonicalGlobsLine(globs, fileLabel) {
  if (!globs || globs.length === 0) return null;
  for (const g of globs) assertGlobCanonElement(g, fileLabel);
  const joined = globs.join(',');
  const line = `globs: ${yamlQuote(joined)}`;
  const roundTrip = parseGlobsField(line);
  for (let i = 0; i < globs.length; i += 1) {
    if (roundTrip[i] !== globs[i]) {
      throw new Error(`${fileLabel || 'rule'}: canonical globs failed round-trip`);
    }
  }
  return line;
}

/**
 * Cursor rule frontmatter lines (without --- wrappers), unified for native and upstream.
 */
function buildRuleFrontmatter({ description, alwaysApply, globs, fileLabel }) {
  if (!description) throw new Error(`${fileLabel || 'rule'}: missing description`);
  const lines = [`description: ${yamlQuote(description)}`];
  const globsLine = formatCanonicalGlobsLine(globs, fileLabel);
  if (globsLine) lines.push(globsLine);
  lines.push(`alwaysApply: ${alwaysApply ? 'true' : 'false'}`);
  return lines.join('\n');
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
/**
 * Load description and alwaysApply from rule frontmatter via js-yaml JSON_SCHEMA
 * (same contract as rules-frontmatter phase-check).
 */
function loadRuleFrontmatterFields(frontmatter, fileLabel) {
  if (!frontmatter || String(frontmatter).trim() === '') {
    throw new Error(`${fileLabel}: missing description`);
  }
  let doc;
  try {
    doc = yaml.load(frontmatter, { schema: YAML_GLOBS_SCHEMA });
  } catch (e) {
    throw new Error(`${fileLabel}: invalid YAML frontmatter`);
  }
  if (doc == null || typeof doc !== 'object' || Array.isArray(doc)) {
    throw new Error(`${fileLabel}: invalid YAML frontmatter`);
  }
  const description = doc.description;
  if (typeof description !== 'string' || description.trim() === '') {
    throw new Error(`${fileLabel}: description must be a non-empty string`);
  }
  if (typeof doc.alwaysApply !== 'boolean') {
    throw new Error(`${fileLabel}: alwaysApply must be boolean`);
  }
  return { description, alwaysApply: doc.alwaysApply };
}

function stripLeadingBom(text) {
  return String(text).replace(/^\uFEFF/, '');
}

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

  const fileLabel = `${namespace}/${relFile}`;

  if (nativeContent !== null && nativeContent !== undefined) {
    const nativeStripped = stripLeadingBom(nativeContent);
    const parts = T.splitFrontmatter(nativeStripped);
    const frontmatter = parts.frontmatter || '';
    const renamed = applyAgentRefs(transformRuleBody(
      parts.frontmatter ? parts.body.replace(/^\r?\n/, '') : nativeStripped,
      namespace,
      siblingFiles
    ));
    const { description, alwaysApply } = loadRuleFrontmatterFields(frontmatter, fileLabel);
    const globsList = parseGlobsField(frontmatter) || [];
    const fmOut = buildRuleFrontmatter({
      description,
      alwaysApply,
      globs: alwaysApply ? [] : globsList,
      fileLabel,
    });
    const globsCount = globsList.length;
    return {
      content: `---\n${fmOut}\n---\n${renamed.body}`,
      meta: {
        source: 'native',
        description,
        alwaysApply,
        globs: alwaysApply || globsCount === 0 ? null : globsCount,
        agentRefReplacements: renamed.agentRefReplacements,
        agentRefStructured: renamed.agentRefStructured,
      },
    };
  }

  const upstreamStripped = stripLeadingBom(content);
  const parts = T.splitFrontmatter(upstreamStripped);
  const globsList = parseGlobsField(parts.frontmatter, 'paths') || [];
  const renamed = applyAgentRefs(transformRuleBody(
    parts.frontmatter ? parts.body.replace(/^\r?\n/, '') : upstreamStripped,
    namespace,
    siblingFiles
  ));
  const h1 = extractH1(renamed.body);
  const description = h1 || `ECC ${namespace} rules (${relFile.replace(/\.md$/, '')})`;
  // Shipped common rules are alwaysApply (8 after exclusions). Other
  // namespaces stay false and keep globs when present.
  const alwaysApply = namespace === 'common';

  const fmOut = buildRuleFrontmatter({
    description,
    alwaysApply,
    globs: alwaysApply ? [] : globsList,
    fileLabel,
  });

  return {
    content: `---\n${fmOut}\n---\n${renamed.body}`,
    meta: {
      source: 'upstream',
      description,
      alwaysApply,
      globs: alwaysApply || globsList.length === 0 ? null : globsList.length,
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
  loadRuleFrontmatterFields,
  formatCanonicalGlobsLine,
  assertGlobCanonElement,
  buildRuleFrontmatter,
  extractH1,
  transformRuleBody,
  transformRule,
  createRuleRefTransform,
  buildContextSkill,
};
