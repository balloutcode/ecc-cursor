# Install Everything Grok Build

Plugin id: `everything-grok-build`. Display name: Everything Grok Build.
Version: 1.0.0. Source repository (until rename):
https://github.com/balloutcode/ecc-cursor.

Runtime hook and CLv2 state stay under `~/.cursor/ecc/`.

## Local development (clone)

These steps are for a developer machine. Do not run the local installer
from the cloud agent environment.

1. Clone https://github.com/balloutcode/ecc-cursor.
2. From the clone, run `node scripts/cursor-plugin/build.js`.
3. Run `node scripts/cursor-plugin/validate.js`.
4. Copy `build/cursor-plugin/everything-grok-build/` into
   `~/.cursor/plugins/local/` so Grok Build can load the plugin.
5. Restart Grok Build, or run Developer: Reload Window.
6. Open Customize and confirm Everything Grok Build is listed.

The fork also ships `scripts/cursor-plugin/install-local.js` for that copy
step on a local machine. Cloud agents must not execute it.

## From GitHub

Customize → Plugins → From GitHub Repository →
`https://github.com/balloutcode/ecc-cursor`.

## Variables

Open Dashboard → Plugins & MCPs → Configure variables and set
`ECC_HOOK_PROFILE`, `ECC_DISABLED_HOOKS`, `ECC_CLV2_MIN_TURNS`, and
`ECC_CLV2_MIN_MINUTES` when you need a non-default hook profile or CLv2
cadence.

## Marketplace submission checklist

Use this list when submitting the 1.0.0 plugin for review:

- `.cursor-plugin/plugin.json` validates against the official plugin schema
  (`additionalProperties: false`)
- `name` is `everything-grok-build` (lowercase kebab-case)
- `displayName` is Everything Grok Build
- `version` is `1.0.0`
- `description`, `author.name`, `license`, and `repository` are present
- Component paths are relative and exist
- `README.md` documents usage, counts, and configuration
- Logo `assets/logo.svg` is committed and referenced by relative path
- No secrets in the plugin tree
- Plugin tested locally after Restart Grok Build, or Developer: Reload Window

See also [RELEASE-NOTES.md](RELEASE-NOTES.md) and [DIFFERENCES.md](DIFFERENCES.md).
