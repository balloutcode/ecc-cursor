# Everything Grok Build 1.0.3

Release date: 2027-01-02.

## Identity

- Plugin id: `everything-grok-build`
- Display name: Everything Grok Build
- Version: 1.0.3
- Built bundle: `build/cursor-plugin/everything-grok-build/`
- Source factory: https://github.com/balloutcode/ecc-cursor
- Distribution repository: https://github.com/balloutcode/everything-grok-build

## What ships

- 99 rules, 72 agents, 307 skills, 107 commands
- 18 hook dispatchers and the CLv2 memory engine
- 41 runtime scripts
- Local hook and CLv2 state under `~/.cursor/egb/`
- Bundled component names use the `egb-` prefix, including `/egb-guide`
- `.cursor-plugin/marketplace.json` for From GitHub Repository import of
  https://github.com/balloutcode/everything-grok-build
- Empty foreign-platform allowlist: the built bundle has no `.claude`,
  `.codex`, `.hermes`, `.opencode`, `Claude Code`, or `CLAUDE.md` leftovers
- The optional multi-model council skill is omitted from the built bundle

## Compatibility

Primary environment variables are `EGB_HOOK_PROFILE`, `EGB_DISABLED_HOOKS`,
`EGB_CLV2_MIN_TURNS`, and `EGB_CLV2_MIN_MINUTES`. When an `EGB_*` variable is
unset, the matching legacy `ECC_*` variable is used. New state is written
under `~/.cursor/egb/`. Override the data home with `EGB_DATA_HOME`; legacy
`ECC_AGENT_DATA_HOME` is read when `EGB_DATA_HOME` is unset.

## Docs

- [INSTALL.md](INSTALL.md)
- [DIFFERENCES.md](DIFFERENCES.md)
- [VERIFY.md](VERIFY.md)
- [MCP.md](MCP.md)
