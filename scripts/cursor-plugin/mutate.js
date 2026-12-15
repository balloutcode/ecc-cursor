#!/usr/bin/env node
'use strict';

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const { generateMutants, OPS } = require('../lib/cursor-plugin/mutate');

const TIMEOUT_MS = Number(process.env.ECC_MUTATE_TIMEOUT_MS) || 20000;

function die(msg) {
  process.stderr.write(msg + '\n');
  process.exit(2);
}

function splitComma(spec) {
  const parts = String(spec || '').split(',');
  const out = [];
  for (let i = 0; i < parts.length; i = i + 1) {
    let p = parts[i];
    while (p[0] === ' ' || p[0] === '\t') p = p.slice(1);
    while (p[p.length - 1] === ' ' || p[p.length - 1] === '\t') p = p.slice(0, p.length - 1);
    if (p) out.push(p);
  }
  return out;
}

function blankProof(s) {
  if (typeof s !== 'string' || !s.length) return 1;
  for (let i = 0; i < s.length; i = i + 1) {
    if (s[i] !== ' ' && s[i] !== '\t' && s[i] !== '\n' && s[i] !== '\r') return 0;
  }
  return 1;
}

function parseArgs(argv) {
  const out = { list: 0, base: '', files: [], tests: '', only: null, allow: '' };
  for (let i = 0; i < argv.length; i = i + 1) {
    const a = argv[i];
    if (a === '--list') out.list = 1;
    else if (a === '--base' || a === '--files' || a === '--tests' || a === '--only' || a === '--allow') {
      i = i + 1;
      const val = argv[i] || '';
      if (a === '--base') out.base = val;
      else if (a === '--files') out.files = splitComma(val);
      else if (a === '--tests') out.tests = val;
      else if (a === '--only') out.only = splitComma(val);
      else out.allow = val;
    } else die('mutate: bad arg ' + a);
  }
  if (!out.base || !out.files.length) die('mutate: --base and --files are required');
  if (!out.list && !out.tests) die('mutate: --tests required');
  return out;
}

function addedLines(cwd, base, file) {
  const r = spawnSync('git', ['diff', '-U0', base, '--', file], { cwd, encoding: 'utf8' });
  if (r.error || (r.status !== 0 && r.status !== 1)) die('mutate: git diff failed');
  const rows = String(r.stdout || '').split('\n');
  const lines = [];
  let next = 0;
  let inHunk = 0;
  for (let i = 0; i < rows.length; i = i + 1) {
    const line = rows[i];
    if (line[0] === '@' && line[1] === '@') {
      const plus = line.indexOf('+');
      let n = 0;
      let j = plus + 1;
      while (line[j] >= '0' && line[j] <= '9') {
        n = n * 10 + (line.charCodeAt(j) - 48);
        j = j + 1;
      }
      next = n;
      inHunk = 1;
      continue;
    }
    if (!inHunk) continue;
    if (line[0] === '+' && line[1] === '+' && line[2] === '+') continue;
    if (line[0] === '-' && line[1] === '-' && line[2] === '-') continue;
    if (line[0] === '+') {
      lines.push(next);
      next = next + 1;
      continue;
    }
    if (line[0] === '-' || line[0] === '\\') continue;
    next = next + 1;
  }
  return lines;
}

