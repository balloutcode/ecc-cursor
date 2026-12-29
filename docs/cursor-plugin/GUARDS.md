# Dev-harness guards

Two Node-only CLIs for cloud-agent harness branches. They do not change the
plugin bundle.

This branch ships two standalone CLI+lib tools and isolated CLI tests. Edits to
`AGENT-RULES.md` and `review-ledger.json` are intentionally deferred until after
`harness-6` merges, so the two branches do not conflict.

## `run-guard.js`

Preflight checks the agent start state; postflight checks the branch before a
report.

```bash
node scripts/cursor-plugin/run-guard.js --mode preflight --expect-head <40-hex> --branch <name>
node scripts/cursor-plugin/run-guard.js --mode postflight --base <ref> --branch <name>
```

| Flag | Meaning |
|---|---|
| `--mode preflight\|postflight` | Required. |
| `--expect-head <40-hex>` | Preflight: HEAD must equal this sha. |
| `--branch <name>` | Expected branch; detached HEAD fails when set. |
| `--base <ref>` | Required for postflight (diff / scope / yarn.lock). |
| `--phase <name>` | Postflight scope profile (default `harness`). Must match `/^[a-z0-9-]+$/`. Loads `extends` with cycle protection and may only narrow core scope. |
| `--tmp-dir <path>` | Directory scanned for `ecc-mutate-*`, `ecc-tmp-*`, `ecc-guard-*` (default `/tmp`). Must exist, be a directory, and be readable. When passed, both `preflight` and `postflight` reject a missing path, a non-directory, or an unreadable directory with exit 2. |
| `--repo <path>` | Git repo to inspect (default cwd). |
| `--allow-phase-change` | Postflight: permit `cursor-plugin/maps/phases/current.json` changes. Boolean; `--allow-phase-change=false` is invalid. |

Postflight collects `git diff --name-status -M -z` for `base...HEAD`, unstaged,
and staged changes, plus untracked files. Rename records classify **both**
source and destination through `classifyChange`. `changedFiles` / yarn.lock
checks also keep both rename ends.

Exit: `0` `GUARD: PASS`, `1` `GUARD: FAIL`, `2` bad flags / empty flag values
(`--flag=`) / missing repo / invalid `--expect-head` / missing postflight
`--base` / unknown, cyclic, enlarging, or invalid `--phase` / invalid phase
JSON / missing, non-directory, or unreadable `--tmp-dir` (preflight and
postflight) / boolean flag given `=value`.

Dirty-path collection uses `git status --porcelain -z -uall`. Rename and copy
records contribute **both** destination and source paths. A working tree is
clean only when every such path is `build` or under `build/`. Worktree count
uses `git worktree list --porcelain -z`. `scripts/memory-mcp.mjs` is mode-only
only for `M` rows whose old and new modes are both non-zero.

## `report-check.js`

Extracts SHAs, `VERIFY` / SUMMARY rows, ledger counters, `git diff --stat` file
counts, and clean-status claims from an agent report and compares them to git
and `cursor-plugin/maps/review-ledger.json`.

Every `VERIFY: PASS|FAIL` line and every SUMMARY `| tests |` / `| bundle-diff |`
/ `| git-status |` row is scanned. Row matching stays on one line and accepts
zero-space blank cells (`||`). Any `VERIFY: FAIL`, any `status !== 'ok'`
(including a blank status cell), or any `failed > 0` is a mismatch. `failed N`
is parsed even when `files` is `?`. A `bundle-diff` row whose mode is `none`
(or that has no `mode allow`) fails when `+A -R ~C` is not `+0 -0 ~0`.
Clean-status claims require word-boundary matches and ignore negated phrases
(`не пуст`, `не чист`, `not empty`, `not clean`, `unclean`, `non-empty`,
`dirty`). A SUMMARY `| git-status | ok | clean … |` row (including
`clean (outside build/)`) is a clean claim. Every `entries=<N>`, `reviews=<N>`,
`clean=<N>`, and `N file(s) changed` occurrence is compared to the live ledger /
`git diff --name-only -z` count. Clean-status uses the same
`git status --porcelain -z -uall` path list as `run-guard` (both rename/copy
ends). An explicit `--ledger` is always loaded and validated.

```bash
node scripts/cursor-plugin/report-check.js --report report.md --base <ref>
node scripts/cursor-plugin/report-check.js --report - --base <ref> --allow-empty
```

| Flag | Meaning |
|---|---|
| `--report <path\|->` | Required. `-` reads stdin. |
| `--base <ref>` | Required. Base sha may appear in the report. |
| `--repo <path>` | Git repo (default cwd). |
| `--ledger <path>` | Ledger JSON (default `<repo>/cursor-plugin/maps/review-ledger.json`). |
| `--allow-empty` | Pass when the report has no verifiable claims. Boolean; `--allow-empty=false` is invalid. |

Exit: `0` `REPORT-CHECK: PASS`, `1` `REPORT-CHECK: FAIL`, `2` missing `--report` /
`--base`, empty flag values (`--flag=`), unknown flag, missing or unreadable
report file (including stdin), invalid or unrelated `--base`, invalid or missing
`--ledger` (including an explicit `--ledger` when the report has no ledger
counters), git errors, or boolean flag given `=value`.
