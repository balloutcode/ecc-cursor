# Dev-harness guards

Two Node-only CLIs for cloud-agent harness branches. They do not change the
plugin bundle.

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
| `--phase <name>` | Postflight scope profile (default `harness`). |
| `--tmp-dir <path>` | Directory scanned for `ecc-mutate-*`, `ecc-tmp-*`, `ecc-guard-*` (default `/tmp`). |
| `--repo <path>` | Git repo to inspect (default cwd). |
| `--allow-phase-change` | Postflight: permit `cursor-plugin/maps/phases/current.json` changes. |

Exit: `0` `GUARD: PASS`, `1` `GUARD: FAIL`, `2` bad flags / missing repo / invalid `--expect-head` / missing postflight `--base`.

## `report-check.js`

Extracts SHAs, `VERIFY` / SUMMARY rows, ledger counters, `git diff --stat` file
counts, and clean-status claims from an agent report and compares them to git
and `cursor-plugin/maps/review-ledger.json`.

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
| `--allow-empty` | Pass when the report has no verifiable claims. |

Exit: `0` `REPORT-CHECK: PASS`, `1` `REPORT-CHECK: FAIL`, `2` missing `--report` / `--base`, unknown flag, missing report file, or invalid `--base`.
