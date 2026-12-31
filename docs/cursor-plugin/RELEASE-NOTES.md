# Everything Grok Build 1.0.0

Release date: 2026-12-31.

## Identity

- Plugin id: `everything-grok-build`
- Display name: Everything Grok Build
- Version: 1.0.0
- Built bundle: `build/cursor-plugin/everything-grok-build/`
- Source repository until rename: https://github.com/balloutcode/ecc-cursor

## What ships

- 99 rules, 72 agents, 308 skills, 107 commands
- 18 hook dispatchers and the CLv2 memory engine
- 41 runtime scripts
- Local hook and CLv2 state under `~/.cursor/ecc/`

## Compatibility

`ECC_*` environment variables are unchanged from the Phase 8 packaging
build. Existing `~/.cursor/ecc/` data continues to load.

## Docs

- [INSTALL.md](INSTALL.md)
- [DIFFERENCES.md](DIFFERENCES.md)
- [VERIFY.md](VERIFY.md)
- [MCP.md](MCP.md)
