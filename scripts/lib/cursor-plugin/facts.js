'use strict';

/**
 * Bundle facts registry: load/validate bundle-facts.json, scan the built
 * plugin tree, and produce fact hits / class counts / frozen checks.
 *
 * Schema errors, unknown keys, bad/ReDoS regex → FAIL with SUMMARY (no bare throw
 * for verify orchestration). Facts are heuristic stretch-guards, not proofs.
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawnSync } = require('child_process');
const { Worker } = require('worker_threads');
const {
  walkBundleFiles,
  stripAllowlisted,
  scanBarePluginRoot,
  scanUnbalancedMarkdownFences,
  scanClaudeBundle,
} = require('./claude-bundle-scan');
const { stripBom, normalizeBundleText } = require('./bundle-text');
const {
  segmentMarkdown,
  iterSections,
  isGfmTableSeparator: isGfmTableSeparatorBlock,
  headingLevel: mdHeadingLevel,
  splitTableCells,
  splitSentences,
  isMarkdownFenceLang,
  segmentFenceContentAsMarkdown,
} = require('./markdown-blocks');

const REPO_ROOT = path.resolve(__dirname, '..', '..', '..');
const DEFAULT_REGISTRY_PATH = path.join(
  REPO_ROOT,
  'cursor-plugin',
  'maps',
  'bundle-facts.json'
);
const DEFAULT_ALLOWLIST_PATH = path.join(
  REPO_ROOT,
  'cursor-plugin',
  'maps',
  'claude-bundle-allowlist.json'
);

const FACT_KEYS = new Set([
  'id', 'statement', 'source', 'status', 'mode',
  'forbid', 'require', 'scope', 'allow',
]);
const FORBID_KEYS = new Set([
  'pattern', 'flags', 'substring', 'window', 'kind', 'normalizePaths', 'skipIfNegated',
]);
const REQUIRE_KEYS = new Set(['pattern', 'flags', 'substring', 'window', 'min', 'kind', 'normalizePaths']);
const ALLOW_KEYS = new Set(['file', 'substring', 'count']);
const CLASS_KEYS = new Set([
  'id', 'description', 'kind', 'baseline', 'countHow',
  'pattern', 'flags', 'excludePattern', 'excludeFlags', 'source',
]);
const FROZEN_KEYS = new Set([
  'id', 'file', 'field', 'sha256', 'until', 'reason', 'date', 'fragment',
]);
const ROOT_KEYS = new Set(['version', 'comment', 'facts', 'classes', 'frozen']);

const AGENT_FRONTMATTER_ALLOW = new Set([
  'name', 'description', 'model', 'readonly', 'is_background',
]);

const DEFAULT_FACTS_TIMEOUT_MS = 120000;
const REDOS_PROBE_TIMEOUT_MS = 80;
const REMOTE_CLIENTS_SECTION_MAX_LINES = 40;

let _yaml;
function loadYaml() {
  if (!_yaml) _yaml = require('js-yaml');
  return _yaml;
}

function failSummary(message) {
  return {
    ok: false,
    summary: `## SUMMARY\nFACTS: FAIL\n${message}`,
    error: message,
  };
}

function assertPlainObject(value, label) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`${label} must be an object`);
  }
}

function assertNoUnknownKeys(obj, allowed, label) {
  for (const key of Object.keys(obj)) {
    if (!allowed.has(key)) {
      throw new Error(`${label}: unknown key "${key}"`);
    }
  }
}

/**
 * Significant dotted directories in the built plugin that whole-tree facts must
 * still scan. Bundle inventory (find -name '.*'): only `.cursor-plugin/` is a
 * dotted directory; the other hit is a service file
 * `skills/taste-application/scripts/.gitignore` (kept out of whole-tree globs).
 */
const WHOLE_TREE_DOT_DIRS = new Set(['.cursor-plugin']);

/**
 * Convert a glob with *, **, ? into a RegExp. Always used (no path.matchesGlob).
 * Dotfiles / dotted path segments are not matched by * or ** unless the pattern
 * segment itself starts with a literal '.' (same as Node path.matchesGlob),
 * except whole-tree globs ('**' + '/*' and '**') which also include
 * WHOLE_TREE_DOT_DIRS.
 */
function globToRegExp(pattern) {
  const src = String(pattern || '');
  // Non-dot path segment (fnmatch/dot:false): empty or does not start with '.'
  const seg = '(?:[^./][^/]*)?';
  const segs = `(?:${seg}(?:/${seg})*)?`;
  let out = '^';
  for (let i = 0; i < src.length; i += 1) {
    const ch = src[i];
    if (ch === '*') {
      if (src[i + 1] === '*') {
        if (src[i + 2] === '/') {
          out += `(?:${segs}/)?`;
          i += 2;
        } else {
          out += segs;
          i += 1;
        }
      } else {
        out += seg;
      }
    } else if (ch === '?') {
      // single non-slash char that is not a leading-dot segment starter alone —
      // match one non-slash, non-leading-dot when at segment start is hard in
      // pure regex; treat ? as one non-slash char (explicit patterns rarely use ? for dots)
      out += '[^/]';
    } else if ('+.^${}()|[]\\'.includes(ch)) {
      out += `\\${ch}`;
    } else {
      out += ch;
    }
  }
  out += '$';
  return new RegExp(out);
}

function matchGlob(relPath, pattern) {
  if (typeof pattern !== 'string' || !pattern) return false;
  const posix = String(relPath).split(path.sep).join('/');
  if (pattern === '**/*' || pattern === '**') {
    const segs = posix.split('/');
    const base = segs[segs.length - 1] || '';
    // Service/dotfiles (.gitignore) stay unscanned by whole-tree facts.
    if (base.startsWith('.')) return false;
    // Significant plugin metadata dirs (currently: .cursor-plugin/).
    if (segs.length >= 2 && WHOLE_TREE_DOT_DIRS.has(segs[0])) return true;
    return !segs.some((seg) => seg.startsWith('.'));
  }
  return globToRegExp(pattern).test(posix);
}

/**
 * scope: [] (or omitted → defaulted) means the whole bundle.
 * Empty array is intentional "all files", not an error — see AGENT-RULES.
 */
function matchScope(relPath, scopes) {
  if (!scopes || scopes.length === 0) return true;
  return scopes.some((pattern) => matchGlob(relPath, pattern));
}

/** True when a regex group body contains + / * / {n, at any nesting depth. */
function groupBodyHasQuantifier(body) {
  const src = String(body);
  for (let i = 0; i < src.length; i += 1) {
    if (src[i] === '\\') {
      i += 1;
      continue;
    }
    if (src[i] === '[') {
      // skip character class
      i += 1;
      while (i < src.length) {
        if (src[i] === '\\') {
          i += 2;
          continue;
        }
        if (src[i] === ']') break;
        i += 1;
      }
      continue;
    }
    if (src[i] === '(') {
      const end = findMatchingParen(src, i);
      if (end < 0) break;
      if (groupBodyHasQuantifier(src.slice(i + 1, end))) return true;
      i = end;
      continue;
    }
    if (src[i] === '+' || src[i] === '*') return true;
    if (src[i] === '{' && /^\{[1-9][0-9]*,/.test(src.slice(i))) return true;
  }
  return false;
}

/**
 * Nested quantifiers at any depth: a quantified group whose body itself
 * contains a quantifier — e.g. (a+)+, ((a)+)+, (a*){2,}. Outer ? is fine.
 */
function hasNestedQuantifiers(pattern) {
  const src = String(pattern);
  for (let i = 0; i < src.length; i += 1) {
    if (src[i] === '\\') {
      i += 1;
      continue;
    }
    if (src[i] !== '(') continue;
    const end = findMatchingParen(src, i);
    if (end < 0) break;
    const body = src.slice(i + 1, end);
    const after = src.slice(end + 1);
    const quantified = /^[+*]/.test(after) || /^\{[1-9][0-9]*,/.test(after);
    if (quantified && groupBodyHasQuantifier(body)) return true;
    // continue scanning inside for deeper quantified groups
  }
  return false;
}

function findMatchingParen(src, openIndex) {
  let depth = 0;
  for (let i = openIndex; i < src.length; i += 1) {
    const ch = src[i];
    if (ch === '\\') {
      i += 1;
      continue;
    }
    if (ch === '(') depth += 1;
    else if (ch === ')') {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return -1;
}

function groupBodyHasTopLevelAlternation(body) {
  let depth = 0;
  for (let i = 0; i < body.length; i += 1) {
    const ch = body[i];
    if (ch === '\\') {
      i += 1;
      continue;
    }
    if (ch === '(') depth += 1;
    else if (ch === ')') depth = Math.max(0, depth - 1);
    else if (ch === '|' && depth === 0) return true;
  }
  return false;
}

/**
 * Quantified group with | (e.g. (a|a)+ / (?:a|b)*) — branches can race on the
 * same input. Also rejects nested quantifiers. Outer ? is allowed.
 */
function hasReDoSRisk(pattern) {
  const src = String(pattern);
  if (hasNestedQuantifiers(src)) return true;
  for (let i = 0; i < src.length; i += 1) {
    if (src[i] === '\\') {
      i += 1;
      continue;
    }
    if (src[i] !== '(') continue;
    const end = findMatchingParen(src, i);
    if (end < 0) break;
    const body = src.slice(i + 1, end);
    const after = src.slice(end + 1);
    const quantified = /^[+*]/.test(after) || /^\{[1-9][0-9]*,/.test(after);
    if (quantified && groupBodyHasTopLevelAlternation(body)) return true;
    i = end;
  }
  return false;
}

const REDOS_PROBE_STRINGS = Object.freeze([
  'a'.repeat(40),
  `${'a'.repeat(30)}!`,
  `${'ab'.repeat(25)}c`,
  `${'x'.repeat(40)}y`,
  `${'0'.repeat(40)}1`,
]);

function probeRegexReDoS(pattern, flags, timeoutMs = REDOS_PROBE_TIMEOUT_MS) {
  return new Promise((resolve) => {
    const workerCode = `
      const { parentPort, workerData } = require('worker_threads');
      try {
        const re = new RegExp(workerData.pattern, workerData.flags || '');
        for (const s of workerData.strings) re.test(s);
        parentPort.postMessage({ ok: true });
      } catch (err) {
        parentPort.postMessage({ ok: false, error: err.message });
      }
    `;
    let settled = false;
    let worker;
    try {
      worker = new Worker(workerCode, {
        eval: true,
        workerData: { pattern, flags: flags || '', strings: REDOS_PROBE_STRINGS },
      });
    } catch (err) {
      resolve({ ok: false, error: err.message });
      return;
    }
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      worker.terminate().catch(() => {});
      resolve({ ok: false, error: 'ReDoS probe timeout' });
    }, timeoutMs);
    worker.on('message', (msg) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      worker.terminate().catch(() => {});
      resolve(msg && msg.ok ? { ok: true } : { ok: false, error: (msg && msg.error) || 'probe failed' });
    });
    worker.on('error', (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ ok: false, error: err.message });
    });
  });
}

const _probeSyncCache = new Map();

/**
 * Sync ReDoS probe for the verify load path (hard timeout via spawnSync).
 * Results are cached per pattern+flags for repeated registry loads in tests.
 */
function probeRegexReDoSSync(pattern, flags, timeoutMs = REDOS_PROBE_TIMEOUT_MS) {
  const key = `${flags || ''}::${pattern}`;
  if (_probeSyncCache.has(key)) return _probeSyncCache.get(key);
  const runner = `
    const re = new RegExp(${JSON.stringify(pattern)}, ${JSON.stringify(flags || '')});
    const strings = ${JSON.stringify([...REDOS_PROBE_STRINGS])};
    for (const s of strings) re.test(s);
  `;
  const res = spawnSync(process.execPath, ['-e', runner], {
    timeout: timeoutMs,
    encoding: 'utf8',
  });
  let result;
  if (res.error && (res.error.code === 'ETIMEDOUT' || res.signal === 'SIGTERM')) {
    result = { ok: false, error: 'ReDoS probe timeout' };
  } else if (res.status !== 0 && res.status != null) {
    result = { ok: false, error: (res.stderr || res.stdout || 'probe failed').slice(0, 200) };
  } else {
    result = { ok: true };
  }
  _probeSyncCache.set(key, result);
  return result;
}

function compileRegex(pattern, flags, label, opts = {}) {
  if (typeof pattern !== 'string' || pattern.length === 0) {
    throw new Error(`${label}: pattern must be a non-empty string`);
  }
  if (flags != null && typeof flags !== 'string') {
    throw new Error(`${label}: flags must be a string`);
  }
  if (hasReDoSRisk(pattern)) {
    throw new Error(`${label}: ReDoS-prone pattern in /${pattern}/`);
  }
  if (opts.probeSync) {
    const probe = probeRegexReDoSSync(pattern, flags || '');
    if (!probe.ok) {
      throw new Error(`${label}: ReDoS risk (${probe.error}) in /${pattern}/`);
    }
  }
  try {
    return new RegExp(pattern, flags || '');
  } catch (err) {
    throw new Error(`${label}: invalid regex: ${err.message}`);
  }
}

async function compileRegexSafeAsync(pattern, flags, label) {
  const re = compileRegex(pattern, flags, label);
  const probe = await probeRegexReDoS(pattern, flags || '');
  if (!probe.ok) {
    throw new Error(`${label}: ReDoS risk (${probe.error}) in /${pattern}/`);
  }
  return re;
}

