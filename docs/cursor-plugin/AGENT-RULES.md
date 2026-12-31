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
- Do not edit root `package.json`, root npm scripts, `.github/`, `.cursor/`
  (except `devHarnessPaths` in `scope.json`; see § Native dev harness), or root `AGENTS.md`.
- Do not commit `yarn.lock`. If `npm ci` dirty it, restore with
  `git checkout -- yarn.lock`.
- One branch per phase or fix. Do **not** open a PR. Do **not** merge to `main`.
  This no-merge rule applies to impl, fix, and review agents. A dedicated
  post-review `# Role: merge` agent dispatched by the owner's orchestrator is
  explicitly authorized to perform `--no-ff` merges to `origin/main`.
- A branch diff stays within ~500 lines; split it when the change is larger.
  Phase `harness-6` (+~2100 lines: one mutation runner, library, and tests,
  not divisible into working halves) is agreed as a single tool. A named
  content phase (for example phase 6 hooks) may exceed ~500 lines when the
  owner task requires the working half to ship together.
- Pragmatic Mode (owner-approved 2026-12-31): reviewers judge real plugin
  quality. See § Pragmatic Mode.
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
- Describing the CLv2 observer as **working** before phase 7
  (distribution: phase 8; docs: phase 9). Plugin hooks ship in phase 6.

**Allowed native Grok Build surfaces** (verify against docs.grok.com/build):

- TUI `[permission]` allow/deny/ask with patterns like `Bash(git *)`
- Project `.cursor/permissions.json` (`terminalAllowlist` / `mcpAllowlist`)
- Project `.cursor/hooks.json`
- `.cursor/rules/*.mdc`, `.grok/rules/*.md`, project `AGENTS.md`

**Exception:** migration prose may mention reading `~/.claude` to copy/leave it.

## Narrow-fix rules

- Fix only the listed findings. No drive-by prose sweeps.
- **Minimal fix:** close each finding with the smallest change that works; do not
  add locks, caches, daemons, config fields, or abstractions unless the finding
  requires them (park extra ideas in the report **«Предложения»** section).
- Cheap non-blocking reviewer notes in scope may be fixed in the same pass.
- Mechanical string rewrites belong in build maps/transforms with unit tests —
  not hand-edited across hundreds of files.
- Explicitly deferred items are not findings; leave them alone.

## Fix / review report format

1. Commit hash and confirmation the branch was pushed (no PR).
2. Before/after quotes from the **built** bundle for each finding.
3. Checks with numeric results (warnings, pass/fail counts, scores).
4. Bundle tree diff by file (expect none unless the phase intentionally changes
   the bundle).

## Checks

Primary required gate (Pragmatic Mode):

```bash
node scripts/cursor-plugin/verify.js --phase <phase> --base <base>
```

That command runs build, `validate.js`, the full cursor-plugin test suite,
`bundle-diff`, `scope-guard`, `check-links`, `syntax-check`, and
`git-status clean`. Also run from repo root when a report needs the tree diff:

```bash
node scripts/cursor-plugin/bundle-diff.js --base <base>
```

`bundle-diff` compares the **built** plugin tree at HEAD to the tree built at
`<base>` (base ref defaults like verify). Verify and the CLI take a **snapshot**
of HEAD immediately after a successful build of **this run**, then compare
snapshots (not the live `build/` tree). Snapshot file count must match
`report.json` `counts.files`, and the copied tree's entries hash must still
match the live tree. A missing or invalid `report.json` (no `counts.files`) is
a FAIL — the file-count check is not skipped. Mismatch, copy error, or hash
mismatch → explicit FAIL
`HEAD bundle changed during snapshot (parallel build?)` — not a silent diff.
**Parallel builds in one clone are not supported.** The race is not only the
snapshot: `build.js` `fs.rmSync` of the bundle can throw `ENOTEMPTY` before a
snapshot exists. Callers catch that failure or any other build exception and
exit 1 with text, not a Node stack:
`build failed: <first line> (parallel builds in one clone are not supported; rerun alone)`.
No snapshot is taken and that process leaves no `/tmp/ecc-bundle-head-*`.
A parallel run is either PASS or a non-zero exit with an explicit `build failed`
/ `parallel build` message — never a false diff with exit 0, and never a Node
stack. The same race can emit false build warnings on unchanged sources
(`bare-claude allowlist missing file: scripts/harness-audit.js`,
`scripts/lib/session-aliases.js`) and leave `build/` truncated; the next single
build rewrites it. Use before a fix/review report to see
added/removed/changed paths and per-category counts. Phase profiles set
`bundleDiff`: `{ "mode": "none" }` (any change fails verify),
`{ "mode": "allow", "paths": ["rules/**"] }` (only paths matching listed globs
may change — child `allow` masks must each be **covered** by a parent mask:
equal, or parent `<P>/**` (no other `*`) and child starts with `<P>/`), or omit
for report-only. Modes
are only `none` and `allow` (`allow` requires non-empty `paths`). Child
profiles may only **narrow** (`none` stricter than `allow`; allow masks cannot
widen).

