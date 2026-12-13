# cursor-plugin

Before any work, read `docs/cursor-plugin/AGENT-RULES.md`.

Plugin source: `maps/`, `overrides/`, `hooks-src/`, templates, assets. Maps
drive the build; do not invent Claude Code surfaces for Grok Build.

Checks: build.js (0 warnings), validate.js,
`ECC_TEST_ONLY=cursor-plugin node tests/run-all.js`, check-links, scope-guard.
Later: `verify.js --phase`.

Harness marker: ECC-H1-7Q
