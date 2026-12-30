'use strict';

const fs = require('fs');
const path = require('path');
const yaml = require('js-yaml');
const T = require('../transforms');
const S = require('../skills');
const { findBundleSymlinks } = require('../../../cursor-plugin/validate');

const PLUGIN_REL = ['build', 'cursor-plugin', 'ecc-cursor'];
const ALLOWLIST = S.FRONTMATTER_ALLOWLIST;

function pluginRoot(repoRoot) {
  return path.join(repoRoot, ...PLUGIN_REL);
}

function listBuiltSkillDirs(root) {
  const dir = path.join(root, 'skills');
  if (!fs.existsSync(dir)) return { names: [], failure: null };
  const names = [];
  for (const name of S.sortNames(fs.readdirSync(dir))) {
    const full = path.join(dir, name);
    let st;
    try {
      st = fs.lstatSync(full);
    } catch (err) {
      return { failure: `skills/${name}: unreadable entry (${err.code || err.message})` };
    }
    if (st.isDirectory()) names.push(name);
  }
  return { names, failure: null };
}

function quotedScalarEnd(value) {
  if (value == null) return -1;
  const quote = value[0];
  if (S.notSame(quote, '"') && S.notSame(quote, "'")) return -1;
  const n = value.length;
  if (S.same(quote, "'")) {
    let i = 1;
    while (S.notSame(i, n)) {
      if (S.notSame(value[i], "'")) {
        i += 1;
        continue;
      }
      const next = i + 1;
      if (S.same(value[next], "'")) {
        i = next + 1;
        continue;
      }
      return i;
    }
    return -1;
  }
  let i = 1;
  while (S.notSame(i, n)) {
    if (S.same(value[i], '\\')) {
      i += 1;
      if (S.same(i, n)) return -1;
      i += 1;
      continue;
    }
    if (S.same(value[i], '"')) return i;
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
  while (S.notSame(i, n)) {
    const end = quotedScalarEnd(value.slice(i));
    if (end > -1) {
      i = i + end + 1;
      continue;
    }
    if (S.same(value[i], '#') && (S.same(i, 0) || /\s/.test(value[i - 1]))) return true;
    i += 1;
  }
  return false;
}

function isYamlBlockScalarIndicator(value) {
  const indicator = value.trim();
  return /^[|>](?:[+-]?\d*|\d[+-])?$/.test(indicator);
}

function hashFootgunInValue(value) {
  const end = quotedScalarEnd(value);
  if (end > -1) {
    const rest = value.slice(end + 1).trim();
    if (rest.startsWith('#')) return false;
  }
  return S.same(unquotedHashInValue(value), true);
}

function indentedYamlValue(line) {
  const trimmed = line.trim();
  if (trimmed.startsWith('-')) return trimmed.slice(1).trim();
  return trimmed.slice(trimmed.indexOf(':') + 1).trim();
}

function unquotedHashFootgun(frontmatter) {
  let currentKey = '';
  let inBlockScalar;
  for (const line of String(frontmatter).split(/\r?\n/)) {
    if (line.indexOf('\r') > -1) continue;
    if (S.same(line, '')) continue;
    if (/^[ \t]/.test(line)) {
      if (S.same(inBlockScalar, true)) continue;
      if (S.same(currentKey, '')) continue;
      if (S.notSame(hashFootgunInValue(indentedYamlValue(line)), false)) return currentKey;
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
    inBlockScalar = isYamlBlockScalarIndicator(value);
    if (S.notSame(hashFootgunInValue(value), false)) return key;
  }
  return null;
}

function skillFrontmatterFailure(doc, dirName, rel) {
  if (doc == null || S.notSame(typeof doc, 'object') || Array.isArray(doc)) {
    return `${rel}: frontmatter must be a mapping`;
  }
  for (const key of Object.keys(doc)) {
    if (!ALLOWLIST.has(key)) {
      return `${rel}: unsupported frontmatter key '${key}'`;
    }
  }
  if (!S.isNonEmptyTrimmedString(doc.name)) {
    return `${rel}: name must be a non-empty string`;
  }
  if (!S.isLowercaseSkillName(doc.name)) {
    return `${rel}: name must be lowercase`;
  }
  if (S.notSame(doc.name, dirName)) {
    return `${rel}: name '${doc.name}' != folder '${dirName}'`;
  }
  if (!S.isNonEmptyTrimmedString(doc.description)) {
    return `${rel}: description must be a non-empty string`;
  }
  if (S.collidesWithBuiltinSlashCommand(dirName)) {
    return `${rel}: collides with built-in slash command '${dirName}'`;
  }
  if (S.hasOwn(doc, 'argument-hint')) {
    if (S.notSame(typeof doc['argument-hint'], 'string')) {
      return `${rel}: argument-hint must be a string`;
    }
    if (S.same(doc['argument-hint'].trim().length, 0)) {
      return `${rel}: argument-hint must be a non-empty string`;
    }
  }
  if (S.hasOwn(doc, 'disable-model-invocation')
    && S.notSame(typeof doc['disable-model-invocation'], 'boolean')) {
    return `${rel}: disable-model-invocation must be a boolean`;
  }
  if (S.hasOwn(doc, 'user-invocable')
    && S.notSame(typeof doc['user-invocable'], 'boolean')) {
    return `${rel}: user-invocable must be a boolean`;
  }
  if (S.hasOwn(doc, 'paths') && !S.isValidSkillPaths(doc.paths)) {
    return `${rel}: paths must be a non-empty string or a non-empty array of non-empty strings`;
  }
  if (S.hasOwn(doc, 'metadata') && !S.isPlainObject(doc.metadata)) {
    return `${rel}: metadata must be a plain object`;
  }
  return null;
}

function run(ctx) {
  const repoRoot = ctx.repoRoot;
  if (S.notSame(typeof repoRoot, 'string') || S.same(repoRoot, '')) {
    throw new TypeError('skills-frontmatter: ctx.repoRoot must be a non-empty string');
  }
  const root = pluginRoot(repoRoot);
  let rootStat;
  try {
    rootStat = fs.lstatSync(root);
  } catch (err) {
    if (S.same(err.code, 'ENOENT')) {
      return { ok: false, details: 'no built plugin under build/cursor-plugin/ecc-cursor' };
    }
    return { ok: false, details: `plugin root unreadable: ${err.message}` };
  }
  if (rootStat.isSymbolicLink()) {
    return { ok: false, details: 'symlink in plugin bundle: .' };
  }
  if (!rootStat.isDirectory()) {
    return { ok: false, details: 'no built plugin under build/cursor-plugin/ecc-cursor' };
  }

  const symlinks = findBundleSymlinks(root);
  if (symlinks.length > 0) {
    return { ok: false, details: `symlink in plugin bundle: ${symlinks[0]}` };
  }

  const listed = listBuiltSkillDirs(root);
  if (listed.failure) {
    return { ok: false, details: listed.failure };
  }
  const dirs = listed.names;
  if (S.same(dirs.length, 0)) {
    return { ok: false, details: 'no built skills under build/cursor-plugin/ecc-cursor/skills' };
  }

  let hintN = 0;
  for (const dirName of dirs) {
    const rel = `skills/${dirName}/SKILL.md`;
    const abs = path.join(root, 'skills', dirName, 'SKILL.md');
    if (!fs.existsSync(abs)) {
      return { ok: false, details: `${rel}: missing SKILL.md` };
    }

    const content = fs.readFileSync(abs, 'utf8');
    const parts = T.splitFrontmatter(content);
    const fm = parts.frontmatter;
    if (!fm) {
      return { ok: false, details: `${rel}: missing frontmatter` };
    }

    let doc;
    try {
      doc = yaml.load(fm, { schema: yaml.JSON_SCHEMA });
    } catch {
      return { ok: false, details: `${rel}: invalid YAML frontmatter` };
    }

    const failure = skillFrontmatterFailure(doc, dirName, rel);
    if (failure) return { ok: false, details: failure };

    if (S.hasOwn(doc, 'argument-hint')) {
      hintN += 1;
    }

    const hashKey = unquotedHashFootgun(fm);
    if (hashKey) {
      return { ok: false, details: `${rel}: unquoted YAML # in '${hashKey}'` };
    }
  }

  const details = `skills=${dirs.length} argumentHint=${hintN} collisions=0 symlinks=0`;
  return { ok: true, details };
}

module.exports = { run, unquotedHashFootgun, unquotedHashInValue, quotedScalarEnd, skillFrontmatterFailure };