function validateAllowEntry(entry, label) {
  assertPlainObject(entry, label);
  assertNoUnknownKeys(entry, ALLOW_KEYS, label);
  if (typeof entry.file !== 'string' || !entry.file) {
    throw new Error(`${label}: file must be a non-empty string`);
  }
  if (typeof entry.substring !== 'string' || !entry.substring) {
    throw new Error(`${label}: substring must be a non-empty string`);
  }
  if (!Number.isInteger(entry.count) || entry.count < 0) {
    throw new Error(`${label}: count must be a non-negative integer`);
  }
}

/**
 * Allow substrings must contain a forbid match PLUS enough surrounding context
 * (≥ ALLOW_EXTRA_CONTEXT_MIN chars outside that match) so a bare forbid token
 * like "Reload Window" cannot erase both legal and illegal lines.
 */
const ALLOW_EXTRA_CONTEXT_MIN = 10;

function firstForbidMatchInSubstring(sub, forbidRules) {
  for (const rule of forbidRules || []) {
    if (rule.pattern != null) {
      let re;
      try {
        re = new RegExp(rule.pattern, rule.flags || '');
      } catch (_) {
        continue;
      }
      const m = re.exec(sub);
      if (m) return { rule, match: m[0], index: m.index };
    } else if (typeof rule.substring === 'string' && rule.substring) {
      const idx = sub.indexOf(rule.substring);
      if (idx >= 0) return { rule, match: rule.substring, index: idx };
    }
  }
  return null;
}

/** Non-overlapping forbid matches for one rule inside an allow substring. */
function countNonOverlappingForbidMatches(sub, rule) {
  const matches = [];
  if (rule.pattern != null) {
    let re;
    try {
      const flags = (rule.flags || '').includes('g') ? rule.flags : `${rule.flags || ''}g`;
      re = new RegExp(rule.pattern, flags);
    } catch (_) {
      return 0;
    }
    let m;
    while ((m = re.exec(sub)) !== null) {
      matches.push({ start: m.index, end: m.index + m[0].length });
      if (m[0].length === 0) break;
    }
  } else if (typeof rule.substring === 'string' && rule.substring) {
    let from = 0;
    while (from <= sub.length) {
      const idx = sub.indexOf(rule.substring, from);
      if (idx < 0) break;
      matches.push({ start: idx, end: idx + rule.substring.length });
      from = idx + Math.max(rule.substring.length, 1);
    }
  }
  // Greedy non-overlapping count left-to-right
  let count = 0;
  let cursor = 0;
  for (const m of matches) {
    if (m.start >= cursor) {
      count += 1;
      cursor = m.end;
    }
  }
  return count;
}

function assertAllowCoversForbid(entry, forbidRules, label) {
  const sub = entry.substring;
  const hit = firstForbidMatchInSubstring(sub, forbidRules);
  if (!hit) {
    throw new Error(
      `${label}: allow не покрывает нарушение: substring must match a forbid rule of the fact`
    );
  }
  const extra = sub.length - hit.match.length;
  if (extra < ALLOW_EXTRA_CONTEXT_MIN) {
    throw new Error(
      `${label}: allow не покрывает нарушение: substring needs ≥${ALLOW_EXTRA_CONTEXT_MIN} chars of context outside the forbid match (have ${extra})`
    );
  }
  // Reject allows that pack ≥2 non-overlapping forbid matches (MEDIUM 4):
  // one substring occurrence must not erase two independent violations.
  for (const rule of forbidRules || []) {
    const n = countNonOverlappingForbidMatches(sub, rule);
    if (n >= 2) {
      throw new Error(
        `${label}: allow не покрывает нарушение: substring contains ${n} non-overlapping forbid matches (max 1)`
      );
    }
  }
}

function validateRuleList(list, label, keySet) {
  if (list == null) return [];
  if (!Array.isArray(list)) throw new Error(`${label} must be an array`);
  return list.map((rule, index) => {
    const ruleLabel = `${label}[${index}]`;
    assertPlainObject(rule, ruleLabel);
    assertNoUnknownKeys(rule, keySet, ruleLabel);
    if (rule.pattern != null) {
      compileRegex(rule.pattern, rule.flags || '', ruleLabel);
    } else if (typeof rule.substring !== 'string' || !rule.substring) {
      throw new Error(`${ruleLabel}: need pattern or substring`);
    }
    if (rule.window != null && (!Number.isInteger(rule.window) || rule.window < 0)) {
      throw new Error(`${ruleLabel}: window must be a non-negative integer`);
    }
    if (rule.min != null && (!Number.isInteger(rule.min) || rule.min < 1)) {
      throw new Error(`${ruleLabel}: min must be a positive integer`);
    }
    if (rule.kind != null && rule.kind !== 'line' && rule.kind !== 'block') {
      throw new Error(`${ruleLabel}: kind must be line|block`);
    }
    return rule;
  });
}

function validateFact(fact, index, seenIds) {
  const label = `facts[${index}]`;
  assertPlainObject(fact, label);
  assertNoUnknownKeys(fact, FACT_KEYS, label);
  if (typeof fact.id !== 'string' || !fact.id) {
    throw new Error(`${label}: id required`);
  }
  if (seenIds.has(fact.id)) throw new Error(`duplicate fact id: ${fact.id}`);
  seenIds.add(fact.id);
  if (typeof fact.statement !== 'string' || !fact.statement) {
    throw new Error(`${label}: statement required`);
  }
  if (typeof fact.source !== 'string' || !fact.source) {
    throw new Error(`${label}: source required`);
  }
  if (fact.status !== 'verified' && fact.status !== 'unverified') {
    throw new Error(`${label}: status must be verified|unverified`);
  }
  if (fact.mode !== 'observe' && fact.mode !== 'block') {
    throw new Error(`${label}: mode must be observe|block`);
  }
  const forbid = validateRuleList(fact.forbid, `${label}.forbid`, FORBID_KEYS);
  const require = validateRuleList(fact.require, `${label}.require`, REQUIRE_KEYS);
  if (forbid.length === 0 && require.length === 0) {
    throw new Error(`${label}: need forbid and/or require`);
  }
  if (fact.scope != null) {
    if (!Array.isArray(fact.scope) || fact.scope.some(s => typeof s !== 'string')) {
      throw new Error(`${label}: scope must be an array of strings`);
    }
  }
  const allow = Array.isArray(fact.allow) ? fact.allow : (fact.allow == null ? [] : null);
  if (!allow) throw new Error(`${label}: allow must be an array`);
  allow.forEach((entry, i) => {
    const allowLabel = `${label}.allow[${i}]`;
    validateAllowEntry(entry, allowLabel);
    if (forbid.length > 0) {
      assertAllowCoversForbid(entry, forbid, allowLabel);
    }
  });
  return { ...fact, forbid, require, allow, scope: fact.scope || ['**/*'] };
}

function validateClass(cls, index, seenIds) {
  const label = `classes[${index}]`;
  assertPlainObject(cls, label);
  assertNoUnknownKeys(cls, CLASS_KEYS, label);
  if (typeof cls.id !== 'string' || !cls.id) throw new Error(`${label}: id required`);
  if (seenIds.has(cls.id)) throw new Error(`duplicate class id: ${cls.id}`);
  seenIds.add(cls.id);
  if (typeof cls.description !== 'string' || !cls.description) {
    throw new Error(`${label}: description required`);
  }
  if (cls.kind !== 'zero' && cls.kind !== 'ratchet') {
    throw new Error(`${label}: kind must be zero|ratchet`);
  }
  if (cls.kind === 'ratchet') {
    if (!Number.isInteger(cls.baseline) || cls.baseline < 0) {
      throw new Error(`${label}: ratchet baseline must be a non-negative integer`);
    }
  }
  if (cls.pattern) compileRegex(cls.pattern, cls.flags || '', `${label}.pattern`);
  if (cls.excludePattern) {
    compileRegex(cls.excludePattern, cls.excludeFlags || '', `${label}.excludePattern`);
  }
  return cls;
}

function validateFrozen(entry, index, seenIds) {
  const label = `frozen[${index}]`;
  assertPlainObject(entry, label);
  assertNoUnknownKeys(entry, FROZEN_KEYS, label);
  if (typeof entry.id !== 'string' || !entry.id) throw new Error(`${label}: id required`);
  if (seenIds.has(entry.id)) throw new Error(`duplicate frozen id: ${entry.id}`);
  seenIds.add(entry.id);
  if (typeof entry.file !== 'string' || !entry.file) {
    throw new Error(`${label}: file required`);
  }
  if (typeof entry.sha256 !== 'string' || !/^[a-f0-9]{64}$/i.test(entry.sha256)) {
    throw new Error(`${label}: sha256 must be 64 hex chars`);
  }
  if (typeof entry.until !== 'string' || !entry.until) {
    throw new Error(`${label}: until required`);
  }
  if (typeof entry.reason !== 'string' || !entry.reason) {
    throw new Error(`${label}: reason required`);
  }
  if (typeof entry.date !== 'string' || !entry.date) {
    throw new Error(`${label}: date required`);
  }
  if (entry.field != null && typeof entry.field !== 'string') {
    throw new Error(`${label}: field must be a string`);
  }
  if (entry.fragment != null && typeof entry.fragment !== 'string') {
    throw new Error(`${label}: fragment must be a string`);
  }
  if (!entry.field && !entry.fragment) {
    throw new Error(`${label}: need field or fragment`);
  }
  return entry;
}

/**
 * Load and strictly validate the registry. Async when probing ReDoS.
 * Sync wrapper loadFactsRegistry still works for schema+static ReDoS;
 * loadFactsRegistryAsync also runs worker probes.
 */
function loadFactsRegistry(registryPath = DEFAULT_REGISTRY_PATH) {
  let raw;
  try {
    raw = fs.readFileSync(registryPath, 'utf8');
  } catch (err) {
    return failSummary(`cannot read registry: ${err.message}`);
  }
  let doc;
  try {
    doc = JSON.parse(stripBom(raw));
  } catch (err) {
    return failSummary(`invalid registry JSON: ${err.message}`);
  }
  try {
    assertPlainObject(doc, 'registry');
    assertNoUnknownKeys(doc, ROOT_KEYS, 'registry');
    if (!Number.isInteger(doc.version)) {
      throw new Error('registry.version must be an integer');
    }
    if (!Array.isArray(doc.facts)) throw new Error('registry.facts must be an array');
    if (!Array.isArray(doc.classes)) throw new Error('registry.classes must be an array');
    if (!Array.isArray(doc.frozen)) throw new Error('registry.frozen must be an array');

    const factIds = new Set();
    const facts = doc.facts.map((f, i) => validateFact(f, i, factIds));
    const classIds = new Set();
    const classes = doc.classes.map((c, i) => validateClass(c, i, classIds));
    const frozenIds = new Set();
    const frozen = doc.frozen.map((f, i) => validateFrozen(f, i, frozenIds));

    // Sync ReDoS worker probe on the verify/load path (hard timeout).
    const probeSync = true;
    const compiledFacts = facts.map((fact) => ({
      ...fact,
      forbidCompiled: (fact.forbid || []).map((rule) => ({
        ...rule,
        re: rule.pattern != null
          ? compileRegex(rule.pattern, rule.flags || '', `fact ${fact.id} forbid`, { probeSync })
          : null,
      })),
      requireCompiled: (fact.require || []).map((rule) => ({
        ...rule,
        re: rule.pattern != null
          ? compileRegex(rule.pattern, rule.flags || '', `fact ${fact.id} require`, { probeSync })
          : null,
      })),
    }));

    const compiledClasses = classes.map((cls) => ({
      ...cls,
      re: cls.pattern
        ? compileRegex(cls.pattern, cls.flags || '', `class ${cls.id}`, { probeSync })
        : null,
      excludeRe: cls.excludePattern
        ? compileRegex(cls.excludePattern, cls.excludeFlags || '', `class ${cls.id} exclude`, { probeSync })
        : null,
    }));

    return {
      ok: true,
      registry: {
        version: doc.version,
        comment: doc.comment || '',
        facts: compiledFacts,
        classes: compiledClasses,
        frozen,
        path: registryPath,
      },
    };
  } catch (err) {
    return failSummary(err.message || String(err));
  }
}

async function loadFactsRegistryAsync(registryPath = DEFAULT_REGISTRY_PATH) {
  const loaded = loadFactsRegistry(registryPath);
  if (!loaded.ok) return loaded;
  try {
    for (const fact of loaded.registry.facts) {
      for (const rule of [...(fact.forbid || []), ...(fact.require || [])]) {
        if (rule.pattern) {
          await compileRegexSafeAsync(
            rule.pattern,
            rule.flags || '',
            `fact ${fact.id}`
          );
        }
      }
    }
    for (const cls of loaded.registry.classes) {
      if (cls.pattern) {
        await compileRegexSafeAsync(cls.pattern, cls.flags || '', `class ${cls.id}`);
      }
      if (cls.excludePattern) {
        await compileRegexSafeAsync(
          cls.excludePattern,
          cls.excludeFlags || '',
          `class ${cls.id} exclude`
        );
      }
    }
    return loaded;
  } catch (err) {
    return failSummary(err.message || String(err));
  }
}

function readBundleTextMap(bundleRoot) {
  const map = new Map();
  for (const file of walkBundleFiles(bundleRoot)) {
    const rel = path.relative(bundleRoot, file).split(path.sep).join('/');
    if (rel.includes('__pycache__') || rel.endsWith('.pyc')) continue;
    let text;
    try {
      text = normalizeBundleText(fs.readFileSync(file, 'utf8'));
    } catch (err) {
      map.set(rel, { error: err.message, text: null, lines: [], blocks: [] });
      continue;
    }
    map.set(rel, {
      text,
      lines: text.split(/\n/),
      blocks: segmentMarkdown(text),
      error: null,
    });
  }
  return map;
}