**Orphan `/tmp` cleanup:** at the start of `bundle-diff` CLI and `verify.js`,
remove `/tmp/ecc-bundle-head-<pid>-*` and `/tmp/ecc-bundle-base-<pid>-*` when
`process.kill(pid, 0)` is `ESRCH` (any other error, and pids `>= 2147483648`,
count as live and are untouched); symlinks under those
names are unlinked only (no `git worktree remove` on the target); `ENOENT` from
unlink or rm is ignored, and a cleanup error does not fail the command; base paths use
`git worktree remove -f -f` when needed, then orphan registrations under the same
`/tmp/ecc-bundle-*` pattern with dead pids, then `git worktree prune`.

**Temp files, caches, snapshots:** base cache keys use the **full** git sha;
`manifest.json` records sha, file count, entries hash, and `report.json` hash;
publish via staging dir + rename (invalid winner → trash + one retry). Worktree
and HEAD snapshot paths are unique per process (`pid` + random); snapshots are
always removed (verify `finally`; CLI cleanup **before** exit — `process.exit`
skips `finally`). A race can happen in the build itself (`rmSync` / `ENOTEMPTY`),
not only in the snapshot: catch it at the caller and print the `build failed`
text above, not a stack. Check `worktree remove`; on failure `rmSync` + `git worktree
prune`. Bundle files are read as **Buffer** (CRLF→LF only for valid UTF-8 text
without NUL; symlinks hashed by target). New verify steps must not break
`runVerify` tests (mock `bundle-diff` or `--skip`). Do not document guarantees
without a test backing each claim.

Paste the `## SUMMARY` block into the report **verbatim**. Do not invent a
pass/fail narrative beyond that block. The table below is reference only
(what verify runs); agents must not substitute a hand-rolled checklist for
`verify.js`.

| Check (inside verify) | Expectation |
|-------|-------------|
| preflight | node engines + `node_modules` modules required by build (`js-yaml`, `ajv`) |
| scope-guard `--base` | no OUT OF SCOPE |
| `build.js` | 0 warnings; bundle counters match `verify-baseline.json` |
| `bundle-diff` (after build) | per phase `bundleDiff` profile; harness uses `mode: none` |
| **facts** (after build) | `cursor-plugin/maps/bundle-facts.json`: block hits / zero-class >0 / ratchet above baseline / frozen change → FAIL; observe hits are ok but listed |
| `validate.js` | 0 warnings |
| `ECC_TEST_ONLY=cursor-plugin` tests | 0 failures |
| `node --check` | bundle `.js/.mjs/.cjs` + changed JS in the five trees |
| `check-links.js` | 0 broken links |
| harness audit repo | score/known failures match baseline (currently **78/80**, known: `tool-command-parity`) |
| harness audit consumer | **0/39** on empty temp dir (skipped under `--fast`) |
| git status | clean outside `build/` (unless `--allow-dirty`) |

Also compare bundle trees when the phase must not change the shippable plugin
(**bundle must be identical** aside from possible `report.json` timestamps).

## Bundle facts registry

`cursor-plugin/maps/bundle-facts.json` is a **guard file**. Edits show up in
scope-guard as GUARD FILES CHANGED.

Facts are heuristic stretch-guards for realistic error shapes (line wraps,
lists/tables/headings, Windows paths, markdown wraps, case), not proofs and
not endless paraphrase coverage.

- **facts** — truths about Grok Build (`forbid` / `require`, `scope`, `allow`
  with exact `count` like the Claude allowlist). `mode: observe` reports hits
  without failing verify; `mode: block` fails on any hit. New facts start in
  `observe` until two clean reviews promote them.
- **scope** — `scope: []` (empty array) means the **whole bundle** (same as
  omitting a restrictive list). Prefer an explicit `["**/*"]` in new facts for
  readability; empty is kept as “scan everything,” not a validator error, so
  existing registries stay valid.
- **rules `globs`** — per the plugins reference, `.mdc` frontmatter `globs` may
  be a **comma-separated string** or a **string array** (flow `globs: ["a"]` or
  block `globs:` / `- "a"`). Both are legal; the upstream emitter writes a YAML
  block list. Facts only flag broken shapes (empty value, `[]`, empty/`non-string`
  items, `globs` outside frontmatter) — not legal arrays.
- **classes** — `kind: zero` must stay at 0; `kind: ratchet` must not grow past
  `baseline` (a drop is ok and hints to lower the baseline). Zero classes wrap
  `claude-bundle-scan` helpers (bare plugin root, fences, Claude warnings) plus
  `install-local.js` absence.
