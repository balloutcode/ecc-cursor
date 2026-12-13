---
name: ecc-cursor-dev-loop
description: Fix review findings or run an independent branch review for ecc-cursor cursor-plugin harness work (five trees + native dev harness paths only).
---

# ECC cursor-plugin dev loop

Read [docs/cursor-plugin/AGENT-RULES.md](../../../docs/cursor-plugin/AGENT-RULES.md) first.

## Fixer

For each finding: reproduce with a test or corpus case (with `line`) **before**
changing production code. Fix only listed findings — no drive-by edits.

Checks (clean and dirty env, `GIT_CONFIG_*` unset):

```bash
ECC_TEST_JOBS=4 ECC_TEST_SKIP=mcp ECC_TEST_ONLY=cursor-plugin AUDIT_ROOT=/tmp/ecc-audit \
  node tests/run-all.js
node scripts/cursor-plugin/scope-guard.js --base <base>
node scripts/cursor-plugin/verify.js --base <base>
```

Restore `yarn.lock` if dirty; bundle tree must match base (`diff -rq build/cursor-plugin/ecc-cursor`).

Report: commit hash, push confirmation (no PR), per-finding before/after (built
bundle when relevant), numeric check results, `## SUMMARY` verbatim.

## Reviewer

Read-only. Findings only **a–d** (AGENT-RULES § Fact-check boundaries). Branch is
**CLEAN** only with zero findings; **LOW** still blocks. Corpus proposals outside
**a–d** go under **«Предложения в корпус»** and do not block.

Each finding: `path:line`, reproduction steps, severity. Report sections:
**1** findings · **1а** corpus proposals · **2** branch rules · **2а** deferred ·
**3** checks run · **4** verdict (CLEAN / NOT CLEAN).

Dev-harness marker: ECC-NATIVE-S1