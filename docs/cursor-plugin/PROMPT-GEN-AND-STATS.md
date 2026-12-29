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
| `--phase <name>` | `cursor-plugin/maps/phases/<name>.json`; default from `current.json`, else `harness`. Explicit `--phase ''` is invalid (exit 2) |
| `--files <p1,p2>` | Existing files for `@` refs (repeatable). If a raw flag value exists inside the repo, it is kept whole even when it contains `,`; otherwise the value is split on `,`. Default: `git diff --name-only -z <base>..<head>` files that exist on disk |
| `--new-files <p1,p2>` | Paths not yet on disk; always emitted **without** `@` |
| `--goal <text>` | Optional goal section |
| `--findings-file <path>` | Findings body for `fix` |
| `--ledger <path>` | Ledger path (explicit missing/invalid → exit 2) |
| `--out <path>` | Write prompt to a file |

`formatRef(repoRoot, p)` prefixes `@` only when `p` exists inside the repo and is not a glob (`* ? [ ]`). Paths containing `]` stay plain. Git and `--files` paths are not trimmed, so a trailing space in `trail.md ` is preserved. If `p` contains spaces, quotes, or unquoted stop characters (`)`, `` ` ``, `'`, `"`, `]`, `,`, `;`, `}`, `>`), or if an unquoted `@p` would not round-trip (extensionless root files such as `.hidden@file` or `foo`), the generator emits a delimited form that `--check` reads whole: `` `@<path>` ``, or a Markdown multi-backtick span whose fence is one longer than the longest backtick run in the path (for example ``` ``@tick`.md`` ```) when the path itself contains a backtick. Well-known extensionless root files (`LICENSE`, `Makefile`, `Dockerfile`, `Jenkinsfile`, `Procfile`, `Vagrantfile`, `Gemfile`, `Rakefile`, `Brewfile`, `CODEOWNERS`, `AUTHORS`, `NOTICE`, `CHANGELOG`, `README`, `CONTRIBUTING`) may be emitted unquoted as `@LICENSE`. Missing or glob paths stay plain. `--check` still fails any `@<missing>` or `@<glob>`.

`extractAtPaths` treats `@` as a repo ref when it follows start-of-line, whitespace, `"`, `'`, `[`, `(`, `{`, `<`, `` ` ``, or `-`. Quoted, backticked, and multi-backtick spans are read through the closing delimiter and are not trimmed, so `` `@trail.md ` ``, ``` ``@tick`.md `` ```, and `` `@.hidden@file` `` round-trip without checking disk; delimited `@` refs are always kept as repo paths except a non-existent bare scoped npm package such as `` `@types/node` ``. A markdown bullet `- @...` keeps a full-filename remainder whole, including a trailing space, and does not require the file to exist; otherwise the unquoted token is read. An unquoted token that already ends in a known file extension or exists on disk is kept as-is; a spaced name is kept only when its last filename token ends in a safe extension (letter-led segments such as `.js`, `.ts`, `.d.ts`, `.tar.gz`, `.js.bak`; the final segment must be at least two characters, so dotted abbreviations such as `e.g.`, `i.e.`, and `U.S.` are not filenames) and does not cross `;`, `,`, `(`, `)`, `]`, `}`, or `>`. A trailing `.` after that extension counts only as sentence punctuation, so `@my file.js.bak` keeps the full name and `Inspect @my file.js. Next step` yields `my file.js`. Bracketed and markdown-link forms such as `[@missing file.js]` and `[@missing file.js](https://example.com)` therefore keep the full spaced path. Unquoted well-known extensionless root files such as `@LICENSE` and `@Makefile` are repo paths. `@` inside a repo path is kept (`@docs/foo@bar.md`, `@missing@file.js`, `@foo@bar.ts`, `@missing@file.py`, `@missing@file.md.bak`, `@foo.bar@baz.ts`, `@hidden.@file.ts`, `@foo.@bar.py`, `@foo.@bar.md.bak`). Bare emails (`user@example.com`, `<user@example.com>`, `a.b+c@sub.domain.org`) and URL userinfo (`https://user@host/path`) are ignored. Email detection requires RFC-style local-part syntax (no leading `.`, no trailing `.` before `@`, no `..`) and a mailbox TLD on the domain, not a code/file extension.

A bare scoped npm package (`@scope/pkg`, `@types/node`: exactly one `/`, no file extension, not `../` / `./` / `.cursor/`, not a known repo directory such as `scripts/`, `docs/`, `tests/`, `cursor-plugin/`, `rules/`, `skills/`, `agents/`, `commands/`, `hooks/`, and not present on disk) is **not** a repo path, including when later prose names a file (`Use @types/node in package.json`). An immediately following filename that matches the same extension rule (`@types/node extra.js`, `@scope/pkg file.ts`, `@types/node extra.js.bak`) **is** a repo path. Prose after the package (`@scope/pkg is used here`, `@types/node version 22`) stays ignored. `@missing/file.js` (has an extension), `@scripts/nonexistent` (known repo directory), `@../outside`, `@scripts/cursor-plugin/*.js` (glob), and a sentence-ending spaced missing path such as `@missing file.js.` **are** repo paths and fail `at-paths-exist`.

Generated prompts include 40-char `HEAD=` / `base=` SHAs, the start command `git fetch origin && git checkout -B <branch> <head>`, existing `@` refs (including `@docs/cursor-plugin/AGENT-RULES.md` and `@.cursor/environment.json` when those files exist), ledger counters, hard constraints, and `node scripts/cursor-plugin/verify.js --phase <phase>`.

### `--check`

Lints a file or stdin (`-`). Prints a table and `PROMPT-CHECK: PASS` or `PROMPT-CHECK: FAIL`. `--json` emits a machine-readable object.

| Check | Fails when |
| --- | --- |
| `at-paths-exist` | `@path` is a glob, missing, escapes the repo, or ends with `/` or `\` when the target is not a directory. Emails such as `dev@example.com` and bare scoped npm packages such as `@scope/pkg` are ignored. Repo paths may contain `@` (`docs/foo@bar.md`, `missing@file.js`, `foo@bar.ts`, `missing@file.py`, `missing@file.md.bak`, `foo.bar@baz.ts`, `hidden.@file.ts`, `foo.@bar.py`, `foo.@bar.md.bak`) and may be extensionless root files (`LICENSE`, `Makefile`, `Dockerfile`, `.hidden@file`) |
| `sha-format` | `HEAD=` / `base=` / `main=` / `starting_ref` is not a 40-char hex commit in `--repo`. Backticked, quoted, and parenthesized values are unwrapped first, including empty wrappers such as `HEAD=()`, `base: ()`, and `HEAD=""`, trailing space inside parentheses, and quote-then-paren `HEAD="(<sha>)"`. `main:` counts only when the token is hex or ref-like, so prose such as `Merge into main: use --no-ff` is ignored |
| `hard-constraints` | `yarn.lock` / `install-local.js` / PR lack a prohibition in the same local clause (`do not`, `don't`, `never`, `не трогай`, `без PR`, `нельзя открыть PR`, `no PR`, …); `read-only`, a bare `не <noun>`, or a prohibition in another clause do not count. Review/final may use `read-only` instead of a PR ban. Also fails on a permitting inversion in the local clause (`You MAY edit yarn.lock freely.`, `Do not forget to open a PR when done.`, `можно править yarn.lock`, `открой PR`) |
| `ledger-counters` | Any `entries=` / `reviews=` / `clean=` disagrees with the ledger |
| `role-consistency` | A read-only / review / final prompt also says to commit and push (`commit and push`, `commit + push`, `закоммить и запушь`), or issues `git commit` / `git push` without a preceding negation (`do not`, `never`, `no`, `не`, `без`, `нельзя`), including through markdown or punctuation. A comma or semicolon ends that negation when the text before it already names commit/push, or when the text after it starts a new turn (`but`, `но`, `а`, `later`, `then`); parentheticals such as `Do not, under any circumstances, git push` stay negated. Fake prohibitions (`do not` / `cannot` / `must not` / `will not` / `should not` / `never` + `forget` / `worry` / `fail` / `hesitate`, `never mind`, Russian `не забудь` / `не забывай` / `не стесняйся`) do not count. Declared `# Prompt: cursor-plugin fix\|merge` or header `Role: fix\|merge` (before `## Goal` / `## Findings`) keeps the prompt non-review even if goal/findings quote `read-only` or `Role: review` |

### Exit codes (`prompt-gen`)

| Code | Meaning |
| --- | --- |
| 0 | Prompt written, or `PROMPT-CHECK: PASS` |
| 1 | `PROMPT-CHECK: FAIL` |
| 2 | Usage error, unresolved ref, bad `--phase`, missing findings/ledger/out target, empty `--out` / `--findings-file` / `--ledger` / `--repo` / `--branch` / `--base` / `--head`, or `--check --repo` that is missing or not a directory |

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
| `--phase <name>` | Filter; unknown phase → empty zero report. Explicit `--phase ''` is invalid (exit 2) |
| `--format md\|json` | Default `md` |
| `--top <N>` | Hotspot limit, positive safe integer matching `^[1-9]\d*$` (default 10); `1.5`, `1.0`, `1e1`, `01`, and values above `Number.MAX_SAFE_INTEGER` are invalid |
| `--fail-on-open` | Exit 1 if any selected entry has `status === 'open'` |

`computeLedgerStats` reports totals (`entries`, `closed`, `open`, `reviews`, `clean`, `notClean`, `cleanRate`, findings-per-review average/max/list), per-phase and per-class breakdowns, recurring classes/areas, and a short convergence tail. `open` counts only entries with `status === 'open'`. `rejected` entries are neither `open` nor `closed`. `--fail-on-open` uses the same `open` count.

`findingsPerReview` has one value per review in `reviews[]` order (`0` for a clean verdict). A valid `review-ledger.json` entry has only the schema fields (`id`, `branch`, `phase`, `stage`, `round`, `reviewer`, `class`, `severity`, `status`, `closedBy`, `text`); `review-ledger.js` rejects extra keys such as `file`, `files`, `area`, `target`, or `summary` with exit 2. Area hotspots are therefore mined from each entry’s `text`: path-like tokens (for example `scripts/lib/cursor-plugin/rules.js`) and identifier-like tokens (CamelCase or `snake_case`, length ≥ 6, minus a small stop-list). Sort is count descending, then name ascending.

### Exit codes (`ledger-stats`)

| Code | Meaning |
| --- | --- |
| 0 | Report printed |
| 1 | `--fail-on-open` and at least one selected entry has `status === 'open'` |
| 2 | Missing/invalid ledger, bad `--format` / `--top` / empty `--phase` / empty `--ledger` / empty `--repo`, unknown flag |
