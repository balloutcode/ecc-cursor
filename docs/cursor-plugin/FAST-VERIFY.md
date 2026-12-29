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

Controls the `tests` step (`tests/run-all.js` over nested `tests/cursor-plugin/**/*.test.js`).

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
time. Verify builds that serial list from the regular
`tests/cursor-plugin/**/*.test.js` files actually on disk (recursive; a
directory named `*.test.js` is walked, not counted). Only the fail-safe
allowlist may enter the pool:

- `facts`, `mcp`, `review-ledger`, `rules-frontmatter`, `validate-rules`

Every other regular `tests/cursor-plugin/**/*.test.js` file — including a
newly added, nested, or unknown suite such as `zz-new-writer.test.js` or
`nested/hidden-writer.test.js` — is appended to `ECC_TEST_SERIAL` (sorted)
until it is audited and added to the allowlist. That keeps live-repo writers
(`build`, `scope-guard`, `verify`, …) and git-heavy suites (`bundle-diff`,
`dev-hooks`) serial, and it fails safe if a future test writes to `build/`.

Every regular `tests/cursor-plugin/**/*.test.js` file on disk is still
executed. The `tests` SUMMARY row keeps `exit 0; files N; passed M; failed 0`.

On this 4-CPU VM most of the tests step is serial by necessity (`verify.test.js`
alone is 35.2s), so `--jobs auto` matches `--jobs 1` within noise. The
multi-phase flag is the large saving: one shared pass instead of three full
verifies.

## Measured timings (this branch, base `15354ec9`)

Live counts on this HEAD: `files 15; passed 543`. `node --test tests/cursor-plugin/verify.test.js`: 88 passed, 0 failed, 35.2s.

| Command | Wall | tests step | Result |
|---|---:|---:|---|
| `verify.js --phase harness` (auto) | 96.5s | 86.3s | PASS; files 15; passed 543 |
| `verify.js --phases harness,rules --base 15354ec9…` | 99.6s | 86.3s | PASS; files 15; passed 543 |

`--phases harness,rules --base <sha>` covers the same phase policies as
separate `--phase harness` and `--phase rules` verifies in one ~100s run.
