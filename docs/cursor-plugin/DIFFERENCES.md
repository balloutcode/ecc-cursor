# Differences — Everything Grok Build 1.0.0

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
- Runtime state lives in `~/.cursor/ecc/` (`ECC_AGENT_DATA_HOME`), not `~/.claude`.
- Learned skills mirrored into `~/.cursor/skills/learned/` use the `ecc-learned-`
  prefix only. Foreign skills are never overwritten or deleted.
- Plugin hooks run through `hooks/run.js` and `hooks/hooks.json`.
- CLv2 extraction is gated on `stop` and deduplicated by `generation_id`.
  The same `generation_id` key is recorded on `sessionStart` and `preCompact`.
- The plugin does not auto-edit project `AGENTS.md`. Project setup stays a
  manual skill invocation.
- MCP servers are not shipped in the plugin. See [MCP.md](MCP.md).

## vs `--target cursor`

- Delivery is one Grok Build plugin, not a copy of hundreds of files into
  the project `.cursor/` tree.
- Install from GitHub uses Customize → Plugins → From GitHub Repository and
  `https://github.com/balloutcode/ecc-cursor`.
- Local development copies `build/cursor-plugin/everything-grok-build/`.
  See [INSTALL.md](INSTALL.md). Do not run the local installer from this
  cloud environment.
- Double-load with a leftover project adapter is handled by hook-id
  deduplication in `hooks/run.js`.

## Grok Build spec notes (2026-12-30)

- Terminal UI reads `.mdc` files directly in `.cursor/rules/` and skips
  rule subfolders.
- Plugin variables are configured in Dashboard → Plugins & MCPs →
  Configure variables.
- `generation_id` dedup applies on `stop`, `sessionStart`, and `preCompact`.
- Zero auto-edits to `AGENTS.md`.

## Runtime names kept stable

- Data home: `~/.cursor/ecc/`
- Env vars: `ECC_AGENT_DATA_HOME`, `ECC_PLUGIN_ROOT`, `ECC_HOOK_PROFILE`,
  `ECC_DISABLED_HOOKS`, `ECC_HOOKS_ENABLED`, `ECC_CLV2_MIN_TURNS`,
  `ECC_CLV2_MIN_MINUTES`
- Fork CLI: `scripts/cursor-plugin/build.js`, `scripts/cursor-plugin/validate.js`,
  `scripts/cursor-plugin/verify.js`, `scripts/cursor-plugin/check-links.js`,
  `scripts/cursor-plugin/generate-hooks.js`

Hook events shipped by this plugin: `sessionStart`, `sessionEnd`,
`preToolUse`, `postToolUse`, `beforeSubmitPrompt`, `beforeShellExecution`,
`afterShellExecution`, `beforeMCPExecution`, `afterMCPExecution`,
`beforeReadFile`, `afterFileEdit`, `preCompact`, `stop`,
`afterAgentResponse`, `subagentStart`, `subagentStop`, `beforeTabFileRead`,
`afterTabFileEdit`.

Bundle files named above: `hooks/run.js`, `hooks/hooks.json`,
`hooks/clv2-store.js`, `hooks/clv2-gate.js`, `hooks/clv2-cli.js`,
`.cursor-plugin/plugin.json`.
