#!/usr/bin/env node
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const { generateMutants, OPS, same } = require('../lib/cursor-plugin/mutate');

function tmpRoot() {
  return os.tmpdir();
}

const TIMEOUT_MS = Number(process.env.ECC_MUTATE_TIMEOUT_MS) || 20000;
const DIE = { mutateDie: 1 };

function die(msg) {
  process.stderr.write(msg + '\n');
  process.exitCode = 2;
  throw DIE;
}

function globMeta(p) {
  for (let i = 0; i < p.length; i = i + 1) {
    const c = p[i];
    if (same(c, '*') || same(c, '?') || same(c, '[') || same(c, ']')) return 1;
  }
  return 0;
}

function requireTestFiles(cwd, tests) {
  if (!tests.length) die('mutate: --tests required');
  for (let i = 0; i < tests.length; i = i + 1) {
    const p = tests[i];
    const abs = path.resolve(cwd, p);
    if (globMeta(p) || !fs.existsSync(abs) || !fs.statSync(abs).isFile()) {
      die('mutate: --tests path must be an existing file: ' + p);
    }
  }
}

function tapCount(r) {
  const text = String((r && r.stdout) || '') + '\n' + String((r && r.stderr) || '');
  const hash = /(?:^|\n)# tests (\d+)\b/.exec(text);
  if (hash) return Number(hash[1]);
  const spec = /(?:^|\n)ℹ tests (\d+)\b/.exec(text);
  if (spec) return Number(spec[1]);
  return -1;
}

function emptyTestFile(cwd, p) {
  let src = '';
  try {
    src = fs.readFileSync(path.resolve(cwd, p), 'utf8');
  } catch (err) {
    return 1;
  }
  return blankProof(src);
}

function allEmptyTests(cwd, tests) {
  if (!tests.length) return 1;
  for (let i = 0; i < tests.length; i = i + 1) {
    if (!emptyTestFile(cwd, tests[i])) return 0;
  }
  return 1;
}

function baselineRanNone(cwd, r, tests) {
  if (allEmptyTests(cwd, tests)) return 1;
  const n = tapCount(r);
  if (same(n, 0)) return 1;
  return 0;
}

function splitComma(spec) {
  const parts = String(spec || '').split(',');
  const out = [];
  for (let i = 0; i < parts.length; i = i + 1) {
    let p = parts[i];
    while (same(p[0], ' ') || same(p[0], '\t')) p = p.slice(1);
    while (same(p[p.length - 1], ' ') || same(p[p.length - 1], '\t')) p = p.slice(0, p.length - 1);
    if (p) out.push(p);
  }
  return out;
}

function blankProof(s) {
  if (!same(typeof s, 'string') || !s.length) return 1;
  for (let i = 0; i < s.length; i = i + 1) {
    if (!same(s[i], ' ') && !same(s[i], '\t') && !same(s[i], '\n') && !same(s[i], '\r')) return 0;
  }
  return 1;
}

function parseArgs(argv) {
  const out = { list: 0, base: '', files: [], tests: '', only: null, allow: '' };
  for (let i = 0; i < argv.length; i = i + 1) {
    const a = argv[i];
    if (same(a, '--list')) out.list = 1;
    else if (same(a, '--base') || same(a, '--files') || same(a, '--tests') || same(a, '--only') || same(a, '--allow')) {
      i = i + 1;
      const val = argv[i] || '';
      if (same(a, '--base')) out.base = val;
      else if (same(a, '--files')) out.files = splitComma(val);
      else if (same(a, '--tests')) out.tests = val;
      else if (same(a, '--only')) out.only = splitComma(val);
      else out.allow = val;
    } else die('mutate: bad arg ' + a);
  }
  if (!out.base || !out.files.length) die('mutate: --base and --files are required');
  if (!out.list && !out.tests) die('mutate: --tests required');
  if (out.only) {
    if (!out.only.length) die('mutate: --only requires at least one operator');
    for (let i = 0; i < out.only.length; i = i + 1) {
      if (OPS.indexOf(out.only[i]) < 0) die('mutate: unknown operator: ' + out.only[i]);
    }
  }
  return out;
}

