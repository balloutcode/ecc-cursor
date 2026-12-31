'use strict';

const fs = require('fs');
const path = require('path');
const yaml = require('js-yaml');
const T = require('./transforms');
const S = require('./skills');
const { findNestedSpawns } = require('./agent-nesting');

const AGENT_KEYS = new Set(['name', 'description', 'model', 'readonly', 'is_background']);
const COMMAND_KEYS = new Set(['name', 'description']);
const KEBAB_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const PROTO_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const PLUGIN_TOKENS = new Set(['ecc-cursor', 'ecc-agentshield', 'ecc-agent-data', 'egb-agent-data', 'egb-agentshield']);
const ECC_RE = /\b(?:ecc|egb)-[a-z0-9-]+\b/g;

function fail(failures, msg) {
  failures.push(msg);
}

function listTopMd(root, dirName, failures) {
  const dir = path.join(root, dirName);
  let st;
  try {
    st = fs.lstatSync(dir);
  } catch (err) {
    fail(failures, `${dirName}/: unreadable (${err.code || err.message})`);
    return [];
  }
  if (st.isSymbolicLink()) {
    fail(failures, `${dirName}: symlink`);
    return [];
  }
  if (!st.isDirectory()) {
    fail(failures, `${dirName}/: not a directory`);
    return [];
  }
  let names;
  try {
    names = fs.readdirSync(dir).sort((a, b) => a.localeCompare(b));
  } catch (err) {
    fail(failures, `${dirName}/: unreadable (${err.code || err.message})`);
    return [];
  }
  const files = [];
  for (const name of names) {
    const rel = `${dirName}/${name}`;
    const abs = path.join(dir, name);
    let entry;
    try {
      entry = fs.lstatSync(abs);
    } catch (err) {
      fail(failures, `${rel}: unreadable (${err.code || err.message})`);
      continue;
    }
    if (entry.isSymbolicLink()) {
      fail(failures, `${rel}: symlink`);
      continue;
    }
    if (entry.isDirectory()) {
      fail(failures, `${rel}: not a file`);
      continue;
    }
    if (!entry.isFile() || !name.endsWith('.md')) {
      fail(failures, `${rel}: unexpected entry`);
      continue;
    }
    files.push({ stem: name.slice(0, -3), rel, abs });
  }
  return files;
}

function readMd(file, failures) {
  let buf;
  try {
    buf = fs.readFileSync(file.abs);
  } catch (err) {
    fail(failures, `${file.rel}: unreadable (${err.code || err.message})`);
    return null;
  }
  if (buf.includes(0)) {
    fail(failures, `${file.rel}: NUL byte`);
    return null;
  }
  if (buf.length >= 3 && buf[0] === 0xEF && buf[1] === 0xBB && buf[2] === 0xBF) {
    fail(failures, `${file.rel}: BOM`);
    return null;
  }
  const text = buf.toString('utf8');
  if (text.includes('\r')) {
    fail(failures, `${file.rel}: CR line ending`);
    return null;
  }
  return text;
}

function loadFrontmatter(text, rel, failures) {
  const parts = T.splitFrontmatter(text);
  const fm = parts.frontmatter;
  if (!fm || !String(fm).trim()) {
    fail(failures, `${rel}: missing or empty YAML frontmatter`);
    return null;
  }
  const protoKey = (/(?:^|\n)(__proto__|constructor|prototype)\s*:/.exec(fm) || [])[1];
  if (protoKey) {
    fail(failures, `${rel}: unsupported frontmatter key '${protoKey}'`);
    return null;
  }
  let doc;
  try {
    doc = yaml.load(fm, { schema: yaml.JSON_SCHEMA });
  } catch {
    fail(failures, `${rel}: invalid YAML frontmatter`);
    return null;
  }
  if (doc == null || typeof doc !== 'object' || Array.isArray(doc)) {
    fail(failures, `${rel}: frontmatter must be a mapping`);
    return null;
  }
  const hashKey = S.unquotedHashFootgun(fm);
  if (typeof hashKey === 'string') {
    fail(failures, `${rel}: unquoted YAML # in '${hashKey}'`);
    return null;
  }
  return { doc, body: parts.body };
}

function unknownKeys(doc, allow, rel, failures) {
  for (const key of Object.keys(doc)) {
    if (PROTO_KEYS.has(key) || !allow.has(key)) {
      fail(failures, `${rel}: unsupported frontmatter key '${key}'`);
      return false;
    }
  }
  return true;
}

function allowedEccToken(token, agentNames, skillNames, commandNames) {
  return agentNames.has(token) || skillNames.has(token) || commandNames.has(token) || PLUGIN_TOKENS.has(token);
}

function scanBrokenRefs(text, rel, agentNames, skillNames, commandNames, failures) {
  const tokens = String(text || '').match(ECC_RE) || [];
  for (const token of tokens) {
    if (allowedEccToken(token, agentNames, skillNames, commandNames)) continue;
    fail(failures, `${rel}: broken subagent reference '${token}'`);
    break;
  }
}

