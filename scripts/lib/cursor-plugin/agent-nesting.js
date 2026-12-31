'use strict';

/**
 * 2-level subagent guard: the main agent may launch a direct subagent.
 * A built agents/*.md body must not instruct that subagent to spawn another.
 * Commands run on the main agent, so launch language there is allowed.
 */

const { segmentMarkdown } = require('./markdown-blocks');
const T = require('./transforms');

const AGENT = 'ecc-[a-z0-9-]+';
const SPAWN_AGENT_RE = new RegExp(
  `\\b(?:use|launch|invoke|spawn|run)\\s+(?:only\\s+)?(?:both agents|the\\s+)?[\`']?${AGENT}\\b`,
  'i'
);
const HANDOFF_RE = new RegExp(
  `\\b(?:escalate to|hand off to|delegate to)\\s+[\`']?${AGENT}\\b`,
  'i'
);
const BOTH_INVOKE_RE = /\b(?:invoke both agents|both agents should be invoked)\b/i;
const SHOULD_INVOKE_RE = /\bshould be invoked\b/i;
const AGENT_RE = new RegExp(`\\b${AGENT}\\b`);
const PARENT_RE = /\bparent agent\b/i;
const PAST_RE = /\bhas been invoked\b/i;

function bodyOf(markdown) {
  const parts = T.splitFrontmatter(String(markdown || ''));
  return parts.frontmatter ? parts.body : String(markdown || '');
}

function isSpawnInstruction(text) {
  const s = String(text || '');
  if (!s || PARENT_RE.test(s) || PAST_RE.test(s)) return false;
  if (SPAWN_AGENT_RE.test(s) || HANDOFF_RE.test(s) || BOTH_INVOKE_RE.test(s)) return true;
  return SHOULD_INVOKE_RE.test(s) && AGENT_RE.test(s);
}

function scanBlocks(markdown) {
  const hits = [];
  let skip = false;
  for (const block of segmentMarkdown(bodyOf(markdown))) {
    if (block.type === 'frontmatter') continue;
    if (block.type === 'heading') {
      skip = /recommended tools/i.test(block.text);
      continue;
    }
    if (skip) continue;
    for (const line of block.lines) {
      if (isSpawnInstruction(line)) hits.push(String(line).trim());
    }
  }
  return hits;
}

function findNestedSpawns(markdown) {
  return scanBlocks(markdown);
}

function rewriteLine(line) {
  if (!isSpawnInstruction(line)) return line;
  if (/\bshould be invoked\b/i.test(line)) {
    return String(line)
      .replace(/\bboth agents should be invoked\b/i, 'the parent agent should invoke both agents')
      .replace(/\bshould be invoked\b/i, 'should be invoked by the parent agent');
  }
  const out = String(line)
    .replace(/\b(use|launch|invoke|spawn|run)\b/gi, 'ask the parent agent to $1')
    .replace(/\b(escalate to|hand off to|delegate to)\b/gi, 'ask the parent agent to $1');
  return out.replace(/^(\s*(?:[-*]|\d+\.)?\s*)ask the parent agent to ([A-Z])/, (_, pre, ch) => `${pre}Ask the parent agent to ${ch.toLowerCase()}`);
}

function rewriteNestedAgentSpawns(markdown) {
  const text = String(markdown || '');
  const parts = T.splitFrontmatter(text);
  const body = parts.frontmatter ? parts.body : text;
  const rewritten = body.split('\n').map(rewriteLine).join('\n');
  if (!parts.frontmatter) return rewritten;
  return `---\n${parts.frontmatter}\n---\n${rewritten}`;
}

module.exports = {
  findNestedSpawns,
  rewriteNestedAgentSpawns,
  isSpawnInstruction,
};
