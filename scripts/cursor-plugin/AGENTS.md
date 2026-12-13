# scripts/cursor-plugin

Before any work, read `docs/cursor-plugin/AGENT-RULES.md`.

CLI tools: `build.js`, `validate.js`, `check-links.js`, `generate-hooks.js`,
`scope-guard.js`. Never run `install-local.js`.

Checks: build.js (0 warnings), validate.js,
`ECC_TEST_ONLY=cursor-plugin node tests/run-all.js`, `node --check`,
scope-guard, harness:audit. Later: `verify.js --phase`.

Harness marker: ECC-H1-7Q
