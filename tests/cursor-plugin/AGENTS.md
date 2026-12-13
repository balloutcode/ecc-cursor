# tests/cursor-plugin

Before any work, read `docs/cursor-plugin/AGENT-RULES.md`.

Unit/integration tests for the cursor-plugin builder, transforms, and
scope-guard. Selected via `ECC_TEST_ONLY=cursor-plugin node tests/run-all.js`.

Checks: `ECC_TEST_ONLY=cursor-plugin node tests/run-all.js` (0 failures),
`node --check` on new tests, build.js 0 warnings, scope-guard.
Later: `verify.js --phase`.

Harness marker: ECC-H1-7Q
