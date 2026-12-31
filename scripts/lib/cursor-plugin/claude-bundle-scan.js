'use strict';

/**
 * Bundle gate for Claude paths, Claude Code instructions, and headless CLIs.
 *
 * A hit is any `.claude` path — including before `}`, a quote, end of
 * line, `.json`, and `~/.claude.json`, and `.claude/` or `.CLAUDE/` no matter
 * what character precedes the dot (`foo.CLAUDE/bar` is a path). The only
 * property access that is not a path is the exact `env.CLAUDE_<NAME>` form.
 * Instruction markers are `Claude Code` and `CLAUDE.md`. The env names
 * `CLAUDE_CONFIG_DIR`, `CLAUDE_PLUGIN_ROOT`, `CLAUDE_SKILL_DIR`, and
 * `CLAUDE_PACKAGE_MANAGER` match in any case (`$claude_config_dir` is a hit)
 * after exact `env.CLAUDE_<NAME>` accesses are removed. `claude` followed by
 * whitespace is a CLI invocation, including inside a longer token such as
 * `continuous-claude`. `Claude agents`, `Claude --model`, `Grok agents`, and
 * `Grok --model` are hits; other prose that merely starts with `Claude ` is not.
 * Path and product markers are matched without case, so `~/.CLAUDE`,
 * `CLAUDE CODE`, `claude.md`, `Claude subprocesses`, and `Continuous Claude`
 * are hits. Headless forms are also hits: `grok -p`, `grok --model`,
 * `grok --print`, `grok agents`, `Claude -p`, `Grok -p`, a `--print` flag,
 * `ExecStart=` that runs grok, argv arrays whose first element is `claude`
 * or `grok`, `'claude'` / `"claude"` as the binary of spawn, subprocess, or
 * `command -v`, a `claude` / `-p` split across two lines, `'cla'+'ude'`,
 * and `bin = "claude"` followed by `spawn(bin, ["-p"])`.
 * Concatenated binaries: adjacent string literals joined with `+` are collapsed
 * first (`'clau'+'de'`, `'cl'+'aude'`, `'c'+'laude'`, `'cla'+'u'+'de'`, …), then
 * the result is checked for a quoted `claude` / `grok` binary.
 * Allowlist entries name one file, the exact substring, and how many times it
 * occurs. They cover only a read of the legacy ~/.claude homunculus tree.
 * After those substrings are cut from the line, a hit must not remain.
 */

const fs = require('fs');
const path = require('path');
const { lineHasBashToolName } = require('./tool-map');
const { normalizeBundleText } = require('./bundle-text');

const LITERAL_MARKERS = [
  '.claude',
  'Claude Code',
  'CLAUDE.md',
  '~/.claude.json',
];

const ENV_MARKERS = [
  'CLAUDE_CONFIG_DIR',
  'CLAUDE_PLUGIN_ROOT',
  'CLAUDE_SKILL_DIR',
  'CLAUDE_PACKAGE_MANAGER',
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
  if (/(?:^|[^A-Za-z0-9_])grok[ \t]+(?:-p\b|--print\b|--model\b|agents\b)/i.test(line)) return true;
  if (/(?:^|[^A-Za-z0-9_])grok[ \t]+--[A-Za-z0-9]/i.test(line)) return true;
  if (/ExecStart=[^\n]*\bgrok\b/i.test(line)) return true;
  return false;
}

function lineHasDotClaudePath(line) {
  if (/\.claude(?=\/|\\)/i.test(line)) return true;
  if (/(?:^|[^A-Za-z0-9_])\.claude(?=\.json\b|[^A-Za-z0-9_/\\]|$)/i.test(line)) return true;
  return false;
}

function lineHasEnvMarker(line) {
  const stripped = line.replace(/\benv\.CLAUDE_[A-Za-z0-9_]+\b/g, '');
  return ENV_MARKERS.some(name => new RegExp(`(?:^|[^A-Za-z0-9_])${name}(?![A-Za-z0-9_])`, 'i').test(stripped));
}

