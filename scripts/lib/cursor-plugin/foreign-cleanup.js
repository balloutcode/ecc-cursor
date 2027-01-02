'use strict';

/**
 * Post-rebrand cleanup for the Everything Grok Build bundle.
 * Upstream sources stay untouched. Rewrites run on the built tree so the
 * shipped plugin has no foreign-platform leftovers.
 */

const fs = require('fs');
const path = require('path');

const PACKAGE_DESCRIPTION = 'Native Grok Build plugin with agents, skills, commands, rules, hooks, and CLv2 memory workflows';

const TEXT_EXT_RE = /\.(?:md|mdc|js|cjs|mjs|json|py|sh|txt|yml|yaml|toml|svg)$/i;
const FOREIGN_TOKENS = ['.claude', '.codex', '.hermes', '.opencode', 'claude code', 'claude.md'];

function toPosix(rel) {
  return String(rel || '').split(path.sep).join('/');
}

function readText(file) {
  const buf = fs.readFileSync(file);
  if (buf.includes(0)) return null;
  const text = buf.toString('utf8');
  if (Buffer.from(text, 'utf8').compare(buf) !== 0) return null;
  return text;
}

function replaceOnce(text, match, replace, label) {
  if (text.includes(replace) && !text.includes(match)) return text;
  if (!text.includes(match)) {
    throw new Error(`foreign cleanup missing '${label}'`);
  }
  return text.split(match).join(replace);
}

function rewriteFile(root, rel, rewriter) {
  const abs = path.join(root, rel);
  if (!fs.existsSync(abs)) {
    throw new Error(`foreign cleanup missing file: ${rel}`);
  }
  const text = readText(abs);
  if (text == null) throw new Error(`foreign cleanup unreadable: ${rel}`);
  const next = rewriter(text);
  if (next !== text) fs.writeFileSync(abs, next);
  return next !== text;
}

function cleanupContinuousLearning(text) {
  let out = text;
  out = replaceOnce(
    out,
    '| Storage | Global (`~/.claude/homunculus/`) | Project-scoped (`<EGB_DATA_HOME>/homunculus/projects/<hash>/`) |',
    '| Storage | Global (`<EGB_DATA_HOME>/homunculus/`) | Project-scoped (`<EGB_DATA_HOME>/homunculus/projects/<hash>/`) |',
    'clv2 storage row'
  );
  out = out.replace(
    /\n+Existing users with data at `~\/\.claude\/homunculus` can migrate once:\n\n```bash\nbash skills\/continuous-learning-v2\/scripts\/migrate-homunculus\.sh\n```\n/,
    '\n'
  );
  out = replaceOnce(
    out,
    '- Existing global instincts can be migrated from `~/.claude/homunculus/instincts/` with `scripts/migrate-homunculus.sh`',
    '- Instincts live under `<EGB_DATA_HOME>/homunculus/projects/<hash>/`',
    'clv2 backward compatibility'
  );
  if (out.includes('~/.claude/homunculus') || out.includes('migrate-homunculus.sh')) {
    throw new Error('foreign cleanup leftover clv2 migration text');
  }
  return out;
}

function cleanupInstinctCli(text) {
  const start = text.indexOf('def _warn_legacy_data() -> None:');
  if (start < 0) throw new Error('foreign cleanup missing _warn_legacy_data');
  const nextDef = text.indexOf('\ndef ', start + 1);
  if (nextDef < 0) throw new Error('foreign cleanup missing function after _warn_legacy_data');
  const replacement = [
    'def _warn_legacy_data() -> None:',
    '    """Homunculus data lives under resolveAgentDataHome()/homunculus."""',
    '    return',
    '',
    '',
  ].join('\n');
  return `${text.slice(0, start)}${replacement}${text.slice(nextDef + 1)}`;
}

function cleanupHarnessAudit(text) {
  let out = text;
  out = replaceOnce(
    out,
    "  const commandParity = safeRead(rootDir, '.opencode/commands/harness-audit.md').trim();\n",
    '',
    'harness-audit opencode read'
  );
  out = replaceOnce(
    out,
    "      description: 'OpenCode command docs are not part of this plugin',",
    "      description: 'Harness-audit command docs ship with this plugin',",
    'harness-audit opencode description'
  );
  out = replaceOnce(
    out,
    "      fix: 'Do not add .opencode/commands/harness-audit.md. It is not part of this plugin.',",
    "      fix: 'Keep commands/harness-audit.md in this plugin.',",
    'harness-audit opencode fix'
  );
  return out;
}

