---
name: ecc-cursor-dev-loop
description: Fix review findings or run an independent branch review for ecc-cursor cursor-plugin harness work (five trees + native dev harness paths only).
---

# ECC cursor-plugin dev loop

Read [docs/cursor-plugin/AGENT-RULES.md](../../../docs/cursor-plugin/AGENT-RULES.md) first.

## Fixer

For each finding: reproduce with a test or corpus case (with `line`) **before**
changing production code. Fix only listed findings — no drive-by edits.

**Minimal fix:** smallest change that closes the finding; no new locks, caches,
daemons, config fields, or abstractions unless the finding requires them (extra
ideas → report **«Предложения»**). Fix cheap, non-blocking reviewer notes in the
same round when they are in scope.

**Required check** (run from repo root; `GIT_CONFIG_*` unset):

```bash
node scripts/cursor-plugin/scope-guard.js --base <base>
node scripts/cursor-plugin/verify.js --base <base>
node scripts/cursor-plugin/bundle-diff.js --base <base>
```

**Resilience check** — same `verify.js` command with noisy env (must still PASS
with the same `files` / `passed` in SUMMARY `tests` row):

```bash
ECC_TEST_JOBS=4 ECC_TEST_SKIP=mcp ECC_TEST_ONLY=x AUDIT_ROOT=/tmp/ecc-audit \
  node scripts/cursor-plugin/verify.js --base <base>
```

(Unset `GIT_CONFIG_COUNT`, `GIT_CONFIG_KEY_*`, `GIT_CONFIG_VALUE_*`,
`GIT_CONFIG_PARAMETERS` before both runs.)

Restore `yarn.lock` if dirty; after `npm ci` / `yarn install`, run `git status` and
`git checkout -- <path>` on any changed upstream file (including mode-only diffs).
Bundle tree must match base (`diff -rq build/cursor-plugin/ecc-cursor`).

**Temp / cache / snapshots (bundle-diff):** full-sha cache + manifest
(file/entries/report hashes); staging+rename with trash retry; HEAD snapshot
right after successful build with `counts.files` check and a live entries-hash
recheck. Parallel builds in one clone are unsupported: the outcome is PASS, or
a non-zero exit with explicit `build failed` / `parallel build` text (never a
false diff with exit 0, never a Node stack). The race is not only the snapshot:
the build itself can throw `rmSync` / `ENOTEMPTY` — catch that at the caller and
emit text, not a stack. A race can also print false build warnings
(`bare-claude allowlist missing file` for `scripts/harness-audit.js` and
`scripts/lib/session-aliases.js`) on unchanged sources and leave `build/`
truncated; the next single build rewrites it. Missing or invalid `report.json`
is a FAIL (the file-count check is not skipped). Snapshot cleanup in verify
`finally`; CLI cleanup before exit (`process.exit` skips `finally`); unique
worktree paths; `worktree remove` + prune; binary Buffer reads; extend
`verify.test.js` when adding verify steps; document only tested guarantees.

Report: commit hash, push confirmation (no PR), per-finding before/after (built
bundle when relevant), numeric check results, `## SUMMARY` verbatim. After a
fix commit, record closed findings in the ledger (`ledger: …` commit; see
AGENT-RULES § Review ledger).

## Reviewer

Read-only. Before findings, read `cursor-plugin/maps/review-ledger.json` for
this branch/phase (AGENT-RULES § Review ledger); do not re-raise `closed` /
`rejected` without a reproduced regression.

**Bundle / facts prose:** findings only items **1–5** in AGENT-RULES
§ Fact-check boundaries. **Harness code and tests** (`scripts/cursor-plugin/`,
`scripts/lib/cursor-plugin/`, `tests/cursor-plugin/`): engine bug, false
positive, missed regression/corpus case, wrong fact or rule text, branch-rule
violation (same section). Branch is **CLEAN** only with zero findings; **LOW**
still blocks. Paraphrases outside the corpus go under **«Предложения в корпус»**
and do not block.

Attach output of `node scripts/cursor-plugin/bundle-diff.js --base <base>` when
the task touches the built plugin surface.

Each finding: `path:line`, reproduction steps, severity. Report sections:
**1** findings · **1а** corpus proposals · **2** branch rules · **2а** deferred ·
**3** checks run · **4** verdict (CLEAN / NOT CLEAN).

**«Попробуй сломать»** (mandatory): parallel runs (2+ processes), `kill -9`
mid-work, missing/empty/corrupt inputs, Windows paths, spaces, dotfiles,
`base = HEAD`, bad refs/args; assert exit codes and `/tmp` cleanup. Report each
attempt. Documented unsupported behavior is not a finding when observed behavior
matches AGENT-RULES / this skill.

Dev-harness marker: ECC-NATIVE-S1