function lineHasCaseFoldMarker(line) {
  if (lineHasDotClaudePath(line)) return true;
  if (/(?:^|[^A-Za-z0-9_])claude[ \t]+agents\b/i.test(line)) return true;
  if (/(?:^|[^A-Za-z0-9_])claude[ \t]+--[A-Za-z0-9]/i.test(line)) return true;
  if (/(?:^|[^A-Za-z0-9_])claude code\b/i.test(line)) return true;
  if (/(?:^|[^A-Za-z0-9_])claude\.md\b/i.test(line)) return true;
  if (/(?:^|[^A-Za-z0-9_])claude subprocesses\b/i.test(line)) return true;
  if (/(?:^|[^A-Za-z0-9_])continuous claude\b/i.test(line)) return true;
  if (/(?:^|[^A-Za-z0-9_])claude[ \t]+-p\b/i.test(line)) return true;
  if (/(?:^|[^A-Za-z0-9_])grok[ \t]+-p\b/i.test(line)) return true;
  return false;
}

function collapseAdjacentStringLiterals(text) {
  let out = String(text);
  let prev;
  do {
    prev = out;
    // 'a' + 'b'
    out = out.replace(/(['"])((?:\\.|[^\\])*?)\1\s*\+\s*(['"])((?:\\.|[^\\])*?)\3/g, (_, q1, a, _q2, b) => `${q1}${a}${b}${q1}`);
    // 'a' + `b` (template without ${...})
    out = out.replace(/(['"])((?:\\.|[^\\])*?)\1\s*\+\s*`([^`$\\]*(?:\\.[^`$\\]*)*)`/g, (_, q, a, b) => `${q}${a}${b}${q}`);
    // `a` + 'b'
    out = out.replace(/`([^`$\\]*(?:\\.[^`$\\]*)*)`\s*\+\s*(['"])((?:\\.|[^\\])*?)\2/g, (_, a, q, b) => `${q}${a}${b}${q}`);
    // `a` + `b`
    out = out.replace(/`([^`$\\]*(?:\\.[^`$\\]*)*)`\s*\+\s*`([^`$\\]*(?:\\.[^`$\\]*)*)`/g, (_, a, b) => `\`${a}${b}\``);
  } while (out !== prev);
  return out;
}

function lineHasConcatenatedBinary(line) {
  const text = String(line);
  if (!/['"`][^'"`]*['"`]\s*\+\s*['"`]/.test(text)) return false;
  const collapsed = collapseAdjacentStringLiterals(text);
  if (collapsed === text) return false;
  return /['"`]claude['"`]/i.test(collapsed) || /['"`]grok['"`]/i.test(collapsed);
}

function lineHasVariableCli(line) {
  return /([A-Za-z_][\w]*)\s*=\s*['"](?:claude|grok)['"][^\n]{0,240}(?:spawn(?:Sync)?|execFile(?:Sync)?|execSync|subprocess(?:\.run)?|Popen)\s*\(\s*\1\b[^\n]{0,200}['"]-p['"]/i.test(line);
}

function lineHasPrintFlag(line) {
  return /(?:^|[^A-Za-z0-9_])--print\b/.test(line);
}

function lineHasArgvCli(line) {
  return /\[\s*['"]claude['"]\s*,/i.test(line) || /\[\s*['"]grok['"]\s*,/i.test(line);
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
    || lineHasEnvMarker(line)
    || lineHasCaseFoldMarker(line)
    || lineHasClaudeCli(line)
    || lineHasGrokCli(line)
    || lineHasPrintFlag(line)
    || lineHasArgvCli(line)
    || lineHasClaudeBinary(line)
    || lineHasConcatenatedBinary(line)
    || lineHasVariableCli(line);
}

function textHasSplitHeadless(text) {
  return /(?:^|[^A-Za-z0-9_])(?:claude|grok)[ \t]*\\?[ \t]*\r?\n[ \t]*-p\b/i.test(text);
}

function textHasMultilineVariableCli(text) {
  return /([A-Za-z_][\w]*)\s*=\s*['"](?:claude|grok)['"][^\n]*\n[\s\S]{0,500}?(?:spawn(?:Sync)?|execFile(?:Sync)?|execSync|subprocess(?:\.run)?|Popen)\s*\(\s*\1\b[\s\S]{0,200}?['"]-p['"]/i.test(text);
}

/**
 * Bare word Claude/claude/CLAUDE. A preceding `.` hides the word only when the
 * token is a `.claude` path: `~/.claude`, `.claude/hooks`, `.claude.json`,
 * and `foo.CLAUDE/bar`. `foo.Claude` without a slash is the word. A hyphen
 * is not a boundary: `Claude-style`, `non-Claude`, `claude-project`, and
 * `claude-in-chrome` are the word. A following dot is not a hostname
 * exception: `claude.dev` and `Claude.The` are the word. Known foreign ids
 * stay on the word allowlist as an exact substring and count, not as a
 * general hyphen or dot exception. `_` and other word characters still bind,
 * so `CLAUDE_PROJECT_DIR`, `getClaudeDir`, `ClaudeBot`, and `claude_session`
 * are not this warning.
 */
function lineHasBareClaudeWord(line) {
  const text = String(line);
  const re = /claude/gi;
  let match;
  while ((match = re.exec(text)) !== null) {
    const index = match.index;
    const prev = index > 0 ? text[index - 1] : '';
    const next = text[index + match[0].length] || '';
    if (/[\w]/.test(next) || /[\w]/.test(prev)) continue;
    if (prev === '.') {
      const rest = text.slice(index + match[0].length);
      if (/^(?:\/|\\|\.json\b)/.test(rest)) continue;
      const beforeDot = index >= 2 ? text[index - 2] : '';
      if (!/[\w]/.test(beforeDot)) continue;
    }
    return true;
  }
  return false;
}

/** Remove every allowlisted substring. A second path on the same line stays. */
function stripAllowlisted(line, entries) {
  return (entries || []).reduce((rest, entry) => {
    if (!entry || typeof entry.contains !== 'string' || entry.contains.length === 0) return rest;
    return rest.split(entry.contains).join('');
  }, line);
}

/**
 * Bare `$ECC_PLUGIN_ROOT` or `${ECC_PLUGIN_ROOT}` without `:-`. The agent shell
 * does not set ECC_PLUGIN_ROOT, so these expand empty. Does not match
 * `${ECC_PLUGIN_ROOT:-...}` or `process.env.ECC_PLUGIN_ROOT`.
 */
function lineHasBareEccPluginRoot(line) {
  const text = String(line);
  if (/\$EGB_PLUGIN_ROOT(?![A-Za-z0-9_])/.test(text)) return true;
  if (/\$\{EGB_PLUGIN_ROOT\}/.test(text)) return true;
  if (/\$ECC_PLUGIN_ROOT(?![A-Za-z0-9_])/.test(text) && !/\$\{EGB_PLUGIN_ROOT:-\$ECC_PLUGIN_ROOT/.test(text) && !/\$\{EGB_PLUGIN_ROOT:-\$\{ECC_PLUGIN_ROOT/.test(text)) return true;
  if (/\$\{ECC_PLUGIN_ROOT\}/.test(text) && !/\$\{EGB_PLUGIN_ROOT:-\$\{ECC_PLUGIN_ROOT\}\}/.test(text)) return true;
  return false;
}

/** Bundle gate: bare ECC plugin-root shell forms that should have been rewritten. */
function scanBarePluginRoot(root) {
  const warnings = [];
  for (const file of walkBundleFiles(root)) {
    const rel = path.relative(root, file).split(path.sep).join('/');
    if (rel.includes('__pycache__') || rel.endsWith('.pyc')) continue;
    let text;
    try {
      text = normalizeBundleText(fs.readFileSync(file, 'utf8'));
    } catch (err) {
      warnings.push(`bare-plugin-root unreadable: ${rel}: ${err.message}`);
      continue;
    }
    text.split(/\n/).forEach((line, index) => {
      if (lineHasBareEccPluginRoot(line)) {
        warnings.push(`bare-plugin-root: ${rel}:${index + 1}: ${line.trim().slice(0, 180)}`);
      }
    });
  }
  warnings.sort();
  return warnings;
}

const MARKDOWN_FENCE_LINE_RE = /^[ \t]*(`{3,}|~{3,})(.*)$/;

/**
 * CommonMark-style fence balance for bundled .md/.mdc files.
 * Inside an open fence only a same-character closer with length >= opener
 * and an empty info string ends it (so nested ``` / ```` and lang fences
 * are handled). An unclosed opener is a warning.
 */
function scanUnbalancedMarkdownFences(root) {
  const warnings = [];
  for (const file of walkBundleFiles(root)) {
    const rel = path.relative(root, file).split(path.sep).join('/');
    if (!/\.(md|mdc)$/i.test(rel)) continue;
    let text;
    try {
      text = normalizeBundleText(fs.readFileSync(file, 'utf8'));
    } catch (err) {
      warnings.push(`markdown-fence unreadable: ${rel}: ${err.message}`);
      continue;
    }
    let open = null;
    text.split(/\n/).forEach((line, index) => {
      const match = line.match(MARKDOWN_FENCE_LINE_RE);
      if (!match) return;
      const marker = match[1];
      const info = match[2];
      if (open) {
        if (marker[0] === open.ch && marker.length >= open.n && !String(info).trim()) {
          open = null;
        }
        return;
      }
      open = {
        ch: marker[0],
        n: marker.length,
        line: index + 1,
        info: String(info).trim().slice(0, 40),
      };
    });
    if (open) {
      const info = open.info ? ` ${open.info}` : '';
      warnings.push(`markdown-fence: ${rel}:${open.line}: unclosed ${open.ch.repeat(open.n)}${info}`);
    }
  }
  warnings.sort();
  return warnings;
}

function scanClaudeBundle(root, allowlist) {
  const entries = Array.isArray(allowlist && allowlist.entries) ? allowlist.entries : [];
  const words = Array.isArray(allowlist && allowlist.words) ? allowlist.words : [];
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
      text = normalizeBundleText(fs.readFileSync(file, 'utf8'));
    } catch (err) {
      warnings.push(`claude-path unreadable: ${rel}: ${err.message}`);
      continue;
    }
    textByRel.set(rel, text);
    const fileEntries = entries.filter(entry => entry && entry.path === rel);
    const wordEntries = words.filter(entry => entry && entry.path === rel);
    const lines = text.split(/\n/);
    lines.forEach((line, index) => {
      const next = lines[index + 1] || '';
      const split = textHasSplitHeadless(`${line}\n${next}`);
      if (lineHasMarker(line) || split) {
        hits.push({ rel, line: index + 1, text: line });
        const residual = stripAllowlisted(line, fileEntries);
        const residualNext = stripAllowlisted(next, fileEntries);
        if (lineHasMarker(residual) || textHasSplitHeadless(`${residual}\n${residualNext}`)) {
          warnings.push(`claude-path: ${rel}:${index + 1}: ${line.trim().slice(0, 180)}`);
        }
      }
      if (lineHasBareClaudeWord(line)) {
        const residual = stripAllowlisted(stripAllowlisted(line, fileEntries), wordEntries);
        if (lineHasBareClaudeWord(residual)) {
          warnings.push(`bare-claude: ${rel}:${index + 1}: ${line.trim().slice(0, 180)}`);
        }
      }
      if (lineHasBashToolName(line)) {
        warnings.push(`bash-tool: ${rel}:${index + 1}: ${line.trim().slice(0, 180)}`);
      }
    });
    if (textHasMultilineVariableCli(text)) {
      const match = text.match(/[A-Za-z_][\w]*\s*=\s*['"](?:claude|grok)['"][^\n]*\n/i);
      const at = match ? text.slice(0, match.index).split(/\n/).length : 1;
      warnings.push(`claude-path: ${rel}:${at}: binary name assigned before spawn -p`);
    }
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

  for (const entry of words) {
    if (!entry || typeof entry.path !== 'string' || typeof entry.contains !== 'string') {
      warnings.push('bare-claude allowlist entry is missing path or contains');
      continue;
    }
    if (!lineHasBareClaudeWord(entry.contains)) {
      warnings.push(`bare-claude allowlist entry is not a bare word: ${entry.path}`);
      continue;
    }
    const text = textByRel.get(entry.path);
    if (text === undefined) {
      warnings.push(`bare-claude allowlist missing file: ${entry.path}`);
      continue;
    }
    const found = text.split(entry.contains).length - 1;
    if (found !== entry.count) {
      warnings.push(`bare-claude allowlist count: ${entry.path} '${entry.contains}' found ${found}, expected ${entry.count}`);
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
  lineHasCaseFoldMarker,
  lineHasConcatenatedBinary,
  lineHasVariableCli,
  lineHasPrintFlag,
  lineHasArgvCli,
  lineHasClaudeBinary,
  lineHasMarker,
  lineHasBareClaudeWord,
  lineHasBashToolName,
  lineHasBareEccPluginRoot,
  textHasSplitHeadless,
  textHasMultilineVariableCli,
  stripAllowlisted,
  scanBarePluginRoot,
  scanUnbalancedMarkdownFences,
  scanClaudeBundle,
};
