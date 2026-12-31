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
CLv2 persists instincts and summaries under `~/.cursor/ecc/memory/`.
`/ecc-learn` writes `~/.cursor/skills/<pattern-name>/SKILL.md`.
Override the data home with `ECC_AGENT_DATA_HOME`. Session files live in
`~/.cursor/ecc/session-data`. The plugin root is `ECC_PLUGIN_ROOT`, then
`CURSOR_PLUGIN_ROOT`, then `~/.cursor/plugins/local/everything-grok-build`.

Hook profile and cadence are read from environment variables:

- `ECC_HOOK_PROFILE` — `minimal`, `standard`, or `strict` (default `standard`)
- `ECC_DISABLED_HOOKS` — comma-separated hook ids to skip
- `ECC_HOOKS_ENABLED` — set to `0` to disable plugin hooks
- `ECC_CLV2_MIN_TURNS` — minimum turns before CLv2 extraction on `stop`
- `ECC_CLV2_MIN_MINUTES` — minimum minutes between CLv2 extractions

`.cursor-plugin/plugin.json` declares `variables` for Team Dashboard →
Plugins & MCPs → Configure variables. Local hook and CLv2 runtime still
reads `ECC_HOOK_PROFILE`, `ECC_DISABLED_HOOKS`, `ECC_CLV2_MIN_TURNS`, and
`ECC_CLV2_MIN_MINUTES` from the environment.

`generation_id` deduplication runs on `stop`. `sessionStart` and `preCompact`
record `generation_id` metadata. The plugin never auto-edits project `AGENTS.md`.
If a leftover project adapter is detected, `detectDoubleLoad` in
`hooks/adapter-full.js` appends an advisory warning to `sessionStart`
`additional_context`.

## Grok Build rules

The Terminal UI reads `.mdc` files directly in `.cursor/rules/` and does not
search rule subfolders. Plugin rules ship as a flat `rules/*.mdc` tree.

Shipped hook events: `sessionStart`, `sessionEnd`, `preToolUse`, `postToolUse`,
`beforeSubmitPrompt`, `beforeShellExecution`, `afterShellExecution`,
`beforeMCPExecution`, `afterMCPExecution`, `beforeReadFile`, `afterFileEdit`,
`preCompact`, `stop`, `afterAgentResponse`, `subagentStart`, `subagentStop`,
`beforeTabFileRead`, `afterTabFileEdit`.

## Install

- Local install (works today): clone https://github.com/balloutcode/ecc-cursor,
  run the fork builder, then copy `build/cursor-plugin/everything-grok-build/`
  to `~/.cursor/plugins/local/everything-grok-build/`. On a local machine you
  can also run the documented install-local program from that clone. See
  https://github.com/balloutcode/ecc-cursor/blob/main/docs/cursor-plugin/INSTALL.md
  and
  https://github.com/balloutcode/ecc-cursor/blob/main/docs/cursor-plugin/VERIFY.md.
  Then Restart Grok Build, or run Developer: Reload Window.
- Published plugin import: publish the built
  `build/cursor-plugin/everything-grok-build/` bundle to a distribution branch
  or repository that contains a published `.cursor-plugin/` catalog (or a root
  `.cursor-plugin/plugin.json`), then import that published source in Grok Build.
  This source repository does not ship a root plugin catalog manifest, and
  `build/` is gitignored, so importing
  https://github.com/balloutcode/ecc-cursor directly is not the install path
  today.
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