function loadAllow(file) {
  if (!file) return new Map();
  let data;
  try {
    data = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (err) {
    die('mutate: bad allowlist');
  }
  if (!Array.isArray(data)) die('mutate: bad allowlist');
  const map = new Map();
  for (let i = 0; i < data.length; i = i + 1) {
    const ent = data[i];
    if (!ent || typeof ent.id !== 'string' || blankProof(ent.proof)) die('mutate: bad allowlist: proof required');
    map.set(ent.id, ent.proof);
  }
  return map;
}

function expandTests(spec, cwd) {
  const parts = splitComma(spec);
  const out = [];
  for (let i = 0; i < parts.length; i = i + 1) {
    const p = parts[i];
    if (p.indexOf('*') >= 0 || p.indexOf('?') >= 0) {
      const matches = fs.globSync(p, { cwd });
      for (let j = 0; j < matches.length; j = j + 1) out.push(matches[j]);
    } else out.push(p);
  }
  return out;
}

function snapBuild(cwd) {
  const build = path.join(cwd, 'build');
  const exists = fs.existsSync(build);
  const snap = path.join('/tmp', 'ecc-mutate-' + process.pid + '-' + Date.now());
  fs.mkdirSync(snap, { recursive: true });
  if (exists) fs.cpSync(build, path.join(snap, 'build'), { recursive: true });
  return { cwd, build, exists, snap };
}

function restoreBuild(info) {
  fs.rmSync(info.build, { recursive: true, force: true });
  if (info.exists) fs.cpSync(path.join(info.snap, 'build'), info.build, { recursive: true });
}

function buildSame(info) {
  const has = fs.existsSync(info.build);
  if (!info.exists) return has ? 0 : 1;
  if (!has) return 0;
  const r = spawnSync('diff', ['-rq', path.join(info.snap, 'build'), info.build], { encoding: 'utf8' });
  return r.status === 0 ? 1 : 0;
}

function exitCode(r) {
  if (r.error && r.error.code === 'ETIMEDOUT') return 124;
  if (r.signal) return 128;
  return r.status;
}

function runNodeGroup(args, opts) {
  const killer = "process.on('SIGTERM',()=>{try{process.kill(-process.pid,'SIGKILL')}catch(e){}process.exit(124)});";
  const launch = "const {spawn}=require('child_process');const c=spawn(process.execPath,process.argv.slice(1),{stdio:'inherit'});c.on('exit',(code)=>process.exit(code==null?128:code));";
  return spawnSync('setsid', [process.execPath, '-e', killer + launch, '--'].concat(args), {
    cwd: opts.cwd,
    env: opts.env,
    encoding: 'utf8',
    timeout: opts.timeout,
    killSignal: 'SIGTERM',
  });
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  const cwd = process.cwd();
  for (let i = 0; i < args.files.length; i = i + 1) {
    const abs = path.resolve(cwd, args.files[i]);
    if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) die('mutate: no such file: ' + args.files[i]);
  }
  const allow = loadAllow(args.allow ? path.resolve(cwd, args.allow) : '');
  const mutants = [];
  for (let i = 0; i < args.files.length; i = i + 1) {
    const file = args.files[i];
    const abs = path.resolve(cwd, file);
    const lines = addedLines(cwd, args.base, file);
    let batch;
    try {
      batch = generateMutants(fs.readFileSync(abs, 'utf8'), { lines, file, only: args.only });
    } catch (err) {
      die(String(err && err.message ? err.message : err).split('\n')[0]);
    }
    for (let j = 0; j < batch.length; j = j + 1) mutants.push({ abs, mutant: batch[j] });
  }
  const known = new Set();
  let collapsed = 0;
  for (let i = 0; i < mutants.length; i = i + 1) {
    const ids = mutants[i].mutant.ids;
    collapsed = collapsed + ids.length - 1;
    for (let j = 0; j < ids.length; j = j + 1) known.add(ids[j]);
  }
  const allowIds = Array.from(allow.keys());
  for (let i = 0; i < allowIds.length; i = i + 1) {
    if (!known.has(allowIds[i])) process.stdout.write('stale allow: ' + allowIds[i] + '\n');
  }
  if (args.list) {
    for (let i = 0; i < mutants.length; i = i + 1) {
      const m = mutants[i].mutant;
      process.stdout.write('LIST | ' + m.id + ' | ' + m.file + ':' + m.line + ' | ' + m.op + ' | ' + m.replacement + '\n');
    }
    process.stdout.write('mutants=' + mutants.length + ' collapsed=' + collapsed + '\n');
    process.exit(0);
  }
  const tests = expandTests(args.tests, cwd);
  const info = snapBuild(cwd);
  const tally = { killed: 0, survived: 0, syntax: 0, allowed: 0 };
  const byOp = Object.create(null);
  function bump(op, key) {
    if (!byOp[op]) byOp[op] = { killed: 0, survived: 0, syntax: 0, allowed: 0 };
    byOp[op][key] = byOp[op][key] + 1;
    tally[key] = tally[key] + 1;
  }
  let treeOk = 1;
  try {
    for (let i = 0; i < mutants.length; i = i + 1) {
      const item = mutants[i];
      const m = item.mutant;
      let allowed = 0;
      for (let j = 0; j < m.ids.length; j = j + 1) if (allow.has(m.ids[j])) allowed = 1;
      const extra = m.ids.length > 1 ? ' collapsed=' + m.ids.length : '';
      if (allowed) {
        process.stdout.write('ALLOWED | ' + m.id + ' | ' + m.file + ':' + m.line + ' | exit 0' + extra + '\n');
        bump(m.op, 'allowed');
        continue;
      }
      const original = fs.readFileSync(item.abs);
      let status = 'KILLED';
      let code = 1;
      try {
        fs.writeFileSync(item.abs, m.mutatedSource);
        const check = spawnSync(process.execPath, ['--check', item.abs], { cwd, encoding: 'utf8' });
        restoreBuild(info);
        if (check.status !== 0) {
          status = 'SYNTAX';
          code = check.status == null ? 1 : check.status;
        } else {
          const ran = runNodeGroup(['--test'].concat(tests), { cwd, timeout: TIMEOUT_MS });
          code = exitCode(ran);
          status = code === 0 ? 'SURVIVED' : 'KILLED';
        }
      } finally {
        fs.writeFileSync(item.abs, original);
        restoreBuild(info);
      }
      process.stdout.write(status + ' | ' + m.id + ' | ' + m.file + ':' + m.line + ' | exit ' + code + extra + '\n');
      bump(m.op, status === 'SYNTAX' ? 'syntax' : status === 'SURVIVED' ? 'survived' : 'killed');
    }
    const diff = spawnSync('git', ['diff', '--quiet'], { cwd });
    if (diff.status !== 0 || !buildSame(info)) treeOk = 0;
  } finally {
    fs.rmSync(info.snap, { recursive: true, force: true });
  }
  process.stdout.write(
    'mutants=' + mutants.length +
    ' killed=' + tally.killed +
    ' survived=' + tally.survived +
    ' syntax=' + tally.syntax +
    ' allowed=' + tally.allowed +
    ' collapsed=' + collapsed + '\n'
  );
  for (let i = 0; i < OPS.length; i = i + 1) {
    const op = OPS[i];
    const c = byOp[op];
    if (!c) continue;
    process.stdout.write(op + ' killed=' + c.killed + ' survived=' + c.survived + ' syntax=' + c.syntax + ' allowed=' + c.allowed + '\n');
  }
  if (!treeOk) {
    process.stderr.write('mutate: tree not restored\n');
    process.exit(2);
  }
  process.exit(tally.survived ? 1 : 0);
}

if (require.main === module) main();

module.exports = { TIMEOUT_MS, main };
