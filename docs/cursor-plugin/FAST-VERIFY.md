# Fast verify (`--phases`, `--jobs`)

`node scripts/cursor-plugin/verify.js` accepts two speed flags. Single-phase
invocations (`--phase <id>` or default `current.json`) keep the previous
SUMMARY step ids, JSON fields, and exit codes. `--json` for those runs uses
exactly `ok`, `exitCode`, `phaseId`, `base`, `totalMs`, `steps`, `summary`,
`guardFilesChanged`, `factsReport`, `factsHits`, `error`.

## `--phases <id1,id2,...>`

Comma-separated phase profile ids (also `--phases=<ids>`). Ids are trimmed
and deduplicated in order. An empty list, or combining `--phase` with
`--phases`, is an argument error (exit 1). Every requested profile is loaded
before any expensive step; unknown / cyclic / invalid JSON still exits 2.

When two or more phases are requested:

- Shared steps run **once**: `preflight`, `build`, `facts`, `validate`,
  `tests`, `syntax-check`, `check-links`, `audit-repo`, `audit-consumer`,
  `git-status`.
- Phase-dependent steps run per id and are labeled in SUMMARY:
  `scope-guard[harness]`, `bundle-diff[rules]`, `review-ledger[harness]`,
  `rules-frontmatter[rules]`.
- Bundle diff against `--base` is computed once; each phase then applies its
  own `bundleDiff` policy (`none` vs `allow`) to that diff.
- Exit 0 only when every shared step and every phase check is `ok`.
- `--json` adds `phases` (evaluated ids) only because `--phases` was passed.
  `phaseId` remains the first id.

`--phases harness` (one id) keeps unlabeled SUMMARY step ids (`scope-guard`,
`bundle-diff`, `review-ledger`) and still emits `"phases": ["harness"]` in
`--json`.

Typical agent loop:

```bash
node scripts/cursor-plugin/verify.js --phases harness,rules --base <sha>
```

## `--jobs <N|auto>`

Controls the `tests` step (`tests/run-all.js` over `tests/cursor-plugin/*.test.js`).

| Value | Behavior |
|---|---|
| omitted or `auto` | `min(4, max(1, cpu count))` workers, two-stage schedule |
| `1` | sequential, `ECC_TEST_JOBS=1` (previous default) |
| integer `2..16` | that many pool workers, same two-stage schedule |
| `0`, `-1`, `1.5`, `abc`, `>16` | argument error |

Caller `ECC_TEST_JOBS`, `ECC_TEST_SKIP`, `ECC_TEST_ONLY`, `ECC_TEST_SERIAL`,
and `AUDIT_ROOT` are still stripped. Verify sets its own runner env.

### Safe two-stage schedule

`tests/run-all.js` runs a worker pool, then `ECC_TEST_SERIAL` files one at a
time. Verify builds that serial list from the `tests/cursor-plugin/*.test.js`
files actually on disk. Only the fail-safe allowlist may enter the pool:

- `facts`, `mcp`, `review-ledger`, `rules-frontmatter`, `validate-rules`

Every other `tests/cursor-plugin/*.test.js` file — including a newly added or
unknown suite such as `zz-new-writer.test.js` — is appended to
`ECC_TEST_SERIAL` (sorted) until it is audited and added to the allowlist.
That keeps live-repo writers (`build`, `scope-guard`, `verify`, …) and
git-heavy suites (`bundle-diff`, `dev-hooks`) serial, and it fails safe if a
future test writes to `build/`.

Every `tests/cursor-plugin/*.test.js` file on disk is still executed. The
`tests` SUMMARY row keeps `exit 0; files N; passed M; failed 0`.

On this 4-CPU VM most of the tests step is serial by necessity (`verify.test.js`
alone is ~40–50s), so `--jobs auto` matches `--jobs 1` within noise. The
multi-phase flag is the large saving: one shared pass instead of three full
verifies.

## Measured timings (this branch, base `15354ec9`)

| Command | Wall | tests step | Result |
|---|---:|---:|---|
| `verify.js --phase harness --jobs 1` | 94.5s | 84.3s | PASS; files 15; passed 532 |
| `verify.js --phase harness` (auto) | 96.3s | 85.8s | PASS; files 15; passed 532 |
| `verify.js --phases harness,rules --base 15354ec9…` | 96.5s | 85.9s | PASS |
| `verify.js --phase rules` | 98.0s | 87.7s | PASS |

Three consecutive parallel `tests` runs: each `exit 0; files 15; passed 532; failed 0`
(86.3s, 85.8s, 85.7s).

Previous loop of `--phase harness`, `--phase rules`, and `--base` was three
full verifies (~3 × 95s). `--phases harness,rules --base <sha>` covers the
same phase policies in one ~97s run.
