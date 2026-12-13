'use strict';

/**
 * Shared bundle text normalization for facts and Claude-path scanners.
 * Frozen field hashing still reads raw file bytes via checkFrozenEntry.
 */

function stripBom(text) {
  if (typeof text !== 'string') return text;
  return text.charCodeAt(0) === 0xFEFF ? text.slice(1) : text;
}

/**
 * Strip BOM and normalize CRLF/CR → LF. All bundle scanners that read files
 * for prose/class/frontmatter checks must go through this.
 */
function normalizeBundleText(raw) {
  let text = stripBom(String(raw));
  text = text.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  return text;
}

module.exports = {
  stripBom,
  normalizeBundleText,
};
