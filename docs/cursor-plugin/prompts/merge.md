Read and follow `docs/cursor-plugin/AGENT-RULES.md` for the entire turn.

# Prompt: cursor-plugin merge gate (manual)

This is a **human** merge checklist prompt for agents assisting review — agents
must still **not** merge to main or open a PR unless a human explicitly
overrides AGENT-RULES for that turn.

## Context

Branch: `{{BRANCH}}`
HEAD: `{{HEAD}}`
Base / main: `{{BASE}}`

Findings that were in scope:

```
{{FINDINGS}}
```

Deferred (must still be open):

```
{{DEFERRED}}
```

## Gate

1. `git diff {{BASE}}...{{HEAD}} --stat` — only the five allowed trees.
2. `node scripts/cursor-plugin/scope-guard.js --base {{BASE}}` — green (guard
   files may be listed).
3. Checks: `node scripts/cursor-plugin/verify.js --base {{BASE}}` — paste the
   `## SUMMARY` block verbatim.
4. Bundle identical to `{{BASE}}` when the phase requires a frozen bundle
   (ignore only `report.json` date noise if present and explained).
5. Confirm deferred items remain deferred (phase 8 Customize/From GitHub;
   hooks in bundle package.json description).

## Output

Ready / not ready for a **human** to merge. If not ready, list blockers.
Agents: do not merge; do not open a PR.
