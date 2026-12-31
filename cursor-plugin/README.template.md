# ecc-cursor

ECC as a native Grok Build plugin: agents, skills,
commands, rules, hooks, and memory workflows, built from the upstream ECC
sources by the fork's builder. This package is generated — do not edit it
directly; change the sources in `balloutcode/ecc-cursor` and rebuild.

## Contents

- {{RULES_COUNT}} rules (language and common coding standards)
- {{AGENTS_COUNT}} agents (ecc-planner, ecc-code-reviewer, ecc-tdd-guide, ecc-security-reviewer, ...)
- {{SKILLS_COUNT}} skills (workflow and domain knowledge)
- {{COMMANDS_TOTAL}} commands ({{COMMANDS_UPSTREAM}} upstream + {{COMMANDS_OVERRIDES}} legacy shims pointing at canonical skills)
- Native Grok Build hooks (`hooks/hooks.json`) dispatched by `hooks/run.js`
- Runtime scripts required by the components above (require-closure)

## Install

- Local development: from a clone of the ecc-cursor fork, run the install-local
  Node program (documented in
  https://github.com/balloutcode/ecc-cursor/blob/main/docs/cursor-plugin/VERIFY.md),
  then Restart Grok Build, or run Developer: Reload Window. That program is a fork tool; it is not
  part of the installed plugin.
- From GitHub (release branch): Customize -> Plugins -> From GitHub Repository
  -> `https://github.com/balloutcode/ecc-cursor` (phase 8).

## Requirements

- Node.js >= 18 in PATH (plugin runtime scripts run through node; no bash on Windows).

## License

MIT. Upstream ECC (c) Affaan Mustafa; see LICENSE.