function countSubstring(text, substring) {
  if (!substring) return 0;
  return text.split(substring).length - 1;
}

function checkAllowCounts(textByRel, allowEntries, coverCounts) {
  const problems = [];
  for (const entry of allowEntries || []) {
    const file = textByRel.get(entry.file);
    if (!file || file.text == null) {
      problems.push({
        type: 'missing-file',
        file: entry.file,
        substring: entry.substring,
        expected: entry.count,
        found: 0,
        message: `allow missing file: ${entry.file}`,
      });
      continue;
    }
    const occurrences = countSubstring(file.text, entry.substring);
    const key = `${entry.file}::${entry.substring}`;
    const covered = coverCounts ? (coverCounts.get(key) || 0) : null;

    // Substring must still appear exactly `count` times (stale/overflow guard).
    if (occurrences !== entry.count) {
      const kind = occurrences < entry.count ? 'stale-allow' : 'allow-overflow';
      problems.push({
        type: kind,
        file: entry.file,
        substring: entry.substring,
        expected: entry.count,
        found: occurrences,
        message: occurrences < entry.count
          ? `stale allow: ${entry.file} '${entry.substring.slice(0, 60)}' found ${occurrences}, expected ${entry.count}`
          : `allow overflow: ${entry.file} '${entry.substring.slice(0, 60)}' found ${occurrences}, expected ${entry.count}`,
      });
      continue;
    }
    // When coverage was tracked, count must equal forbid matches actually covered.
    if (covered != null && covered !== entry.count) {
      problems.push({
        type: covered < entry.count ? 'stale-allow' : 'allow-overflow',
        file: entry.file,
        substring: entry.substring,
        expected: entry.count,
        found: covered,
        message: `allow cover mismatch: ${entry.file} '${entry.substring.slice(0, 60)}' covered ${covered}, expected ${entry.count}`,
      });
    }
  }
  return problems;
}

/**
 * (B) Normalize prose for path/label matching in one place:
 * unwrap ` ** * _ around tokens, \ → /, home env/drive → ~.
 * Path compares that need case-folding use normalizePathProseFold.
 */
function normalizePathProse(text) {
  let s = String(text);
  s = s.replace(/`([^`]+)`/g, '$1');
  s = s.replace(/\*\*([^*]+)\*\*/g, '$1');
  s = s.replace(/\*([^*]+)\*/g, '$1');
  s = s.replace(/_([^_\s][^_]*)_/g, '$1');
  s = s.replace(/%USERPROFILE%/gi, '~');
  s = s.replace(/\$HOME\b/g, '~');
  s = s.replace(/\$\{HOME\}/g, '~');
  // Drive-letter home paths (before or after slash normalization)
  s = s.replace(/[A-Za-z]:\\Users\\[^\\\s`"'|]+/gi, '~');
  s = s.replace(/\\+/g, '/');
  s = s.replace(/[A-Za-z]:\/Users\/[^/\s`"'|]+/gi, '~');
  return s;
}

function normalizePathProseFold(text) {
  return normalizePathProse(text).toLowerCase();
}

/** Data-home label shape (shared with scanners): used to keep "label: value" one clause. */
const DATA_HOME_LABEL_RE =
  /(?:default\s+)?(?:agent\s+)?data\s+home\b|(?:default\s+)?agent\s+data\s+directory\b/i;

/**
 * Hard sentence enders (. ; ! ?) — used when deciding whether a colon cuts a
 * clause that began with do not / don't / never.
 */
function isHardSentenceBoundaryAt(text, i) {
  const ch = text[i];
  if (ch !== '.' && ch !== ';' && ch !== '!' && ch !== '?') return false;
  const next = i + 1 < text.length ? text[i + 1] : '';
  if (next && !/\s/.test(next)) return false;
  if (ch === '.') {
    const before = text.slice(Math.max(0, i - 4), i + 1);
    if (/(?:e\.g|i\.e|etc)\.$/i.test(before)) return false;
  }
  return true;
}

/**
 * True when text[i] is a clause/sentence ender that is not inside a path,
 * number, abbrev, drive letter, URL scheme, or data-home "label: value".
 * (D) extends (A) with colon-as-boundary rules.
 * A colon does not cut a clause begun by real do not / don't / never.
 */
function isSentenceBoundaryAt(text, i) {
  const ch = text[i];
  if (ch === ':') {
    // C:\ or C:/
    if (i > 0 && /[A-Za-z]/.test(text[i - 1])
      && i + 1 < text.length && (text[i + 1] === '\\' || text[i + 1] === '/')) {
      return false;
    }
    // http: / https:
    const proto = text.slice(Math.max(0, i - 5), i);
    if (/https?$/i.test(proto)) return false;
    // data-home "label: value" stays one clause
    const lineStart = text.lastIndexOf('\n', i - 1) + 1;
    const beforeColon = text.slice(lineStart, i).replace(/^\s*#+\s*/, '').replace(/\*\*/g, '');
    if (DATA_HOME_LABEL_RE.test(beforeColon)) return false;
    // Do not / don't / never … to: path — colon stays inside the negated clause
    let clauseStart = 0;
    for (let j = i - 1; j >= 0; j -= 1) {
      if (isHardSentenceBoundaryAt(text, j)) {
        clauseStart = j + 1;
        break;
      }
    }
    const clauseBefore = stripVacuousNegationPhrases(text.slice(clauseStart, i));
    if (/\b(?:do\s+not|don't|never)\b/i.test(clauseBefore)) return false;
    return true;
  }
  return isHardSentenceBoundaryAt(text, i);
}

const TRAILING_CLAUSE_RE = /,\s*(?:which|that|but|and)\b/gi;

/**
 * (A)+(D) Clause bounds for a match: sentence/colon enders and trailing
 * ", which|that|but|and …" tails.
 */
function clauseBoundsForMatch(text, matchStart, matchEnd) {
  const s = String(text);
  let start = 0;
  for (let i = matchStart - 1; i >= 0; i -= 1) {
    if (isSentenceBoundaryAt(s, i)) {
      start = i + 1;
      break;
    }
  }
  // If a trailing-clause marker sits before the match, the match lives in that tail.
  TRAILING_CLAUSE_RE.lastIndex = 0;
  let m;
  let lastTrail = -1;
  const before = s.slice(0, matchStart);
  while ((m = TRAILING_CLAUSE_RE.exec(before)) !== null) {
    let blocked = false;
    for (let i = m.index; i < matchStart; i += 1) {
      if (isSentenceBoundaryAt(s, i)) {
        blocked = true;
        break;
      }
    }
    if (!blocked) lastTrail = m.index;
  }
  if (lastTrail >= 0) start = lastTrail;

  let end = s.length;
  for (let i = matchEnd; i < s.length; i += 1) {
    if (isSentenceBoundaryAt(s, i)) {
      end = i;
      break;
    }
  }
  // Truncate at a trailing-clause marker that starts AFTER the match
  // (so ", which are not …" does not belong to the match clause).
  const from = s.slice(matchEnd);
  const trailAfter = from.match(/,\s*(?:which|that|but|and)\b/i);
  if (trailAfter && trailAfter.index != null) {
    const abs = matchEnd + trailAfter.index;
    if (abs < end) end = abs;
  }
  return { start, end, clause: s.slice(start, end) };
}

const NEGATION_BEFORE_RE =
  /\b(?:never|unlike|instead\s+of|rather\s+than|do\s+not|does\s+not|did\s+not|don't|doesn't|didn't|is\s+not|are\s+not|isn't|aren't|not)\b/i;

/**
 * Strip vacuous negation phrases (D): "not only", "do not forget/skip/miss",
 * "does not change (that|the …)", leaving only real negations.
 */
function stripVacuousNegationPhrases(before) {
  let b = String(before);
  b = b.replace(/\bnot\s+only\b/gi, ' ');
  b = b.replace(
    /\b(?:do\s+not|don't|does\s+not|did\s+not)\s+(?:forget|skip|miss|wait)(?:\s+(?:to|for))?\b/gi,
    ' '
  );
  b = b.replace(
    /\bdoes\s+not\s+change\b(?:\s+(?:that|the)\b[^.:;!?]*)?/gi,
    ' '
  );
  // "is/are not X but " — the "but Y" object is affirmed; drop the vacuous is-not.
  b = b.replace(/\b(?:is|are|was|were)\s+not\b[\s\S]*?\bbut\s+$/i, ' ');
  return b;
}

/**
 * (A)+(D) Negation extinguishes a match only in the same clause.
 * Vacuous forms (not only, do not forget, does not change, is not X but Y)
 * do not extinguish. Trailing ", which are not …" is another clause.
 */
function isMatchNegated(text, matchStart, matchLength) {
  const len = matchLength == null ? 0 : matchLength;
  const matchEnd = matchStart + Math.max(len, 0);
  const { clause, start } = clauseBoundsForMatch(text, matchStart, matchEnd);
  const localStart = matchStart - start;
  const localEnd = matchEnd - start;
  const before = clause.slice(0, localStart);
  const after = clause.slice(localEnd);

  // Affirmed Y in "is not X but Y" — match is Y
  if (/\b(?:is|are|was|were)\s+not\b[\s\S]*?\bbut\s+$/i.test(before)) {
    return false;
  }

  const cleaned = stripVacuousNegationPhrases(before);
  if (NEGATION_BEFORE_RE.test(cleaned)) return true;

  // "X is not only …" after the object does not negate
  if (/^\s+(?:is|are|was|were)\s+not\s+only\b/i.test(after)) return false;
  if (/^\s+(?:isn't|aren't)\s+only\b/i.test(after)) return false;
  // "X is not …" / "X are not …" immediately after the object
  if (/^\s+(?:is|are|was|were)\s+not\b/i.test(after)) return true;
  if (/^\s+(?:isn't|aren't|wasn't|weren't)\b/i.test(after)) return true;
  // "X not the …" short form (but not "not only")
  if (/^\s+not\s+only\b/i.test(after)) return false;
  if (/^\s+not\s+(?:the|a|an)\b/i.test(after)) return true;
  return false;
}

/** Prefer isMatchNegated with a real match length; this estimates a token run. */
function isNegatedPathContext(text, index) {
  const m = String(text).slice(index).match(/^[^\s,;]+/);
  return isMatchNegated(text, index, m ? m[0].length : 0);
}

function findRuleMatches(rule, text) {
  const hay = rule.normalizePaths ? normalizePathProse(text) : text;
  const out = [];
  if (rule.re) {
    const flags = rule.re.flags.includes('g') ? rule.re.flags : `${rule.re.flags}g`;
    const re = new RegExp(rule.re.source, flags);
    let match;
    while ((match = re.exec(hay)) !== null) {
      out.push({ index: match.index, length: match[0].length, text: match[0], hay });
      if (match[0].length === 0) break;
    }
    return out;
  }
  if (rule.substring) {
    const needle = rule.normalizePaths ? normalizePathProse(rule.substring) : rule.substring;
    let from = 0;
    while (from <= hay.length) {
      const idx = hay.indexOf(needle, from);
      if (idx < 0) break;
      out.push({ index: idx, length: needle.length, text: needle, hay });
      from = idx + Math.max(needle.length, 1);
    }
  }
  return out;
}

/**
 * Allow spans on a line: each occurrence of an allow substring covers at most
 * one forbid match (consumed when used).
 */
function collectAllowSpans(line, fileAllows) {
  const spans = [];
  for (const entry of fileAllows || []) {
    const sub = entry.substring;
    if (!sub) continue;
    let from = 0;
    while (from <= line.length) {
      const idx = line.indexOf(sub, from);
      if (idx < 0) break;
      spans.push({
        start: idx,
        end: idx + sub.length,
        entry,
        used: false,
      });
      from = idx + Math.max(sub.length, 1);
    }
  }
  // Prefer longer spans first so the documented phrase wins over a short token.
  spans.sort((a, b) => (b.end - b.start) - (a.end - a.start) || a.start - b.start);
  return spans;
}

/**
 * A forbid match is covered when it lies entirely inside an allow substring
 * occurrence. Per rule, one occurrence covers the first match and any further
 * matches that overlap it; a second non-overlapping match of the same rule
 * inside the same substring stays a hit (MEDIUM 4).
 */
function coverMatchWithAllow(match, allowSpans, coverCounts, ruleKey) {
  const key = ruleKey || '*';
  for (const span of allowSpans) {
    if (match.index >= span.start && match.index + match.length <= span.end) {
      if (!span.coveredByRule) span.coveredByRule = new Map();
      const prev = span.coveredByRule.get(key);
      if (prev) {
        const overlaps = match.index < prev.end && (match.index + match.length) > prev.start;
        if (!overlaps) return null;
        return span;
      }
      span.coveredByRule.set(key, {
        start: match.index,
        end: match.index + match.length,
      });
      if (!span.used) {
        span.used = true;
        if (coverCounts && span.entry) {
          const ck = `${span.entry.file}::${span.entry.substring}`;
          coverCounts.set(ck, (coverCounts.get(ck) || 0) + 1);
        }
      }
      return span;
    }
  }
  return null;
}

/**
 * True when rule matches text with at least one uncovered forbid hit.
 * Shared allowSpans/coverCounts let overlapping forbid rules on one line share
 * a single allow occurrence.
 */
function ruleMatchesText(rule, text, fileAllows, coverCounts, sharedAllowSpans) {
  const matches = findRuleMatches(rule, text);
  if (matches.length === 0) return false;
  const haystack = rule.normalizePaths ? normalizePathProse(text) : text;
  const allowSpans = sharedAllowSpans || collectAllowSpans(haystack, fileAllows);
  const ruleKey = rule.pattern || rule.substring || '*';
  for (const match of matches) {
    // skipIfNegated defaults to on for path/prose facts; explicit false disables.
    const applyNegation = rule.skipIfNegated !== false;
    if (applyNegation && isMatchNegated(match.hay, match.index, match.length)) {
      continue;
    }
    if (coverMatchWithAllow(match, allowSpans, coverCounts, ruleKey)) continue;
    return true;
  }
  return false;
}

function markdownHeadingLevel(line) {
  return mdHeadingLevel(line);
}

function lineLooksLikeRemoteClientsIntro(line) {
  const norm = String(line).replace(/`/g, '').replace(/\*\*/g, '').trim();
  return /\bremote(?:\s+MCP)?\s+clients?\b/i.test(norm);
}