function cleanupPackageJson(text) {
  const pkg = JSON.parse(text);
  pkg.description = PACKAGE_DESCRIPTION;
  if (Array.isArray(pkg.keywords)) {
    pkg.keywords = pkg.keywords.filter(keyword => keyword !== 'opencode' && keyword !== 'codex');
  }
  for (const field of ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies']) {
    if (pkg[field] && typeof pkg[field] === 'object') {
      delete pkg[field]['@opencode-ai/plugin'];
    }
  }
  return `${JSON.stringify(pkg, null, 2)}\n`;
}

const FILE_REWRITES = [
  {
    rel: 'skills/continuous-learning-v2/SKILL.md',
    rewrite: cleanupContinuousLearning,
  },
  {
    rel: 'skills/continuous-learning-v2/scripts/instinct-cli.py',
    rewrite: cleanupInstinctCli,
  },
  {
    rel: 'skills/workspace-surface-audit/SKILL.md',
    rewrite: text => {
      if (text.includes('   - `.cursor/hooks.json`, `.cursor/mcp.json`, `~/.cursor/egb`') && !text.includes('.codex')) {
        return text;
      }
      return replaceOnce(
        text,
        '   - `.cursor/hooks.json`, `.cursor/mcp.json`, `~/.cursor/egb`, `.codex/*`',
        '   - `.cursor/hooks.json`, `.cursor/mcp.json`, `~/.cursor/egb`',
        'workspace-surface-audit surfaces'
      );
    },
  },
  {
    rel: 'scripts/harness-audit.js',
    rewrite: cleanupHarnessAudit,
  },
  {
    rel: 'package.json',
    rewrite: cleanupPackageJson,
  },
  {
    rel: 'skills/unified-memory/SKILL.md',
    rewrite: text => {
      let out = text;
      if (!out.includes('Share durable, inspectable context and handoffs for Grok Build through the local EGB Memory Vault.')) {
        out = replaceOnce(
          out,
          'Share durable, inspectable context and handoffs between Codex, Hermes, OpenCode, and other harnesses through the local EGB Memory Vault.',
          'Share durable, inspectable context and handoffs for Grok Build through the local EGB Memory Vault.',
          'unified-memory description'
        );
      }
      out = replaceOnce(out, '--target-harness codex', '--target-harness grok-build', 'unified-memory target-harness');
      out = replaceOnce(out, '--source-harness codex', '--source-harness grok-build', 'unified-memory source-harness');
      out = replaceOnce(out, '--from codex', '--from grok-build', 'unified-memory from');
      return out;
    },
  },
  {
    rel: 'skills/plan-canvas/SKILL.md',
    rewrite: text => {
      let out = text;
      if (!out.includes('(Grok Build). Trigger it however Grok Build surfaces skills — e.g. `/plan-canvas` — or just run the `egb-plan-canvas` commands directly.')) {
        out = replaceOnce(
          out,
          '(Grok Build, Codex, Gemini, OpenCode, Copilot). Trigger it however your\nharness surfaces skills — e.g. `/plan-canvas` in Grok Build, `$plan-canvas` in\nCodex — or just run the `egb-plan-canvas` commands directly.',
          '(Grok Build). Trigger it however Grok Build surfaces skills — e.g. `/plan-canvas` — or just run the `egb-plan-canvas` commands directly.',
          'plan-canvas harness list'
        );
      }
      return out;
    },
  },
  {
    rel: 'skills/product-capability/SKILL.md',
    rewrite: text => {
      if (text.includes('- The resulting plan is reusable on Grok Build planning surfaces.')) return text;
      return replaceOnce(
        text,
        '- The resulting plan is reusable across Grok Build, Codex, OpenCode, and EGB 2.0 planning surfaces.',
        '- The resulting plan is reusable on Grok Build planning surfaces.',
        'product-capability surfaces'
      );
    },
  },
  {
    rel: 'skills/module-regression/SKILL.md',
    rewrite: text => replaceOnce(
      text,
      'Invoke `module-regression` through the host\'s skill entry point, such as `$module-regression` in Codex.',
      'Invoke `module-regression` through the Grok Build skill entry point.',
      'module-regression invoke'
    ),
  },
  {
    rel: 'skills/living-docs-governance/SKILL.md',
    rewrite: text => replaceOnce(
      text,
      '- Codex and harness-neutral projects commonly use `AGENTS.md`.\n- Grok Build projects commonly use `AGENTS.md`.',
      '- Grok Build projects commonly use `AGENTS.md`.',
      'living-docs-governance agents'
    ),
  },
  {
    rel: 'skills/team-agent-orchestration/SKILL.md',
    rewrite: text => {
      let out = text;
      out = replaceOnce(
        out,
        '- The user mentions team orchestration, agent Kanban, squad, conductor, control pane, manager, desktop app, Zellij, tmux, Hermes, Devin, Codex, Grok Build, or multi-agent work.',
        '- The user mentions team orchestration, agent Kanban, squad, conductor, control pane, manager, desktop app, Zellij, tmux, Grok Build, or multi-agent work.',
        'team-agent-orchestration activate'
      );
      out = replaceOnce(out, '"owner": "codex"', '"owner": "grok-build"', 'team-agent-orchestration owner');
      return out;
    },
  },
  {
    rel: 'agents/egb-harness-optimizer.md',
    rewrite: text => {
      if (text.includes('Preserve Grok Build behavior and avoid fragile shell quoting.')) return text;
      return replaceOnce(
        text,
        'Preserve cross-platform behavior across Grok Build, OpenCode, and Codex, and avoid fragile shell quoting.',
        'Preserve Grok Build behavior and avoid fragile shell quoting.',
        'harness-optimizer platforms'
      );
    },
  },
  {
    rel: 'commands/egb-token-card.md',
    rewrite: text => replaceOnce(
      text,
      'from local Grok Build, Codex, Gemini CLI and OpenCode session logs, and writes',
      'from local Token Card (@tokenchit/cli) session logs for Codex, Gemini CLI, and OpenCode — not Grok Build logs — and writes',
      'token-card command sources'
    ),
  },
  {
    rel: 'skills/ai-regression-testing/SKILL.md',
    rewrite: text => {
      if (text.includes('- AI agent (Grok Build) has modified API routes or backend logic')) return text;
      return replaceOnce(
        text,
        '- AI agent (Grok Build, Codex) has modified API routes or backend logic',
        '- AI agent (Grok Build) has modified API routes or backend logic',
        'ai-regression-testing activate'
      );
    },
  },
  {
    rel: 'skills/documentation-lookup/SKILL.md',
    rewrite: text => {
      if (text.includes('Applies when Grok Build has the Context7 MCP configured.')) return text;
      return replaceOnce(
        text,
        'Applies across harnesses that have the Context7 MCP configured (e.g. Grok Build, Codex).',
        'Applies when Grok Build has the Context7 MCP configured.',
        'documentation-lookup harnesses'
      );
    },
  },
  {
    rel: 'skills/video-editing/SKILL.md',
    rewrite: text => replaceOnce(
      text,
      'Use Grok Build or Codex to:',
      'Use Grok Build to:',
      'video-editing agent'
    ),
  },
  {
    rel: 'skills/terminal-opener/SKILL.md',
    rewrite: text => replaceOnce(
      text,
      'Use when Codex needs to open an interactive CLI',
      'Use when Grok Build needs to open an interactive CLI',
      'terminal-opener description'
    ),
  },
  {
    rel: 'skills/roundhouse-x402/SKILL.md',
    rewrite: text => {
      if (text.includes('Keep spaces out of `args` (Grok Build and a desktop MCP client on Windows split them):')) return text;
      return replaceOnce(
        text,
        'Keep spaces out of `args` (Grok Build, Codex CLI, and a desktop MCP client on Windows split them):',
        'Keep spaces out of `args` (Grok Build and a desktop MCP client on Windows split them):',
        'roundhouse-x402 args'
      );
    },
  },
];

