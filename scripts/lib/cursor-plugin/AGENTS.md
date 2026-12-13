# scripts/lib/cursor-plugin

Before any work, read `docs/cursor-plugin/AGENT-RULES.md`.

Shared libraries for the builder: transforms, rules/skills/commands emitters,
tool-map, mcp helpers, and `scope.js` path classification. Keep Node-only APIs.

Checks: `node scripts/cursor-plugin/build.js` (0 warnings), validate.js,
`ECC_TEST_ONLY=cursor-plugin node tests/run-all.js`, `node --check` on edited
modules, scope-guard. Later: `verify.js --phase`.

Harness marker: ECC-H1-7Q
