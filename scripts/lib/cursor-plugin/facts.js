'use strict';

/**
 * Bundle facts registry: load/validate bundle-facts.json, scan the built
 * plugin tree, and produce fact hits / class counts / frozen checks.
 *
 * Schema errors and unknown keys fail with a SUMMARY string (no throw for
 * verify orchestration). Regex compile failures likewise.
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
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
const FORBID_KEYS = new Set(['pattern', 'flags', 'substring', 'window']);
const REQUIRE_KEYS = new Set(['pattern', 'flags', 'substring', 'window', 'min']);
const ALLOW_KEYS = new Set(['file', 'substring', 'count']);
const CLASS_KEYS = new Set([
  'id', 'description', 'kind', 'baseline', 'countHow',
  'pattern', 'flags', 'excludePattern', 'excludeFlags', 'source',
]);
const FROZEN_KEYS = new Set([
  'id', 'file', 'field', 'sha256', 'until', 'reason', 'date', 'fragment',
]);
const ROOT_KEYS = new Set(['version', 'comment', 'facts', 'classes', 'frozen']);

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

function compileRegex(pattern, flags, label) {
  if (typeof pattern !== 'string' || pattern.length === 0) {
    throw new Error(`${label}: pattern must be a non-empty string`);
  }
  if (flags != null && typeof flags !== 'string') {
    throw new Error(`${label}: flags must be a string`);
  }
  try {
    return new RegExp(pattern, flags || '');
  } catch (err) {
    throw new Error(`${label}: invalid regex: ${err.message}`);
  }
}

function matchScope(relPath, scopes) {
  if (!scopes || scopes.length === 0) return true;
  const posix = String(relPath).split(path.sep).join('/');
  return scopes.some((pattern) => {
    if (typeof pattern !== 'string' || !pattern) return false;
    if (pattern === '**/*' || pattern === '**') return true;
    try {
      return path.matchesGlob(posix, pattern);
    } catch (_) {
      // Fallback: prefix / suffix heuristics
      if (pattern.endsWith('/**')) {
        const prefix = pattern.slice(0, -3);
        return posix === prefix || posix.startsWith(`${prefix}/`);
      }
      if (pattern.startsWith('**/')) {
        const suf = pattern.slice(3);
        return posix === suf || posix.endsWith(`/${suf}`) || posix.endsWith(suf);
      }
      return posix === pattern;
    }
  });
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

/**
 * Load and strictly validate the registry. Returns { ok, registry } or failSummary.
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
    doc = JSON.parse(raw);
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

    // Precompile regexes onto copies for runtime.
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

function readBundleTextMap(bundleRoot) {
  const map = new Map();
  for (const file of walkBundleFiles(bundleRoot)) {
    const rel = path.relative(bundleRoot, file).split(path.sep).join('/');
    if (rel.includes('__pycache__') || rel.endsWith('.pyc')) continue;
    let text;
    try {
      text = fs.readFileSync(file, 'utf8');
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

function ruleMatchesLine(rule, line) {
  if (rule.re) return rule.re.test(line);
  if (rule.substring) return line.includes(rule.substring);
  return false;
}

function scanFactHits(fact, textByRel) {
  const hits = [];
  const allowByFile = new Map();
  for (const entry of fact.allow || []) {
    const list = allowByFile.get(entry.file) || [];
    list.push(entry);
    allowByFile.set(entry.file, list);
  }

  for (const [rel, file] of textByRel) {
    if (file.text == null) continue;
    if (!matchScope(rel, fact.scope)) continue;
    const fileAllows = allowByFile.get(rel) || [];
    const lines = file.lines;
    lines.forEach((line, index) => {
      const residual = stripAllowlisted(line, fileAllows.map(a => ({ contains: a.substring })));
      for (const rule of fact.forbidCompiled || []) {
        if (ruleMatchesLine(rule, residual)) {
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
  }

  // require: at least min matches across scoped files
  for (const rule of fact.requireCompiled || []) {
    const min = rule.min != null ? rule.min : 1;
    let found = 0;
    const requireHits = [];
    for (const [rel, file] of textByRel) {
      if (file.text == null) continue;
      if (!matchScope(rel, fact.scope)) continue;
      file.lines.forEach((line, index) => {
        if (ruleMatchesLine(rule, line)) {
          found += 1;
          requireHits.push({
            file: rel,
            line: index + 1,
            text: line.trim().slice(0, 200),
            rule: rule.pattern || rule.substring,
          });
        }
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

  return hits;
}

function lineMatchesHeadlessComposite(line) {
  if (/\bheadless\b/i.test(line)) return true;
  if (/(?:^|[^A-Za-z0-9_])(?:claude|grok)[ \t]+(?:-p|--print|--model)\b/i.test(line)) return true;
  if (/(?:^|[^A-Za-z0-9_])--print\b/.test(line)) return true;
  if (/\bANTHROPIC_API_KEY\b/.test(line)) return true;
  return false;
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
      if (path.posix.basename(rel) === 'install-local.js') count += 1;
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
    text = fs.readFileSync(abs, 'utf8');
  } catch (err) {
    return { id: entry.id, ok: false, detail: `unreadable: ${err.message}` };
  }
  let value;
  if (entry.field) {
    let doc;
    try {
      doc = JSON.parse(text);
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
    value = entry.fragment;
    if (!text.includes(value)) {
      return { id: entry.id, ok: false, detail: 'fragment not found in file' };
    }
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

/**
 * Run facts/classes/frozen against a bundle directory.
 * @returns {{ ok: boolean, facts, classes, frozen, allowProblems, details, summary?, error? }}
 */
