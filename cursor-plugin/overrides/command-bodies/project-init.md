---
description: Detect a project's stack and suggest which plugin skills, rules, and commands fit it. For general discovery use the ecc-guide skill or /ecc-guide command instead.
---

# /project-init

Read the project and recommend which skills, rules, and commands from this plugin to use. Do not write files until the user approves the recommendation.

## Detect

Read the project root and note stack evidence from:

- package manager files: `package.json`, `package-lock.json`, `pnpm-lock.yaml`, `yarn.lock`, `bun.lockb`
- language manifests: `pyproject.toml`, `requirements.txt`, `go.mod`, `Cargo.toml`, `pom.xml`, `build.gradle`, `build.gradle.kts`
- framework files: `next.config.*`, `vite.config.*`, `tailwind.config.*`, `Dockerfile`, `docker-compose.yml`

## Recommend

1. Name the stacks you found and the files that show them.
2. Suggest the smallest set of plugin skills, rules, and commands that fit those stacks.
3. Read `.cursor/hooks.json` when it exists and say what you would keep. A gitignored project `settings.local.json` is imported as third-party hooks when Third-Party Imports is on (the default). It is not the native `.cursor/hooks.json` schema. See [Third-party hooks](https://docs.grok.com/build/agents-window/reference/third-party-hooks).
4. Do not create or replace a project guidance file. Do not choose a harness by default.
5. Wait for approval before changing any project file.

## Report

1. detected stack evidence
2. suggested skills, rules, and commands
3. existing files you would keep
4. what you would change only if the user approves
