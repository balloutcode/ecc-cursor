'use strict';

/**
 * Grok Build nesting (https://docs.grok.com/build/agents-window/subagents):
 * the main agent and its direct subagents may launch subagents, but a
 * subagent launched by another subagent cannot launch further ones
 * (main agent → direct subagent → grandchild subagent).
 *
 * Defensive EGB plugin policy: every built agents/*.md body is rewritten so
 * it asks the parent agent to launch another ecc-* subagent instead of
 * instructing a nested spawn. That keeps each ecc-* subagent safe even when
 * another subagent invoked it at depth 2.
 * Commands run on the main agent, so launch language there is allowed.
 */

const { segmentMarkdown } = require('./markdown-blocks');
const T = require('./transforms');

const AGENT = 'ecc-[a-z0-9-]+';
const SPAWN_AGENT_RE = new RegExp(
  `\\b(?:use|launch|invoke|spawn|run|call|ask)\\s+(?:only\\s+)?(?:both agents|the\\s+|a\\s+)?[\`'"“‘]?${AGENT}\\b`,
  'i'
);
const HANDOFF_RE = new RegExp(
  `\\b(?:escalate to|hand off to|delegate to)\\s+[\`'"“‘]?${AGENT}\\b`,
  'i'
);
const BOTH_INVOKE_RE = /\b(?:invoke both agents|both agents should be invoked)\b/i;
const SHOULD_INVOKE_RE = /\bshould be invoked\b/i;
const AGENT_RE = new RegExp(`\\b${AGENT}\\b`);
const PARENT_RE = /\b(?:(?:ask|tell|have|instruct|let)\s+(?:the\s+)?parent agent|return to\s+(?:the\s+)?parent agent|(?:the\s+)?parent agent should|by the parent agent)\b/i;
const PAST_RE = /\bhas been invoked\b/i;

function wantsFrontmatter(options) {
  return !options || options.hasFrontmatter !== false;
}

function bodyOf(markdown, options) {
  const text = String(markdown || '');
  if (!wantsFrontmatter(options)) return text;
  const parts = T.splitFrontmatter(text);
  return parts.frontmatter ? parts.body : text;
}

function isSpawnClause(text) {
  const s = String(text || '');
  if (!s || PARENT_RE.test(s)) return false;
  if (SPAWN_AGENT_RE.test(s) || HANDOFF_RE.test(s) || BOTH_INVOKE_RE.test(s)) return true;
  return SHOULD_INVOKE_RE.test(s) && AGENT_RE.test(s);
}

function isSpawnInstruction(text) {
  const s = String(text || '');
  if (!s || PAST_RE.test(s)) return false;
  return s.split(/[.!?;](?=\s|$)/).some(isSpawnClause);
}

function isMultiWordExample(span) {
  return /\S\s+\S/.test(String(span).slice(1, -1));
}

