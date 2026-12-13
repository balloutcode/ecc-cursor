# Prompt: cursor-plugin narrow fix

Read and follow `docs/cursor-plugin/AGENT-RULES.md` for the entire turn.

## Task

Branch: `{{BRANCH}}`
HEAD (start): `{{HEAD}}`
Base (do not merge): `{{BASE}}`

Fix **only** these findings (quote ids/paths as given):

```
{{FINDINGS}}
```

Explicitly deferred — do **not** touch:

```
{{DEFERRED}}
```

## Constraints

- Edit only the five allowed trees. One branch. No PR. No merge to main.
- Do not run `install-local.js`. Temp work only in `/tmp`, then delete.
- Bundle must stay truthful for Grok Build (see AGENT-RULES bundle rule).
- Mechanical rewrites: build maps + unit tests only; no mass prose sweeps.

## Deliver

Commit + push on `{{BRANCH}}`. Report: hash, before/after bundle quotes, check
numbers (build warnings, validate, ECC_TEST_ONLY=cursor-plugin, check-links,
harness:audit repo/consumer, scope-guard), bundle file diff. No PR.
