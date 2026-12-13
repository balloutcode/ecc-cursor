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
const FORBID_KEYS = new Set(['pattern', 'flags', 'substring', 'window', 'kind', 'normalizePaths']);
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
 * Convert a glob with *, **, ? into a RegExp. Always used (no path.matchesGlob).
 */
function globToRegExp(pattern) {
  const src = String(pattern || '');
  let out = '^';
  for (let i = 0; i < src.length; i += 1) {
    const ch = src[i];
    if (ch === '*') {
      if (src[i + 1] === '*') {
        // ** or **/
        if (src[i + 2] === '/') {
          out += '(?:.*/)?';
          i += 2;
        } else {
          out += '.*';
          i += 1;
        }
      } else {
        out += '[^/]*';
      }
    } else if (ch === '?') {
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
  if (pattern === '**/*' || pattern === '**') return true;
  return globToRegExp(pattern).test(posix);
}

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
  if (hasNestedQuantifiers(pattern)) {
    throw new Error(`${label}: ReDoS-prone nested quantifiers in /${pattern}/`);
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
  allow.forEach((entry, i) => validateAllowEntry(entry, `${label}.allow[${i}]`));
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
  s = s.replace(/\\+/g, '/');
  return s;
}

function ruleMatchesText(rule, text) {
  const hay = rule.normalizePaths ? normalizePathProse(text) : text;
  if (rule.re) {
    rule.re.lastIndex = 0;
    return rule.re.test(hay);
  }
  if (rule.substring) return hay.includes(rule.substring);
  return false;
}

/**
 * After a "remote (MCP) clients" intro line, scan following list/table rows
 * in the window for Grok Build / Cursor as listed clients.
 */
function scanRemoteClientsBlock(lines, startIndex, window) {
  const hits = [];
  const intro = lines[startIndex] || '';
  const introNorm = intro.replace(/`/g, '');
  if (!/\bremote(?:\s+MCP)?\s+clients?\b/i.test(introNorm)
    && !/^#{1,6}\s+remote(?:\s+MCP)?\s+clients?\b/i.test(introNorm.trim())) {
    return hits;
  }
  const end = Math.min(lines.length, startIndex + 1 + (window || 8));
  for (let i = startIndex + 1; i < end; i += 1) {
    const line = lines[i];
    const trimmed = line.trim();
    if (!trimmed) {
      // blank: continue within window (headers often have blank after)
      continue;
    }
    // End block on next heading of same/higher level or non-list prose paragraph
    if (/^#{1,6}\s/.test(trimmed) && i > startIndex + 1) break;
    const isList = /^[-*+]\s+/.test(trimmed) || /^\d+\.\s+/.test(trimmed);
    const isTable = /^\|/.test(trimmed);
    const isInlineList = /,\s*|and\s+/i.test(trimmed) && /Grok Build|Cursor/i.test(trimmed);
    if (!isList && !isTable && !isInlineList && i > startIndex + 1) {
      // still allow first content lines after intro on same conceptual block
      if (!/Grok Build|Cursor/i.test(trimmed)) break;
    }
    if (/\bGrok Build\b/i.test(trimmed) || (/\bCursor\b/.test(trimmed) && isList)) {
      hits.push({
        line: i + 1,
        text: line.trim().slice(0, 200),
      });
    }
  }
  // Also: intro itself lists clients inline ("Remote clients: A, B, and Grok Build.")
  if (/\bremote(?:\s+MCP)?\s+clients?\s*:/i.test(introNorm)
    && /\bGrok Build\b/i.test(introNorm)) {
    hits.push({
      line: startIndex + 1,
      text: intro.trim().slice(0, 200),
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

    // Special block scan for mcp-transport remote-clients lists
    if (fact.id === 'mcp-transport') {
      for (let i = 0; i < lines.length; i += 1) {
        const residual = stripAllowlisted(
          lines[i],
          fileAllows.map(a => ({ contains: a.substring }))
        );
        const blockHits = scanRemoteClientsBlock(
          lines.map((l, idx) => (idx === i ? residual : l)),
          i,
          10
        );
        for (const bh of blockHits) {
          hits.push({
            file: rel,
            line: bh.line,
            text: bh.text,
            rule: 'remote-clients-block',
          });
        }
      }
    }

    lines.forEach((line, index) => {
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
  return String(line)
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

module.exports = {
  REPO_ROOT,
  DEFAULT_REGISTRY_PATH,
  DEFAULT_ALLOWLIST_PATH,
  DEFAULT_FACTS_TIMEOUT_MS,
  AGENT_FRONTMATTER_ALLOW,
  loadFactsRegistry,
  loadFactsRegistryAsync,
  runBundleFacts,
  formatFactsReportSection,
  factsHitsForJson,
  matchScope,
  matchGlob,
  globToRegExp,
  hasNestedQuantifiers,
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
  scanUnknownAgentFrontmatterKeys,
  stripBom,
  failSummary,
};
