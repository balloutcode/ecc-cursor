'use strict';

/**
 * Markdown block segmenter for bundle-facts prose scans.
 * No external deps — CommonMark-ish blocks for headings, fences, GFM tables,
 * list items (indented + lazy continuations), paragraphs, and opening frontmatter.
 *
 * Each block exposes joined text (physical lines joined with a single space),
 * the first physical line number (1-based), and offset→line mapping so hits
 * can point at the real violating line.
 *
 * Before segmentation: HTML comments are blanked (line count preserved) and
 * blockquote "> " prefixes are stripped so quoted lists/headings segment normally.
 */

function isGfmTableSeparator(line) {
  return /^\|?\s*:?-{3,}:?\s*(?:\|\s*:?-{3,}:?\s*)*\|?\s*$/.test(String(line).trim());
}

function headingLevel(line) {
  const m = String(line).match(/^(#{1,6})(?:\s+|$)/);
  return m ? m[1].length : 0;
}

function fenceOpen(line) {
  const m = String(line).match(/^[ \t]*(`{3,}|~{3,})(.*)$/);
  if (!m) return null;
  return { ch: m[1][0], n: m[1].length, info: String(m[2] || '').trim() };
}

function fenceClose(line, open) {
  const m = String(line).match(/^[ \t]*(`{3,}|~{3,})(.*)$/);
  if (!m) return false;
  return m[1][0] === open.ch && m[1].length >= open.n && !String(m[2] || '').trim();
}

function isListStart(line) {
  return /^[ \t]*(?:[-*+]|\d+\.)[ \t]+/.test(String(line));
}

function listMarkerIndent(line) {
  const m = String(line).match(/^([ \t]*)(?:[-*+]|\d+\.)[ \t]+/);
  return m ? m[1].length : 0;
}

function looksLikeTableRow(line) {
  const t = String(line).trim();
  if (!t || isGfmTableSeparator(t)) return false;
  return t.includes('|');
}

function splitTableCells(line) {
  const trimmed = String(line).trim();
  return trimmed.split('|').map((c) => c.trim()).filter((c, idx, arr) => {
    return !(idx === 0 && c === '') && !(idx === arr.length - 1 && c === '');
  });
}

/**
 * Blank HTML comments while keeping the same number of newlines so physical
 * line numbers of following content stay stable.
 */
function stripHtmlCommentsPreserveLines(source) {
  return String(source == null ? '' : source).replace(/<!--[\s\S]*?-->/g, (match) => {
    const n = (match.match(/\n/g) || []).length;
    return '\n'.repeat(n);
  });
}

/**
 * Strip leading blockquote markers (including nested > >) from each line.
 */
function stripBlockquotePrefixes(source) {
  return String(source == null ? '' : source)
    .split('\n')
    .map((line) => line.replace(/^([ \t]*>[ \t]?)+/, ''))
    .join('\n');
}

/**
 * Sentence end at [.!?] + whitespace/EOL, excluding paths (.cursor), numbers
 * (1.5), abbreviations (e.g./i.e./etc.), and version-like dotted forms.
 */
function isProseSentenceEndAt(text, i) {
  const ch = text[i];
  if (ch !== '.' && ch !== '!' && ch !== '?') return false;
  const next = i + 1 < text.length ? text[i + 1] : '';
  if (next && !/\s/.test(next)) return false;
  if (ch === '.') {
    const before = text.slice(Math.max(0, i - 4), i + 1);
    if (/(?:e\.g|i\.e|etc)\.$/i.test(before)) return false;
    // digit.digit already rejected by next-not-space when next is digit; also
    // reject when previous char is a digit and we are mid-version with no space.
    if (i > 0 && /\d/.test(text[i - 1]) && next && /\d/.test(next)) return false;
  }
  return true;
}

/**
 * Split block text into sentences. Each sentence keeps startOffset in the
 * block text so callers can map to a physical line via block.offsetToLine.
 *
 * @param {string} text
 * @param {(offset: number) => number} [offsetToLine]
 * @returns {Array<{ text: string, startOffset: number, endOffset: number, line: number }>}
 */
function splitSentences(text, offsetToLine) {
  const s = String(text == null ? '' : text);
  const out = [];
  let start = 0;
  const push = (from, to) => {
    const raw = s.slice(from, to);
    const trimmed = raw.trim();
    if (!trimmed) return;
    const lead = raw.match(/^\s*/);
    const adj = from + (lead ? lead[0].length : 0);
    out.push({
      text: trimmed,
      startOffset: adj,
      endOffset: to,
      line: typeof offsetToLine === 'function' ? offsetToLine(adj) : 1,
    });
  };

  for (let i = 0; i < s.length; i += 1) {
    if (!isProseSentenceEndAt(s, i)) continue;
    push(start, i + 1);
    let j = i + 1;
    while (j < s.length && /\s/.test(s[j])) j += 1;
    start = j;
    i = j - 1;
  }
  if (start < s.length) push(start, s.length);
  return out;
}

/**
 * Build joined text + offset map for physical lines [start, end).
 * Lines are joined with a single space; leading/trailing whitespace per
 * continuation line is trimmed (first line keeps leading indent for lists).
 */
function joinPhysicalLines(lines, start, end, opts = {}) {
  const keepFirstIndent = opts.keepFirstIndent === true;
  const segments = [];
  let offset = 0;
  const parts = [];

  for (let i = start; i < end; i += 1) {
    const raw = String(lines[i] == null ? '' : lines[i]);
    let piece;
    if (i === start && keepFirstIndent) {
      piece = raw.replace(/\s+$/, '');
    } else if (i === start) {
      piece = raw.trim();
    } else {
      piece = raw.trim();
    }
    if (i > start) {
      parts.push(' ');
      offset += 1;
    }
    segments.push({
      lineNum: i + 1,
      startOffset: offset,
      length: piece.length,
    });
    parts.push(piece);
    offset += piece.length;
  }

  const text = parts.join('');
  const offsetToLine = (pos) => {
    const p = Math.max(0, Number(pos) || 0);
    for (let i = segments.length - 1; i >= 0; i -= 1) {
      if (p >= segments[i].startOffset) return segments[i].lineNum;
    }
    return segments.length ? segments[0].lineNum : start + 1;
  };

  return {
    text,
    startLine: start + 1,
    endLine: end,
    lines: lines.slice(start, end).map((l) => String(l == null ? '' : l)),
    offsetToLine,
    segments,
  };
}

function makeBlock(type, joined, extra = {}) {
  return {
    type,
    text: joined.text,
    startLine: joined.startLine,
    endLine: joined.endLine,
    lines: joined.lines,
    offsetToLine: joined.offsetToLine,
    ...extra,
  };
}

function isBlockBoundaryLine(line) {
  const t = String(line);
  if (!t.trim()) return true;
  if (headingLevel(t) > 0) return true;
  if (fenceOpen(t)) return true;
  if (isListStart(t)) return true;
  if (looksLikeTableRow(t)) return true;
  return false;
}

/**
 * Segment markdown source into blocks.
 * @param {string} source already BOM/CRLF-normalized preferred
 * @param {{ skipPreprocess?: boolean, lineOffset?: number }} [opts]
 * @returns {object[]}
 */
function segmentMarkdown(source, opts = {}) {
  let text = String(source == null ? '' : source);
  if (!opts.skipPreprocess) {
    text = stripHtmlCommentsPreserveLines(text);
    text = stripBlockquotePrefixes(text);
  }
  const lines = text.split('\n');
  const lineOffset = opts.lineOffset != null ? opts.lineOffset : 0;
  const blocks = [];
  let i = 0;

  const shiftBlock = (block) => {
    if (!lineOffset) return block;
    const startLine = block.startLine + lineOffset;
    const endLine = block.endLine + lineOffset;
    const baseMap = block.offsetToLine;
    return {
      ...block,
      startLine,
      endLine,
      offsetToLine: (pos) => baseMap(pos) + lineOffset,
      segments: (block.segments || []).map((seg) => ({
        ...seg,
        lineNum: seg.lineNum + lineOffset,
      })),
    };
  };

  // Opening YAML frontmatter only
  if (lines[0] === '---') {
    let end = -1;
    for (let j = 1; j < lines.length; j += 1) {
      if (lines[j] === '---') {
        end = j;
        break;
      }
    }
    if (end > 0) {
      const joined = joinPhysicalLines(lines, 0, end + 1);
      blocks.push(shiftBlock(makeBlock('frontmatter', joined, {
        body: lines.slice(1, end).join('\n'),
      })));
      i = end + 1;
    }
  }

  while (i < lines.length) {
    const line = String(lines[i] == null ? '' : lines[i]);
    if (!line.trim()) {
      i += 1;
      continue;
    }

    // Fence
    const open = fenceOpen(line);
    if (open) {
      let j = i + 1;
      while (j < lines.length && !fenceClose(lines[j], open)) j += 1;
      const end = j < lines.length ? j + 1 : lines.length;
      const contentLines = lines.slice(i + 1, j < lines.length ? j : lines.length);
      const joined = joinPhysicalLines(lines, i, end);
      blocks.push(shiftBlock(makeBlock('fence', joined, {
        fenceInfo: open.info,
        fenceMarker: open.ch.repeat(open.n),
        content: contentLines.join('\n'),
        closed: j < lines.length,
      })));
      i = end;
      continue;
    }

    // Heading
    const lvl = headingLevel(line);
    if (lvl > 0) {
      const joined = joinPhysicalLines(lines, i, i + 1);
      blocks.push(shiftBlock(makeBlock('heading', joined, { level: lvl })));
      i += 1;
      continue;
    }

    // Table: row + GFM separator + following rows
    if (looksLikeTableRow(line) && i + 1 < lines.length && isGfmTableSeparator(lines[i + 1])) {
      const headers = splitTableCells(line);
      const rows = [];
      let j = i + 2;
      while (j < lines.length && looksLikeTableRow(lines[j])) {
        rows.push(splitTableCells(lines[j]));
        j += 1;
      }
      const joined = joinPhysicalLines(lines, i, j);
      blocks.push(shiftBlock(makeBlock('table', joined, {
        headers,
        rows,
        cells: [headers, ...rows],
      })));
      i = j;
      continue;
    }

    // List item + indented / lazy continuations (nested list markers end the item)
    if (isListStart(line)) {
      const baseIndent = listMarkerIndent(line);
      let j = i + 1;
      while (j < lines.length) {
        const raw = String(lines[j] == null ? '' : lines[j]);
        const tr = raw.trim();
        if (!tr) break;
        if (headingLevel(raw) > 0) break;
        if (fenceOpen(raw)) break;
        if (isListStart(raw)) break;
        if (looksLikeTableRow(raw) && j + 1 < lines.length && isGfmTableSeparator(lines[j + 1])) {
          break;
        }
        const indent = raw.match(/^([ \t]*)/)[1].length;
        if (indent > baseIndent) {
          j += 1;
          continue;
        }
        if (!isBlockBoundaryLine(raw) && indent <= baseIndent) {
          j += 1;
          continue;
        }
        break;
      }
      const joined = joinPhysicalLines(lines, i, j, { keepFirstIndent: true });
      const body = joined.text.replace(/^[ \t]*(?:[-*+]|\d+\.)[ \t]+/, '');
      blocks.push(shiftBlock(makeBlock('list_item', joined, {
        markerIndent: baseIndent,
        itemBody: body,
      })));
      i = j;
      continue;
    }

    // Paragraph: consecutive non-empty non-block lines
    let j = i + 1;
    while (j < lines.length) {
      const raw = String(lines[j] == null ? '' : lines[j]);
      if (!raw.trim()) break;
      if (headingLevel(raw) > 0) break;
      if (fenceOpen(raw)) break;
      if (isListStart(raw)) break;
      if (looksLikeTableRow(raw) && j + 1 < lines.length && isGfmTableSeparator(lines[j + 1])) {
        break;
      }
      j += 1;
    }
    const joined = joinPhysicalLines(lines, i, j);
    blocks.push(shiftBlock(makeBlock('paragraph', joined)));
    i = j;
  }

  return blocks;
}

/**
 * True when a paragraph is a bold (or plain) remote-clients-style intro line:
 * the whole paragraph (after stripping **) looks like a section label.
 */
function isBoldIntroParagraph(block) {
  if (!block || block.type !== 'paragraph') return false;
  const t = String(block.text).replace(/\*\*/g, '').replace(/`/g, '').trim();
  if (t.length > 120) return false;
  return /^(?:remote(?:\s+MCP)?\s+clients?|clients?)\s*:?\s*$/i.test(t)
    || /^\*\*remote(?:\s+MCP)?\s+clients?\*\*\s*:?\s*$/i.test(String(block.text).trim());
}

/**
 * Intro that ends with include:/clients: expects the next non-empty prose/list
 * block as its enumeration (even across a blank line / separate paragraph).
 */
function introWantsFollowingEnumeration(introText) {
  const t = String(introText || '').replace(/`/g, '').replace(/\*\*/g, '').trim();
  return /\b(?:include(?:s)?|clients?)\s*:\s*$/i.test(t);
}

/**
 * Walk sections: a heading, paragraph/bold intro, or list-item intro opens a
 * section until a heading of the same/higher level (for non-heading intros:
 * until a heading ≤ nearest heading above). Nested list items (greater indent)
 * belong to a list-item intro. An include:/clients: intro also claims the next
 * paragraph or list as enumeration.
 *
 * @param {object[]} blocks
 * @param {(block: object, index: number) => boolean} isIntro
 */
function iterSections(blocks, isIntro) {
  const out = [];
  const list = blocks || [];

  function nearestHeadingLevelAbove(index) {
    for (let i = index - 1; i >= 0; i -= 1) {
      if (list[i].type === 'heading') return list[i].level || 0;
    }
    return 0;
  }

  for (let i = 0; i < list.length; i += 1) {
    const block = list[i];
    if (!isIntro(block, i)) continue;

    const introLevel = block.type === 'heading' ? (block.level || 0) : 0;
    const ceilingLevel = introLevel > 0 ? introLevel : nearestHeadingLevelAbove(i);
    const introIndent = block.type === 'list_item' ? (block.markerIndent || 0) : null;
    const wantsEnum = introWantsFollowingEnumeration(
      block.type === 'list_item' ? (block.itemBody || block.text) : block.text
    );
    const body = [];
    let claimedEnum = false;

    for (let j = i + 1; j < list.length; j += 1) {
      const b = list[j];
      if (b.type === 'heading') {
        const lvl = b.level || 0;
        if (introLevel === 0) {
          if (ceilingLevel > 0 && lvl <= ceilingLevel) break;
          if (ceilingLevel === 0 && lvl <= 2) break;
        } else if (lvl <= introLevel) {
          break;
        }
        body.push(b);
        continue;
      }

      if (introIndent != null && b.type === 'list_item') {
        const ind = b.markerIndent != null ? b.markerIndent : 0;
        // Nested items always belong to a list-item intro.
        if (ind > introIndent) {
          body.push(b);
          continue;
        }
        // include:/clients: intro also claims following flat siblings
        // (indent ≥ intro) until a paragraph / heading ends the enum.
        if (wantsEnum && ind >= introIndent) {
          body.push(b);
          claimedEnum = true;
          continue;
        }
        // Outer / shallower list item ends the nested section
        break;
      }

      // include:/clients: intro claims the first following paragraph as enum
      if (wantsEnum && !claimedEnum && b.type === 'paragraph') {
        body.push(b);
        claimedEnum = true;
        continue;
      }

      // Paragraph after a non-heading intro ends that section
      if (introLevel === 0 && b.type === 'paragraph') break;

      if (introIndent != null && b.type === 'paragraph') break;

      body.push(b);
    }

    out.push({
      intro: block,
      introIndex: i,
      body,
      introLevel,
      ceilingLevel,
      introIndent,
    });
  }
  return out;
}

const MARKDOWN_FENCE_LANGS = new Set(['', 'text', 'markdown', 'md', 'txt', 'none']);

function fenceLang(info) {
  return String(info || '').trim().split(/\s+/)[0].toLowerCase();
}

function isMarkdownFenceLang(info) {
  return MARKDOWN_FENCE_LANGS.has(fenceLang(info));
}

/**
 * Re-segment fence body as markdown with physical line numbers relative to
 * the fence opener (content starts at fence.startLine + 1).
 */
function segmentFenceContentAsMarkdown(fenceBlock) {
  if (!fenceBlock || fenceBlock.type !== 'fence') return [];
  const content = String(fenceBlock.content || '');
  return segmentMarkdown(content, {
    lineOffset: fenceBlock.startLine,
  });
}

module.exports = {
  segmentMarkdown,
  joinPhysicalLines,
  isGfmTableSeparator,
  headingLevel,
  fenceOpen,
  isListStart,
  splitTableCells,
  isBoldIntroParagraph,
  iterSections,
  introWantsFollowingEnumeration,
  stripHtmlCommentsPreserveLines,
  stripBlockquotePrefixes,
  splitSentences,
  isProseSentenceEndAt,
  isMarkdownFenceLang,
  fenceLang,
  segmentFenceContentAsMarkdown,
  MARKDOWN_FENCE_LANGS,
};
