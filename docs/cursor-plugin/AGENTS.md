# docs/cursor-plugin

Before any work, read `docs/cursor-plugin/AGENT-RULES.md`.

This folder holds the cursor-plugin plan, verify notes, agent rules, and prompt
templates (`prompts/`). Edit docs here only; do not touch root `AGENTS.md`.

Checks: `node scripts/cursor-plugin/build.js` (0 warnings), validate.js,
`ECC_TEST_ONLY=cursor-plugin node tests/run-all.js`, check-links, scope-guard,
harness:audit. Later: `verify.js --phase`.

Harness marker: ECC-H1-7Q
