# Cursor-plugin agent rules (harness core)

Permanent rules for every agent working on the ecc-cursor cursor-plugin layer.
Keep this file short. When unsure about a Grok Build claim, check
https://docs.grok.com/build or state an honest caveat / defer to a phase.

## Edit scope (only these five trees)

1. `scripts/cursor-plugin/`
2. `scripts/lib/cursor-plugin/`
3. `cursor-plugin/`
4. `tests/cursor-plugin/`
5. `docs/cursor-plugin/`

Everything else is out of scope. Nested `AGENTS.md` in these five folders are
in scope; the **root** `AGENTS.md` is not.

Nested `AGENTS.md` under the five trees are **not** auto-loaded by cloud agents
(checked 2026-12-13): prompts must point at this file explicitly.

## Root CLAUDE.md / AGENTS.md (upstream, do not edit)

Root `CLAUDE.md` and `AGENTS.md` are upstream instructions for Claude Code / ECC
as a multi-harness plugin. They are not the operating rules for Grok Build work
inside the five trees. Where they conflict with this file — tool names, `~/.claude`,
`CLAUDE_PACKAGE_MANAGER`, Agent-First delegation, calling this agent “Claude”,
etc. — **this file wins**. Do not edit the root files to “fix” the conflict.

## Hard bans

- Do not edit upstream surfaces: `skills/`, `agents/`, `rules/`, `commands/`,
  `hooks/`, and other non-cursor-plugin `scripts/` trees.
- Do not edit root `package.json`, root npm scripts, `.github/`, `.cursor/`,
  or root `AGENTS.md`.
- Do not commit `yarn.lock`. If `npm ci` dirty it, restore with
  `git checkout -- yarn.lock`.
- One branch per phase or fix. Do **not** open a PR. Do **not** merge to `main`.
- Never run `scripts/cursor-plugin/install-local.js` in any form.
- Temp scripts only under `/tmp`; delete them before finishing.

## Bundle truth (main rule)

The built plugin must describe **Grok Build** (formerly Cursor), not Claude Code.

**Forbidden in the bundle / agent prose about this agent:**

- Paths `.claude` and env names `CLAUDE_*` (except migration notes that *read*
  `~/.claude` to migrate away from it).
- Claude Code tool names as *this* agent’s tools: `Bash`, `MultiEdit`,
  `AskUserQuestion`, `TodoWrite`, `ScheduleWakeup`.
- `mcp__` tool-name prefixes.
- Claude Code `permissions.allow` / `permissions.deny` keys in `settings.json`.
- `Agent(subagent_type=…)` invocation shape.
- Marketplace / Claude plugin marketplace install commands as the install path.
- Claude models as *this* agent’s model identity.
- Headless Claude CLI as the runtime for this plugin.
- Invented Grok Build capabilities.
- Calling the current agent “Claude”.
- Describing hooks or the CLv2 observer as **working** before their phases
  (hooks: phase 6; CLv2 observer: phase 7; distribution: phase 8; docs: phase 9).

**Allowed native Grok Build surfaces** (verify against docs.grok.com/build):

- TUI `[permission]` allow/deny/ask with patterns like `Bash(git *)`
- Project `.cursor/permissions.json` (`terminalAllowlist` / `mcpAllowlist`)
- Project `.cursor/hooks.json`
- `.cursor/rules/*.mdc`, `.grok/rules/*.md`, project `AGENTS.md`

**Exception:** migration prose may mention reading `~/.claude` to copy/leave it.

## Narrow-fix rules

- Fix only the listed findings. No drive-by prose sweeps.
- Mechanical string rewrites belong in build maps/transforms with unit tests —
  not hand-edited across hundreds of files.
- Explicitly deferred items are not findings; leave them alone.

## Fix / review report format

1. Commit hash and confirmation the branch was pushed (no PR).
2. Before/after quotes from the **built** bundle for each finding.
3. Checks with numeric results (warnings, pass/fail counts, scores).
4. Bundle tree diff by file (expect none unless the phase intentionally changes
   the bundle).

## Checks (this phase)

Run from repo root. A later branch will fold these into `verify.js --phase`;
until then run them individually:

| Check | Expectation |
|-------|-------------|
| `node scripts/cursor-plugin/build.js` | exit 0, **0 warnings** |
| `node scripts/cursor-plugin/validate.js` | exit 0 |
| `ECC_TEST_ONLY=cursor-plugin node tests/run-all.js` | 0 failures |
| `node --check` on new/changed `.js` under the five trees + bundle entrypoints as needed | 0 syntax errors |
| `node scripts/cursor-plugin/check-links.js` | 0 link failures |
| `npm run harness:audit -- --format json` (repo mode) | same as base `main` (currently **78/80**; 1 known pre-existing fail: `tool-command-parity`) |
| `npm run harness:audit -- --root <empty-consumer-dir> --format json` | **0/39** (consumer) |
| `node scripts/cursor-plugin/scope-guard.js --base <ref>` | no OUT OF SCOPE |

Also compare bundle trees when the phase must not change the shippable plugin
(this harness-1 phase: **bundle must be identical** aside from possible
`report.json` timestamps).

## Deferred (not findings)

- README Customize → From GitHub install path — **phase 8**
- Hooks listed in the bundle `package.json` description inventory — **phase 8**

## Scope profiles (forward-compatible)

`cursor-plugin/maps/scope.json` defines the core writable surface. Future
`cursor-plugin/maps/phases/<phase>.json` profiles may only **narrow** that
surface (fewer roots / more denies / more guard files). They must never enlarge
it. `scope-guard.js` enforces the core map today; phase profiles land with
`verify.js` in a later branch.
