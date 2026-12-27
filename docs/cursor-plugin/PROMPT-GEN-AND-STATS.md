# Prompt generator and ledger stats

Harness helpers for cloud-agent prompts and read-only `review-ledger` analytics.
Rules: [AGENT-RULES.md](AGENT-RULES.md).

## `prompt-gen.js`

Generate a deterministic prompt (`fix` / `review` / `final` / `merge`) or lint one.

```bash
node scripts/cursor-plugin/prompt-gen.js --role review --phase harness
node scripts/cursor-plugin/prompt-gen.js --check prompt.md
node scripts/cursor-plugin/prompt-gen.js --role review --phase harness | node scripts/cursor-plugin/prompt-gen.js --check -
```

### Generate flags

| Flag | Meaning |
| --- | --- |
| `--role <fix\|review\|final\|merge>` | Required unless `--check` |
| `--repo <path>` | Git repo (default: cwd) |
| `--branch <name>` | Branch (default: current; detached HEAD needs `--branch`) |
| `--base <ref>` | Base (default: `origin/main` or `main`), resolved to a 40-char SHA |
| `--head <ref>` | Head (default: `HEAD`), resolved to a 40-char SHA |
| `--phase <name>` | `cursor-plugin/maps/phases/<name>.json`; default from `current.json`, else `harness` |
| `--files <p1,p2>` | Existing files for `@` refs (repeatable). Default: `git diff --name-only -z <base>..<head>` files that exist on disk |
| `--new-files <p1,p2>` | Paths not yet on disk; always emitted **without** `@` |
| `--goal <text>` | Optional goal section |
| `--findings-file <path>` | Findings body for `fix` |
| `--ledger <path>` | Ledger path (explicit missing/invalid → exit 2) |
| `--out <path>` | Write prompt to a file |

`formatRef(repoRoot, p)` prefixes `@` only when `p` exists inside the repo and is not a glob (`* ? [`). Missing or glob paths stay plain. `--check` still fails any `@<missing>` or `@<glob>`.

Generated prompts include 40-char `HEAD=` / `base=` SHAs, the start command `git fetch origin && git checkout -B <branch> <head>`, existing `@` refs (including `@docs/cursor-plugin/AGENT-RULES.md` and `@.cursor/environment.json` when those files exist), ledger counters, hard constraints, and `node scripts/cursor-plugin/verify.js --phase <phase>`.

### `--check`

Lints a file or stdin (`-`). Prints a table and `PROMPT-CHECK: PASS` or `PROMPT-CHECK: FAIL`. `--json` emits a machine-readable object.

| Check | Fails when |
| --- | --- |
| `at-paths-exist` | `@path` is a glob, missing, or escapes the repo. Emails such as `dev@example.com` are ignored |
| `sha-format` | `HEAD=` / `base=` / `main=` / `starting_ref` is not a 40-char hex commit in `--repo` |
| `hard-constraints` | Prompt omits `yarn.lock`, `install-local.js`, and a PR ban or `read-only` |
| `ledger-counters` | Any `entries=` / `reviews=` / `clean=` disagrees with the ledger |
| `role-consistency` | A read-only / review / final prompt also says to commit and push |

### Exit codes (`prompt-gen`)

| Code | Meaning |
| --- | --- |
| 0 | Prompt written, or `PROMPT-CHECK: PASS` |
| 1 | `PROMPT-CHECK: FAIL` |
| 2 | Usage error, unresolved ref, bad `--phase`, missing findings/ledger/out target |

Round-trip: generate → `--check` → hand the prompt to a cloud agent.

## `ledger-stats.js`

Read-only analytics over `cursor-plugin/maps/review-ledger.json`.

```bash
node scripts/cursor-plugin/ledger-stats.js --format md
node scripts/cursor-plugin/ledger-stats.js --format json --phase harness --top 5
```

| Flag | Meaning |
| --- | --- |
| `--ledger <path>` | Ledger file (default: `<repo>/cursor-plugin/maps/review-ledger.json`) |
| `--repo <path>` | Repo root (default: cwd) |
| `--phase <name>` | Filter; unknown phase → empty zero report |
| `--format md\|json` | Default `md` |
| `--top <N>` | Hotspot limit, integer ≥ 1 (default 10) |
| `--fail-on-open` | Exit 1 if any selected entry has `status !== closed` |

`computeLedgerStats` reports totals (`entries`, `closed`, `open`, `reviews`, `clean`, `notClean`, `cleanRate`, findings-per-review average/max/list), per-phase and per-class breakdowns, recurring classes/areas, and a short convergence tail.

`findingsPerReview` has one value per review in `reviews[]` order (`0` for a clean verdict). Area hotspots are taken from optional `file` / `files` / `area` / `target` / `summary` fields and from path-like or identifier tokens in `text`. Sort is count descending, then name ascending.

### Exit codes (`ledger-stats`)

| Code | Meaning |
| --- | --- |
| 0 | Report printed |
| 1 | `--fail-on-open` and at least one selected entry is not `closed` |
| 2 | Missing/invalid ledger, bad `--format` / `--top`, unknown flag |
