'use strict';

/**
 * Bundle gate for Claude paths, Claude Code instructions, and headless CLIs.
 *
 * A hit is any `.claude` substring — including before `}`, a quote, end of
 * line, `.json`, and `~/.claude.json` — the instruction markers `Claude Code`,
 * `CLAUDE.md`, `CLAUDE_CONFIG_DIR`, `CLAUDE_PLUGIN_ROOT`, `CLAUDE_SKILL_DIR`,
 * and `CLAUDE_PACKAGE_MANAGER`, or `claude` followed by whitespace (a CLI
 * invocation, including inside a longer token such as `continuous-claude`).
 * Headless forms are also hits: `grok -p`, `grok --model`, `grok --print`,
 * `grok agents`, a `--print` flag, `ExecStart=` that runs grok, argv arrays
 * whose first element is `claude` or `grok`, and `'claude'` / `"claude"` as
 * the binary of spawn, subprocess, or `command -v`.
 * Allowlist entries name one file, the exact substring, and how many times it
 * occurs. They cover only a read of the legacy ~/.claude homunculus tree.
 * After those substrings are cut from the line, a hit must not remain.
 */

const fs = require('fs');
const path = require('path');

const LITERAL_MARKERS = [
  '.claude',
  'Claude Code',
  'CLAUDE.md',
  'CLAUDE_CONFIG_DIR',
  'CLAUDE_PLUGIN_ROOT',
  'CLAUDE_SKILL_DIR',
  'CLAUDE_PACKAGE_MANAGER',
  '~/.claude.json',
];

const MARKERS = LITERAL_MARKERS;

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

function lineHasGrokCli(line) {
  if (/(?:^|[^A-Za-z0-9_])grok[ \t]+(?:-p\b|--print\b|--model\b|agents\b)/.test(line)) return true;
  if (/(?:^|[^A-Za-z0-9_])grok[ \t]+--[A-Za-z0-9]/.test(line)) return true;
  if (/ExecStart=[^\n]*\bgrok\b/.test(line)) return true;
  return false;
}

function lineHasPrintFlag(line) {
  return /(?:^|[^A-Za-z0-9_])--print\b/.test(line);
}

function lineHasArgvCli(line) {
  return /\[\s*['"]claude['"]\s*,/.test(line) || /\[\s*['"]grok['"]\s*,/.test(line);
}

function lineHasClaudeBinary(line) {
  if (/\bcommand\s+-v\s+['"]?claude['"]?\b/.test(line)) return true;
  if (/(?:spawn(?:Sync)?|execFile(?:Sync)?|execSync)\s*\(\s*['"]claude['"]/.test(line)) return true;
  if (/\bsubprocess\b[^;\n]{0,240}['"]claude['"]/.test(line)) return true;
  if (/\bPopen\s*\([^;\n]{0,240}['"]claude['"]/.test(line)) return true;
  return false;
}

function lineHasLiteralMarker(line) {
  return LITERAL_MARKERS.some(marker => line.includes(marker));
}

function lineHasMarker(line) {
  return lineHasLiteralMarker(line)
    || lineHasClaudeCli(line)
    || lineHasGrokCli(line)
    || lineHasPrintFlag(line)
    || lineHasArgvCli(line)
    || lineHasClaudeBinary(line);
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
  LITERAL_MARKERS,
  walkBundleFiles,
  lineHasClaudeCli,
  lineHasGrokCli,
  lineHasPrintFlag,
  lineHasArgvCli,
  lineHasClaudeBinary,
  lineHasMarker,
  stripAllowlisted,
  scanClaudeBundle,
};