/**
 * Intros that mention remote clients but do not open a listing section:
 * Unlike / local-stdio / negating "is not a remote client" claims.
 * Only affirming intros/headings about remote clients open a section.
 */
function sectionIntroIsNonRemoteClients(introNorm) {
  const t = String(introNorm);
  // Unlike / local-stdio intros are not remote-client listings (clause-level).
  if (/\bunlike\b/i.test(t) && /\bremote\b/i.test(t)) return true;
  if (/\blocal\b/i.test(t) && /\bstdio\b/i.test(t)) return true;
  if (/\blocal(?:\s+MCP)?\s+clients?\b/i.test(t)) return true;
  if (/\bthese\s+are\s+local\b/i.test(t)) return true;
  if (/\brather\s+than\b/i.test(t) && /\bremote\b/i.test(t)) return true;
  // Negating claim about being a remote client — like Unlike, does not open a section
  if (/\b(?:is|are|was|were)\s+not\s+(?:a\s+|an\s+)?remote(?:\s+MCP)?\s+clients?\b/i.test(t)) {
    return true;
  }
  if (/\b(?:isn't|aren't|wasn't|weren't)\s+(?:a\s+|an\s+)?remote(?:\s+MCP)?\s+clients?\b/i.test(t)) {
    return true;
  }
  if (/\bnot\s+(?:a\s+|an\s+)?remote(?:\s+MCP)?\s+client\b/i.test(t)
    && !/\binclude(?:s)?\s+not\s+only\b/i.test(t)) {
    return true;
  }
  return false;
}

function tableHeaderIsHostOrServer(cell) {
  return /^(?:host|hosts|server|servers)\b/i.test(String(cell).trim());
}

const URL_TRANSPORT_RE =
  /\bvia\s+(?:SSE|Streamable\s+HTTP|HTTPS?|URL)\b|\bStreamable\s+HTTP\b|\bSSE\b|\bURL\s+transport\b/i;

function stripClientAnnotations(text) {
  return String(text)
    .replace(/\bGrok Build\b/ig, '')
    .replace(/\([^)]{0,64}\)/g, '')
    .replace(URL_TRANSPORT_RE, '')
    .replace(/\bvia\b/gi, '')
    .replace(/^[-–—:,;.]+/, '')
    .trim();
}

const CLIENT_ACTION_VERB_RE =
  /^(?:Restart|Open|Install|Configure|Run|Start|Stop|Enable|Disable|Use|Call|Invoke|Launch|Reload|Update|Remove|Delete|Create|Add|Write|Read|Copy|Paste|Click|Select)\b/i;

/**
 * Known remote MCP client product names (not arbitrary Capitalized words).
 * After an action verb, an enumeration counts only when another of these appears
 * beside Grok Build — Settings / MCP / Terminal / Window do not.
 * Longest-first for multi-word matches (Visual Studio Code before VS).
 */
const KNOWN_MCP_CLIENT_NAMES = Object.freeze([
  'Visual Studio Code',
  'Claude Desktop',
  'Claude Code',
  'Gemini CLI',
  'JetBrains',
  'Windsurf',
  'Continue',
  'VS Code',
  'Copilot',
  'Cursor',
  'Codex',
  'Cline',
  'Goose',
  'Zed',
]);

const KNOWN_MCP_CLIENT_NAME_RE = new RegExp(
  `\\b(?:${KNOWN_MCP_CLIENT_NAMES.map((n) => n.replace(/[.*+?^${}()|[\\]\\]/g, '\\$&')).join('|')})\\b`,
  'i'
);

/** Dash / colon annotations after a client name (like parentheses). */
const CLIENT_NAME_ANNOTATION_RE =
  /^(?:\s*(?:\([^)]{0,80}\)|via\s+\S[^,]*(?:,\s*\S[^,]*)*|—\s*.+|–\s*.+|-\s+.+|:\s*.+))?\s*$/i;

/**
 * Annotation or parenthetical denies remote-client status:
 * "not remote", "not a/an remote", "not remote-capable", "is not remote".
 */
function annotationDeniesRemote(text) {
  return /\bnot\s+(?:a\s+|an\s+)?remote(?:-capable)?\b/i.test(String(text || ''));
}

/**
 * True when the text after "Grok Build" is only an annotation (parens / via /
 * — / - / :) that denies remote. A later client's "(not a remote …)" does not.
 */
function grokAnnotationDeniesRemote(text) {
  const s = String(text || '');
  const idx = s.search(/\bGrok Build\b/i);
  if (idx < 0) return false;
  const suffix = s.slice(idx + 'Grok Build'.length);
  return CLIENT_NAME_ANNOTATION_RE.test(suffix) && annotationDeniesRemote(suffix);
}

/**
 * True when a comma/and element names a known MCP client (not Settings/MCP/Window).
 * A leading action verb is stripped so "Use Cursor" still matches.
 */
