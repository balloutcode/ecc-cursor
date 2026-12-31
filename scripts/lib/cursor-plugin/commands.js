'use strict';

/**
 * Phase-5 command transform for the everything-grok-build build.
 *
 * Upstream commands are commands/<stem>.md with Claude frontmatter
 * (argument-hint, allowed-tools, model, ...) and Claude paths in the body.
 * Cursor command frontmatter is name + description only
 * (cursor.com/docs/reference/plugins, Commands format). Variant A from
 * PLAN.md: they stay commands, not skills.
 *
 * A command whose stem is also a skill directory is written as
 * ecc-<stem> (no slash namespace; forum 162287). Legacy shims in
 * cursor-plugin/overrides/commands/ keep their names (none collide).
 *
 * The six codeagent-wrapper commands are replaced wholesale from
 * cursor-plugin/overrides/command-bodies/ before this transform runs, so
 * the shared path / agent / argument passes still apply to the replacement.
 */

const fs = require('fs');
const path = require('path');
const T = require('./transforms');
const S = require('./skills');
const { neutralizeMcpRefs } = require('./tool-map');

const FRONTMATTER_KEYS = new Set(['name', 'description']);
const BODY_DIR = path.join('cursor-plugin', 'overrides', 'command-bodies');

function pluginCommandName(stem, skillNames) {
  if (skillNames && skillNames.has(stem)) return `ecc-${stem}`;
  if (S.collidesWithBuiltinSlashCommand(stem)) return `ecc-${stem}`;
  return stem;
}

function commandRenames(stems, skillNames) {
  const renames = {};
  for (const stem of stems || []) {
    const plugin = pluginCommandName(stem, skillNames);
    if (plugin !== stem) renames[stem] = plugin;
  }
  return renames;
}

function createBuiltinSlashRewriter(renames) {
  const entries = Object.entries(renames || {}).filter(([stem]) => S.collidesWithBuiltinSlashCommand(stem));
  if (entries.length === 0) return content => ({ content, count: 0 });
  const map = Object.fromEntries(entries);
  const names = entries.map(([stem]) => stem.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).sort((a, b) => b.length - a.length);
  const re = new RegExp(`(^|[\\s\`"(])/((?:${names.join('|')}))(?![\\w/-]|\\.\\w)`, 'g');
  return content => {
    let count = 0;
    const out = String(content).replace(re, (match, lead, name) => {
      count += 1;
      return `${lead}/${map[name]}`;
    });
    return { content: out, count };
  };
}

