# Everything Grok Build

Everything Grok Build (`everything-grok-build`) is ECC packaged as a native
Grok Build plugin: agents, skills, commands, rules, hooks, and the CLv2
memory engine. This package is generated. Change the sources in
https://github.com/balloutcode/ecc-cursor and rebuild.

## Contents

- {{RULES_COUNT}} rules (language and common coding standards)
- {{AGENTS_COUNT}} agents (ecc-planner, ecc-code-reviewer, ecc-tdd-guide, ecc-security-reviewer, ...)
- {{SKILLS_COUNT}} skills (workflow and domain knowledge)
- {{COMMANDS_TOTAL}} commands ({{COMMANDS_UPSTREAM}} upstream + {{COMMANDS_OVERRIDES}} legacy shims pointing at canonical skills)
- {{HOOKS_EVENTS}} hook dispatchers in `hooks/hooks.json`, run by `hooks/run.js`
- {{SCRIPTS_COUNT}} runtime scripts required by the components above (require-closure)
- CLv2 memory engine: `hooks/clv2-store.js`, `hooks/clv2-gate.js`, `hooks/clv2-cli.js`

## Runtime state

Everything Grok Build stores local hook and CLv2 state under `~/.cursor/ecc/`.
Override the data home with `ECC_AGENT_DATA_HOME`. Session files live in
`~/.cursor/ecc/session-data`. The plugin root is `ECC_PLUGIN_ROOT`, then
`CURSOR_PLUGIN_ROOT`.

Hook profile and cadence:

- `ECC_HOOK_PROFILE` — `minimal`, `standard`, or `strict` (default `standard`)
- `ECC_DISABLED_HOOKS` — comma-separated hook ids to skip
- `ECC_HOOKS_ENABLED` — set to `0` to disable plugin hooks
- `ECC_CLV2_MIN_TURNS` — minimum turns before CLv2 extraction on `stop`
- `ECC_CLV2_MIN_MINUTES` — minimum minutes between CLv2 extractions

Configure plugin variables in Dashboard → Plugins & MCPs → Configure variables.
The manifest declares `ECC_HOOK_PROFILE`, `ECC_DISABLED_HOOKS`,
`ECC_CLV2_MIN_TURNS`, and `ECC_CLV2_MIN_MINUTES`.

CLv2 deduplicates work with `generation_id` on `stop`, `sessionStart`, and
`preCompact`. The plugin never auto-edits project `AGENTS.md`.

## Grok Build rules

The Terminal UI reads `.mdc` files directly in `.cursor/rules/` and does not
search rule subfolders. Plugin rules ship as a flat `rules/*.mdc` tree.

Shipped hook events: `sessionStart`, `sessionEnd`, `preToolUse`, `postToolUse`,
`beforeSubmitPrompt`, `beforeShellExecution`, `afterShellExecution`,
`beforeMCPExecution`, `afterMCPExecution`, `beforeReadFile`, `afterFileEdit`,
`preCompact`, `stop`, `afterAgentResponse`, `subagentStart`, `subagentStop`,
`beforeTabFileRead`, `afterTabFileEdit`.

## Install

- From GitHub: Customize → Plugins → From GitHub Repository →
  `https://github.com/balloutcode/ecc-cursor`.
- Local development: clone https://github.com/balloutcode/ecc-cursor, run
  `node` on the fork builder documented at
  https://github.com/balloutcode/ecc-cursor/blob/main/docs/cursor-plugin/VERIFY.md
  and
  https://github.com/balloutcode/ecc-cursor/blob/main/docs/cursor-plugin/INSTALL.md,
  copy `build/cursor-plugin/everything-grok-build/` into the local plugins
  folder, then Restart Grok Build, or run Developer: Reload Window.
- Fork CLI (clone only): 
  https://github.com/balloutcode/ecc-cursor/blob/main/scripts/cursor-plugin/build.js,
  https://github.com/balloutcode/ecc-cursor/blob/main/scripts/cursor-plugin/validate.js,
  https://github.com/balloutcode/ecc-cursor/blob/main/scripts/cursor-plugin/verify.js.

The GitHub repository URL above stays live until that repository is renamed
after the 1.0.0 release.

## Requirements

- Node.js >= 18 in PATH (plugin runtime scripts run through node; no bash on Windows).

## License

MIT. Upstream ECC (c) Affaan Mustafa; see LICENSE.
