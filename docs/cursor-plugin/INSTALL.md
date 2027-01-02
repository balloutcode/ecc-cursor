# Install Everything Grok Build

Plugin id: `everything-grok-build`. Display name: Everything Grok Build.
Version: 1.0.2. Source factory:
https://github.com/balloutcode/ecc-cursor.
Distribution repository:
https://github.com/balloutcode/everything-grok-build.

Runtime hook and CLv2 state live under `~/.cursor/egb/`.

## Local install (works today)

These steps are for a developer machine. Do not run the local installer
from the cloud agent environment.

1. Clone https://github.com/balloutcode/ecc-cursor.
2. From the clone, run `node scripts/cursor-plugin/build.js`.
3. Run `node scripts/cursor-plugin/validate.js`.
4. Copy `build/cursor-plugin/everything-grok-build/` to
   `~/.cursor/plugins/local/everything-grok-build/`.
5. Restart Grok Build, or run Developer: Reload Window.
6. Open Customize and confirm Everything Grok Build is listed.

On a local machine you can also run `node scripts/cursor-plugin/install-local.js`
to perform that copy. Cloud agents must not execute it.

## Marketplace / GitHub Repository import

Publish the built `build/cursor-plugin/everything-grok-build/` bundle to
https://github.com/balloutcode/everything-grok-build or another distribution
branch or repository that contains
`.cursor-plugin/marketplace.json` (or a root `.cursor-plugin/plugin.json`),
then import that published source in Grok Build.

The built bundle includes `.cursor-plugin/marketplace.json` with
`plugins[0].source` set to `.`, so
https://github.com/balloutcode/everything-grok-build works both as a local
install and as a From GitHub Repository import.

This source repository does not ship a root `.cursor-plugin/marketplace.json`,
and `build/` is gitignored, so importing
https://github.com/balloutcode/ecc-cursor directly is not the install path
today.

## Variables

`.cursor-plugin/plugin.json` declares `variables` per the official plugin
manifest schema. Team Marketplace admins set those values in
Dashboard → Plugins & MCPs → Configure variables.

Local hook and CLv2 runtime reads `EGB_HOOK_PROFILE`, `EGB_DISABLED_HOOKS`,
`EGB_CLV2_MIN_TURNS`, and `EGB_CLV2_MIN_MINUTES` from environment variables.
When an `EGB_*` variable is unset, the matching legacy `ECC_*` variable is used.

## Submission checklist

Use this list when submitting the 1.0.2 plugin for review:

- `.cursor-plugin/plugin.json` validates against the official plugin schema
  (`additionalProperties: false`)
- `name` is `everything-grok-build` (lowercase kebab-case)
- `displayName` is Everything Grok Build
- `version` is `1.0.2`
- `.cursor-plugin/marketplace.json` validates against
  `cursor-plugin/schemas/marketplace.schema.json` (`additionalProperties: false`)
- `description`, `author.name`, `license`, and `repository` are present
- Component paths are relative and exist
- `README.md` documents usage, counts, and configuration
- Logo `assets/logo.svg` is committed and referenced by relative path
- No secrets in the plugin tree
- Plugin tested locally after Restart Grok Build, or Developer: Reload Window

See also [RELEASE-NOTES.md](RELEASE-NOTES.md) and [DIFFERENCES.md](DIFFERENCES.md).