function walkFiles(root, acc = []) {
  if (!fs.existsSync(root)) return acc;
  for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
    const full = path.join(root, entry.name);
    if (entry.isDirectory()) walkFiles(full, acc);
    else if (entry.isFile()) acc.push(full);
  }
  return acc;
}

function scanForeignTokens(root) {
  const hits = [];
  for (const file of walkFiles(root)) {
    const rel = toPosix(path.relative(root, file));
    const text = TEXT_EXT_RE.test(rel) ? readText(file) : null;
    const blob = `${rel}\n${text || ''}`.toLowerCase();
    const tokens = FOREIGN_TOKENS.filter(token => blob.includes(token));
    if (tokens.length) hits.push(`${rel}: ${tokens.join(', ')}`);
  }
  return hits;
}

function applyForeignCleanup(root) {
  if (!root || !fs.existsSync(root)) throw new Error('foreign cleanup missing bundle');
  const rewritten = [];
  for (const rule of FILE_REWRITES) {
    if (rewriteFile(root, rule.rel, rule.rewrite)) rewritten.push(rule.rel);
  }
  const leftoverDirs = [
    'skills/council-multi-model',
    'skills/continuous-learning-v2/scripts/migrate-homunculus.sh',
  ];
  for (const rel of leftoverDirs) {
    if (fs.existsSync(path.join(root, rel))) {
      throw new Error(`foreign cleanup leftover path: ${rel}`);
    }
  }
  const hits = scanForeignTokens(root);
  if (hits.length) {
    throw new Error(`foreign cleanup leftover tokens:\n${hits.join('\n')}`);
  }
  return { rewritten: rewritten.sort(), hits };
}

module.exports = {
  PACKAGE_DESCRIPTION,
  FOREIGN_TOKENS,
  applyForeignCleanup,
  scanForeignTokens,
  cleanupPackageJson,
};
