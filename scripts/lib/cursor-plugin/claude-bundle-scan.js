'use strict';

/**
 * Bundle gate for Claude paths and the Claude CLI.
 *
 * A hit is any `.claude` substring — including before `}`, a quote, end of
 * line, `.json`, and `~/.claude.json` — or `claude` followed by whitespace
 * (a CLI invocation, including inside a longer token such as `continuous-claude`).
 * Allowlist entries name one file, the exact substring, and how many times it
 * occurs. After those substrings are cut from the line, a hit must not remain.
 */

const fs = require('fs');
const path = require('path');

const MARKERS = ['.claude/', "'.claude'", '".claude"', '\\.claude\\/', '.claude'];

function walkBundleFiles(root) {
  const out = [];
  if (!fs.existsSync(root)) return out;
  const walk = dir => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile()) out.push(full);
    }
  };
  walk(root);
  return out;
}

function lineHasClaudeCli(line) {
  return /claude[ \t]/.test(line);
}

function lineHasMarker(line) {
  return line.includes('.claude') || lineHasClaudeCli(line);
}

/** Remove every allowlisted substring. A second path on the same line stays. */
function stripAllowlisted(line, entries) {
  return (entries || []).reduce((rest, entry) => {
    if (!entry || typeof entry.contains !== 'string' || entry.contains.length === 0) return rest;
    return rest.split(entry.contains).join('');
  }, line);
}

function scanClaudeBundle(root, allowlist) {
  const entries = Array.isArray(allowlist && allowlist.entries) ? allowlist.entries : [];
  const warnings = [];
  const hits = [];
  const files = walkBundleFiles(root);

  for (const file of files) {
    const rel = path.relative(root, file).split(path.sep).join('/');
    if (rel.includes('__pycache__') || rel.endsWith('.pyc')) {
      warnings.push(`bytecode cache shipped: ${rel}`);
    }
  }

  const textByRel = new Map();
  for (const file of files) {
    const rel = path.relative(root, file).split(path.sep).join('/');
    if (rel.includes('__pycache__') || rel.endsWith('.pyc')) continue;
    let text;
    try {
      text = fs.readFileSync(file, 'utf8');
    } catch (err) {
      warnings.push(`claude-path unreadable: ${rel}: ${err.message}`);
      continue;
    }
    textByRel.set(rel, text);
    const fileEntries = entries.filter(entry => entry && entry.path === rel);
    const lines = text.split(/\n/);
    lines.forEach((line, index) => {
      if (!lineHasMarker(line)) return;
      hits.push({ rel, line: index + 1, text: line });
      const residual = stripAllowlisted(line, fileEntries);
      if (lineHasMarker(residual)) {
        warnings.push(`claude-path: ${rel}:${index + 1}: ${line.trim().slice(0, 180)}`);
      }
    });
  }

  for (const entry of entries) {
    if (!entry || typeof entry.path !== 'string' || typeof entry.contains !== 'string') {
      warnings.push('claude-allowlist entry is missing path or contains');
      continue;
    }
    if (!entry.contains.includes('.claude')) {
      warnings.push(`claude-allowlist contains is not a Claude path: ${entry.path}`);
    }
    const text = textByRel.get(entry.path);
    if (text == null) {
      warnings.push(`claude-allowlist missing file: ${entry.path}`);
      continue;
    }
    const found = text.split(entry.contains).length - 1;
    if (found !== entry.count) {
      warnings.push(`claude-allowlist count: ${entry.path} '${entry.contains}' found ${found}, expected ${entry.count}`);
    }
  }

  warnings.sort();
  return { files, hits, warnings };
}

module.exports = {
  MARKERS,
  walkBundleFiles,
  lineHasClaudeCli,
  lineHasMarker,
  stripAllowlisted,
  scanClaudeBundle,
};