function addedLines(cwd, base, file) {
  const r = spawnSync('git', ['-c', 'core.fsmonitor=false', 'diff', '-U0', base, '--', file], { cwd, encoding: 'utf8' });
  if (r.error || (!same(r.status, 0) && !same(r.status, 1))) die('mutate: git diff failed');
  const rows = String(r.stdout || '').split('\n');
  const lines = [];
  let next = 0;
  let inHunk = 0;
  for (let i = 0; i < rows.length; i = i + 1) {
    const line = rows[i];
    if (same(line[0], '@') && same(line[1], '@')) {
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
    if (same(line[0], '+')) {
      lines.push(next);
      next = next + 1;
      continue;
    }
    if (same(line[0], '-') || same(line[0], '\\')) continue;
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
    if (!ent || !same(typeof ent.id, 'string') || blankProof(ent.proof)) die('mutate: bad allowlist: proof required');
    map.set(ent.id, ent.proof);
  }
  return map;
}

function snapBuild(cwd) {
  const build = path.join(cwd, 'build');
  const exists = fs.existsSync(build);
  const snap = path.join(tmpRoot(), 'ecc-mutate-' + process.pid + '-' + Date.now());
  fs.mkdirSync(snap, { recursive: true });
  if (exists) fs.cpSync(build, path.join(snap, 'build'), { recursive: true });
  return { cwd, build, exists, snap };
}

function restoreBuild(info) {
  fs.rmSync(info.build, { recursive: true, force: true });
  if (info.exists) fs.cpSync(path.join(info.snap, 'build'), info.build, { recursive: true });
}

function listTree(root, prefix, out) {
  let names;
  try {
    names = fs.readdirSync(root);
  } catch (err) {
    out.push({ rel: prefix, err: 1 });
    return;
  }
  for (let i = 0; i < names.length; i = i + 1) {
    const rel = prefix ? prefix + '/' + names[i] : names[i];
    const full = path.join(root, names[i]);
    let st;
    try {
      st = fs.lstatSync(full);
    } catch (err) {
      out.push({ rel, err: 1 });
      continue;
    }
    if (st.isSymbolicLink()) {
      try {
        out.push({ rel, link: fs.readlinkSync(full) });
      } catch (err) {
        out.push({ rel, err: 1 });
      }
    } else if (st.isDirectory()) listTree(full, rel, out);
    else if (st.isFile()) {
      try {
        out.push({ rel, file: fs.readFileSync(full) });
      } catch (err) {
        out.push({ rel, err: 1 });
      }
    } else out.push({ rel, other: 1 });
  }
}

function buildSame(info) {
  const has = fs.existsSync(info.build);
  if (!info.exists) return has ? 0 : 1;
  if (!has) return 0;
  const a = [];
  const b = [];
  listTree(path.join(info.snap, 'build'), '', a);
  listTree(info.build, '', b);
  if (!same(a.length, b.length)) return 0;
  for (let i = 0; i < a.length; i = i + 1) {
    if (!same(a[i].rel, b[i].rel)) return 0;
    if (a[i].err || b[i].err || a[i].other || b[i].other) return 0;
    if (!same(a[i].link || '', b[i].link || '')) return 0;
    if (a[i].file || b[i].file) {
      if (!a[i].file || !b[i].file || !a[i].file.equals(b[i].file)) return 0;
    }
  }
  return 1;
}

function pidAlive(pid) {
  if (!same(typeof pid, 'number')) return 1;
  try {
    process.kill(pid, 0);
    return 1;
  } catch (err) {
    return same(err.code, 'ESRCH') ? 0 : 1;
  }
}

function removeTemp(full) {
  let st;
  try {
    st = fs.lstatSync(full);
  } catch (err) {
    return;
  }
  try {
    if (st.isSymbolicLink()) fs.unlinkSync(full);
    else fs.rmSync(full, { recursive: true, force: true });
  } catch (err) { /* already gone */ }
}

function repoBusy(dir) {
  let procs;
  try {
    procs = fs.readdirSync('/proc');
  } catch (err) {
    return 1;
  }
  const nested = dir + path.sep;
  for (let i = 0; i < procs.length; i = i + 1) {
    const name = procs[i];
    if (name[0] < '1' || name[0] > '9') continue;
    let cwd = '';
    try {
      cwd = fs.readlinkSync('/proc/' + name + '/cwd');
    } catch (err) {
      continue;
    }
    if (same(cwd, dir) || same(cwd.indexOf(nested), 0)) return 1;
  }
  return 0;
}

function reapMutateTemps() {
  const root = tmpRoot();
  let names;
  try {
    names = fs.readdirSync(root);
  } catch (err) {
    return;
  }
  for (let i = 0; i < names.length; i = i + 1) {
    const name = names[i];
    const snap = /^ecc-mutate-(\d+)-/.exec(name);
    if (snap) {
      if (!pidAlive(Number(snap[1]))) removeTemp(path.join(root, name));
      continue;
    }
    if (!same(name.indexOf('ecc-mutate-repo-'), 0)) continue;
    const full = path.join(root, name);
    if (!repoBusy(full)) removeTemp(full);
  }
}

function childEnv(src) {
  const env = Object.assign({}, src || process.env);
  delete env.NODE_TEST_CONTEXT;
  return env;
}

function setsidAvailable() {
  const r = spawnSync('setsid', ['true'], { encoding: 'utf8' });
  if (r.error && same(r.error.code, 'ENOENT')) return 0;
  return 1;
}

let setsidKnown = -1;
function canSetsid() {
  if (setsidKnown < 0) setsidKnown = setsidAvailable();
  return setsidKnown;
}

function syntaxCode(status) {
  if (status == null) return 1;
  return status;
}

function classifyRun(r) {
  if (r && r.error && same(r.error.code, 'ETIMEDOUT')) return { status: 'KILLED', code: 124 };
  if (!r || r.signal || r.status == null) return { status: 'SURVIVED', code: 'null' };
  if (same(r.status, 0)) return { status: 'SURVIVED', code: 0 };
  return { status: 'KILLED', code: r.status };
}

function runNode(args, opts) {
  const env = childEnv(opts.env);
  const treeKill = "function kids(p){try{return require('fs').readFileSync('/proc/'+p+'/task/'+p+'/children','utf8').trim().split(/\\s+/).filter(Boolean)}catch(e){return []}}"
    + "function tree(p,o){const c=kids(p);for(let i=0;i<c.length;i++){tree(c[i],o);o.push(c[i])}}";
  const launch = "const {spawn}=require('child_process');const c=spawn(process.execPath,process.argv.slice(1),{stdio:'inherit',env:process.env});c.on('exit',(code,sig)=>{if(sig){try{process.kill(process.pid,sig)}catch(e){}return}process.exit(code==null?1:code)});";
  const common = {
    cwd: opts.cwd,
    env,
    encoding: 'utf8',
    timeout: opts.timeout,
    killSignal: 'SIGTERM',
    stdio: ['ignore', 'pipe', 'pipe'],
  };
  if (canSetsid()) {
    const killer = treeKill + "process.on('SIGTERM',()=>{const l=[];tree(process.pid,l);for(let i=l.length-1;i>=0;i--){try{process.kill(Number(l[i]),'SIGKILL')}catch(e){}}try{process.kill(-process.pid,'SIGKILL')}catch(e){}process.exit(124)});";
    return spawnSync('setsid', [process.execPath, '-e', killer + launch, '--'].concat(args), common);
  }
  const killer = treeKill + "process.on('SIGTERM',()=>{const l=[];tree(process.pid,l);for(let i=l.length-1;i>=0;i--){try{process.kill(Number(l[i]),'SIGKILL')}catch(e){}}process.exit(124)});";
  return spawnSync(process.execPath, ['-e', killer + launch, '--'].concat(args), common);
}

function main() {
  try {
    runMain();
  } catch (err) {
    if (err === DIE) return;
    throw err;
  }
}

function printHelp() {
  process.stdout.write(`Usage: node scripts/cursor-plugin/mutate.js --base <ref> --files <paths> --tests <files>

Run mutation tests against changed cursor-plugin scripts.

Options:
  --base <ref>     Diff base
  --files <paths>  Comma-separated files to mutate
  --tests <files>  Comma-separated test files
  --list           List mutants without running tests
  --only <ops>     Restrict mutation operators
  --allow <file>   Equivalent-mutant allowlist
  -h, --help       Show this help

Examples:
  node scripts/cursor-plugin/mutate.js --base origin/main --files scripts/cursor-plugin/validate.js --tests tests/cursor-plugin/packaging.test.js
  node scripts/cursor-plugin/mutate.js --base origin/main --files scripts/lib/cursor-plugin/plugin-schema.js --list
`);
}

function runMain() {
  const argv = process.argv.slice(2);
  if (argv.includes('--help') || argv.includes('-h')) {
    printHelp();
    process.exitCode = 0;
    return;
  }
  const args = parseArgs(argv);
  const cwd = process.cwd();
  reapMutateTemps();
  for (let i = 0; i < args.files.length; i = i + 1) {
    const abs = path.resolve(cwd, args.files[i]);
    if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) die('mutate: no such file: ' + args.files[i]);
  }
  const allowFile = args.allow
    ? path.resolve(cwd, args.allow)
    : path.join(__dirname, '..', '..', 'cursor-plugin', 'maps', 'equivalent-mutants.json');
  const allow = loadAllow(!args.allow && !fs.existsSync(allowFile) ? '' : allowFile);
  const mutants = [];
  const known = new Set();
  for (let i = 0; i < args.files.length; i = i + 1) {
    const file = args.files[i];
    const abs = path.resolve(cwd, file);
    const lines = addedLines(cwd, args.base, file);
    let batch;
    let allBatch;
    try {
      const src = fs.readFileSync(abs, 'utf8');
      allBatch = generateMutants(src, { lines, file });
      batch = args.only ? generateMutants(src, { lines, file, only: args.only }) : allBatch;
    } catch (err) {
      die(String(err && err.message ? err.message : err).split('\n')[0]);
    }
    for (let j = 0; j < allBatch.length; j = j + 1) {
      const ids = allBatch[j].ids;
      for (let k = 0; k < ids.length; k = k + 1) known.add(ids[k]);
    }
    for (let j = 0; j < batch.length; j = j + 1) mutants.push({ abs, mutant: batch[j] });
  }
  let collapsed = 0;
  for (let i = 0; i < mutants.length; i = i + 1) {
    const ids = mutants[i].mutant.ids;
    collapsed = collapsed + ids.length - 1;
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
    reapMutateTemps();
    process.exitCode = 0;
    return;
  }
  const tests = splitComma(args.tests);
  requireTestFiles(cwd, tests);
  const info = snapBuild(cwd);
  const tally = { killed: 0, survived: 0, syntax: 0, allowed: 0 };
  const byOp = Object.create(null);
  function bump(op, key) {
    if (!byOp[op]) byOp[op] = { killed: 0, survived: 0, syntax: 0, allowed: 0 };
    byOp[op][key] = byOp[op][key] + 1;
    tally[key] = tally[key] + 1;
  }
  let treeOk = 1;
  let baselineBad = 0;
  try {
    const baseRun = runNode(['--test'].concat(tests), { cwd, timeout: TIMEOUT_MS });
    restoreBuild(info);
    const baseOut = classifyRun(baseRun);
    if (!same(baseOut.status, 'SURVIVED') || !same(baseOut.code, 0)) baselineBad = 1;
    else if (baselineRanNone(cwd, baseRun, tests)) baselineBad = 2;
    else {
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
          if (!same(check.status, 0)) {
            status = 'SYNTAX';
            code = syntaxCode(check.status);
          } else {
            const ran = runNode(['--test'].concat(tests), { cwd, timeout: TIMEOUT_MS });
            const out = classifyRun(ran);
            code = out.code;
            status = out.status;
          }
        } finally {
          fs.writeFileSync(item.abs, original);
          restoreBuild(info);
          reapMutateTemps();
        }
        process.stdout.write(status + ' | ' + m.id + ' | ' + m.file + ':' + m.line + ' | exit ' + code + extra + '\n');
        bump(m.op, same(status, 'SYNTAX') ? 'syntax' : same(status, 'SURVIVED') ? 'survived' : 'killed');
      }
      const diff = spawnSync('git', ['-c', 'core.fsmonitor=false', 'diff', '--quiet'], { cwd });
      if (!same(diff.status, 0) || !buildSame(info)) treeOk = 0;
    }
  } finally {
    restoreBuild(info);
    fs.rmSync(info.snap, { recursive: true, force: true });
    reapMutateTemps();
  }
  if (same(baselineBad, 2)) die('mutate: baseline ran 0 tests');
  if (baselineBad) die('mutate: baseline tests failed');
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
    process.exitCode = 2;
    return;
  }
  process.exitCode = tally.survived ? 1 : 0;
}

if (same(require.main, module)) main();

module.exports = { TIMEOUT_MS, main, syntaxCode, classifyRun, blankProof };
