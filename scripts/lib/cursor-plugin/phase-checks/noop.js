'use strict';

/**
 * Example phase check module (not wired into any phase profile).
 *
 * Real scanners land in later branches. A profile would reference this as:
 *   { "id": "noop", "module": "noop" }
 * which loads scripts/lib/cursor-plugin/phase-checks/noop.js
 *
 * Contract: export run(ctx) => { ok: boolean, details: string }
 * ctx includes repoRoot, base, phaseId, phaseProfile, baseline, args.
 */

function run(_ctx) {
  return { ok: true, details: 'noop example (not attached to a profile)' };
}

module.exports = { run };