- **frozen** — pinned field/fragment hashes until a named phase (e.g. package
  `description` until phase 8). Changing the frozen value without updating the
  registry fails verify.

Do **not** weaken a fact, raise a ratchet baseline, or unfreeze an entry only
to stay green. Fix the bundle in a dedicated fix branch, or wait for a
deliberate registry edit that reviewers can see.

## Fact-check boundaries (границы проверки фактов)

Facts are **stretch-guards for known error shapes**, not a full English parser
and not endless paraphrase coverage. Ten review rounds showed that chasing
“any rephrase” with regexes is an infinite game. The canonical shape set lives
in `tests/cursor-plugin/fixtures/facts-corpus/` (`bad/` → must hit, `good/` →
0). One test in `facts.test.js` runs the whole corpus against the loaded
registry and prints a clear diff on mismatch.

A review **finding** is only:

1. **Engine bug** — wrong hit line, crash, timeout, or bypass of allow /
   frozen / ratchet / zero;
2. **False positive** on the real bundle or on the `good/` corpus;
3. **`bad/` corpus case missed** (expected hit, got 0);
4. **Wrong fact `statement` / `source`** in the registry;
5. **Branch-rule violation** (five trees, install-local, no PR/merge, etc.).

Under Pragmatic Mode, `VERDICT: NOT CLEAN` requires a real `CRITICAL`,
`HIGH`, or `MEDIUM` bug (see § Pragmatic Mode). `LOW` style nits do not
block CLEAN.

For **harness code and tests** (`scripts/cursor-plugin/`, `scripts/lib/cursor-plugin/`,
`tests/cursor-plugin/`), use the same **1–5** list: **3** includes a missing
regression test or corpus `line` case for the reported behavior.

**Not a finding:** a new paraphrase outside the corpus. The reviewer lists it
under **“corpus proposals”** (does not block merge). A later fix may add it to
the corpus **by owner decision**.

Known MCP client names for post-verb enumerations are
`KNOWN_MCP_CLIENT_NAMES` in `scripts/lib/cursor-plugin/facts.js` (not any
Capitalized word).

## Deferred (not findings)

- README Customize → From GitHub install path — **phase 8**
- Hooks listed in the bundle `package.json` description inventory — **phase 8**
- Ajv 2019 / full `environment.json` schema validation —
  `https://www.cursor.com/schemas/environment.schema.json` returns 308, then
  JSON Schema draft 2019-09 (~16 KB, no external `$ref`). Checking it needs
  Ajv 2019 (`ajv/dist/2019`) and a vendored schema, which is outside this
  branch; shape is covered by the install-field test.

## Native dev harness

Variant **B** (owner-approved): repo-root paths outside the five trees are
writable via `devHarnessPaths` in `cursor-plugin/maps/scope.json`:

- `.cursor/rules/ecc-cursor-dev-always.mdc` — always-on process limits (marker
  `ECC-NATIVE-A1`).
- `.cursor/rules/ecc-cursor-dev-facts.mdc` — fact-engine edit boundaries (marker
  `ECC-NATIVE-F1`).
- `.cursor/skills/ecc-cursor-dev-loop/SKILL.md` — Fixer / Reviewer loop (marker
  `ECC-NATIVE-S1`).
- `.claude/settings.json` — `PostToolUse` hook →
  `scripts/cursor-plugin/dev-hooks/post-tool.js`.
