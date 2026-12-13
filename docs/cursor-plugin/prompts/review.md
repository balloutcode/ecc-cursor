Read and follow `docs/cursor-plugin/AGENT-RULES.md` for the entire turn.

# Prompt: cursor-plugin review

Review only; do not push unless asked.

## Context

Branch: `{{BRANCH}}`
HEAD: `{{HEAD}}`
Base: `{{BASE}}`

Claimed findings fixed:

```
{{FINDINGS}}
```

Deferred (must remain untouched):

```
{{DEFERRED}}
```

## Review checklist

1. Diff `{{BASE}}...{{HEAD}}` stays inside the five allowed trees; run
   `node scripts/cursor-plugin/scope-guard.js --base {{BASE}}`.
2. Each finding has before/after quotes from the **built** bundle (or an
   explicit N/A if the phase must not change the bundle).
3. No deferred item was “helpfully” fixed. No Claude-as-this-agent prose.
4. Checks: run `node scripts/cursor-plugin/verify.js --base {{BASE}}` and paste
   the `## SUMMARY` block verbatim into the review.
   **SUMMARY — отправная точка, а не потолок.**
5. Bundle tree unchanged unless the phase intentionally ships a change.

## Output

Pass / fail per finding, list of new risks, and whether the report format in
AGENT-RULES was followed. Do not open a PR.
