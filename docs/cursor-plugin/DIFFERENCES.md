# Differences — Everything Grok Build 1.0.1

This note compares Everything Grok Build (`everything-grok-build`) with
upstream ECC on Claude Code and with the older `--target cursor` adapter.
Counts below match `cursor-plugin/maps/verify-baseline.json` and the built
`report.json`.

## Inventory

| Surface | Count |
| --- | --- |
| rules | 99 |
| agents | 72 |
| skills | 308 |
| commands | 107 (95 upstream + 12 legacy shims) |
| hook dispatchers | 18 |
| runtime scripts | 41 |
| CLv2 memory engine | `hooks/clv2-store.js`, `hooks/clv2-gate.js`, `hooks/clv2-cli.js` |

## vs Claude Code ECC

- The agent is Grok Build, not Claude Code. Plugin rules are `.mdc` files.
- Runtime state lives in `~/.cursor/egb/` (`EGB_DATA_HOME`), not `~/.claude`.
- CLv2 persists instincts and summaries under `~/.cursor/egb/memory/`.
- `/egb-learn` writes `~/.cursor/skills/<pattern-name>/SKILL.md`.
- Plugin hooks run through `hooks/run.js` and `hooks/hooks.json`.
- `generation_id` deduplication runs on `stop`. `sessionStart` and
  `preCompact` record `generation_id` metadata.
- The plugin does not auto-edit project `AGENTS.md`. Project setup stays a
  manual skill invocation.
- MCP servers are not shipped in the plugin. See [MCP.md](MCP.md).
- Bundled agents, skills, and collision commands use the `egb-` prefix.

## vs `--target cursor`

- Delivery is one Grok Build plugin, not a copy of hundreds of files into
  the project `.cursor/` tree.
- Local install copies `build/cursor-plugin/everything-grok-build/` to
  `~/.cursor/plugins/local/everything-grok-build/`. See [INSTALL.md](INSTALL.md).
  Do not run the local installer from this cloud environment.
- Marketplace / GitHub Repository import needs a published bundle plus
  `.cursor-plugin/marketplace.json` (or a root `.cursor-plugin/plugin.json`).
- If a leftover project adapter is detected, `detectDoubleLoad` in
  `hooks/adapter-full.js` appends an advisory warning to `sessionStart`
  `additional_context`.

## Grok Build spec notes (2026-12-30)

- Terminal UI reads `.mdc` files directly in `.cursor/rules/` and skips
  rule subfolders.
- `.cursor-plugin/plugin.json` declares `variables` for Team Marketplace
  Dashboard → Plugins & MCPs → Configure variables. Local runtime reads
  `EGB_HOOK_PROFILE`, `EGB_DISABLED_HOOKS`, `EGB_CLV2_MIN_TURNS`, and
  `EGB_CLV2_MIN_MINUTES` from the environment. When an `EGB_*` variable is
  unset, the matching legacy `ECC_*` variable is used.
- `generation_id` deduplication runs on `stop`. `sessionStart` and
  `preCompact` record `generation_id` metadata.
- Zero auto-edits to `AGENTS.md`.

## Runtime names

- Data home: `~/.cursor/egb/` (`EGB_DATA_HOME`, legacy `ECC_AGENT_DATA_HOME`)
- Env vars: `EGB_PLUGIN_ROOT`, `EGB_HOOK_PROFILE`, `EGB_DISABLED_HOOKS`,
  `EGB_HOOKS_ENABLED`, `EGB_CLV2_MIN_TURNS`, `EGB_CLV2_MIN_MINUTES`
- Legacy fallbacks: `ECC_AGENT_DATA_HOME`, `ECC_PLUGIN_ROOT`, `ECC_HOOK_PROFILE`,
  `ECC_DISABLED_HOOKS`, `ECC_HOOKS_ENABLED`, `ECC_CLV2_MIN_TURNS`,
  `ECC_CLV2_MIN_MINUTES`
- Fork CLI: `scripts/cursor-plugin/build.js`, `scripts/cursor-plugin/validate.js`,
  `scripts/cursor-plugin/verify.js`, `scripts/cursor-plugin/check-links.js`,
  `scripts/cursor-plugin/generate-hooks.js`
- Source factory: https://github.com/balloutcode/ecc-cursor
- Distribution repository: https://github.com/balloutcode/everything-grok-build

Hook events shipped by this plugin: `sessionStart`, `sessionEnd`,
`preToolUse`, `postToolUse`, `beforeSubmitPrompt`, `beforeShellExecution`,
`afterShellExecution`, `beforeMCPExecution`, `afterMCPExecution`,
`beforeReadFile`, `afterFileEdit`, `preCompact`, `stop`,
`afterAgentResponse`, `subagentStart`, `subagentStop`, `beforeTabFileRead`,
`afterTabFileEdit`.

Bundle files named above: `hooks/run.js`, `hooks/hooks.json`,
`hooks/clv2-store.js`, `hooks/clv2-gate.js`, `hooks/clv2-cli.js`,
`hooks/adapter-full.js`, `.cursor-plugin/plugin.json`.