- `.cursor/environment.json` — Cloud Agent `install` script (`s=0; npm ci
  --ignore-scripts || s=$?; git checkout -- yarn.lock scripts/memory-mcp.mjs;
  exit $s` so restore runs even under `sh -e`; see
  https://cursor.com/docs/cloud-agent/setup and
  https://www.cursor.com/schemas/environment.schema.json); not copied into the
  plugin bundle.

Builds use the configuration from the environment's default branch
(https://cursor.com/docs/cloud-agent/configuration-in-code). For feature branch
changes, commit and push the configuration, then start an agent on the branch.
Grok Build checks out the requested branch on top of the active Build, and the
agent can rerun the install command when the branch changes dependencies.

Cloud agents load project `.cursor/rules/*.mdc` and `.cursor/skills/*` from
**main at session start**; these surfaces take effect after merge to `main`.
The PostToolUse hook runs from the working copy and may emit
`hookSpecificOutput.additionalContext` (stdout JSON only; stderr / exit 2 are
not visible to the agent).

After each harness review/fix pass, **retro**: finding → rule bullet, skill step,
verify check, or corpus case (`line` field).

## Review ledger

Path: `cursor-plugin/maps/review-ledger.json` (guard file; do not add to
`devHarnessPaths`).

JSON object: `version` (must be `1`), `comment`, `reviews[]`, `entries[]`.

- **reviews** — one run: `id`, `branch`, `phase`, `stage` (`review` | `final` |
  `second-opinion`), `round` (integer ≥1), `reviewer` (model + tier string),
  `verdict` (`findings` | `clean`).
- **entries** — one finding: `id`, `branch`, `phase`, `stage`, `round`,
  `reviewer`, `class`, `severity`, `status`, `closedBy`, `text` (English, ≤140).
  Entry ids carry a branch/phase prefix (H5C-…, P51-…); bare numbers are forbidden.
  - `class`: `bug` (§ Fact-check 1) | `false-positive` (2) | `miss` (3) |
    `wrong-fact` (4) | `branch-rule` (5).
  - `severity`: `high` | `medium` | `low`.
  - `status`: `open` | `closed` | `rejected`.
  - `closedBy`: 40-char lowercase hex commit sha when `closed`; `null` when `open` /
    `rejected`.

Command: `node scripts/cursor-plugin/review-ledger.js` (validate + counters).
Verify runs phase check `review-ledger` on the harness profile.

**Reviewer:** before review, read ledger entries for your branch and phase; do
not re-raise `closed` or `rejected` items unless you reproduce a regression.

**Fixer:** after the fix commit, add a separate `ledger: …` commit recording
findings as `closed` with `closedBy` set to that fix commit’s full sha (known only
after the fix lands). `rejected` is an owner decision.

**Same issue, different runs:** if two reviewers find the same underlying gap in
separate runs (distinct `stage` / `reviewer` / `round`), record one **entry per run**
— do not merge them into a single entry. Example: `H5B-007` and `H5B-008`.

Quality metric: findings per review run (by class / phase / round), printed by
the CLI and harness verify step; `findings-per-review` counts only review keys
that have entries (clean rounds are omitted), so the list is not index-aligned
with `reviews[]`. The order of values in `findings-per-review` follows the
first-seen review key in `entries[]`, not the order of `reviews[]`.

## Scope profiles

`cursor-plugin/maps/scope.json` defines the core writable surface.
`cursor-plugin/maps/phases/<phase>.json` profiles (see `phases/current.json`)
may only **narrow** that surface (fewer roots / more denies / more guard files).
They must never enlarge it. `verify.js --phase` loads the profile (with
`extends` + cycle protection) and runs any extra `checks` modules under
`scripts/lib/cursor-plugin/phase-checks/`.

## Pragmatic Mode

Owner-approved 2026-12-31. Future reviewers focus on real plugin quality.

- Primary required gate: `verify.js --phase <phase> --base <base>` (build,
  `validate.js`, full test suite, `bundle-diff`, `scope-guard`, `check-links`,
  `syntax-check`, `git-status clean`).
- `mutate.js` and `equivalent-mutants.json` are optional diagnostic tools.
  They never block CLEAN, and mutant-allowlist proofs are not required.
- **Blocking criteria for `VERDICT: NOT CLEAN`:** only real `CRITICAL`,
  `HIGH`, or `MEDIUM` bugs that affect actual plugin behavior, security or
  data safety, official Grok Build spec compliance, or a failing
  `verify.js` / tests. Do not block CLEAN on `LOW` style nits, artificial
  `chmod 000` / `kill -9` stress-tests of internal dev scripts, or exotic
  synthetic strings absent from the plugin.
- **2-chat per phase workflow:** one persistent Dev agent (`grok-4.7 xhigh`
  for heavy phases, `reply` for fixes) + one independent Reviewer agent
  (`grok-4.7 xhigh`, `reply` for follow-up verification) + a dedicated
  `grok-4.7 low` merge agent.

## Mutation runner

`mutate.js` remains available as a diagnostic:

```bash
node scripts/cursor-plugin/mutate.js --base <branch base> --files <every changed .js under scripts/> --tests <files>
```

A `SURVIVED` line is a diagnostic note, not a CLEAN blocker. `ALLOWED` may
cite `cursor-plugin/maps/equivalent-mutants.json`. Do not require this runner
before reporting CLEAN.

## Interim report

Right after push, publish a short report before any long check: commit sha,
`review-ledger.js` stdout, and the verify `## SUMMARY` block.

## Agent error catalogue

- False "killed" tables — paste the runner's raw stdout.
- A private, smaller operator set — use the shared catalogue.
- A dirty tree or `build/` — the runner restores both and exits 2 on `mutate: tree not restored`.
- A report that never lands after push — send the interim report first.
- Ledger totals baked into a test — count `reviews.length`, `verdict === 'clean'`, `entries.length`, and `status === 'closed'` from the raw JSON.
- A branch over its stated budget — keep the budget in the task and stay inside it, unless the owner task names a phase that must ship as one working half.
- A wrong `closedBy` — set it to the commit that contains the fix.
- SIGKILL of `mutate.js` itself leaves the mutant in the tree; restore with `git checkout -- <file>` and check `git status` before committing.