function stripQuotedExamples(line) {
  return String(line)
    .replace(/"[^"]*"/g, (span) => (isMultiWordExample(span) ? ' ' : span))
    .replace(/`[^`]*`/g, (span) => (isMultiWordExample(span) ? ' ' : span))
    .replace(/“[^”]*”/g, (span) => (isMultiWordExample(span) ? ' ' : span))
    .replace(/(^|[^A-Za-z0-9])('[^']*')(?![A-Za-z0-9])/g, (match, pre, quoted) => (isMultiWordExample(quoted) ? pre + ' ' : match))
    .replace(/(^|[^A-Za-z0-9])(‘[^’]*’)(?![A-Za-z0-9])/g, (match, pre, quoted) => (isMultiWordExample(quoted) ? pre + ' ' : match));
}

function isQuotedOutputExample(line) {
  const raw = String(line || '');
  if (!isSpawnInstruction(raw)) return false;
  return !isSpawnInstruction(stripQuotedExamples(raw));
}

function scanPlan(markdown, options) {
  const hits = [];
  const rewriteLines = new Set();
  let skipSection = false;
  for (const block of segmentMarkdown(bodyOf(markdown, options))) {
    if (block.type === 'heading') {
      skipSection = /recommended tools/i.test(block.text);
      continue;
    }
    if (skipSection || block.type === 'fence') continue;
    for (let i = 0; i < block.lines.length; i += 1) {
      const line = block.lines[i];
      if (isQuotedOutputExample(line) || !isSpawnInstruction(line)) continue;
      hits.push(String(line).trim());
      rewriteLines.add(block.startLine + i);
    }
  }
  return { hits, rewriteLines };
}

function findNestedSpawns(markdown, options) {
  return scanPlan(markdown, options).hits;
}

function maskQuotedExamples(line) {
  const spans = [];
  const maskSpan = (span) => {
    if (!isMultiWordExample(span)) return span;
    spans.push(span);
    return `\u0000${spans.length - 1}\u0000`;
  };
  const maskBounded = (match, pre, quoted) => {
    if (!isMultiWordExample(quoted)) return match;
    spans.push(quoted);
    return `${pre}\u0000${spans.length - 1}\u0000`;
  };
  const masked = String(line)
    .replace(/"[^"]*"/g, maskSpan)
    .replace(/`[^`]*`/g, maskSpan)
    .replace(/“[^”]*”/g, maskSpan)
    .replace(/(^|[^A-Za-z0-9])('[^']*')(?![A-Za-z0-9])/g, maskBounded)
    .replace(/(^|[^A-Za-z0-9])(‘[^’]*’)(?![A-Za-z0-9])/g, maskBounded);
  return { masked, spans };
}

function restoreQuotedExamples(line, spans) {
  return String(line).replace(/\u0000(\d+)\u0000/g, (_, idx) => spans[Number(idx)]);
}

function rewriteSpawnClause(line) {
  let out = String(line);
  if (/\bshould be invoked\b/i.test(out)) {
    out = out
      .replace(/\bboth agents should be invoked\b/i, 'the parent agent should invoke both agents')
      .replace(/\bshould be invoked\b/i, 'should be invoked by the parent agent');
    if (!SPAWN_AGENT_RE.test(out) && !HANDOFF_RE.test(out)) return out;
  }
  const { masked, spans } = maskQuotedExamples(out);
  const rewritten = masked
    .replace(/\b(use|launch|invoke|spawn|run|call|ask)\b/gi, 'ask the parent agent to $1')
    .replace(/\b(escalate to|hand off to|delegate to)\b/gi, 'ask the parent agent to $1');
  return restoreQuotedExamples(rewritten, spans);
}

function rewriteLine(line) {
  if (!isSpawnInstruction(line)) return line;
  const rewritten = String(line).split(/([.!?;](?=\s|$))/).map((part, idx) => {
    if (idx % 2 === 1) return part;
    if (!isSpawnClause(part)) return part;
    return rewriteSpawnClause(part);
  }).join('');
  return rewritten.replace(/^(\s*(?:[-*]|\d+\.)?\s*)ask the parent agent to ([A-Z])/, (_, pre, ch) => `${pre}Ask the parent agent to ${ch.toLowerCase()}`);
}

function rewriteNestedAgentSpawns(markdown, options) {
  const text = String(markdown || '');
  const parts = wantsFrontmatter(options) ? T.splitFrontmatter(text) : { frontmatter: null, body: text };
  const body = parts.frontmatter ? parts.body : text;
  const { rewriteLines } = scanPlan(text, options);
  const rewritten = body.split('\n').map((line, idx) => (
    rewriteLines.has(idx + 1) ? rewriteLine(line) : line
  )).join('\n');
  if (!parts.frontmatter) return rewritten;
  return `---\n${parts.frontmatter}\n---\n${rewritten}`;
}

module.exports = {
  findNestedSpawns,
  rewriteNestedAgentSpawns,
  isSpawnInstruction,
};