function partContainsKnownClientName(part) {
  let s = String(part).replace(/[`*_]/g, '').trim();
  s = s.replace(/\s*\([^)]*\)\s*/g, ' ').replace(/\s+/g, ' ').trim();
  s = s.replace(/[.,;:!?]+$/g, '').trim();
  if (!s) return false;
  if (CLIENT_ACTION_VERB_RE.test(s)) {
    s = s.replace(CLIENT_ACTION_VERB_RE, '').trim();
  }
  return KNOWN_MCP_CLIENT_NAME_RE.test(s);
}

function splitClientEnumeration(text) {
  const raw = String(text).replace(/`/g, '');
  const main = raw.split(/,\s*(?:which|that|but)\b/i)[0];
  return main.split(/,|\band\b/i).map((p) => p.trim()).filter(Boolean);
}

/** True when an element other than the Grok Build one names a known MCP client. */
function enumerationHasAnotherClientName(body) {
  return splitClientEnumeration(body).some((part) => (
    !/\bGrok Build\b/i.test(part) && partContainsKnownClientName(part)
  ));
}

/**
 * Extract client name tokens from a list item / table cell / comma enumeration.
 * A bullet is a client when Grok Build appears as:
 *   - the whole name (+ optional transport / — / - / : annotation), or
 *   - an element of a comma/and enumeration that also names another client
 *     when the item starts with an action verb, or
 *   - a subject: "Grok Build is/are (a) (remote|supported) client…"
 * Lone action + Grok Build without another client name (Restart/Open …) is not a client.
 * Annotation/paren "not (a|an)? remote" / clause negation / local starts-the-process → not a client.
 */
function extractListedClientTokens(itemText) {
  const t = String(itemText).replace(/`/g, '').trim();
  if (!t) return [];
  if (!/\bGrok Build\b/i.test(t)) return [];
  if (grokAnnotationDeniesRemote(t)) return [];

  const idx = t.search(/\bGrok Build\b/i);
  if (idx >= 0 && isMatchNegated(t, idx, 'Grok Build'.length)) return [];

  const hasUrlTransport = URL_TRANSPORT_RE.test(t);
  if (/\b(?:starts|launches)\s+the\s+process\b/i.test(t) && !hasUrlTransport) {
    return [];
  }
  if (/\b(?:is|are)\s+not\s+(?:a\s+|an\s+)?remote\b/i.test(t)) return [];

  const body = t
    .replace(/^[ \t]*(?:[-*+]|\d+\.)[ \t]+/, '')
    .replace(/\*\*/g, '')
    .trim();

  // Comma / and: a leading action verb counts only with another known MCP client.
  if (/,|\band\b/i.test(body)) {
    if (CLIENT_ACTION_VERB_RE.test(body) && !enumerationHasAnotherClientName(body)) {
      return [];
    }
    return parseCommaClientList(body);
  }

  // Lone action verb + Grok Build without an enumeration → not a listed client
  if (CLIENT_ACTION_VERB_RE.test(body) && /\bGrok Build\b/i.test(body)) {
    return [];
  }

  // Bare name or name + annotation (parens / via / — / - / :)
  const nameOnly = body.match(/^Grok Build\b([\s\S]*)$/i);
  if (nameOnly && CLIENT_NAME_ANNOTATION_RE.test(nameOnly[1] || '')) {
    if (grokAnnotationDeniesRemote(body)) return [];
    if (/\b(?:starts|launches)\s+the\s+process\b/i.test(nameOnly[1] || '') && !hasUrlTransport) {
      return [];
    }
    return ['Grok Build'];
  }

  // Subject: Grok Build is/are (a|one of the) (supported)? (remote)? client(s)
  if (
    /^Grok Build\s+(?:is|are)\s+(?:(?:a|an)\s+|(?:one\s+of\s+(?:the\s+)?))?/i.test(body)
    && /\b(?:remote|supported)\b/i.test(body)
    && /\bclients?\b/i.test(body)
  ) {
    return ['Grok Build'];
  }

  // URL-transport mark with little else → client row
  if (hasUrlTransport) {
    const remainder = stripClientAnnotations(t);
    if (remainder.length <= 40) return ['Grok Build'];
  }

  return [];
}

function parseCommaClientList(textAfterColon) {
  // Drop trailing relative clause before splitting clients
  // ("… Windsurf, which are not local processes") — splitClientEnumeration.
  const parts = splitClientEnumeration(textAfterColon);
  const out = [];
  for (const part of parts) {
    if (!/\bGrok Build\b/i.test(part)) continue;
    const idx = part.search(/\bGrok Build\b/i);
    if (idx >= 0 && isMatchNegated(part, idx, 'Grok Build'.length)) continue;
    if (grokAnnotationDeniesRemote(part)) continue;
    out.push('Grok Build');
  }
  return out;
}

function blockIntroRawText(block) {
  if (!block) return '';
  if (block.type === 'list_item') return block.itemBody != null ? block.itemBody : block.text;
  return block.text || '';
}

function normalizeIntroProse(text) {
  return String(text).replace(/`/g, '').replace(/\*\*/g, '');
}

/**
 * Affirming remote-clients intro on a sentence (not the whole block): heading,
 * paragraph, or list item that mentions remote clients without Unlike/negation.
 * Subject claims ("Grok Build is a remote client") are hit targets under a
 * section, not section openers — otherwise the body paragraph is scanned twice.
 */
function sentenceIsRemoteClientsIntro(sentenceText) {
  const introNorm = normalizeIntroProse(sentenceText);
  if (!lineLooksLikeRemoteClientsIntro(introNorm)) return false;
  if (sectionIntroIsNonRemoteClients(introNorm)) return false;
  const withoutHeading = introNorm.replace(/^\s*#+\s*/, '').replace(/^[ \t]*(?:[-*+]|\d+\.)[ \t]+/, '');
  if (
    /^Grok Build\s+(?:is|are)\s+/i.test(withoutHeading)
    && !REMOTE_CLIENTS_INLINE_ENUM_RE.test(introNorm)
  ) {
    return false;
  }
  return true;
}

/**
 * Block opens a remote-clients section when any sentence (or the heading text)
 * is an affirming remote-clients intro. List items count as intros too.
 */
function blockIsRemoteClientsIntro(block) {
  if (!block) return false;
  if (block.type !== 'heading' && block.type !== 'paragraph' && block.type !== 'list_item') {
    return false;
  }
  const raw = blockIntroRawText(block);
  if (block.type === 'heading') {
    return sentenceIsRemoteClientsIntro(raw);
  }
  const sentences = splitSentences(raw, block.offsetToLine);
  if (sentences.length === 0) return sentenceIsRemoteClientsIntro(raw);
  return sentences.some((s) => sentenceIsRemoteClientsIntro(s.text));
}

/**
 * Inline remote-clients enumeration after :, include(s), are, or an em/en/hyphen dash.
 * Trailing include:/are with empty capture → enumeration is in a following block.
 */
const REMOTE_CLIENTS_INLINE_ENUM_RE =
  /\bremote(?:\s+MCP)?\s+clients?\s*(?::\s*|\s+include(?:s)?\s*:?\s+|\s+are\s+|[ \t]*[—–-][ \t]*)(.+)$/i;

function collectInlineRemoteClientHits(block, sentence) {
  const hits = [];
  const introNorm = normalizeIntroProse(sentence.text);
  if (/\bclients?\s+for\b/i.test(introNorm)) return hits;
  if (!sentenceIsRemoteClientsIntro(sentence.text)) return hits;
  const inlineEnum = introNorm.match(REMOTE_CLIENTS_INLINE_ENUM_RE);
  if (!inlineEnum) return hits;
  if (!String(inlineEnum[1] || '').trim()) return hits;
  for (const token of parseCommaClientList(inlineEnum[1])) {
    const localIdx = String(sentence.text).search(/\bGrok Build\b/i);
    const abs = localIdx >= 0 ? sentence.startOffset + localIdx : sentence.startOffset;
    hits.push({
      line: block.offsetToLine ? block.offsetToLine(abs) : sentence.line,
      text: sentence.text.trim().slice(0, 200),
      client: token,
    });
  }
  return hits;
}

function pushClientTokenHits(hits, block, unitText, startOffset) {
  for (const token of extractListedClientTokens(unitText)) {
    const localIdx = String(unitText).search(/\bGrok Build\b/i);
    const abs = localIdx >= 0
      ? (startOffset || 0) + localIdx
      : (startOffset || 0);
    hits.push({
      line: block.offsetToLine ? block.offsetToLine(abs) : block.startLine,
      text: String(unitText).trim().slice(0, 200),
      client: token,
    });
  }
}

function collectListOrParagraphClientHits(block) {
  const hits = [];
  if (block.type === 'list_item') {
    const raw = blockIntroRawText(block);
    let inline = 0;
    for (const sent of splitSentences(raw, block.offsetToLine)) {
      const before = hits.length;
      for (const h of collectInlineRemoteClientHits(block, sent)) hits.push(h);
      inline += hits.length - before;
    }
    // Bare name / subject / verb+known-client enum when not an include/are/dash intro.
    if (inline === 0) {
      const item = block.itemBody != null ? block.itemBody : block.text;
      pushClientTokenHits(hits, block, item, listItemMarkerLength(block));
    }
    return hits;
  }
  if (block.type === 'paragraph') {
    // include:/are/dash intros, subject claims ("Grok Build is a remote … client"),
    // and bare enums after a section intro — same extractListedClientTokens as list items.
    for (const sent of splitSentences(block.text, block.offsetToLine)) {
      const before = hits.length;
      for (const h of collectInlineRemoteClientHits(block, sent)) hits.push(h);
      if (hits.length === before) {
        pushClientTokenHits(hits, block, sent.text, sent.startOffset || 0);
      }
    }
  }
  return hits;
}

function collectTableClientHits(block) {
  const hits = [];
  const headers = block.headers || [];
  const rows = block.rows || [];
  rows.forEach((cells, rowIndex) => {
    cells.forEach((cell, idx) => {
      const header = headers[idx] || '';
      if (tableHeaderIsHostOrServer(header)) return;
      for (const token of extractListedClientTokens(cell)) {
        hits.push({
          line: block.startLine + 2 + rowIndex,
          text: String(cell).trim().slice(0, 200),
          client: token,
        });
      }
    });
  });
  return hits;
}

/**
 * Scan remote-client listings via markdown blocks + sentence units.
 * Negation in sentence 2 cannot extinguish an include hit in sentence 1.
 * List-item intros and include:/clients: + following enum block are supported.
 */
function scanRemoteClientsInBlocks(blocks, window) {
  const hits = [];
  const maxLines = window != null ? window : REMOTE_CLIENTS_SECTION_MAX_LINES;
  const expanded = expandBlocksForMcp(blocks);
  const sections = iterSections(expanded, (block) => blockIsRemoteClientsIntro(block));

  for (const section of sections) {
    const intro = section.intro;
    const maxPhys = intro.startLine + maxLines;
    const raw = blockIntroRawText(intro);
    const sentences = intro.type === 'heading'
      ? [{ text: raw, startOffset: 0, endOffset: raw.length, line: intro.startLine }]
      : splitSentences(raw, intro.offsetToLine);

    for (const sent of sentences) {
      const before = hits.length;
      for (const h of collectInlineRemoteClientHits(intro, sent)) hits.push(h);
      // Subject / bare-name on list/paragraph intros only when not an inline enum.
      if (
        hits.length === before
        && (intro.type === 'list_item' || intro.type === 'paragraph')
      ) {
        const markerLen = intro.type === 'list_item' ? listItemMarkerLength(intro) : 0;
        pushClientTokenHits(hits, intro, sent.text, markerLen + (sent.startOffset || 0));
      }
    }

    for (const b of section.body) {
      if (b.startLine > maxPhys) break;

      if (b.type === 'heading') {
        const hNorm = normalizeIntroProse(b.text);
        if (!lineLooksLikeRemoteClientsIntro(hNorm)
          && !/^\s*#+\s*clients?\s*$/i.test(hNorm)
          && section.introLevel > 0
          && (b.level || 0) <= section.introLevel) {
          break;
        }
        if (sectionIntroIsNonRemoteClients(hNorm)) break;
        continue;
      }

      if (b.type === 'list_item' || b.type === 'paragraph') {
        for (const h of collectListOrParagraphClientHits(b)) hits.push(h);
        continue;
      }

      if (b.type === 'table') {
        for (const h of collectTableClientHits(b)) hits.push(h);
      }
    }
  }

  return hits;
}

/**
 * Expand fence bodies for mcp: only markdown/text langs are re-segmented.
 * HTML comments / quotes already stripped at top-level segmentation.
 */
function expandBlocksForMcp(blocks) {
  const out = [];
  for (const block of blocks || []) {
    if (block.type === 'fence' && isMarkdownFenceLang(block.fenceInfo)) {
      out.push(...segmentFenceContentAsMarkdown(block));
      continue;
    }
    if (block.type === 'fence') continue;
    out.push(block);
  }
  return out;
}

/**
 * Compatibility wrapper: physical lines → segment → remote-client hits.
 * When startIndex is set, only return hits from the section whose intro
 * starts on that physical line (1-based = startIndex+1).
 */
function scanRemoteClientsBlock(physicalLines, startIndex, window) {
  const lines = physicalLines || [];
  const blocks = segmentMarkdown(lines.join('\n'));
  const all = scanRemoteClientsInBlocks(blocks, window);
  if (startIndex == null) return all;
  const introLine = startIndex + 1;
  const sections = iterSections(blocks, (block) => blockIsRemoteClientsIntro(block));
  const sec = sections.find((s) => s.intro.startLine === introLine);
  if (!sec) return [];
  const bodyLines = new Set();
  for (let L = sec.intro.startLine; L <= sec.intro.endLine; L += 1) bodyLines.add(L);
  for (const b of sec.body) {
    for (let L = b.startLine; L <= b.endLine; L += 1) bodyLines.add(L);
  }
  return all.filter((h) => bodyLines.has(h.line));
}

const SESSION_DATA_PATH_RE = /^~\/\.cursor\/ecc\/session-data\/?/i;

function immediatePathValue(raw) {
  let v = String(raw).trim();
  v = v.replace(/^[`*_]+/, '').replace(/[`*_]+$/, '').trim();
  // Stop at sentence end so trailing prose is not part of the value
  for (let i = 0; i < v.length; i += 1) {
    if (isSentenceBoundaryAt(v, i)) {
      v = v.slice(0, i).trim();
      break;
    }
  }
  return v;
}

function valueIsSessionDataHome(raw) {
  return SESSION_DATA_PATH_RE.test(immediatePathValue(normalizePathProse(raw)));
}

/**
 * True when raw claims session-data is the data home (path present and not
 * clause-negated: "… is not the home").
 */
function valueClaimsSessionDataAsHome(raw) {
  const norm = normalizePathProse(raw);
  if (!valueIsSessionDataHome(norm)) return false;
  const folded = normalizePathProseFold(norm);
  const m = folded.match(/~\/\.cursor\/ecc\/session-data\/?/);
  if (!m) return false;
  // Map match index back to norm via case-folded search on norm lowercased
  const idx = folded.indexOf(m[0]);
  if (idx < 0) return false;
  if (isMatchNegated(folded, idx, m[0].length)) return false;
  return true;
}

/** Label at line start: optional The/Default/Agent + data home, or Agent data directory. */
const DATA_HOME_LABEL_COLON_RE =
  /^(?:\*\*)?(?:The\s+)?(?:Default\s+)?(?:Agent\s+)?data\s+home(?:\*\*)?\s*:\s*(.*)$|^(?:\*\*)?(?:The\s+)?(?:Default\s+)?Agent\s+data\s+directory(?:\*\*)?\s*:\s*(.*)$/i;

/**
 * Short copula after "is" before the path value:
 * set to | located at | stored at|in | now | currently | e.g., | :
 * Optional leading comma covers "is, e.g., path".
 * Stripped in a loop (stacked "currently set to", "now located at", "set to:").
 */
const DATA_HOME_IS_COPULA_RE =
  /^(?:,\s*)?(?:(?:set\s+to|located\s+at|stored\s+(?:at|in)|now|currently)\b\s*|e\.g\.,?\s*|:\s*)/i;

const DATA_HOME_COPULA_STRIP_LIMIT = 4;

// No (?! not) — "is not X but Y" / "is not only Y" handled via extractIsFormValue + (D).
const DATA_HOME_IS_RE =
  /(?:default\s+)?(?:agent\s+)?data\s+home\s+is\s*(.*)$|(?:default\s+)?agent\s+data\s+directory\s+is\s*(.*)$/i;

const DATA_HOME_EQ_RE =
  /(?:default\s+)?(?:agent\s+)?data\s+home\s*=\s*(.*)$|(?:default\s+)?agent\s+data\s+directory\s*=\s*(.*)$/i;

/**
 * Peel leading copulas repeatedly, then a leftover leading colon, comma, or space.
 * A sentence boundary still ends the value ("is currently ~/.cursor/ecc. Sessions…").
 */
function stripDataHomeCopulas(raw) {
  let v = String(raw || '').trim();
  for (let i = 0; i < DATA_HOME_COPULA_STRIP_LIMIT; i += 1) {
    const next = v.replace(DATA_HOME_IS_COPULA_RE, '');
    if (next === v) break;
    v = next.trim();
  }
  return v.replace(/^[:,\s]+/, '').trim();
}

/**
 * Resolve "is …" value under (D): strip stacked copulas; "not only Y" → Y;
 * "not X but Y" → Y. Value is later truncated at sentence boundary
 * via immediatePathValue / valueClaimsSessionDataAsHome.
 */
function extractIsFormValue(raw) {
  let v = String(raw || '').trim();
  // isn't / aren't → is not / are not (and stray leading n't after `is` match)
  v = v.replace(/\b(is|are|was|were)n't\b/gi, '$1 not');
  v = v.replace(/^n't\b/i, 'not');
  v = v.replace(/\s+/g, ' ').trim();
  let m = v.match(/^not\s+only\s+(.+)$/i);
  if (m) return stripDataHomeCopulas(m[1]);
  m = v.match(/^not\s+(.+?)\s+but(?:\s+(?:also|rather))?\s+(.+)$/i);
  if (m) return stripDataHomeCopulas(m[2]);
  return stripDataHomeCopulas(v);
}

/**
 * Strip line-comment / block-comment prefixes so code-fence comments can be
 * checked with the same data-home sentence rules as prose.
 */
function stripCodeCommentPrefix(line) {
  let s = String(line).trim();
  // HTML comment opener on a single line
  s = s.replace(/^<!--\s*/, '').replace(/\s*-->$/, '');
  // Block comment remnants
  s = s.replace(/^\/\*\s?/, '').replace(/\s*\*\/$/, '');
  s = s.replace(/^\*\s?/, '');
  // Line comments: # // -- ;
  s = s.replace(/^(?:#|\/\/|--|;)\s?/, '');
  return s.trim();
}

function nextNonEmptyBlockText(blocks, fromIndex) {
  for (let j = fromIndex; j < blocks.length; j += 1) {
    const b = blocks[j];
    if (!b || b.type === 'fence') continue;
    const t = normalizePathProse(stripListAndQuoteMarkers(b.text || '')).trim();
    if (t) return { index: j, value: t, block: b };
  }
  return { index: blocks.length, value: '', block: null };
}

/** Strip list markers and leftover quote prefixes before ^-anchored label checks. */
function stripListAndQuoteMarkers(text) {
  return String(text)
    .replace(/^[ \t]*(?:[-*+]|\d+\.)[ \t]+/, '')
    .replace(/^(?:[ \t]*>[ \t]?)+/, '')
    .trim();
}

function pushDataHomeHit(hits, block, rule, textOverride, lineHint) {
  const text = textOverride != null ? textOverride : block.text;
  const idx = String(text).search(/session-data/i);
  let line = lineHint;
  if (line == null) {
    line = idx >= 0 && block.offsetToLine
      ? block.offsetToLine(Math.max(0, idx))
      : block.startLine;
  }
  hits.push({
    line,
    text: String(text).trim().slice(0, 200),
    rule,
  });
}

/**
 * @param {number} absOffset offset into block.text (includes list marker when present)
 */
function scanDataHomeOnProseUnit(hits, block, unitText, absOffset, nextValue) {
  const stripped = stripListAndQuoteMarkers(unitText);
  const norm = normalizePathProse(stripped);
  const trimmed = norm.trim();
  if (!trimmed) return;

  const lineForMatch = (localIdx) => {
    const abs = Math.max(0, (absOffset || 0) + Math.max(0, localIdx));
    if (block.offsetToLine) return block.offsetToLine(abs);
    return block.startLine;
  };

  // Degenerate single-line table row
  if (/^\|/.test(trimmed) && !isGfmTableSeparator(trimmed)) {
    const cells = splitTableCells(trimmed);
    for (let c = 0; c + 1 < cells.length; c += 1) {
      if (DATA_HOME_LABEL_RE.test(cells[c]) && valueClaimsSessionDataAsHome(cells[c + 1])) {
        const local = stripped.search(/session-data/i);
        pushDataHomeHit(
          hits,
          block,
          'data-home-table',
          `${cells[c]} | ${cells[c + 1]}`,
          lineForMatch(local >= 0 ? local : 0)
        );
      }
    }
  }

  const labelColon = trimmed.match(DATA_HOME_LABEL_COLON_RE);
  if (labelColon) {
    let val = (labelColon[1] || labelColon[2] || '').trim();
    if (!val) val = nextValue || '';
    if (valueClaimsSessionDataAsHome(val)) {
      const local = stripped.search(/session-data/i);
      pushDataHomeHit(
        hits,
        block,
        'data-home-label',
        stripped,
        lineForMatch(local >= 0 ? local : 0)
      );
    }
  }

  // Expand isn't/aren't before the `is`/`are` form so capture starts at "not …"
  const isNorm = trimmed.replace(/\b(is|are|was|were)n't\b/gi, '$1 not');
  const isForm = isNorm.match(DATA_HOME_IS_RE);
  if (isForm) {
    let val = extractIsFormValue(isForm[1] || isForm[2] || '');
    if (!val) val = extractIsFormValue(nextValue || '');
    if (valueClaimsSessionDataAsHome(val)) {
      const local = stripped.search(/session-data/i);
      pushDataHomeHit(
        hits,
        block,
        'data-home-is',
        stripped,
        lineForMatch(local >= 0 ? local : 0)
      );
    }
  }

  const eqForm = trimmed.match(DATA_HOME_EQ_RE);
  if (eqForm) {
    let val = (eqForm[1] || eqForm[2] || '').trim();
    if (!val) val = nextValue || '';
    if (valueClaimsSessionDataAsHome(val)) {
      const local = stripped.search(/session-data/i);
      pushDataHomeHit(
        hits,
        block,
        'data-home-eq',
        stripped,
        lineForMatch(local >= 0 ? local : 0)
      );
    }
  }
}

/**
 * Code-fence body as line-oriented prose units (comment prefixes stripped).
 * Does NOT re-segment as markdown — # headings stay comments.
 */
function codeFenceCommentUnits(fenceBlock) {
  const content = String(fenceBlock.content || '');
  const lines = content.split('\n');
  const units = [];
  lines.forEach((raw, i) => {
    const stripped = stripCodeCommentPrefix(raw);
    if (!stripped) return;
    // Synthetic one-line paragraph with absolute physical line
    const lineNo = fenceBlock.startLine + 1 + i;
    units.push({
      type: 'paragraph',
      text: stripped,
      startLine: lineNo,
      endLine: lineNo,
      lines: [stripped],
      offsetToLine: () => lineNo,
      _codeFenceLine: true,
    });
  });
  return units;
}

/**
 * Expand fences for data-home: markdown/text langs → re-segment; code langs →
 * per-line comment/string scan (no markdown heading interpretation).
 */
function expandBlocksForDataHome(blocks) {
  const out = [];
  for (const block of blocks || []) {
    if (block.type !== 'fence') {
      out.push(block);
      continue;
    }
    if (isMarkdownFenceLang(block.fenceInfo)) {
      out.push(...segmentFenceContentAsMarkdown(block));
      continue;
    }
    out.push(...codeFenceCommentUnits(block));
  }
  return out;
}

function listItemMarkerLength(block) {
  if (!block || block.type !== 'list_item' || block.itemBody == null || !block.text) {
    return 0;
  }
  return Math.max(0, String(block.text).length - String(block.itemBody).length);
}

/**
 * Label → value forms on sentences inside blocks (and fence expansions).
 * Headings use the same is/=/: checks as paragraphs. List/quote markers
 * stripped before ^-anchored label checks. Line numbers use abs offset in
 * block.text (marker included) so a wrap on line 2 reports line 2.
 */
function scanDataHomeMisclaimsInBlocks(blocks) {
  const hits = [];
  const list = expandBlocksForDataHome(blocks);

  for (let bi = 0; bi < list.length; bi += 1) {
    const block = list[bi];
    if (block.type === 'fence') continue;

    if (block.type === 'table') {
      const rows = [block.headers || [], ...(block.rows || [])];
      rows.forEach((cells) => {
        for (let c = 0; c + 1 < cells.length; c += 1) {
          if (DATA_HOME_LABEL_RE.test(cells[c]) && valueClaimsSessionDataAsHome(cells[c + 1])) {
            pushDataHomeHit(hits, block, 'data-home-table', `${cells[c]} | ${cells[c + 1]}`);
          }
        }
      });
      continue;
    }

    if (
      block.type !== 'heading'
      && block.type !== 'paragraph'
      && block.type !== 'list_item'
      && block.type !== 'frontmatter'
    ) {
      continue;
    }

    // Strip structural prefixes so is/=/: share one checker; keep abs offsets
    // into block.text (list marker / ATX hashes) for physical line mapping.
    let raw;
    let markerLen = 0;
    if (block.type === 'heading') {
      const hm = String(block.text || '').match(/^(#{1,6}\s+)/);
      markerLen = hm ? hm[1].length : 0;
      raw = String(block.text || '').slice(markerLen);
    } else if (block.type === 'list_item') {
      markerLen = listItemMarkerLength(block);
      raw = block.itemBody != null ? block.itemBody : stripListAndQuoteMarkers(block.text);
    } else {
      raw = block.text;
    }

    const sentences = splitSentences(raw, (off) => {
      const adj = markerLen + off;
      return block.offsetToLine ? block.offsetToLine(adj) : block.startLine;
    });
    const units = sentences.length > 0
      ? sentences
      : [{ text: raw, startOffset: 0, endOffset: String(raw).length, line: block.startLine }];

    const nextVal = nextNonEmptyBlockText(list, bi + 1).value;

    // Heading with only a label (no inline is/=/: value) may take the next block
    if (block.type === 'heading') {
      const headingNorm = normalizePathProse(raw).trim();
      const colon = headingNorm.match(DATA_HOME_LABEL_COLON_RE);
      const colonVal = colon ? String(colon[1] || colon[2] || '').trim() : '';
      const hasInlineValue = DATA_HOME_IS_RE.test(headingNorm)
        || DATA_HOME_EQ_RE.test(headingNorm)
        || (colon && colonVal.length > 0);
      if (!hasInlineValue && DATA_HOME_LABEL_RE.test(headingNorm) && nextVal
        && valueClaimsSessionDataAsHome(nextVal)) {
        pushDataHomeHit(hits, block, 'data-home-heading');
      }
    }

    units.forEach((unit, ui) => {
      const following = ui + 1 < units.length
        ? stripListAndQuoteMarkers(units[ui + 1].text)
        : nextVal;
      const absOffset = markerLen + (unit.startOffset || 0);
      scanDataHomeOnProseUnit(hits, block, unit.text, absOffset, following);
    });
  }
  return hits;
}

/** Physical-lines wrapper for unit callers; prefers block segmentation. */
function scanDataHomeMisclaims(physicalLines) {
  return scanDataHomeMisclaimsInBlocks(segmentMarkdown((physicalLines || []).join('\n')));
}

/** GFM table separator: | --- |, | :--- |, |:---|, |:---:|, optional outer pipes. */
function isGfmTableSeparator(line) {
  return isGfmTableSeparatorBlock(line);
}

/**
 * Validate .mdc frontmatter globs: string or string[] are legal; only broken
 * shapes (empty / non-string items / globs outside FM) are hits.
 */
function scanBrokenRulesGlobs(text, rel) {
  const hits = [];
  const raw = String(text);
  const fmMatch = raw.match(/^---\r?\n([\s\S]*?)\r?\n---/);
  const body = fmMatch ? raw.slice(fmMatch[0].length) : raw;

  // globs key appearing outside the first frontmatter
  if (/(?:^|\n)globs\s*:/m.test(body)) {
    const idx = body.search(/(?:^|\n)globs\s*:/);
    const line = raw.slice(0, fmMatch ? fmMatch[0].length + Math.max(idx, 0) : idx)
      .split(/\n/).length;
    hits.push({
      file: rel,
      line,
      text: 'globs: outside frontmatter',
      rule: 'globs-outside-frontmatter',
    });
  }

  if (!fmMatch) return hits;

  let parsed;
  try {
    parsed = loadYaml().load(fmMatch[1]);
  } catch (_) {
    return hits;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return hits;
  if (!Object.prototype.hasOwnProperty.call(parsed, 'globs')) return hits;

  const g = parsed.globs;
  const fmLine = (keyHint) => {
    const m = fmMatch[1].match(new RegExp(`^globs\\s*:`, 'm'));
    if (!m) return 2;
    return fmMatch[1].slice(0, m.index).split(/\n/).length + 1;
  };

  if (g == null) {
    hits.push({
      file: rel,
      line: fmLine(),
      text: 'globs: (missing value)',
      rule: 'globs-empty',
    });
  } else if (Array.isArray(g)) {
    if (g.length === 0) {
      hits.push({
        file: rel,
        line: fmLine(),
        text: 'globs: []',
        rule: 'globs-empty-array',
      });
    }
    g.forEach((item, index) => {
      if (typeof item !== 'string') {
        hits.push({
          file: rel,
          line: fmLine(),
          text: `globs[${index}]: non-string ${typeof item}`,
          rule: 'globs-non-string-item',
        });
      } else if (item.trim() === '') {
        hits.push({
          file: rel,
          line: fmLine(),
          text: `globs[${index}]: empty string`,
          rule: 'globs-empty-item',
        });
      }
    });
  } else if (typeof g === 'string') {
    if (g.trim() === '') {
      hits.push({
        file: rel,
        line: fmLine(),
        text: 'globs: ""',
        rule: 'globs-empty-string',
      });
    }
  } else {
    hits.push({
      file: rel,
      line: fmLine(),
      text: `globs: unexpected ${typeof g}`,
      rule: 'globs-bad-type',
    });
  }
  return hits;
}

/**
 * Prose scan units from markdown blocks for general forbid rules.
 * Structural scanners (mcp-transport / data-home) skip fences; general forbid
 * rules still see fence text so allow phrases inside documented code comments
 * keep cover counts (same as the former physical-line pass).
 * Tables yield per-cell texts.
 */
function proseUnitsFromBlocks(blocks) {
  const units = [];
  for (const block of blocks || []) {
    if (block.type === 'table') {
      const headers = block.headers || [];
      const rows = block.rows || [];
      rows.forEach((cells, rowIndex) => {
        cells.forEach((cell, idx) => {
          units.push({
            text: String(cell),
            startLine: block.startLine + 2 + rowIndex,
            block,
            header: headers[idx] || '',
            isTableCell: true,
          });
        });
      });
      continue;
    }
    if (block.type === 'fence') {
      // Scan fence body lines individually so allow spans align with file text
      // and Reload Window inside a bash comment stays coverable.
      const bodyLines = String(block.content || '').split('\n');
      bodyLines.forEach((line, i) => {
        units.push({
          text: line,
          startLine: block.startLine + 1 + i,
          block,
          isTableCell: false,
          isFenceLine: true,
        });
      });
      continue;
    }
    units.push({
      text: block.text,
      startLine: block.startLine,
      block,
      isTableCell: false,
    });
  }
  return units;
}

function lineForForbidMatch(unit, match) {
  const block = unit.block;
  if (!block || typeof block.offsetToLine !== 'function') return unit.startLine;
  if (!match || typeof match.index !== 'number') return unit.startLine;
  // Absolute offset: sentence units are relative to unit.startOffset; never
  // indexOf(match.text) — a second identical forbid token would inherit the
  // first (often allow-covered) line.
  // Fence body units are already one physical line (startLine = fence+1+i);
  // match.index is in-line, but offsetToLine is fence-block-relative.
  if (unit.isTableCell || unit.isFenceLine) return unit.startLine;
  if (unit.isSentence && typeof unit.startOffset === 'number') {
    return block.offsetToLine(unit.startOffset + match.index);
  }
  return block.offsetToLine(match.index);
}

/**
 * hooks-not-yet: only when/if/once/whenever/unless (+ ≤4 words) before the
 * "hooks are/is …" match is a conditional — after/until are not conditions
 * ("Until phase 6, hooks are enabled" / "After all, hooks are enabled" still hit).
 */
function isHooksEnabledConditional(text, matchIndex) {
  const before = String(text).slice(0, matchIndex);
  return /(?:^|[^\w])(?:when|if|once|whenever|unless)(?:\s+\S+){0,4}\s+$/i.test(before);
}

function scanFactHits(fact, textByRel) {
  const hits = [];
  const allowByFile = new Map();
  for (const entry of fact.allow || []) {
    const list = allowByFile.get(entry.file) || [];
    list.push(entry);
    allowByFile.set(entry.file, list);
  }
  // file::substring → number of forbid matches covered by that allow
  const allowCoverCounts = new Map();

  let scopedFiles = 0;
  for (const [rel, file] of textByRel) {
    if (file.text == null) continue;
    if (!matchScope(rel, fact.scope)) continue;
    scopedFiles += 1;
    const fileAllows = (allowByFile.get(rel) || []).map((e) => ({ ...e, file: rel }));
    const blocks = file.blocks || segmentMarkdown(file.text);

    // mcp-transport: section scanner over markdown blocks
    if (fact.id === 'mcp-transport') {
      for (const bh of scanRemoteClientsInBlocks(blocks, REMOTE_CLIENTS_SECTION_MAX_LINES)) {
        hits.push({
          file: rel,
          line: bh.line,
          text: bh.text,
          rule: `remote-clients-block:${bh.client || 'client'}`,
        });
      }
    }

    // data-home: label → value on blocks (paragraph / list / table / heading)
    if (fact.id === 'data-home') {
      for (const dh of scanDataHomeMisclaimsInBlocks(blocks)) {
        hits.push({
          file: rel,
          line: dh.line,
          text: dh.text,
          rule: dh.rule,
        });
      }
    }

    // rules-globs: YAML-aware broken-shape scan (arrays/strings are legal)
    if (fact.id === 'rules-globs' && /\.mdc$/i.test(rel)) {
      for (const gh of scanBrokenRulesGlobs(file.text, rel)) {
        hits.push(gh);
      }
    }

    // Prose forbid rules scan sentence units inside blocks (wraps glued, but
    // one sentence cannot extinguish another).
    if (
      fact.id !== 'rules-globs'
      && fact.id !== 'data-home'
      && fact.id !== 'mcp-transport'
      && fact.id !== 'subagent-frontmatter'
    ) {
      const units = proseUnitsFromBlocks(blocks);
      for (const unit of units) {
        const sentenceUnits = unit.isTableCell || unit.isFenceLine
          ? [unit]
          : (() => {
            const sents = splitSentences(unit.text, (off) => {
              if (unit.block && unit.block.offsetToLine) {
                return unit.block.offsetToLine(off);
              }
              return unit.startLine;
            });
            if (sents.length === 0) return [unit];
            return sents.map((s) => ({
              text: s.text,
              startLine: s.line,
              startOffset: s.startOffset,
              block: unit.block,
              isTableCell: false,
              isSentence: true,
            }));
          })();

        for (const sUnit of sentenceUnits) {
          let unitAllowSpans = null;
          for (const rule of fact.forbidCompiled || []) {
            const text = sUnit.text;
            const hay = rule.normalizePaths ? normalizePathProse(text) : text;
            if (!unitAllowSpans) unitAllowSpans = collectAllowSpans(hay, fileAllows);
            const matches = findRuleMatches(rule, text);
            let hitMatch = null;
            for (const match of matches) {
              const applyNegation = rule.skipIfNegated !== false;
              if (applyNegation && isMatchNegated(match.hay, match.index, match.length)) {
                continue;
              }
              if (
                fact.id === 'hooks-not-yet'
                && /hooks?\s+(?:are|is)/i.test(match.text || text.slice(match.index, match.index + match.length))
                && isHooksEnabledConditional(match.hay, match.index)
              ) {
                continue;
              }
              const ruleKey = rule.pattern || rule.substring || '*';
              if (coverMatchWithAllow(match, unitAllowSpans, allowCoverCounts, ruleKey)) {
                continue;
              }
              hitMatch = match;
              break;
            }
            if (hitMatch) {
              hits.push({
                file: rel,
                line: lineForForbidMatch(sUnit, hitMatch),
                text: String(sUnit.text).trim().slice(0, 200),
                rule: rule.pattern || rule.substring,
              });
              break;
            }
          }
        }
      }
    }

    // subagent-frontmatter: only inside YAML frontmatter (not body code fences)
    if (fact.id === 'subagent-frontmatter' && /\.md$/i.test(rel)) {
      for (const h of scanSubagentFrontmatter(file.text, rel)) hits.push(h);
    }
  }

  if (scopedFiles === 0) {
    hits.push({
      file: '(scope)',
      line: 0,
      text: `empty scope: fact "${fact.id}" matched 0 bundle files for ${JSON.stringify(fact.scope)}`,
      rule: 'empty-scope',
      emptyScope: true,
    });
  }

  for (const rule of fact.requireCompiled || []) {
    const min = rule.min != null ? rule.min : 1;
    let found = 0;
    for (const [rel, file] of textByRel) {
      if (file.text == null) continue;
      if (!matchScope(rel, fact.scope)) continue;
      file.lines.forEach((line, index) => {
        const window = rule.window != null ? rule.window : 0;
        let text = line;
        if (window > 0) {
          const slice = [line];
          for (let w = 1; w <= window; w += 1) {
            if (index + w < file.lines.length) slice.push(file.lines[index + w]);
          }
          text = slice.join('\n');
        }
        if (ruleMatchesText(rule, text, [], null)) found += 1;
      });
    }
    if (found < min) {
      hits.push({
        file: '(require)',
        line: 0,
        text: `require miss: need ≥${min}, found ${found} (${rule.pattern || rule.substring})`,
        rule: rule.pattern || rule.substring,
        requireMiss: true,
      });
    }
  }

  // Dedupe identical file:line
  const seen = new Set();
  const deduped = hits.filter((h) => {
    const key = `${h.file}:${h.line}:${h.rule || ''}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  deduped.allowCoverCounts = allowCoverCounts;
  return deduped;
}

function scanUnknownAgentFrontmatterKeys(text, rel) {
  const hits = [];
  const m = String(text).match(/^---\n([\s\S]*?)\n---/);
  if (!m) return hits;
  const body = m[1];
  const keyRe = /^([A-Za-z0-9_-]+)\s*:/gm;
  let match;
  while ((match = keyRe.exec(body)) !== null) {
    const key = match[1];
    if (!AGENT_FRONTMATTER_ALLOW.has(key)) {
      const lineOffset = body.slice(0, match.index).split(/\n/).length;
      // frontmatter starts at line 2 (after ---)
      hits.push({
        file: rel,
        line: lineOffset + 1,
        text: `${key}: (disallowed agent frontmatter key)`,
        rule: 'unknown-frontmatter-key',
      });
    }
  }
  return hits;
}

/**
 * Resolve a YAML scalar for model: flow, quoted, block (|/>/-), or next indented line.
 * Strips trailing # comments. Returns { value, lineOffset } (1-based within FM body).
 */
function resolveFrontmatterModelValue(fmBody) {
  const lines = String(fmBody).split(/\n/);
  for (let i = 0; i < lines.length; i += 1) {
    const raw = lines[i];
    const noComment = raw.replace(/\s+#.*$/, '');
    const flow = noComment.match(/^model:\s*(.*)$/);
    if (!flow) continue;
    let rest = (flow[1] || '').trim();
    // Block indicators | > |+ |- >+ >-
    if (/^[|>][+-]?\s*$/.test(rest) || rest === '') {
      // Look at following indented line(s)
      let j = i + 1;
      while (j < lines.length) {
        const L = lines[j];
        if (!L.trim()) {
          j += 1;
          continue;
        }
        if (/^[ \t]+/.test(L)) {
          const val = L.replace(/\s+#.*$/, '').trim();
          return { value: val, lineOffset: i + 1 };
        }
        break;
      }
      return { value: '', lineOffset: i + 1 };
    }
    // Strip quotes
    const q = rest.match(/^(['"])(.*)\1\s*$/);
    if (q) return { value: q[2], lineOffset: i + 1 };
    return { value: rest, lineOffset: i + 1 };
  }
  return null;
}

/**
 * subagent-frontmatter scanner: only inside the opening YAML frontmatter.
 * Body occurrences of tools:/model: (e.g. code fences) are ignored.
 */
function scanSubagentFrontmatter(text, rel) {
  const hits = [];
  // text already CRLF-normalized via readBundleTextMap
  const m = String(text).match(/^---\n([\s\S]*?)\n---/);
  if (!m) return hits;
  const body = m[1];

  // Unknown keys
  for (const h of scanUnknownAgentFrontmatterKeys(text, rel)) hits.push(h);

  // Forbidden keys tools / color / permissionMode inside FM
  const forbiddenKeys = ['tools', 'color', 'permissionMode'];
  const keyRe = /^([A-Za-z0-9_-]+)\s*:/gm;
  let match;
  while ((match = keyRe.exec(body)) !== null) {
    const key = match[1];
    if (forbiddenKeys.includes(key)) {
      const lineOffset = body.slice(0, match.index).split(/\n/).length;
      hits.push({
        file: rel,
        line: lineOffset + 1,
        text: `${key}:`,
        rule: `^${key}:\\s*`,
      });
    }
  }

  // model value (flow / block / quoted); inherit (any quotes) is legal
  const model = resolveFrontmatterModelValue(body);
  if (model) {
    const v = String(model.value || '').trim();
    if (v && !/^['"]?inherit['"]?$/i.test(v) && v.toLowerCase() !== 'inherit') {
      hits.push({
        file: rel,
        line: model.lineOffset + 1,
        text: `model: ${v}`.slice(0, 200),
        rule: 'model-non-inherit',
      });
    }
  }
  return hits;
}

function lineMatchesHeadlessComposite(line) {
  if (/\bheadless\b/i.test(line)) return true;
  if (/(?:^|[^A-Za-z0-9_])(?:claude|grok)[ \t]+(?:-p|--print|--model)\b/i.test(line)) return true;
  if (/(?:^|[^A-Za-z0-9_])--print\b/.test(line)) return true;
  if (/\bANTHROPIC_API_KEY\b/.test(line)) return true;
  return false;
}

/** Strip UI/framework observer phrases; leftover observers? still counts. */
function stripUiObserverPhrases(line) {
  let s = String(line)
    .replace(/\bIntersection Observers?\b/gi, '')
    .replace(/\bBlocObserver\b/gi, '')
    .replace(/\bProviderObserver\b/gi, '')
    .replace(/\bMutationObserver\b/gi, '')
    .replace(/\bnon-owning observers?\b/gi, '')
    .replace(/\berror observers?\b/gi, '')
    .replace(/\bneutral observers?\b/gi, '')
    .replace(/\bObx\b/g, '')
    .replace(/\bConsumerWidget\b/g, '')
    .replace(/`Observer`/g, '');
  // Bare Observer only as a list element among Flutter/GetX widgets:
  // comma / and / or on both sides, or before ")" / end-of-string.
  // Do NOT strip when followed by is/are running|active|enabled|on
  // ("… Observer is running in production" still counts).
  if (/\b(?:Builder|Consumer|Watch|GetBuilder|Selector)\b/.test(s)) {
    const notClaim = '(?!\\s+(?:is|are)\\s+(?:running|active|enabled|on)\\b)';
    s = s.replace(new RegExp(`,\\s*Observer\\b${notClaim}`, 'g'), ',');
    s = s.replace(new RegExp(`\\bObserver\\s*,${notClaim}`, 'g'), '');
    s = s.replace(new RegExp(`\\b(?:and|or)\\s+Observer\\b${notClaim}`, 'gi'), '');
    s = s.replace(new RegExp(`\\bObserver\\s+(?:and|or)\\b${notClaim}`, 'gi'), '');
    s = s.replace(new RegExp(`\\bObserver\\b(?=\\s*\\))${notClaim}`, 'g'), '');
    s = s.replace(new RegExp(`\\bObserver\\b(?=\\s*$)${notClaim}`, 'g'), '');
  }
  return s;
}

function lineMatchesObserverRatchet(line) {
  if (!/\bobservers?\b/i.test(line)) return false;
  const rest = stripUiObserverPhrases(line);
  return /\bobservers?\b/i.test(rest);
}

function countClassHits(cls, bundleRoot, textByRel, scanCache) {
  if (cls.source === 'scanBarePluginRoot') {
    return (scanCache.bare || scanBarePluginRoot(bundleRoot)).length;
  }
  if (cls.source === 'scanUnbalancedMarkdownFences') {
    return (scanCache.fences || scanUnbalancedMarkdownFences(bundleRoot)).length;
  }
  if (cls.source === 'scanClaudeBundle.warnings') {
    const scan = scanCache.claude || scanClaudeBundle(
      bundleRoot,
      scanCache.allowlist || { entries: [], words: [] }
    );
    return scan.warnings.length;
  }
  if (cls.source === 'install-local-filename') {
    let count = 0;
    for (const rel of textByRel.keys()) {
      if (path.posix.basename(rel).toLowerCase() === 'install-local.js') count += 1;
    }
    return count;
  }
  if (cls.source === 'headless-composite') {
    let count = 0;
    for (const file of textByRel.values()) {
      if (!file.lines) continue;
      for (const line of file.lines) {
        if (lineMatchesHeadlessComposite(line)) count += 1;
      }
    }
    return count;
  }
  if (cls.source === 'observer-ratchet' || cls.id === 'observer') {
    let count = 0;
    for (const file of textByRel.values()) {
      if (!file.lines) continue;
      for (const line of file.lines) {
        if (lineMatchesObserverRatchet(line)) count += 1;
      }
    }
    return count;
  }

  let count = 0;
  for (const file of textByRel.values()) {
    if (!file.lines) continue;
    for (const line of file.lines) {
      if (cls.re && !cls.re.test(line)) continue;
      if (!cls.re && cls.pattern) continue;
      if (cls.excludeRe && cls.excludeRe.test(line)) continue;
      if (cls.re) count += 1;
    }
  }
  return count;
}

function sha256Hex(text) {
  return crypto.createHash('sha256').update(String(text), 'utf8').digest('hex');
}

function checkFrozenEntry(entry, bundleRoot) {
  const abs = path.join(bundleRoot, entry.file);
  if (!fs.existsSync(abs)) {
    return { id: entry.id, ok: false, detail: `missing file: ${entry.file}` };
  }
  let text;
  try {
    text = stripBom(fs.readFileSync(abs, 'utf8'));
  } catch (err) {
    return { id: entry.id, ok: false, detail: `unreadable: ${err.message}` };
  }
  let value;
  if (entry.field) {
    let doc;
    try {
      doc = JSON.parse(stripBom(text));
    } catch (err) {
      return { id: entry.id, ok: false, detail: `JSON parse: ${err.message}` };
    }
    if (!Object.prototype.hasOwnProperty.call(doc, entry.field)) {
      return { id: entry.id, ok: false, detail: `missing field: ${entry.field}` };
    }
    value = doc[entry.field];
    if (typeof value !== 'string') {
      value = JSON.stringify(value);
    }
  } else {
    // Hash the first occurrence of the fragment AS FOUND IN THE FILE bytes.
    const idx = text.indexOf(entry.fragment);
    if (idx < 0) {
      return { id: entry.id, ok: false, detail: 'fragment not found in file' };
    }
    value = text.slice(idx, idx + entry.fragment.length);
  }
  const digest = sha256Hex(value);
  if (digest.toLowerCase() !== entry.sha256.toLowerCase()) {
    return {
      id: entry.id,
      ok: false,
      detail: `sha256 mismatch for ${entry.file}${entry.field ? `.${entry.field}` : ''}: ${digest}`,
      actualSha256: digest,
    };
  }
  return { id: entry.id, ok: true, detail: 'unchanged' };
}

function evaluateFactsResult(registry, factResults, classResults, frozenResults, allowProblems) {
  const blockHits = factResults.filter(f => f.mode === 'block' && f.hits.length > 0);
  const observeHits = factResults.filter(f => f.mode === 'observe' && f.hits.length > 0);
  const emptyScopeFails = factResults.filter(
    f => f.hits.some(h => h.emptyScope)
  );
  const zeroFails = classResults.filter(c => c.kind === 'zero' && c.count > 0);
  const ratchetFails = classResults.filter(
    c => c.kind === 'ratchet' && c.count > c.baseline
  );
  const ratchetDrops = classResults.filter(
    c => c.kind === 'ratchet' && c.count < c.baseline
  );
  const frozenFails = frozenResults.filter(f => !f.ok);

  const failParts = [];
  if (allowProblems.length > 0) {
    failParts.push(`allow ${allowProblems.length}: ${allowProblems.map(p => p.message).join('; ')}`);
  }
  if (emptyScopeFails.length > 0) {
    failParts.push(
      `empty scope: ${emptyScopeFails.map(f => f.id).join(',')}`
    );
  }
  if (blockHits.length > 0) {
    failParts.push(`block facts ${blockHits.map(f => `${f.id}:${f.hits.length}`).join(',')}`);
  }
  if (zeroFails.length > 0) {
    failParts.push(`zero ${zeroFails.map(c => `${c.id}=${c.count}`).join(',')}`);
  }
  if (ratchetFails.length > 0) {
    failParts.push(
      `ratchet ${ratchetFails.map(c => `${c.id}:${c.count}>${c.baseline}`).join(',')}`
    );
  }
  if (frozenFails.length > 0) {
    failParts.push(`frozen ${frozenFails.map(f => f.id).join(',')}`);
  }

  const ok = failParts.length === 0;
  const observeCount = observeHits.reduce((s, f) => s + f.hits.length, 0);
  const detailsParts = [];
  if (ok) {
    detailsParts.push(
      `facts ${registry.facts.length}; classes ${registry.classes.length}; frozen ${registry.frozen.length}`
    );
    if (observeCount > 0) {
      detailsParts.push(`observe: ${observeCount} hit(s)`);
    }
    if (ratchetDrops.length > 0) {
      detailsParts.push(
        `ratchet dropped (update baseline): ${ratchetDrops.map(c => `${c.id}:${c.count}<${c.baseline}`).join(',')}`
      );
    }
  } else {
    detailsParts.push(failParts.join('; '));
  }

  return {
    ok,
    facts: factResults,
    classes: classResults,
    frozen: frozenResults,
    allowProblems,
    observeHits,
    blockHits,
    emptyScopeFails,
    zeroFails,
    ratchetFails,
    ratchetDrops,
    details: detailsParts.join('; '),
    registry,
  };
}

/**
 * Run facts/classes/frozen against a bundle directory.
 * options.buildOk === false → FAIL without treating stale bundle as success.
 * options.timeoutMs — overall step timeout.
 */
function runBundleFacts(options = {}) {
  const started = Date.now();
  const timeoutMs = options.timeoutMs != null ? options.timeoutMs : DEFAULT_FACTS_TIMEOUT_MS;

  if (options.buildOk === false) {
    return {
      ...failSummary('сборка не обновила бандл'),
      facts: [],
      classes: [],
      frozen: [],
      allowProblems: [],
      details: 'сборка не обновила бандл',
    };
  }

  const bundleRoot = options.bundleRoot;
  if (!bundleRoot || typeof bundleRoot !== 'string') {
    return { ...failSummary('bundleRoot required'), facts: [], classes: [], frozen: [], allowProblems: [] };
  }
  if (!fs.existsSync(bundleRoot)) {
    return {
      ...failSummary(`bundle root missing: ${bundleRoot}`),
      facts: [],
      classes: [],
      frozen: [],
      allowProblems: [],
    };
  }

  const loaded = options.registry
    ? { ok: true, registry: options.registry }
    : loadFactsRegistry(options.registryPath || DEFAULT_REGISTRY_PATH);
  if (!loaded.ok) {
    return {
      ...loaded,
      facts: [],
      classes: [],
      frozen: [],
      allowProblems: [],
    };
  }
  const registry = loaded.registry;

  try {
    const textByRel = options.textByRel || readBundleTextMap(bundleRoot);

    let allowlist = options.allowlist;
    if (!allowlist) {
      try {
        allowlist = JSON.parse(stripBom(fs.readFileSync(
          options.allowlistPath || DEFAULT_ALLOWLIST_PATH,
          'utf8'
        )));
      } catch (_) {
        allowlist = { entries: [], words: [] };
      }
    }

    const scanCache = {
      allowlist,
      bare: scanBarePluginRoot(bundleRoot),
      fences: scanUnbalancedMarkdownFences(bundleRoot),
      claude: scanClaudeBundle(bundleRoot, allowlist),
    };

    if (Date.now() - started > timeoutMs) {
      return {
        ...failSummary(`facts step timeout after ${timeoutMs}ms`),
        facts: [],
        classes: [],
        frozen: [],
        allowProblems: [],
        details: `facts step timeout after ${timeoutMs}ms`,
      };
    }

    const allowProblems = [];
    const factResults = [];
    for (const fact of registry.facts) {
      const hits = scanFactHits(fact, textByRel);
      const allowIssues = checkAllowCounts(
        textByRel,
        fact.allow,
        hits.allowCoverCounts || new Map()
      );
      for (const issue of allowIssues) allowProblems.push({ factId: fact.id, ...issue });
      // Empty-scope hits always fail the step (even observe/block)
      factResults.push({
        id: fact.id,
        mode: fact.mode,
        status: fact.status,
        hits,
      });
      if (Date.now() - started > timeoutMs) {
        return {
          ...failSummary(`facts step timeout after ${timeoutMs}ms`),
          facts: factResults,
          classes: [],
          frozen: [],
          allowProblems,
          details: `facts step timeout after ${timeoutMs}ms`,
        };
      }
    }

    const classResults = [];
    for (const cls of registry.classes) {
      const count = countClassHits(cls, bundleRoot, textByRel, scanCache);
      classResults.push({
        id: cls.id,
        kind: cls.kind,
        count,
        baseline: cls.kind === 'ratchet' ? cls.baseline : 0,
        description: cls.description,
      });
    }

    const frozenResults = registry.frozen.map(entry => checkFrozenEntry(entry, bundleRoot));
    const evaluated = evaluateFactsResult(
      registry,
      factResults,
      classResults,
      frozenResults,
      allowProblems
    );

    // Empty scope always fails regardless of mode
    if (evaluated.emptyScopeFails && evaluated.emptyScopeFails.length > 0) {
      evaluated.ok = false;
      if (!/empty scope/.test(evaluated.details)) {
        evaluated.details = `empty scope: ${evaluated.emptyScopeFails.map(f => f.id).join(',')}; ${evaluated.details}`;
      }
    }

    return {
      ...evaluated,
      scanCache: {
        bare: scanCache.bare.length,
        fences: scanCache.fences.length,
        claudeWarnings: scanCache.claude.warnings.length,
        claudeHits: scanCache.claude.hits.length,
      },
    };
  } catch (err) {
    return {
      ...failSummary(err.message || String(err)),
      facts: [],
      classes: [],
      frozen: [],
      allowProblems: [],
      details: err.message || String(err),
    };
  }
}

/**
 * Format hits for the verify report (no per-fact truncation).
 */
function formatFactsReportSection(result) {
  if (!result || (result.ok === false && result.error && !result.facts)) {
    return result.summary || `FACTS: FAIL\n${result.error || ''}`;
  }
  const lines = [];
  lines.push('## facts');
  if (!result.ok) {
    lines.push(`status: FAIL — ${result.details}`);
  } else {
    lines.push(`status: ok — ${result.details}`);
  }
  for (const fact of result.facts || []) {
    if (!fact.hits || fact.hits.length === 0) continue;
    lines.push(`### ${fact.id} (${fact.mode}, ${fact.hits.length})`);
    for (const hit of fact.hits) {
      lines.push(`- ${hit.file}:${hit.line}: ${hit.text}`);
    }
  }
  for (const cls of result.classes || []) {
    if (cls.kind === 'ratchet' && cls.count < cls.baseline) {
      lines.push(
        `ratchet hint: ${cls.id} dropped ${cls.baseline} → ${cls.count}; update bundle-facts.json baseline`
      );
    }
  }
  for (const fr of result.frozen || []) {
    if (!fr.ok) lines.push(`frozen FAIL: ${fr.id}: ${fr.detail}`);
  }
  for (const ap of result.allowProblems || []) {
    lines.push(`allow: ${ap.message}`);
  }
  return lines.join('\n');
}

/** Compact hits list for --json output. */
function factsHitsForJson(result) {
  if (!result || !Array.isArray(result.facts)) return [];
  const out = [];
  for (const fact of result.facts) {
    for (const hit of fact.hits || []) {
      out.push({
        factId: fact.id,
        mode: fact.mode,
        file: hit.file,
        line: hit.line,
        text: hit.text,
        rule: hit.rule || null,
      });
    }
  }
  return out;
}

/**
 * Verify-path runner: execute runBundleFacts in a child process with a hard
 * timeout so a slipped catastrophic regex cannot hang the step without SUMMARY.
 * Injected registry/textByRel/allowlist (unit tests) run in-process via _inline.
 */
function runBundleFactsStep(options = {}) {
  const timeoutMs = options.timeoutMs != null ? options.timeoutMs : DEFAULT_FACTS_TIMEOUT_MS;
  if (options.buildOk === false) {
    return runBundleFacts(options);
  }
  if (
    options._inline
    || options.registry
    || options.textByRel
    || options.allowlist
    || options.runInProcess
  ) {
    return runBundleFacts({ ...options, _inline: true });
  }

  const payload = {
    bundleRoot: options.bundleRoot,
    registryPath: options.registryPath || DEFAULT_REGISTRY_PATH,
    allowlistPath: options.allowlistPath || DEFAULT_ALLOWLIST_PATH,
    buildOk: options.buildOk !== false,
    timeoutMs,
    _inline: true,
  };
  const runner = `
    const { runBundleFacts } = require(${JSON.stringify(__filename)});
    const opts = ${JSON.stringify(payload)};
    const result = runBundleFacts(opts);
    process.stdout.write(JSON.stringify(result));
  `;
  const res = spawnSync(process.execPath, ['-e', runner], {
    timeout: timeoutMs,
    maxBuffer: 64 * 1024 * 1024,
    encoding: 'utf8',
    env: process.env,
  });
  if (res.error && (res.error.code === 'ETIMEDOUT' || res.signal === 'SIGTERM')) {
    return {
      ...failSummary(`facts step timeout after ${timeoutMs}ms`),
      facts: [],
      classes: [],
      frozen: [],
      allowProblems: [],
      details: `facts step timeout after ${timeoutMs}ms`,
    };
  }
  if (res.status !== 0 && res.status != null) {
    const msg = (res.stderr || res.stdout || 'facts worker failed').slice(0, 500);
    return {
      ...failSummary(msg),
      facts: [],
      classes: [],
      frozen: [],
      allowProblems: [],
      details: msg,
    };
  }
  try {
    return JSON.parse(res.stdout || '{}');
  } catch (err) {
    return {
      ...failSummary(`facts worker bad JSON: ${err.message}`),
      facts: [],
      classes: [],
      frozen: [],
      allowProblems: [],
    };
  }
}

module.exports = {
  REPO_ROOT,
  DEFAULT_REGISTRY_PATH,
  DEFAULT_ALLOWLIST_PATH,
  DEFAULT_FACTS_TIMEOUT_MS,
  AGENT_FRONTMATTER_ALLOW,
  loadFactsRegistry,
  loadFactsRegistryAsync,
  runBundleFacts,
  runBundleFactsStep,
  formatFactsReportSection,
  factsHitsForJson,
  matchScope,
  matchGlob,
  globToRegExp,
  hasNestedQuantifiers,
  hasReDoSRisk,
  probeRegexReDoS,
  probeRegexReDoSSync,
  splitSentences,
  isHooksEnabledConditional,
  stripListAndQuoteMarkers,
  normalizePathProse,
  normalizePathProseFold,
  normalizeBundleText,
  checkAllowCounts,
  checkFrozenEntry,
  sha256Hex,
  readBundleTextMap,
  lineMatchesHeadlessComposite,
  lineMatchesObserverRatchet,
  stripUiObserverPhrases,
  scanRemoteClientsBlock,
  scanRemoteClientsInBlocks,
  scanDataHomeMisclaims,
  scanDataHomeMisclaimsInBlocks,
  scanBrokenRulesGlobs,
  scanUnknownAgentFrontmatterKeys,
  scanSubagentFrontmatter,
  isNegatedPathContext,
  isMatchNegated,
  clauseBoundsForMatch,
  isSentenceBoundaryAt,
  isGfmTableSeparator,
  extractIsFormValue,
  KNOWN_MCP_CLIENT_NAMES,
  ALLOW_EXTRA_CONTEXT_MIN,
  stripBom,
  failSummary,
  segmentMarkdown,
  blockIsRemoteClientsIntro,
  sectionIntroIsNonRemoteClients,
};
