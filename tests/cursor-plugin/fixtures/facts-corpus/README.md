# Facts corpus

Canonical stretch-guard cases for `bundle-facts.json` (loaded registry).

| Path | Role |
|------|------|
| `bad/cases.json` | Each case **must** produce ≥1 hit for `fact` |
| `good/cases.json` | Each case **must** produce 0 hits for `fact` |
| `meta.json` | Counts + `knownMcpClients` (must match `KNOWN_MCP_CLIENT_NAMES`) |

## Case shape

```json
{
  "id": "stable-id",
  "fact": "mcp-transport",
  "expect": "hit",
  "source": "review#10 MEDIUM1",
  "text": "## Remote MCP clients\n\n- Use Grok Build and Cursor\n",
  "line": 2
}
```

- `expect`: `"hit"` in `bad/`, `"0"` in `good/`
- `line` (optional): at least one hit must report this physical line
- `lines` (optional): exact set of hit lines (order-insensitive)
- `file` (optional): bundle-relative path (e.g. allow-file `README.md`)
- `source`: originating review/test name

Runner: `facts corpus: bad hits / good stays 0` in `tests/cursor-plugin/facts.test.js`.

New paraphrases outside this corpus are **corpus proposals**, not review
findings — see `docs/cursor-plugin/AGENT-RULES.md` § Fact-check boundaries.