function unquote(raw) {
  const value = String(raw || '').trim();
  if (value.length >= 2) {
    const quote = value[0];
    if ((quote === '"' || quote === "'") && value.endsWith(quote)) {
      return value.slice(1, -1).replace(/\\"/g, '"').replace(/\\\\/g, '\\');
    }
  }
  return value;
}

function quoteYaml(value) {
  if (value === '') return '""';
  if (/[\n:#]/.test(value) || /:\s/.test(value) || /^[\s"'&*!|>%@`]/.test(value) || /[\s"'&*!|>%@`]$/.test(value)) {
    return `"${value.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
  }
  return value;
}

function parseBlocks(frontmatter) {
  const lines = frontmatter.split(/\r?\n/);
  const blocks = [];
  let i = 0;
  while (i < lines.length) {
    const matched = lines[i].match(/^([A-Za-z][\w-]*):[ \t]*(.*)$/);
    if (!matched) {
      blocks.push({ key: null, lines: [lines[i]] });
      i += 1;
      continue;
    }
    let j = i + 1;
    while (j < lines.length && /^\s/.test(lines[j])) j += 1;
    blocks.push({ key: matched[1], value: matched[2], lines: lines.slice(i, j) });
    i = j;
  }
  return blocks;
}

function blockText(block) {
  if (!block) return '';
  const first = unquote(block.value || '');
  const rest = block.lines.slice(1).map(line => line.trim()).filter(Boolean).map(unquote);
  return [first, ...rest].filter(Boolean).join(' ');
}

function buildFrontmatter({ pluginName, description, argumentHint }) {
  let desc = description || pluginName;
  const hint = argumentHint.trim();
  if (hint && !desc.includes(hint)) {
    const suffix = desc.endsWith('.') ? '' : '.';
    desc = `${desc}${suffix} Arguments: ${hint}.`;
  }
  return `name: ${pluginName}\ndescription: ${quoteYaml(desc)}`;
}

function pluginRootExpression() {
  return "(function(){var p=require('path'),o=require('os');var e=(process.env.ECC_PLUGIN_ROOT||process.env.CURSOR_PLUGIN_ROOT||'').trim();if(e)return e;var h=process.env.USERPROFILE||process.env.HOME||o.homedir();return p.join(h,'.cursor','plugins','local','everything-grok-build');})()";
}

/** bash `VAR="$(node -e "...")"` with exactly one closing quote after the node program. */
function bashCaptureNode(varName, jsBody) {
  return `${varName}="$(node -e "${jsBody}")"`;
}

function printPluginPath(relativePosix) {
  const joined = relativePosix
    ? `p.join(${pluginRootExpression()},'${relativePosix}')`
    : pluginRootExpression();
  const prefix = relativePosix ? "var p=require('path');" : '';
  return `${prefix}console.log(${joined})`;
}

/**
 * Command-only snippet fixes that path-map literals miss: empty
 * $ECC_PLUGIN_ROOT fallbacks, quoted '.claude' / ".claude" in node snippets,
 * and the cost-tracker path (resolveAgentDataHome / ECC_AGENT_DATA_HOME).
 */
function rewriteInstinctCliBlocks(content) {
  const re = /```bash\npython3 "\$\{CLAUDE_PLUGIN_ROOT\}\/skills\/continuous-learning-v2\/scripts\/instinct-cli\.py"([^\n]*)\n```\n\nOr if `CLAUDE_PLUGIN_ROOT` is not set \(manual installation\):\n\n```bash\npython3 ~\/\.claude\/skills\/continuous-learning-v2\/scripts\/instinct-cli\.py[^\n]*\n```/g;
  return content.replace(re, (match, args) => [
    'The path resolves from `ECC_PLUGIN_ROOT`, otherwise `CURSOR_PLUGIN_ROOT`, otherwise the installed plugin copy.',
    '',
    '```bash',
    bashCaptureNode('INSTINCT_CLI', printPluginPath('skills/continuous-learning-v2/scripts/instinct-cli.py')),
    `python3 "$INSTINCT_CLI"${args}`,
    '```',
  ].join('\n'));
}

function rewriteAstraReview(content) {
  if (!content.includes('astra-review.js')) return content;
  let next = content;
  const pairs = [
    [
      'This command runs on **Opus** (`model: opus`). Opus orchestrates, verifies findings, checks every diff, and runs the tests. Fixes are delegated to a **Fable** subagent; when Fable has hit its usage limit, Astra applies the fixes instead (see Step 4).',
      'This command runs with `model: inherit`. The parent agent orchestrates, verifies findings, checks every diff, and runs the tests. Fixes are applied by one Agent subagent (subagent type `general-purpose`, `model: inherit`). If that Agent call itself fails with `rate_limit`, `rate_limit_error`, or HTTP 429, the parent agent applies the fixes (see Step 4).',
    ],
    [
      'The single exception is the Fable-limit fallback in Step 4, where Astra edits the working tree and Opus verifies the result.',
      'The single exception is the rate-limit fallback in Step 4, where Astra edits the working tree and the parent agent verifies the result.',
    ],
    [
      '2. Verify each one against the code before changing anything (Opus does this, not a subagent).',
      '2. Verify each one against the code before changing anything (the parent agent does this, not a subagent).',
    ],
    [
      '4. Apply the fixes. **Try Fable first, fall back to Astra:**\n   - **Fable (default writer).** Launch one Agent with `model: "fable"` (subagent type `general-purpose`). Its prompt contains the confirmed findings, the instruction to change only what was flagged with no drive-by refactors, and the project\'s test command.\n   - **Fable usage limit detected.** Switch only when the Agent call itself fails with an API error whose type is `rate_limit` / `rate_limit_error` or whose status is HTTP 429 (for example `You\'ve reached your Fable limit ... (error type rate_limit, HTTP 429 ...)`). Words such as "quota" or "rate limit" inside a successful result are never a trigger: code about rate limiting quotes them too. Do not retry Fable in this session, and tell the user once: `Fable usage limit reached; Astra is applying the fixes, Opus is verifying.` Then run, with the literal paths from item 3:',
      '4. Apply the fixes. **Try an Agent first, fall back to Astra:**\n   - **Agent (default writer).** Launch one Agent with `model: inherit` (subagent type `general-purpose`). Its prompt contains the confirmed findings, the instruction to change only what was flagged with no drive-by refactors, and the project\'s test command.\n   - **Rate limit.** Switch only when that Agent call itself fails with an API error whose type is `rate_limit` / `rate_limit_error` or whose status is HTTP 429. Words such as "quota" or "rate limit" inside a successful result are never a trigger: code about rate limiting quotes them too. Do not retry that Agent in this session, and tell the user once: `Agent rate limit reached; Astra is applying the fixes.` Then run, with the literal paths from item 3:',
    ],
    [
      '   - **Any other Fable failure** (a wrong fix, a crash unrelated to limits): Opus fixes it directly. Do not send it to Astra.',
      '   - **Any other Agent failure** (a wrong fix, a crash unrelated to limits): the parent agent fixes it directly. Do not send it to Astra.',
    ],
    [
      '5. Opus checks the writer\'s work against the snapshot:',
      '5. The parent agent checks the writer\'s work against the snapshot:',
    ],
    [
      'Fixer:      [Fable | Astra (Fable usage limit) | Opus]',
      'Fixer:      [Agent | Astra (rate limit) | parent agent]',
    ],
    [
      '- The Fable-limit fallback also sends the confirmed findings and the files Astra opens to OpenAI. Invoking this command covers that too.',
      '- The rate-limit fallback also sends the confirmed findings and the files Astra opens to OpenAI. Invoking this command covers that too.',
    ],
  ];
  for (const [from, to] of pairs) {
    next = next.split(from).join(to);
  }
  const loop = [
    'for candidate in "${CLAUDE_PLUGIN_ROOT:-$HOME/.claude}/scripts/astra-review.js" \\',
    '                 "./.claude/scripts/astra-review.js" \\',
    '                 "$HOME/.claude/scripts/astra-review.js" \\',
    '                 "./scripts/astra-review.js"; do   # plugin, project-local, global, the ECC repo itself',
  ].join('\n');
  const loopTo = 'Review the selected diff with `ecc-code-reviewer` and `ecc-security-reviewer`, each in its own environment. The Codex adapter is not part of this plugin, so do not search for a review script.';
  next = next.split(loop).join(loopTo);
  next = next.split([
    '```bash',
    'ASTRA=""',
    loopTo,
    '  [ -f "$candidate" ] && ASTRA="$candidate" && break',
    'done',
    '[ -n "$ASTRA" ] || { echo "astra-review.js not found; install ECC commands-core"; exit 2; }',
    'node "$ASTRA" --dry-run [scope flags] | head -40',
    '```',
  ].join('\n')).join(loopTo);
  next = next.split([
    '```bash',
    'node "$ASTRA" --consent-to-openai [scope flags] \\',
    '  --instructions "<extra text, if any>" \\',
    '  --output "$(mktemp -d)/astra-review.json"   # private dir, never a shared predictable path',
    '```',
  ].join('\n')).join('Run `ecc-code-reviewer` and `ecc-security-reviewer` on that diff, each in its own environment. Treat their reports as the verdict.');
  next = next.replace(
    /[ \t]*```bash\r?\n[ \t]*node <astra-review\.js path> --consent-to-openai --fix-findings[\s\S]*?\r?\n[ \t]*```/g,
    'The parent agent applies the confirmed findings. Do not invoke an external review program.'
  );
  next = next.split('The script is `scripts/astra-review.js` under the plugin root; the library lives in `scripts/lib/astra-review/`. Always run it from the reviewed project\'s directory so git sees that project.')
    .join('Run the review from the project directory so git sees that project. Use `ecc-code-reviewer` and `ecc-security-reviewer`.');
  next = next.split('every MCP server Codex reports via `codex mcp list` is disabled by name (an empty `mcp_servers` table would not clear them). Only PATH/HOME-style variables reach the Codex process.')
    .join('tool servers reported by the review runtime stay disabled. Only PATH/HOME-style variables reach that process.');
  next = next.split('- `--fix-findings` cannot be combined with a scope flag. `--dry-run` prints the fix prompt without calling Codex.')
    .join('- The parent agent applies confirmed findings. Do not shell out for fixes.');
  next = next.split('--consent-to-openai').join('');
  next = next.split('astra-review.js').join('the review program');
  return next;
}

function sessionDirJs() {
  return "var p=require('path'),o=require('os');var e=(process.env.ECC_PLUGIN_ROOT||process.env.CURSOR_PLUGIN_ROOT||'').trim();if(!e){var h=process.env.USERPROFILE||process.env.HOME||o.homedir();e=p.join(h,'.cursor','plugins','local','everything-grok-build');}console.log(p.join(require(e+'/scripts/lib/agent-data-home').resolveAgentDataHome(),'session-data'))";
}

function rewriteSessionStore(content) {
  const isSave = content.includes('mkdir -p ~/.claude/session-data');
  const isResume = content.includes('# Resume Session Command');
  if (!isSave && !isResume) return content;
  let next = content;
  if (isSave) {
    next = next.replace(
      '```bash\nmkdir -p ~/.claude/session-data\n```',
      ['```bash', bashCaptureNode('SESSION_DIR', sessionDirJs()), 'mkdir -p "$SESSION_DIR"', '```'].join('\n')
    );
    next = next.replace('Create `~/.claude/session-data/', 'Create `$SESSION_DIR/');
    next = next.replace(
      '- Use the canonical global session store: `~/.claude/session-data/`',
      '- Session files live in the sessions directory `~/.cursor/ecc/session-data/` inside the agent data home (`~/.cursor/ecc` by default).'
    );
  }
  if (isResume) {
    next = next.replace(
      '1. Check `~/.claude/session-data/`',
      `${['```bash', bashCaptureNode('SESSION_DIR', sessionDirJs()), '```'].join('\n')}\n\n1. Check \`$SESSION_DIR\``
    );
    next = next.replace(
      'search `~/.claude/session-data/` first, then the legacy\n  `~/.claude/sessions/`',
      'search `$SESSION_DIR` first, then the legacy `~/.cursor/ecc/sessions/`'
    );
  }
  if (isSave) {
    next = next.replace(
      "Create the canonical sessions folder in the user's Claude home directory:",
      'Create the sessions directory `session-data` inside the agent data home (`~/.cursor/ecc` by default; sessions path `~/.cursor/ecc/session-data/`):'
    );
  }
  next = next.split('~/.claude/session-data').join('~/.cursor/ecc/session-data');
  next = next.split('~/.claude/sessions').join('~/.cursor/ecc/sessions');
  next = next.split('/Users/you/.claude/session-data/').join('~/.cursor/ecc/session-data/');
  return next;
}

const SESSION_HOME_DEFAULT = "if (!(process.env.ECC_AGENT_DATA_HOME||'').trim()) process.env.ECC_AGENT_DATA_HOME = require(_r + '/scripts/lib/agent-data-home').resolveAgentDataHome();";

function rewriteSessionsCommand(content) {
  if (!content.includes('# Sessions Command')) return content;
  let next = content.split(
    '- Sessions are stored as markdown files in `~/.claude/session-data/` with legacy reads from `~/.claude/sessions/`'
  ).join(
    '- Sessions are stored as markdown files in the sessions directory `~/.cursor/ecc/session-data/` inside the agent data home (`~/.cursor/ecc` by default), with legacy reads from `~/.cursor/ecc/sessions/`.'
  );
  next = next.split(
    'stored in `~/.claude/session-data/` with legacy reads from `~/.claude/sessions/`'
  ).join(
    'stored in the sessions directory `~/.cursor/ecc/session-data/` inside the agent data home (`~/.cursor/ecc` by default), with legacy reads from `~/.cursor/ecc/sessions/`'
  );
  next = next.split(
    '- Aliases are stored in `~/.claude/session-aliases.json`'
  ).join(
    '- Aliases are stored in `~/.cursor/ecc/session-aliases.json`'
  );
  return next.replace(
    /(\}\)\(\);)\r?\n(const (?:sm|aa) = require\(_r \+ '\/scripts\/lib\/session-)/g,
    `$1\n${SESSION_HOME_DEFAULT}\n$2`
  );
}

function replaceFenceContaining(content, needle, replacement) {
  return content.replace(/```(?:bash|sh|shell|zsh)\n[\s\S]*?```/g, block => (
    block.includes(needle) ? replacement : block
  ));
}

function rewriteUnshippedCommandScripts(content) {
  let next = content;
  if (next.includes('scripts/auto-update.js')) {
    next = replaceFenceContaining(
      next,
      'scripts/auto-update.js',
      'This plugin does not run the multi-platform installer. The Grok Build plugin updates through Customize or a repeat install-local from an everything-grok-build fork clone, then Developer: Reload Window.'
    );
    next = next.split('`install-apply.js`').join('the platform installer');
    next = next.split('Pull the latest ECC repo changes and reinstall the current managed targets.')
      .join('The Grok Build plugin updates through Customize or a repeat install-local from an everything-grok-build fork clone, then Developer: Reload Window.');
    next = next.split([
      '- This command uses the recorded install-state request and reruns the platform installer after pulling the latest repo changes.',
      '- Reinstall is intentional: it handles upstream renames and deletions that `repair.js` cannot safely reconstruct from stale operations alone.',
      '- Use `--dry-run` first if you want to see the reconstructed reinstall plan before mutating anything.',
    ].join('\n')).join([
      '- The Grok Build plugin updates through Customize or a repeat install-local from an everything-grok-build fork clone, then Developer: Reload Window.',
      '- This plugin does not reinstall other harness targets and does not run an installer dry-run.',
    ].join('\n'));
  }
  if (next.includes('scripts/github-coordination.js')) {
    next = replaceFenceContaining(
      next,
      'scripts/github-coordination.js',
      'The multi-platform coordination program is not part of this plugin. Use `gh` to read and update the issue directly.'
    );
  }
  if (next.includes('scripts/install-plan.js') || next.includes('scripts/install-apply.js')) {
    next = replaceFenceContaining(
      next,
      'scripts/install-apply.js',
      'Do not run the platform installer. Summarize the detected stacks and the files that would change, then wait for approval.'
    );
    next = next.split('`node scripts/install-plan.js --config ecc-install.json --json`')
      .join('read `ecc-install.json` and describe the plan');
    next = next.split('`node scripts/install-plan.js --profile <profile> --target <target> --json`')
      .join('describe the named profile for the chosen target');
    next = next.split('`node scripts/install-plan.js --skills <skill-ids> --target <target> --json`')
      .join('describe the named skills for the chosen target');
    next = next.split('- `scripts/install-plan.js` for deterministic plan resolution\n')
      .join('');
    next = next.split('- `scripts/install-apply.js` for dry-run and apply operations\n')
      .join('');
    next = next.split('4. Run a dry-run apply command before writing:')
      .join('4. Describe what would change, without running an installer:');
    next = next.split('6. Ask for approval before applying the non-dry-run command.')
      .join('6. Ask for approval before changing any project files. Do not run an installer.');
    next = next.split('3. exact dry-run command used\n4. exact apply command to run after approval\n')
      .join('3. what would change if the user approves\n4. that no installer command will be run\n');
    next = next.split('only language stacks are detected: use the legacy language install dry-run with those language names')
      .join('only language stacks are detected: summarize those languages without running an installer');
  }
  return next;
}

function rewriteCostReportProse(content) {
  if (!content.includes('# Cost Report') || !content.includes('~/.claude/metrics/costs.jsonl')) return content;
  const pathText = '`~/.cursor/ecc/metrics/costs.jsonl`';
  const note = 'The file appears after `stop:cost-tracker` is registered in phase 6. `resolveAgentDataHome()` uses `ECC_AGENT_DATA_HOME` when set, otherwise `.cursor/ecc-agent-data.json` in the project, otherwise `~/.cursor/ecc`.';
  return content
    .split('to\n`~/.claude/metrics/costs.jsonl`.')
    .join(`to ${pathText}.\n${note}`)
    .split('Check that `~/.claude/metrics/costs.jsonl` exists.')
    .join(`Check that ${pathText} exists. ${note}`)
    .split('Enable the stop:cost-tracker hook and finish a session first.')
    .join('The cost log is not written until phase 6.');
}

const ARGV_NOTE = 'The user text after this command is one argv argument. Do not nest it inside shell quotes.';

function insertArgvNote(content) {
  if (content.includes(ARGV_NOTE)) return content;
  if (!content.includes('# Sessions Command') && !content.includes('# PRP Implement')) return content;
  return content.replace(/^(# [^\n]+\n)/m, `$1\n${ARGV_NOTE}\n`);
}

function bashCommentEnd(source, i, quote) {
  if (quote !== null || source[i] !== '#') return -1;
  const prev = i > 0 ? source[i - 1] : '\n';
  if (prev !== '\n' && !/\s/.test(prev)) return -1;
  const nl = source.indexOf('\n', i);
  return nl < 0 ? source.length : nl;
}

function hardenFenceText(text) {
  let quote = null;
  const substQuotes = [];
  let out = '';
  const source = text;
  for (let i = 0; i < source.length; i += 1) {
    const ch = source[i];
    const prev = i > 0 ? source[i - 1] : '';
    const commentEnd = bashCommentEnd(source, i, quote);
    if (commentEnd >= 0) {
      out += source.slice(i, commentEnd);
      i = commentEnd - 1;
      continue;
    }
    if (quote !== "'" && ch === '$' && source[i + 1] === '(' && source[i + 2] !== '(') {
      substQuotes.push(quote);
      quote = null;
      out += '$(';
      i += 1;
      continue;
    }
    if (quote === null && ch === ')' && substQuotes.length > 0) {
      quote = substQuotes.pop();
      out += ')';
      continue;
    }
    if ((ch === '"' || ch === "'") && prev !== '\\') {
      if (quote === ch) quote = null;
      else if (quote === null) quote = ch;
      out += ch;
      continue;
    }
    if (quote === null) {
      const placeholder = source.slice(i).match(/^<[^<>\s]+>/);
      if (placeholder) {
        out += `"${placeholder[0]}"`;
        i += placeholder[0].length - 1;
        continue;
      }
    }
    out += ch;
  }
  return out;
}

function fenceCloser(line, marker) {
  const trimmed = line.trim();
  return trimmed.length >= marker.length && new RegExp(`^\\${marker[0]}{${marker.length},}$`).test(trimmed);
}

function hardenShellFences(content) {
  const lines = content.split('\n');
  const next = [];
  let fence = null;
  let body = [];
  for (const line of lines) {
    const opened = line.match(/^(\s*)(`{3,}|~{3,})(.*)$/);
    if (!fence && opened && /^[ \t]*$/.test(opened[1])) {
      const lang = opened[3].trim().split(/\s+/)[0] || '';
      fence = { opener: line, marker: opened[2], shell: /^(?:bash|sh|shell|zsh)\b/i.test(lang) };
      body = [];
      continue;
    }
    if (fence && fenceCloser(line, fence.marker)) {
      const text = fence.shell ? hardenFenceText(body.join('\n')) : body.join('\n');
      next.push(fence.opener, ...text.split('\n'), line);
      fence = null;
      body = [];
      continue;
    }
    if (fence) body.push(line);
    else next.push(line);
  }
  if (fence) next.push(fence.opener, ...body);
  return next.join('\n');
}

function rewriteCommandSnippets(content) {
  let next = rewriteUnshippedCommandScripts(content);
  next = rewriteInstinctCliBlocks(next);
  next = rewriteAstraReview(next);
  next = rewriteSessionStore(next);
  next = rewriteSessionsCommand(next);
  next = rewriteCostReportProse(next);
  next = insertArgvNote(next);
  let count = next === content ? 0 : 1;
  const lines = next.split('\n');
  for (let i = 0; i < lines.length; i += 1) {
    let line = lines[i];
    const original = line;
    if (line.includes('process.env.CLAUDE_PLUGIN_ROOT') && line.includes("homedir(),'.claude'")) {
      if (line.includes('ECC_ROOT="$(node -e "')) {
        const marker = 'console.log(r)")"';
        const at = line.lastIndexOf(marker);
        const rest = at >= 0 ? line.slice(at + marker.length) : '';
        line = `ECC_ROOT="$(node -e "var p=require('path'),o=require('os');var e=(process.env.ECC_PLUGIN_ROOT||process.env.CURSOR_PLUGIN_ROOT||'').trim();if(!e){var h=process.env.USERPROFILE||process.env.HOME||o.homedir();e=p.join(h,'.cursor','plugins','local','everything-grok-build');}console.log(e)")"${rest}`;
      } else if (line.includes('const _r = (function()')) {
        const marker = 'return d})();';
        const at = line.lastIndexOf(marker);
        const rest = at >= 0 ? line.slice(at + marker.length) : '';
        line = `const _r = ${pluginRootExpression()};${rest}`;
      }
    }
    line = line.replace(/`CLAUDE_PLUGIN_ROOT`/g, '`ECC_PLUGIN_ROOT`');
    line = line.replace(
      'path.join(os.homedir(),".claude","metrics","costs.jsonl")',
      'path.join(require((function(){var p=require("path"),o=require("os");var e=(process.env.ECC_PLUGIN_ROOT||process.env.CURSOR_PLUGIN_ROOT||"").trim();if(!e){var h=process.env.USERPROFILE||process.env.HOME||o.homedir();e=p.join(h,".cursor","plugins","local","everything-grok-build");}return e;})()+"/scripts/lib/agent-data-home").resolveAgentDataHome(),"metrics","costs.jsonl")'
    );
    if (line !== original) count += 1;
    lines[i] = line;
  }
  return { content: lines.join('\n'), count };
}

function loadReplacement(repoRoot, stem) {
  const abs = path.join(repoRoot, BODY_DIR, `${stem}.md`);
  if (!fs.existsSync(abs)) return null;
  return fs.readFileSync(abs, 'utf8');
}

function applyOverrides(body, list) {
  let out = body;
  let count = 0;
  for (const ov of list || []) {
    const res = S.applyLiteral(out, ov.match, ov.replace);
    out = res.content;
    count += res.count;
  }
  return { content: out, count };
}

const SHELL_FENCE_LANG = /^(?:bash|sh|shell|zsh|powershell|pwsh|ps1)\b/i;

/** `$ARGUMENTS` inside a shell fence or shell quotes stays a bare placeholder. */
function replaceArgumentTokens(text, pluginName) {
  const prose = `the text after \`/${pluginName}\``;
  const lines = text.split('\n');
  let fence = null;
  let count = 0;
  const next = lines.map(line => {
    const opened = line.match(/^( {0,3})(`{3,}|~{3,})(.*)$/);
    if (!fence && opened) {
      const lang = opened[3].trim().split(/\s+/)[0] || '';
      fence = { marker: opened[2], shell: SHELL_FENCE_LANG.test(lang) };
      return line;
    }
    if (fence && line.trim() === fence.marker) {
      fence = null;
      return line;
    }
    if (!line.includes('$ARGUMENTS')) return line;
    if (fence && fence.shell) {
      return line.replace(/\$ARGUMENTS/g, () => {
        count += 1;
        return '<arguments>';
      });
    }
    let replaced = line.replace(/(?<!`)`([^`\n]*\$ARGUMENTS[^`\n]*)`(?!`)/g, () => {
      count += 1;
      return prose;
    });
    if (!replaced.includes('$ARGUMENTS')) return replaced;
    replaced = replaced.replace(/\$ARGUMENTS/g, (match, offset, source) => {
      count += 1;
      const before = source.slice(0, offset);
      if (/["']\s*$/.test(before)) return '<arguments>';
      return prose;
    });
    return replaced;
  });
  return { text: next.join('\n'), count };
}

function applyArguments(body, pluginName) {
  if (!body.includes('$ARGUMENTS')) return { body, count: 0 };
  const replaced = replaceArgumentTokens(body, pluginName);
  let next = replaced.text;
  if (!next.includes('## Arguments')) {
    const block = [
      '## Arguments',
      '',
      `Arguments: the text the user wrote after \`/${pluginName}\`.`,
      '',
    ].join('\n');
    const heading = next.match(/^#[^\n]*\n+/);
    if (heading) {
      const at = heading.index + heading[0].length;
      next = `${next.slice(0, at)}${block}${next.slice(at)}`;
    } else {
      next = `${block}${next}`;
    }
  }
  return { body: next, count: replaced.count };
}

/**
 * Rewrite /<old> to /<plugin name> for skill-name collisions.
 * Applied to command files only: /<skill> in skills still names the skill.
 *
 * @param {Object<string,string>} renames stem -> plugin command name
 */
function createSlashRewriter(renames) {
  const entries = Object.entries(renames || {}).sort((a, b) => b[0].length - a[0].length || a[0].localeCompare(b[0]));
  if (entries.length === 0) return content => ({ content, count: 0 });
  const map = Object.fromEntries(entries);
  const re = new RegExp(`(?<![\\w-])/(${entries.map(([name]) => name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')})(?![\\w-])`, 'g');
  return content => {
    let count = 0;
    re.lastIndex = 0;
    const out = content.replace(re, (match, name) => {
      count += 1;
      return `/${map[name]}`;
    });
    return { content: out, count };
  };
}

/**
 * @param {object} opts
 * @param {string} opts.repoRoot
 * @param {object} opts.pathMap
 * @param {Set<string>} opts.builtSkills
 * @param {(content: string) => string} opts.ruleRefs
 * @param {(content: string) => { content: string, replacements: number, structuredReplacements?: number }} opts.agentRefs
 * @param {Object<string,string>} opts.renames collision stem -> plugin command name
 */
function createCommandTransform(opts) {
  const rules = S.compilePathRules(opts.pathMap, opts.builtSkills);
  const allowlist = opts.pathMap.commandAllowlist || {};
  const overrides = opts.pathMap.commandOverrides || {};
  const rewriteSlash = createSlashRewriter(opts.renames);

  return function transformCommand(content, ctx) {
    const meta = {
      changed: false,
      pathRewrites: 0,
      toolTokens: 0,
      overridesApplied: 0,
      droppedKeys: [],
      argumentHintsFolded: 0,
      argumentsRewritten: 0,
      agentRefsRenamed: 0,
      agentRefsStructured: 0,
      mcpNeutralized: 0,
      slashRewrites: 0,
      bodyReplaced: false,
      allowedToolsRestated: false,
    };

    const replacement = loadReplacement(opts.repoRoot, ctx.commandName);
    const normalized = (replacement || content).replace(/\r\n/g, '\n');
    meta.bodyReplaced = Boolean(replacement);
    const overridden = applyOverrides(normalized, overrides[ctx.commandName]);
    const snippets = rewriteCommandSnippets(overridden.content);
    const source = snippets.content;
    meta.overridesApplied += overridden.count;
    meta.snippetRewrites = snippets.count;

    const parts = T.splitFrontmatter(source);
    const blocks = parts.frontmatter ? parseBlocks(parts.frontmatter) : [];
    const byKey = new Map(blocks.filter(block => block.key).map(block => [block.key, block]));
    let description = blockText(byKey.get('description'));
    const argumentHint = blockText(byKey.get('argument-hint'));
    const allowedTools = blockText(byKey.get('allowed-tools'));
    const agentField = blockText(byKey.get('agent'));
    if (argumentHint) meta.argumentHintsFolded = 1;
    meta.droppedKeys = [...new Set(blocks.map(block => block.key).filter(key => key && !FRONTMATTER_KEYS.has(key)))].sort();

    if (description && !S.lineSkippedByAllowlist(allowlist, ctx.commandName, description)) {
      const rewritten = S.applyPathRulesToLine(description, rules);
      const tools = S.applyToolTokens(rewritten.out);
      description = tools.out;
      meta.pathRewrites += rewritten.replacements;
      meta.toolTokens += tools.replacements;
    }
    if (description) {
      const renamedDesc = opts.agentRefs(description);
      description = renamedDesc.content;
      meta.agentRefsRenamed += renamedDesc.replacements;
      meta.agentRefsStructured += renamedDesc.structuredReplacements || 0;
    }

    let body = parts.frontmatter ? parts.body.replace(/^\n/, '') : source;

    const lines = body.split('\n');
    for (let i = 0; i < lines.length; i += 1) {
      if (S.lineSkippedByAllowlist(allowlist, ctx.commandName, lines[i])) continue;
      const rewritten = S.applyPathRulesToLine(lines[i], rules);
      const tools = S.applyToolTokens(rewritten.out);
      meta.pathRewrites += rewritten.replacements;
      meta.toolTokens += tools.replacements;
      lines[i] = tools.out;
    }
    body = lines.join('\n');

    body = opts.ruleRefs(body);
    const renamed = opts.agentRefs(body);
    body = renamed.content;
    meta.agentRefsRenamed += renamed.replacements;
    meta.agentRefsStructured += renamed.structuredReplacements || 0;
    const mcpCount = (body.match(/\bmcp__[a-z0-9-]+__[a-z0-9_-]+/gi) || []).length;
    body = neutralizeMcpRefs(body);
    meta.mcpNeutralized += mcpCount;

    if (agentField) {
      body = `Delegate this command to \`${agentField}\`.\n\n${body}`;
      const delegated = opts.agentRefs(body);
      body = delegated.content;
      meta.agentRefsRenamed += delegated.replacements;
      meta.agentRefsStructured += delegated.structuredReplacements || 0;
    }

    const args = applyArguments(body, ctx.pluginName);
    body = args.body;
    meta.argumentsRewritten += args.count;

    if (allowedTools) {
      body = body.replace(/\s*$/, '') + S.restateAllowedTools(allowedTools, 'command');
      meta.allowedToolsRestated = true;
    }

    const frontmatter = buildFrontmatter({
      pluginName: ctx.pluginName,
      description,
      argumentHint,
    });
    let out = `---\n${frontmatter}\n---\n${body}`;
    if (!out.endsWith('\n')) out += '\n';
    const slashed = rewriteSlash(out);
    out = slashed.content;
    meta.slashRewrites += slashed.count;
    if (out.includes('$ARGUMENTS')) {
      const leftover = replaceArgumentTokens(out, ctx.pluginName);
      meta.argumentsRewritten += leftover.count;
      out = leftover.text;
    }
    out = hardenShellFences(out);
    out = T.stripClaudeModelPins(out);
    meta.changed = out !== content;
    return { content: out, meta };
  };
}

module.exports = {
  BODY_DIR,
  pluginCommandName,
  commandRenames,
  createSlashRewriter,
  createBuiltinSlashRewriter,
  createCommandTransform,
  loadReplacement,
  rewriteCommandSnippets,
};