function runBundleFacts(options = {}) {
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
  const textByRel = options.textByRel || readBundleTextMap(bundleRoot);

  let allowlist = options.allowlist;
  if (!allowlist) {
    try {
      allowlist = JSON.parse(fs.readFileSync(
        options.allowlistPath || DEFAULT_ALLOWLIST_PATH,
        'utf8'
      ));
    } catch (_) {
      allowlist = { entries: [], words: [] };
    }
  }

  const scanCache = {
    allowlist,
    bare: null,
    fences: null,
    claude: null,
  };
  // Eager scans used by multiple zero classes
  scanCache.bare = scanBarePluginRoot(bundleRoot);
  scanCache.fences = scanUnbalancedMarkdownFences(bundleRoot);
  scanCache.claude = scanClaudeBundle(bundleRoot, allowlist);

  const allowProblems = [];
  const factResults = [];
  for (const fact of registry.facts) {
    const allowIssues = checkAllowCounts(textByRel, fact.allow);
    for (const issue of allowIssues) allowProblems.push({ factId: fact.id, ...issue });
    const hits = scanFactHits(fact, textByRel);
    factResults.push({
      id: fact.id,
      mode: fact.mode,
      status: fact.status,
      hits,
    });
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

  // Verdict
  const blockHits = factResults.filter(f => f.mode === 'block' && f.hits.length > 0);
  const observeHits = factResults.filter(f => f.mode === 'observe' && f.hits.length > 0);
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
  if (blockHits.length > 0) {
    const n = blockHits.reduce((s, f) => s + f.hits.length, 0);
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
    zeroFails,
    ratchetFails,
    ratchetDrops,
    details: detailsParts.join('; '),
    registry,
    scanCache: {
      bare: scanCache.bare.length,
      fences: scanCache.fences.length,
      claudeWarnings: scanCache.claude.warnings.length,
      claudeHits: scanCache.claude.hits.length,
    },
  };
}

/**
 * Format observe hits for the verify report (not the SUMMARY table cell).
 */
function formatFactsReportSection(result) {
  if (!result || result.ok === false && result.error && !result.facts) {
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
    for (const hit of fact.hits.slice(0, 50)) {
      lines.push(`- ${hit.file}:${hit.line}: ${hit.text}`);
    }
    if (fact.hits.length > 50) {
      lines.push(`- … +${fact.hits.length - 50} more`);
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

module.exports = {
  REPO_ROOT,
  DEFAULT_REGISTRY_PATH,
  DEFAULT_ALLOWLIST_PATH,
  loadFactsRegistry,
  runBundleFacts,
  formatFactsReportSection,
  matchScope,
  checkAllowCounts,
  checkFrozenEntry,
  sha256Hex,
  readBundleTextMap,
  lineMatchesHeadlessComposite,
  failSummary,
};
