#!/usr/bin/env node
'use strict';

/**
 * Pure-Node CLv2 CLI for /instinct-status, /instinct-export, /instinct-import,
 * /evolve, and /learn. Writes only under the agent data home.
 */

const fs = require('fs');
const path = require('path');
const store = require('./clv2-store');

function usage() {
  return [
    'Usage: node clv2-cli.js <status|export|import|evolve|learn> [options]',
    '  status',
    '  export',
    '  import --in <file>',
    '  evolve',
    '  learn --id <id> --action <text> [--trigger <text>] [--confidence <n>] [--scope project|global]',
    '  --help, -h    Show this help and exit 0',
    '',
    'Examples:',
    '  node clv2-cli.js status',
    '  node clv2-cli.js learn --id prefer-small-diffs --action "Keep patches small." --confidence 0.8',
    '  node clv2-cli.js export',
    '  node clv2-cli.js import --in ./instincts.json',
    '  node clv2-cli.js evolve',
  ].join('\n');
}

function wantsHelp(argv) {
  return argv.includes('--help') || argv.includes('-h');
}

function parseArgs(argv) {
  const out = { _: [] };
  for (let i = 0; i < argv.length; i += 1) {
    const tok = argv[i];
    if (tok === '--in' || tok === '--id' || tok === '--action' || tok === '--trigger'
      || tok === '--confidence' || tok === '--scope' || tok === '--project') {
      out[tok.slice(2)] = argv[i + 1];
      i += 1;
      continue;
    }
    out._.push(tok);
  }
  return out;
}

function projectDir(env, args) {
  return args.project || env.CURSOR_PROJECT_DIR || process.cwd();
}

function readImportFile(file) {
  const resolved = path.resolve(String(file || ''));
  const st = fs.lstatSync(resolved);
  if (st.isSymbolicLink() || !st.isFile()) {
    throw new Error('import path must be a regular file');
  }
  if (st.size > store.MAX_IMPORT_BYTES) {
    throw new Error('payload too large');
  }
  return fs.readFileSync(resolved, 'utf8');
}

function run(argv, env = process.env) {
  if (wantsHelp(argv)) return { ok: true, help: true, text: usage() };
  const args = parseArgs(argv);
  const cmd = args._[0] || 'status';
  const project = projectDir(env, args);
  if (cmd === 'status') {
    const listed = store.listInstincts(env, project);
    return {
      ok: true,
      project: listed.project,
      global: listed.global,
      counts: { project: listed.project.length, global: listed.global.length },
    };
  }
  if (cmd === 'export') {
    return { ok: true, ...store.exportInstincts(env, project) };
  }
  if (cmd === 'import') {
    if (!args.in) return { ok: false, error: 'import requires --in <file>' };
    const raw = readImportFile(args.in);
    return store.importInstincts(env, raw, project);
  }
  if (cmd === 'evolve') {
    return { ok: true, summary: store.evolveInstincts(env, project) };
  }
  if (cmd === 'learn') {
    const confidence = args.confidence === undefined
      ? undefined
      : store.parseFiniteNumber(args.confidence);
    if (args.confidence !== undefined && confidence == null) {
      return { ok: false, error: 'invalid --confidence' };
    }
    const saved = store.upsertInstinct(env, {
      id: args.id,
      trigger: args.trigger || 'explicit learn',
      action: args.action,
      confidence,
      scope: args.scope === 'global' ? 'global' : 'project',
      source: 'learn',
      domain: 'workflow',
    }, project);
    if (!saved) return { ok: false, error: 'invalid instinct' };
    return { ok: true, instinct: saved };
  }
  return { ok: false, error: usage() };
}

function main() {
  try {
    const result = run(process.argv.slice(2), process.env);
    if (result && result.help) {
      process.stdout.write(`${result.text}\n`);
      process.exit(0);
    }
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    process.exit(result && result.ok === false ? 1 : 0);
  } catch (err) {
    process.stdout.write(`${JSON.stringify({ ok: false, error: String(err && err.message ? err.message : err) })}\n`);
    process.exit(1);
  }
}

if (require.main === module) main();

module.exports = { run, parseArgs, usage };
