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
  if (!fs.existsSync(dir)) return [];
  const names = [];
  for (const name of fs.readdirSync(dir).sort()) {
    const full = path.join(dir, name);
    let st;
    try {
      st = fs.lstatSync(full);
    } catch {
      continue;
    }
    if (st.isSymbolicLink()) continue;
    if (st.isDirectory()) names.push(name);
  }
  return names;
}

function unquotedHashFootgun(frontmatter) {
  for (const line of String(frontmatter).split(/\r?\n/)) {
    const m = line.match(/^([A-Za-z][\w-]*):\s*(.*)$/);
    if (!m) continue;
    const value = m[2];
    if (!value) continue;
    const quoted = (value.startsWith('"') && value.endsWith('"') && value.length >= 2)
      || (value.startsWith("'") && value.endsWith("'") && value.length >= 2);
    if (!quoted && /(^|\s)#/.test(value)) return m[1];
  }
  return null;
}

function run(ctx) {
  const repoRoot = ctx.repoRoot;
  if (typeof repoRoot !== 'string' || repoRoot === '') {
    throw new TypeError('skills-frontmatter: ctx.repoRoot must be a non-empty string');
  }
  const root = pluginRoot(repoRoot);
  if (!fs.existsSync(root)) {
    return { ok: false, details: 'no built plugin under build/cursor-plugin/ecc-cursor' };
  }

  const symlinks = findBundleSymlinks(root);
  if (symlinks.length > 0) {
    return { ok: false, details: `symlink in plugin bundle: ${symlinks[0]}` };
  }

  const dirs = listBuiltSkillDirs(root);
  if (dirs.length === 0) {
    return { ok: false, details: 'no built skills under build/cursor-plugin/ecc-cursor/skills' };
  }

  let hintN = 0;
  for (const dirName of dirs) {
    const rel = `skills/${dirName}/SKILL.md`;
    const abs = path.join(root, 'skills', dirName, 'SKILL.md');
    if (!fs.existsSync(abs)) {
      return { ok: false, details: `${rel}: missing SKILL.md` };
    }
    let st;
    try {
      st = fs.lstatSync(abs);
    } catch (err) {
      return { ok: false, details: `${rel}: ${err.message}` };
    }
    if (st.isSymbolicLink()) {
      return { ok: false, details: `symlink in plugin bundle: ${rel}` };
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
    if (doc == null || typeof doc !== 'object' || Array.isArray(doc)) {
      return { ok: false, details: `${rel}: frontmatter must be a mapping` };
    }

    for (const key of Object.keys(doc)) {
      if (!ALLOWLIST.has(key)) {
        return { ok: false, details: `${rel}: unsupported frontmatter key '${key}'` };
      }
    }

    if (typeof doc.name !== 'string' || doc.name.trim() === '') {
      return { ok: false, details: `${rel}: name must be a non-empty string` };
    }
    if (doc.name !== dirName) {
      return { ok: false, details: `${rel}: name '${doc.name}' != folder '${dirName}'` };
    }
    if (typeof doc.description !== 'string' || doc.description.trim() === '') {
      return { ok: false, details: `${rel}: description must be a non-empty string` };
    }

    if (S.BUILTIN_SLASH_COMMANDS.has(dirName) || S.BUILTIN_SLASH_COMMANDS.has(doc.name)) {
      return { ok: false, details: `${rel}: collides with built-in slash command '${dirName}'` };
    }

    if (Object.prototype.hasOwnProperty.call(doc, 'argument-hint')) {
      if (typeof doc['argument-hint'] !== 'string') {
        return { ok: false, details: `${rel}: argument-hint must be a string` };
      }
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

module.exports = { run };
