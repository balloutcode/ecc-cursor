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

/** Nested quantifiers like (a+)+, (a*)*, (a+){2,} — static ReDoS smell. Optional ? outside is fine. */
function hasNestedQuantifiers(pattern) {
  const src = String(pattern);
  // (…+)+ or (…*)* or (…+)* or (…*)+ — outer must be + or * (not ?)
  if (/\((?:[^()\\]|\\.)*[+*]\)[+*]/.test(src)) return true;
  // (…+){2,} / (…*){1,} unbounded-ish repeats
  if (/\((?:[^()\\]|\\.)*[+*]\)\{[1-9][0-9]*,/.test(src)) return true;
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

function compileRegex(pattern, flags, label) {
  if (typeof pattern !== 'string' || pattern.length === 0) {
    throw new Error(`${label}: pattern must be a non-empty string`);
  }
  if (flags != null && typeof flags !== 'string') {
    throw new Error(`${label}: flags must be a string`);
  }
  if (hasReDoSRisk(pattern)) {
    throw new Error(`${label}: ReDoS-prone pattern in /${pattern}/`);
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
 * Allow substrings must themselves contain a forbid match (the forbidden
 * phrase/regex must match the substring). A short decoy like "e" must not
 * strip letters before the forbid regex runs.
 */
function assertAllowCoversForbid(entry, forbidRules, label) {
  const sub = entry.substring;
  for (const rule of forbidRules || []) {
    if (rule.pattern != null) {
      let re;
      try {
        re = new RegExp(rule.pattern, rule.flags || '');
      } catch (_) {
        continue;
      }
      if (re.test(sub)) return;
    } else if (typeof rule.substring === 'string' && rule.substring) {
      if (sub.includes(rule.substring)) return;
    }
  }
  throw new Error(
    `${label}: allow не покрывает нарушение: substring must match a forbid rule of the fact`
  );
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

function stripBom(text) {
  if (typeof text !== 'string') return text;
  return text.charCodeAt(0) === 0xFEFF ? text.slice(1) : text;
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

    const compiledFacts = facts.map((fact) => ({
      ...fact,
      forbidCompiled: (fact.forbid || []).map((rule) => ({
        ...rule,
        re: rule.pattern != null
          ? compileRegex(rule.pattern, rule.flags || '', `fact ${fact.id} forbid`)
          : null,
      })),
      requireCompiled: (fact.require || []).map((rule) => ({
        ...rule,
        re: rule.pattern != null
          ? compileRegex(rule.pattern, rule.flags || '', `fact ${fact.id} require`)
          : null,
      })),
    }));

    const compiledClasses = classes.map((cls) => ({
      ...cls,
      re: cls.pattern
        ? compileRegex(cls.pattern, cls.flags || '', `class ${cls.id}`)
        : null,
      excludeRe: cls.excludePattern
        ? compileRegex(cls.excludePattern, cls.excludeFlags || '', `class ${cls.id} exclude`)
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
      text = stripBom(fs.readFileSync(file, 'utf8'));
    } catch (err) {
      map.set(rel, { error: err.message, text: null, lines: [] });
      continue;
    }
    map.set(rel, { text, lines: text.split(/\n/), error: null });
  }
  return map;
}

function countSubstring(text, substring) {
  if (!substring) return 0;
  return text.split(substring).length - 1;
}

function checkAllowCounts(textByRel, allowEntries) {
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
    const found = countSubstring(file.text, entry.substring);
    if (found !== entry.count) {
      const kind = found < entry.count ? 'stale-allow' : 'allow-overflow';
      problems.push({
        type: kind,
        file: entry.file,
        substring: entry.substring,
        expected: entry.count,
        found,
        message: found < entry.count
          ? `stale allow: ${entry.file} '${entry.substring.slice(0, 60)}' found ${found}, expected ${entry.count}`
          : `allow overflow: ${entry.file} '${entry.substring.slice(0, 60)}' found ${found}, expected ${entry.count}`,
      });
    }
  }
  return problems;
}

/** Normalize prose for path-ish matching: markdown wraps, Windows paths, env homes. */
function normalizePathProse(text) {
  let s = String(text);
  s = s.replace(/`([^`]+)`/g, '$1');
  s = s.replace(/\*\*([^*]+)\*\*/g, '$1');
  s = s.replace(/%USERPROFILE%/gi, '~');
  s = s.replace(/\$HOME\b/g, '~');
  s = s.replace(/\$\{HOME\}/g, '~');
  // Drive-letter home paths (before or after slash normalization)
  s = s.replace(/[A-Za-z]:\\Users\\[^\\\s`"'|]+/gi, '~');
  s = s.replace(/\\+/g, '/');
  s = s.replace(/[A-Za-z]:\/Users\/[^/\s`"'|]+/gi, '~');
  return s;
}

/** True when a path match at index sits in a "do not / not / instead of" clause. */
function isNegatedPathContext(text, index) {
  const before = String(text).slice(0, index);
  // Split only on sentence/clause enders. A bare '.' inside ~/.cursor/... is
  // not a phrase boundary (otherwise "Do not replace ~/.cursor/... with ..."
  // loses its negation before the second path).
  const clause = (before.split(/[.;!?](?=\s|$)/).pop() || before);
  if (/\binstead\s+of\b/i.test(clause)) return true;
  if (/\b(?:do\s+not|don't|does\s+not|did\s+not)\b/i.test(clause)) return true;
  // "not ~/.cursor/..." or "not install to ..."
  if (/\bnot\b[\s\S]{0,40}$/i.test(clause)) return true;
  return false;
}

function ruleMatchesText(rule, text) {
  const hay = rule.normalizePaths ? normalizePathProse(text) : text;
  if (rule.re) {
    const flags = rule.re.flags.includes('g') ? rule.re.flags : `${rule.re.flags}g`;
    const re = new RegExp(rule.re.source, flags);
    let match;
    let found = false;
    while ((match = re.exec(hay)) !== null) {
      if (rule.skipIfNegated && isNegatedPathContext(hay, match.index)) {
        if (match[0].length === 0) break;
        continue;
      }
      found = true;
      break;
    }
    return found;
  }
  if (rule.substring) {
    const idx = hay.indexOf(rule.substring);
    if (idx < 0) return false;
    if (rule.skipIfNegated && isNegatedPathContext(hay, idx)) return false;
    return true;
  }
  return false;
}

function markdownHeadingLevel(line) {
  const m = String(line).match(/^(#{1,6})\s+/);
  return m ? m[1].length : 0;
}

function lineLooksLikeRemoteClientsIntro(line) {
  const norm = String(line).replace(/`/g, '').trim();
  return /\bremote(?:\s+MCP)?\s+clients?\b/i.test(norm);
}

function proseDeniesRemoteClient(text) {
  const t = String(text);
  return /\b(?:is\s+not|isn'?t|are\s+not|aren'?t|unlike|rather\s+than|not\s+a)\b/i.test(t)
    || /\(\s*not\s+remote\s*\)/i.test(t)
    || /\b(?:starts|launches)\s+the\s+process\b/i.test(t);
}

function sectionIntroIsNonRemoteClients(introNorm) {
  const t = String(introNorm);
  if (proseDeniesRemoteClient(t)) return true;
  if (/\blocal\b/i.test(t) && /\bstdio\b/i.test(t)) return true;
  if (/\blocal(?:\s+MCP)?\s+clients?\b/i.test(t)) return true;
  if (/\bthese\s+are\s+local\b/i.test(t)) return true;
  return false;
}

function tableHeaderIsHostOrServer(cell) {
  return /^(?:host|hosts|server|servers)\b/i.test(String(cell).trim());
}

/**
 * Extract client name tokens from a list item / table cell / comma enumeration.
 * Only those tokens count as "listed clients" — not prose mentions of Grok Build.
 * A client cell/item is the product name itself (optional short mark), not a
 * sentence about the host starting a process.
 */
function extractListedClientTokens(itemText) {
  // Only Grok Build is illegal as a listed remote MCP client (it is the host).
  // Cursor/Windsurf/etc. under "Remote MCP clients for Grok Build" are legitimate.
  const t = String(itemText).replace(/`/g, '').trim();
  if (!t || proseDeniesRemoteClient(t)) return [];
  if (!/\bGrok Build\b/i.test(t)) return [];
  // Bare / short client listing: name plus optional short parenthetical.
  const remainder = t
    .replace(/\bGrok Build\b/ig, '')
    .replace(/\([^)]{0,48}\)/g, '')
    .replace(/^[-–—:,;.]+/, '')
    .trim();
  if (remainder.length === 0) return ['Grok Build'];
  // Allow a very short annotation (e.g. "beta"); reject sentence leftovers.
  if (remainder.length <= 16 && !/\b(?:starts|launches|process|remote)\b/i.test(remainder)) {
    return ['Grok Build'];
  }
  return [];
}

function parseCommaClientList(textAfterColon) {
  const raw = String(textAfterColon).replace(/`/g, '');
  if (proseDeniesRemoteClient(raw)) return [];
  const parts = raw.split(/,|\band\b/i).map((p) => p.trim()).filter(Boolean);
  const out = [];
  for (const part of parts) {
    if (proseDeniesRemoteClient(part)) continue;
    if (/\bGrok Build\b/i.test(part)) out.push('Grok Build');
  }
  return out;
}

/**
 * After a "remote (MCP) clients" intro/heading, read the whole section until the
 * next heading of the same or higher level (or REMOTE_CLIENTS_SECTION_MAX_LINES).
 * Only list items, table cells, and comma enumerations after "remote clients:" /
 * "remote clients include" count as clients.
 */
function scanRemoteClientsBlock(lines, startIndex, window) {
  const hits = [];
  const intro = lines[startIndex] || '';
  const introNorm = intro.replace(/`/g, '');
  if (!lineLooksLikeRemoteClientsIntro(introNorm)) return hits;

  // Local/stdio or denying intros are not remote-client listings.
  if (sectionIntroIsNonRemoteClients(introNorm)) return hits;

  const introLevel = markdownHeadingLevel(intro) || 0;
  const maxLines = window != null ? window : REMOTE_CLIENTS_SECTION_MAX_LINES;
  const end = Math.min(lines.length, startIndex + 1 + maxLines);

  // Inline enumeration: "Remote clients: A, B" or "Remote MCP clients include A, B"
  // (colon optional after include). Not "Remote MCP clients for Grok Build:".
  if (!/\bclients?\s+for\b/i.test(introNorm)) {
    const inlineEnum = introNorm.match(
      /\bremote(?:\s+MCP)?\s+clients?\s*(?::\s*|\s+include(?:s)?\s*:?\s+)(.+)$/i
    );
    if (inlineEnum) {
      for (const token of parseCommaClientList(inlineEnum[1])) {
        hits.push({
          line: startIndex + 1,
          text: intro.trim().slice(0, 200),
          client: token,
        });
      }
    }
  }

  let tableHeaders = null;

  for (let i = startIndex + 1; i < end; i += 1) {
    const line = lines[i];
    const trimmed = line.trim();
    if (!trimmed) continue;

    const lvl = markdownHeadingLevel(trimmed);
    if (lvl > 0) {
      if (!introLevel || lvl <= introLevel) break;
      // Deeper heading: still inside section; continue scanning lists under it
      // Local/stdio sub-headings are not remote client lists.
      if (sectionIntroIsNonRemoteClients(trimmed.replace(/`/g, ''))) break;
    }

    const isList = /^[-*+]\s+/.test(trimmed) || /^\d+\.\s+/.test(trimmed);
    const isTable = /^\|/.test(trimmed) && !/^\|\s*-+/.test(trimmed);

    if (isList) {
      const item = trimmed.replace(/^[-*+]\s+/, '').replace(/^\d+\.\s+/, '');
      for (const token of extractListedClientTokens(item)) {
        hits.push({
          line: i + 1,
          text: line.trim().slice(0, 200),
          client: token,
        });
      }
      continue;
    }

    if (isTable) {
      const cells = trimmed.split('|').map((c) => c.trim()).filter((c) => c.length > 0);
      const nextTrim = i + 1 < end ? String(lines[i + 1]).trim() : '';
      if (/^\|\s*-+/.test(nextTrim)) {
        tableHeaders = cells;
        continue;
      }
      cells.forEach((cell, idx) => {
        if (tableHeaders) {
          const header = tableHeaders[idx] || '';
          if (tableHeaderIsHostOrServer(header)) return;
        }
        for (const token of extractListedClientTokens(cell)) {
          hits.push({
            line: i + 1,
            text: line.trim().slice(0, 200),
            client: token,
          });
        }
      });
      continue;
    }

    // Non-list prose in the section: never treat as a client listing
    // (covers long paragraphs between heading and the list).
  }

  return hits;
}

const SESSION_DATA_PATH_RE = /^~\/\.cursor\/ecc\/session-data\/?/;

function immediatePathValue(raw) {
  let v = String(raw).trim();
  v = v.replace(/^`/, '').replace(/`\s*$/, '').trim();
  // Stop at sentence end so trailing prose is not part of the value
  const cut = v.search(/[.;](?:\s|$)/);
  if (cut >= 0) v = v.slice(0, cut).trim();
  return v;
}

function valueIsSessionDataHome(raw) {
  return SESSION_DATA_PATH_RE.test(immediatePathValue(raw));
}

const DATA_HOME_LABEL_RE = /(?:default\s+)?(?:agent\s+)?data\s+(?:home|directory)/i;

/** Label at line start: optional The/Default/Agent, then data home|directory. */
const DATA_HOME_LABEL_COLON_RE =
  /^(?:\*\*)?(?:The\s+)?(?:Default\s+)?(?:Agent\s+)?data\s+(?:home|directory)(?:\*\*)?\s*:\s*(.*)$/i;

function nextNonEmptyNormalized(lines, fromIndex) {
  let j = fromIndex;
  while (j < lines.length && !String(lines[j]).trim()) j += 1;
  if (j >= lines.length) return { index: j, value: '' };
  return { index: j, value: normalizePathProse(lines[j]).trim() };
}

/**
 * Label → value forms: table cell, heading (+ colon tail or next line),
 * "label:" (value on this or next non-empty line), and "… is|/|= …".
 */
function scanDataHomeMisclaims(lines) {
  const hits = [];
  for (let i = 0; i < lines.length; i += 1) {
    const norm = normalizePathProse(lines[i]);
    const trimmed = norm.trim();

    // Table: | Default agent data home | `~/.cursor/ecc/session-data/` |
    if (/^\|/.test(trimmed) && !/^\|\s*-+/.test(trimmed)) {
      const cells = trimmed.split('|').map((c) => c.trim()).filter((c, idx, arr) => {
        // split yields leading/trailing empties
        return !(idx === 0 && c === '') && !(idx === arr.length - 1 && c === '');
      });
      for (let c = 0; c + 1 < cells.length; c += 1) {
        if (DATA_HOME_LABEL_RE.test(cells[c]) && valueIsSessionDataHome(cells[c + 1])) {
          hits.push({ line: i + 1, text: lines[i].trim().slice(0, 200), rule: 'data-home-table' });
        }
      }
    }

    // Heading: value may be after ":" on the same line, or the next non-empty line
    if (markdownHeadingLevel(trimmed) > 0 && DATA_HOME_LABEL_RE.test(trimmed)) {
      const colonTail = trimmed.match(/:\s*(.+)$/);
      if (colonTail && valueIsSessionDataHome(colonTail[1])) {
        hits.push({
          line: i + 1,
          text: lines[i].trim().slice(0, 200),
          rule: 'data-home-heading',
        });
      } else {
        const next = nextNonEmptyNormalized(lines, i + 1);
        if (next.value && valueIsSessionDataHome(next.value)) {
          hits.push({
            line: i + 1,
            text: lines[i].trim().slice(0, 200),
            rule: 'data-home-heading',
          });
        }
      }
    }

    // The/Default/Agent data home: path (same line or next non-empty)
    // Skip pure headings already handled above when the only signal is heading+next.
    const labelColon = trimmed.match(DATA_HOME_LABEL_COLON_RE);
    if (labelColon && markdownHeadingLevel(trimmed) === 0) {
      let val = (labelColon[1] || '').trim();
      if (!val) {
        val = nextNonEmptyNormalized(lines, i + 1).value;
      }
      if (valueIsSessionDataHome(val)) {
        hits.push({ line: i + 1, text: lines[i].trim().slice(0, 200), rule: 'data-home-label' });
      }
    }

    // … data home/directory is <value>   (value immediate; not "is ~/.cursor/ecc. … session-data")
    const isForm = trimmed.match(
      /(?:default\s+)?(?:agent\s+)?data\s+(?:home|directory)\s+is(?!\s+not\b)\s*(.*)$/i
    );
    if (isForm) {
      let val = (isForm[1] || '').trim();
      if (!val) {
        val = nextNonEmptyNormalized(lines, i + 1).value;
      }
      if (valueIsSessionDataHome(val)) {
        hits.push({ line: i + 1, text: lines[i].trim().slice(0, 200), rule: 'data-home-is' });
      }
    }

    const eqForm = trimmed.match(
      /(?:default\s+)?(?:agent\s+)?data\s+(?:home|directory)\s*=\s*(.*)$/i
    );
    if (eqForm) {
      let val = (eqForm[1] || '').trim();
      if (!val) {
        val = nextNonEmptyNormalized(lines, i + 1).value;
      }
      if (valueIsSessionDataHome(val)) {
        hits.push({ line: i + 1, text: lines[i].trim().slice(0, 200), rule: 'data-home-eq' });
      }
    }
  }
  return hits;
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

function scanFactHits(fact, textByRel) {
  const hits = [];
  const allowByFile = new Map();
  for (const entry of fact.allow || []) {
    const list = allowByFile.get(entry.file) || [];
    list.push(entry);
    allowByFile.set(entry.file, list);
  }

  let scopedFiles = 0;
  for (const [rel, file] of textByRel) {
    if (file.text == null) continue;
    if (!matchScope(rel, fact.scope)) continue;
    scopedFiles += 1;
    const fileAllows = allowByFile.get(rel) || [];
    const lines = file.lines;

    // mcp-transport: section scanner (list/table/comma enum only)
    if (fact.id === 'mcp-transport') {
      for (let i = 0; i < lines.length; i += 1) {
        if (!lineLooksLikeRemoteClientsIntro(lines[i])) continue;
        const blockHits = scanRemoteClientsBlock(
          lines,
          i,
          REMOTE_CLIENTS_SECTION_MAX_LINES
        );
        for (const bh of blockHits) {
          hits.push({
            file: rel,
            line: bh.line,
            text: bh.text,
            rule: `remote-clients-block:${bh.client || 'client'}`,
          });
        }
      }
    }

    // data-home: label → immediate value (table / heading / label: / is|=)
    if (fact.id === 'data-home') {
      for (const dh of scanDataHomeMisclaims(lines)) {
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

    lines.forEach((line, index) => {
      // data-home / rules-globs / mcp-transport use dedicated scanners above;
      // still run forbid regexes except when the fact opts into scanner-only.
      if (fact.id === 'rules-globs') return;
      if (fact.id === 'data-home') return;
      if (fact.id === 'mcp-transport') return;

      const residual = stripAllowlisted(line, fileAllows.map(a => ({ contains: a.substring })));
      for (const rule of fact.forbidCompiled || []) {
        const window = rule.window != null ? rule.window : 0;
        let matched = false;
        if (window > 0 || rule.kind === 'block') {
          const slice = [residual];
          for (let w = 1; w <= (window || 6); w += 1) {
            if (index + w < lines.length) {
              slice.push(stripAllowlisted(
                lines[index + w],
                fileAllows.map(a => ({ contains: a.substring }))
              ));
            }
          }
          const joined = slice.join('\n');
          matched = ruleMatchesText(rule, joined);
        } else {
          matched = ruleMatchesText(rule, residual);
        }
        if (matched) {
          hits.push({
            file: rel,
            line: index + 1,
            text: line.trim().slice(0, 200),
            rule: rule.pattern || rule.substring,
          });
          break;
        }
      }
    });

    // Extra: unknown agent frontmatter keys for subagent-frontmatter
    if (fact.id === 'subagent-frontmatter' && /\.md$/i.test(rel)) {
      const fmHits = scanUnknownAgentFrontmatterKeys(file.text, rel);
      for (const h of fmHits) hits.push(h);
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
        if (ruleMatchesText(rule, text)) found += 1;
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
  return hits.filter((h) => {
    const key = `${h.file}:${h.line}:${h.rule || ''}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function scanUnknownAgentFrontmatterKeys(text, rel) {
  const hits = [];
  const m = String(text).match(/^---\r?\n([\s\S]*?)\r?\n---/);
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
  // Bare Observer only as a comma-list peer of Flutter/GetX widgets
  // (Builder, Consumer, Observer, Obx, …). A working-observer claim on the
  // same line as "Consumer" still counts.
  if (/\b(?:Builder|Consumer|Watch|GetBuilder|Selector)\b/.test(s)) {
    s = s.replace(/,\s*Observer\b|\bObserver\s*,/g, (m) => (m.startsWith(',') ? ',' : ''));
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
      const allowIssues = checkAllowCounts(textByRel, fact.allow);
      for (const issue of allowIssues) allowProblems.push({ factId: fact.id, ...issue });
      const hits = scanFactHits(fact, textByRel);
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
  normalizePathProse,
  checkAllowCounts,
  checkFrozenEntry,
  sha256Hex,
  readBundleTextMap,
  lineMatchesHeadlessComposite,
  lineMatchesObserverRatchet,
  stripUiObserverPhrases,
  scanRemoteClientsBlock,
  scanDataHomeMisclaims,
  scanBrokenRulesGlobs,
  scanUnknownAgentFrontmatterKeys,
  isNegatedPathContext,
  stripBom,
  failSummary,
};
