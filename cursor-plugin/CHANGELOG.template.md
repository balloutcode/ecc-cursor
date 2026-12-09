# Changelog

## [Unreleased]

Removed the phase-1 probe hooks after Windows verification (see PLAN.md and
VERIFY.md). While `hook-map.json` entries are empty, the plugin ships no
hooks: no `hooks/hooks.json`, no `hooks` field in the manifest, and no
`probe.js` in the bundle. `run.js` stays in the source tree for phase 6 and
is copied into the bundle only when entries exist. Behavioral hooks arrive
in phase 6.

## [0.1.0] - 2026-11-19 - upstream affaan-m/ECC@3f14a10

Phase 1: build skeleton and probe plugin. Identity build (no content
transforms): rules, agents (model: inherit), skills, commands, probe hooks
(sessionStart, preToolUse, stop, subagentStop x 2 command forms), runtime
script require-closure, no bundled mcp.json (canonical https urls only; stdio stays in the user mcp.json), validate/check-links
(warn) tooling.
