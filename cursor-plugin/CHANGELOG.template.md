# Changelog

## [1.0.3] - 2027-01-02 - Everything Grok Build

The built bundle has an empty foreign-platform allowlist. Homunculus storage
is documented under `<EGB_DATA_HOME>/homunculus/projects/<hash>/`.
The optional multi-model council skill and the legacy homunculus migration
script are omitted. Built `package.json` names Grok Build only. Version 1.0.3.

## [1.0.2] - 2027-01-02 - Everything Grok Build

Ships a `.cursor-plugin/` catalog so the published bundle can be imported
with From GitHub Repository as well as a local install. Accidental foreign
skill-catalog leftovers in `search-first` and `token-card` are rewritten to
Grok Build paths. Version 1.0.2.

## [1.0.1] - 2026-12-31 - Everything Grok Build

Complete EGB rebrand of the built plugin. Bundled agents, skills, commands,
and user-facing names use the `egb-` prefix (`/egb-guide`, `egb-planner`).
Runtime state lives under `~/.cursor/egb/`. Primary environment variables are
`EGB_HOOK_PROFILE`, `EGB_DISABLED_HOOKS`, `EGB_CLV2_MIN_TURNS`, and
`EGB_CLV2_MIN_MINUTES`, with legacy `ECC_*` fallbacks when the `EGB_*`
variable is unset. Plugin homepage and repository are
`https://github.com/balloutcode/everything-grok-build`. The source factory
remains `https://github.com/balloutcode/ecc-cursor`.

## [1.0.0] - 2026-12-31 - Everything Grok Build

Phase 9 release. The plugin id is `everything-grok-build`, display name
Everything Grok Build, version 1.0.0. The built bundle is written to
`build/cursor-plugin/everything-grok-build/`. Runtime hook and CLv2 state
stay under `~/.cursor/ecc/`. `ECC_*` environment variables are unchanged.
The GitHub repository URL stays `https://github.com/balloutcode/ecc-cursor`
until the repository itself is renamed after release.

## [0.1.0] - 2026-11-19 - upstream affaan-m/ECC@3f14a10

Phase 1: build skeleton and probe plugin. Identity build (no content
transforms): rules, agents (model: inherit), skills, commands, probe hooks
(sessionStart, preToolUse, stop, subagentStop x 2 command forms), runtime
script require-closure, no bundled mcp.json (canonical https urls only; stdio stays in the user mcp.json), validate/check-links
(warn) tooling.