function inspectAgent(file, text, agentNames, skillNames, commandNames, failures) {
  if (!KEBAB_RE.test(file.stem)) {
    fail(failures, `${file.rel}: filename must be lowercase kebab-case`);
  }
  const loaded = loadFrontmatter(text, file.rel, failures);
  if (loaded === null) return;
  const { doc, body } = loaded;
  if (unknownKeys(doc, AGENT_KEYS, file.rel, failures) === false) return;
  if (typeof doc.name !== 'string' || !doc.name.trim()) {
    fail(failures, `${file.rel}: name must be a non-empty string`);
  } else {
    if (!KEBAB_RE.test(doc.name)) fail(failures, `${file.rel}: name must be lowercase kebab-case`);
    if (doc.name !== file.stem) fail(failures, `${file.rel}: name '${doc.name}' != filename '${file.stem}'`);
    if (!doc.name.startsWith('egb-') && !doc.name.startsWith('ecc-')) {
      fail(failures, `${file.rel}: agent name without egb- prefix`);
    }
  }
  if (typeof doc.description !== 'string' || !doc.description.trim()) {
    fail(failures, `${file.rel}: description must be a non-empty string`);
  } else {
    scanBrokenRefs(doc.description, file.rel, agentNames, skillNames, commandNames, failures);
  }
  if (typeof doc.model !== 'string' || doc.model !== 'inherit') {
    fail(failures, `${file.rel}: model must be 'inherit'`);
  }
  if (Object.prototype.hasOwnProperty.call(doc, 'readonly') && typeof doc.readonly !== 'boolean') {
    fail(failures, `${file.rel}: readonly must be a boolean`);
  }
  if (Object.prototype.hasOwnProperty.call(doc, 'is_background') && typeof doc.is_background !== 'boolean') {
    fail(failures, `${file.rel}: is_background must be a boolean`);
  }
  const nested = findNestedSpawns(text);
  if (nested.length) fail(failures, `${file.rel}: nested subagent spawn: ${nested[0]}`);
  scanBrokenRefs(body, file.rel, agentNames, skillNames, commandNames, failures);
}

function inspectCommand(file, text, agentNames, skillNames, commandNames, failures) {
  if (!KEBAB_RE.test(file.stem)) {
    fail(failures, `${file.rel}: filename must be lowercase kebab-case`);
  }
  if (S.collidesWithBuiltinSlashCommand(file.stem)) {
    fail(failures, `${file.rel}: collides with built-in slash command '${file.stem}'`);
  }
  if (skillNames.has(file.stem)) {
    fail(failures, `${file.rel}: collides with skill '${file.stem}'`);
  }
  const loaded = loadFrontmatter(text, file.rel, failures);
  if (loaded === null) return;
  const { doc, body } = loaded;
  if (unknownKeys(doc, COMMAND_KEYS, file.rel, failures) === false) return;
  if (typeof doc.name !== 'string' || !doc.name.trim()) {
    fail(failures, `${file.rel}: name must be a non-empty string`);
  } else if (doc.name !== file.stem) {
    fail(failures, `${file.rel}: name '${doc.name}' != filename '${file.stem}'`);
  }
  if (typeof doc.description !== 'string' || !doc.description.trim()) {
    fail(failures, `${file.rel}: description must be a non-empty string`);
  } else {
    scanBrokenRefs(doc.description, file.rel, agentNames, skillNames, commandNames, failures);
  }
  scanBrokenRefs(body, file.rel, agentNames, skillNames, commandNames, failures);
}

function listSkillNames(root, failures) {
  const dir = path.join(root, 'skills');
  let st;
  try {
    st = fs.lstatSync(dir);
  } catch (err) {
    fail(failures, `skills/: unreadable (${err.code || err.message})`);
    return new Set();
  }
  if (st.isSymbolicLink()) {
    fail(failures, 'skills: symlink');
    return new Set();
  }
  if (!st.isDirectory()) {
    fail(failures, 'skills/: not a directory');
    return new Set();
  }
  const names = new Set();
  let entries;
  try {
    entries = fs.readdirSync(dir);
  } catch (err) {
    fail(failures, `skills/: unreadable (${err.code || err.message})`);
    return names;
  }
  for (const name of entries) {
    const abs = path.join(dir, name);
    let st;
    try {
      st = fs.lstatSync(abs);
    } catch (err) {
      fail(failures, `skills/${name}: unreadable (${err.code || err.message})`);
      continue;
    }
    if (st.isSymbolicLink()) {
      fail(failures, `skills/${name}: symlink`);
      continue;
    }
    if (!st.isDirectory()) continue;
    names.add(name);
    if (S.collidesWithBuiltinSlashCommand(name)) {
      fail(failures, `skills/${name}: collides with built-in slash command '${name}'`);
    }
  }
  return names;
}

function inspectPlugin(root) {
  if (typeof root !== 'string' || !root.trim()) {
    return {
      counts: { agents: 0, commands: 0, skills: 0 },
      failures: ['plugin root must be a non-empty path'],
    };
  }
  const failures = [];
  const skillNames = listSkillNames(root, failures);
  const agentFiles = listTopMd(root, 'agents', failures);
  const commandFiles = listTopMd(root, 'commands', failures);
  const agentNames = new Set(agentFiles.map(f => f.stem));
  const commandNames = new Set(commandFiles.map(f => f.stem));
  for (const file of agentFiles) {
    const text = readMd(file, failures);
    if (text !== null) inspectAgent(file, text, agentNames, skillNames, commandNames, failures);
  }
  for (const file of commandFiles) {
    const text = readMd(file, failures);
    if (text !== null) inspectCommand(file, text, agentNames, skillNames, commandNames, failures);
  }
  return {
    failures,
    counts: { agents: agentFiles.length, commands: commandFiles.length, skills: skillNames.size },
  };
}

module.exports = {
  inspectPlugin,
  AGENT_KEYS,
  COMMAND_KEYS,
};
