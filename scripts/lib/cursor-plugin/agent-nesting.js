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
const INVOKE_BOTH_RE = /\binvoke both agents\b/i;
const SHOULD_INVOKE_RE = /\bshould be invoked\b/i;
const AGENT_RE = new RegExp(`\\b${AGENT}\\b`);
const BOTH_AGENTS_RE = /\bboth agents\b/i;
const PARENT_LEAD_RE = /\b(?:(?:ask|tell|have|instruct|let|return to)\s+(?:the\s+)?parent agent\s+to|(?:the\s+)?parent agent\s+(?:should|can|will|must)\s+(?:also\s+)?)\s*$/i;
const SHOULD_SUFFIX_RE = /^\s+by\s+(?:the\s+)?parent agent\b/i;

function wantsFrontmatter(options) {
  return !options || options.hasFrontmatter !== false;
}

function bodyOf(markdown, options) {
  const text = String(markdown || '');
  if (!wantsFrontmatter(options)) return text;
  const parts = T.splitFrontmatter(text);
  return parts.frontmatter ? parts.body : text;
}

function globalCopy(re) {
  return new RegExp(re.source, `${re.flags.replace(/g/g, '')}g`);
}

function forEachMatch(re, str, visit) {
  const g = globalCopy(re);
  let match;
  while ((match = g.exec(str))) {
    visit(match);
    if (!match[0].length) g.lastIndex += 1;
  }
}

function delegatedPrefix(str, offset) {
  return PARENT_LEAD_RE.test(str.slice(0, offset));
}

function delegatedShould(str, offset, length) {
  return SHOULD_SUFFIX_RE.test(str.slice(offset + length));
}

function shouldContext(str) {
  return AGENT_RE.test(str) || BOTH_AGENTS_RE.test(str);
}

function collectActive(str) {
  const hits = [];
  const addPrefixed = (re, kind) => {
    forEachMatch(re, str, (match) => {
      if (!delegatedPrefix(str, match.index)) {
        hits.push({ index: match.index, length: match[0].length, kind });
      }
    });
  };
  addPrefixed(SPAWN_AGENT_RE, 'spawn');
  addPrefixed(HANDOFF_RE, 'handoff');
  addPrefixed(INVOKE_BOTH_RE, 'both');
  if (shouldContext(str)) {
    forEachMatch(SHOULD_INVOKE_RE, str, (match) => {
      if (!delegatedShould(str, match.index, match[0].length)) {
        hits.push({ index: match.index, length: match[0].length, kind: 'should' });
      }
    });
  }
  return hits;
}

function isSpawnInstruction(text) {
  const s = String(text || '');
  if (!s) return false;
  return collectActive(s).length > 0;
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

function rewriteMasked(masked) {
  let out = String(masked);
  const shouldHits = collectActive(out)
    .filter((hit) => hit.kind === 'should')
    .sort((a, b) => b.index - a.index);
  for (const hit of shouldHits) {
    out = `${out.slice(0, hit.index)}should be invoked by the parent agent${out.slice(hit.index + hit.length)}`;
  }
  const spawnHits = collectActive(out)
    .filter((hit) => hit.kind !== 'should')
    .sort((a, b) => b.index - a.index);
  for (const hit of spawnHits) {
    out = `${out.slice(0, hit.index)}ask the parent agent to ${out.slice(hit.index)}`;
  }
  return out;
}

function rewriteLine(line) {
  if (!isSpawnInstruction(line)) return line;
  const { masked, spans } = maskQuotedExamples(line);
  const rewritten = restoreQuotedExamples(rewriteMasked(masked), spans);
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
