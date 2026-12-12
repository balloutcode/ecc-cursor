# ecc-cursor

ECC as a native Grok Build plugin: agents, skills,
commands, rules, and memory workflows, built from the upstream ECC
sources by the fork's builder. Hooks land in phase 6 and are not active
in this build. This package is generated — do not edit it
directly; change the sources in `balloutcode/ecc-cursor` and rebuild.

## Contents

- 121 rules (language and common coding standards)
- 72 agents (ecc-planner, ecc-code-reviewer, ecc-tdd-guide, ecc-security-reviewer, ...)
- 321 skills (workflow and domain knowledge)
- 110 commands (98 upstream + 12 legacy shims pointing at canonical skills)
- Runtime scripts required by the components above (require-closure)

## Install

- Local development: from a checkout of the fork, run the install-local
  Node program (documented in docs/cursor-plugin/VERIFY.md), then fully quit
  and reopen Cursor. That program is a fork tool; it is not part of the
  installed plugin.
- From GitHub (release branch): Customize -> Plugins -> From GitHub Repository
  -> `https://github.com/balloutcode/ecc-cursor` (phase 8).

## Requirements

- Node.js >= 18 in PATH (runtime scripts and future hook entry points run through node; no bash on Windows).

## License

MIT. Upstream ECC (c) Affaan Mustafa; see LICENSE.
