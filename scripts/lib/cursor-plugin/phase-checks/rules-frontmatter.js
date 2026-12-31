'use strict';

const fs = require('fs');
const path = require('path');
const yaml = require('js-yaml');
const T = require('../transforms');
const { parseGlobsField, formatCanonicalGlobsLine } = require('../rules');

const PLUGIN_RULES = ['build', 'cursor-plugin', 'everything-grok-build', 'rules'];

function listBuiltRules(repoRoot) {
  const dir = path.join(repoRoot, ...PLUGIN_RULES);
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir).filter(f => f.endsWith('.mdc')).sort();
}

function run(ctx) {
  const repoRoot = ctx.repoRoot;
  if (typeof repoRoot !== 'string' || repoRoot === '') {
    throw new TypeError('rules-frontmatter: ctx.repoRoot must be a non-empty string');
  }
  const files = listBuiltRules(repoRoot);
  if (files.length === 0) {
    return { ok: false, details: 'no built rules under build/cursor-plugin/everything-grok-build/rules' };
  }

  let rulesN = 0;
  let globsN = 0;
  let canonicalN = 0;
  let alwaysApplyTrue = 0;

  for (const name of files) {
    const abs = path.join(repoRoot, ...PLUGIN_RULES, name);
    const content = fs.readFileSync(abs, 'utf8');
    const parts = T.splitFrontmatter(content);
    const fm = parts.frontmatter;
    if (!fm) {
      return { ok: false, details: `${name}: missing frontmatter` };
    }
    rulesN += 1;

    let doc;
    try {
      doc = yaml.load(fm, { schema: yaml.JSON_SCHEMA });
    } catch (err) {
      return { ok: false, details: `${name}: invalid YAML frontmatter` };
    }
    if (doc == null || typeof doc !== 'object' || Array.isArray(doc)) {
      return { ok: false, details: `${name}: frontmatter must be a mapping` };
    }

    const description = doc.description;
    if (typeof description !== 'string' || description.trim() === '') {
      return { ok: false, details: `${name}: description must be a non-empty string` };
    }

    if (typeof doc.alwaysApply !== 'boolean') {
      return { ok: false, details: `${name}: alwaysApply must be boolean` };
    }
    if (doc.alwaysApply) alwaysApplyTrue += 1;

    const hasGlobsKey = Object.prototype.hasOwnProperty.call(doc, 'globs');
    if (doc.alwaysApply) {
      if (hasGlobsKey) {
        return { ok: false, details: `${name}: alwaysApply true must not include globs` };
      }
      continue;
    }

    if (!hasGlobsKey) {
      return { ok: false, details: `${name}: alwaysApply false requires globs` };
    }

    let list;
    try {
      list = parseGlobsField(fm);
    } catch (err) {
      return { ok: false, details: `${name}: ${err.message}` };
    }
    if (!list) {
      return { ok: false, details: `${name}: globs must be a non-empty string list` };
    }
    globsN += 1;

    let expectedLine;
    try {
      expectedLine = formatCanonicalGlobsLine(list);
    } catch (err) {
      return { ok: false, details: `${name}: ${err.message}` };
    }
    const globsLine = fm.match(/^globs:.*$/m);
    if (!globsLine || globsLine[0] !== expectedLine) {
      return {
        ok: false,
        details: `${name}: globs line not canonical (expected ${expectedLine})`,
      };
    }
    canonicalN += 1;
  }

  const details = `rules=${rulesN} globs=${globsN} canonical=${canonicalN} alwaysApply=${alwaysApplyTrue}`;
  return { ok: true, details };
}

module.exports = { run };
