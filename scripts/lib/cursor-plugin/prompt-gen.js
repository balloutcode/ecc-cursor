'use strict';

/**
 * Deterministic cloud-agent prompt generator and linter for the cursor-plugin harness.
 *
 * formatRef(repoRoot, p): if p exists inside repoRoot and is not a glob, return `@p`;
 * otherwise return the plain path. `--new-files` always emit a plain path.
 * `--check` fails any `@<missing>` or `@<glob>`.
 */

const fs = require('fs');
const path = require('path');
const { runGit, splitNul, normalizeGitPath } = require('./git-paths');
const {
  loadLedger,
  validateLedger,
  summarize,
  defaultLedgerPath,
} = require('./review-ledger');

const ROLES = new Set(['fix', 'review', 'final', 'merge']);
const PHASE_RE = /^[a-z0-9][a-z0-9._-]*$/;
const SHA_RE = /^[0-9a-f]{40}$/i;
const GLOB_RE = /[*?[\]]/;
const CONVENTION_FILES = [
  '.cursor/environment.json',
  'docs/cursor-plugin/AGENT-RULES.md',
];
const KNOWN_ROOT_FILES = new Set([
  'package.json', 'yarn.lock', 'AGENTS.md', 'CLAUDE.md', 'README.md',
]);
const VALUE_FLAGS = new Set([
  '--role', '--repo', '--branch', '--base', '--head', '--phase',
  '--files', '--new-files', '--goal', '--findings-file', '--ledger',
  '--out', '--check',
]);
const BOOL_FLAGS = new Set(['--json', '--help', '-h']);

class CliError extends Error {
  constructor(message, exitCode = 2) {
    super(message);
    this.exitCode = exitCode;
  }
}

function isGlob(p) {
  return GLOB_RE.test(String(p || ''));
}

function toPosix(p) {
  return String(p || '').replace(/\\/g, '/');
}

function isInsideRepo(repoRoot, relPath) {
  const rel = toPosix(relPath).replace(/^\.\//, '');
  if (!rel || rel.includes('\0')) return false;
  if (path.isAbsolute(rel)) return false;
  if (rel.split('/').includes('..')) return false;
  const root = path.resolve(repoRoot);
  const abs = path.resolve(root, rel);
  const back = path.relative(root, abs);
  if (!back || back.startsWith('..') || path.isAbsolute(back)) return back === '';
  return true;
}

function existingInside(repoRoot, relPath) {
  if (!isInsideRepo(repoRoot, relPath)) return false;
  const abs = path.resolve(repoRoot, toPosix(relPath).replace(/^\.\//, ''));
  try {
    return fs.existsSync(abs);
  } catch (_) {
    return false;
  }
}

/**
 * If the path exists inside repoRoot and is not a glob mask, return `@path`.
 * Otherwise return the plain path (generation never emits `@` for missing/glob).
 */
function formatRef(repoRoot, p) {
  const rel = toPosix(p).replace(/^\.\//, '').trim();
  if (!rel) return '';
  if (isGlob(rel)) return rel;
  if (existingInside(repoRoot, rel)) return `@${rel}`;
  return rel;
}

function splitList(value) {
  return String(value || '')
    .split(',')
    .map(s => s.trim())
    .filter(Boolean);
}

function gitOk(args, cwd) {
  const result = runGit(args, cwd);
  return result;
}

function resolveCommit(repoRoot, ref) {
  const result = gitOk(['rev-parse', '--verify', `${ref}^{commit}`], repoRoot);
  if (result.status !== 0) return null;
  const sha = String(result.stdout || '').trim();
  return SHA_RE.test(sha) ? sha.toLowerCase() : null;
}

function currentBranch(repoRoot) {
  const result = gitOk(['rev-parse', '--abbrev-ref', 'HEAD'], repoRoot);
  if (result.status !== 0) return null;
  const name = String(result.stdout || '').trim();
  if (!name || name === 'HEAD') return null;
  return name;
}

function defaultBaseRef(repoRoot) {
  if (resolveCommit(repoRoot, 'origin/main')) return 'origin/main';
  if (resolveCommit(repoRoot, 'main')) return 'main';
  return null;
}

function catFileType(repoRoot, sha) {
  const result = gitOk(['cat-file', '-t', sha], repoRoot);
  if (result.status !== 0) return null;
  return String(result.stdout || '').trim();
}

function diffExistingFiles(repoRoot, baseSha, headSha) {
  const result = gitOk(['diff', '--name-only', '-z', `${baseSha}..${headSha}`], repoRoot);
  if (result.status !== 0) {
    throw new CliError(`git diff failed: ${(result.stderr || result.stdout || '').trim()}`);
  }
  const out = [];
  for (const raw of splitNul(result.stdout)) {
    const p = normalizeGitPath(raw, repoRoot);
    if (p && existingInside(repoRoot, p) && !isGlob(p)) out.push(p);
  }
  return out;
}

function readPhaseDefault(repoRoot) {
  const currentPath = path.join(repoRoot, 'cursor-plugin', 'maps', 'phases', 'current.json');
  if (!fs.existsSync(currentPath)) return 'harness';
  try {
    const doc = JSON.parse(fs.readFileSync(currentPath, 'utf8'));
    if (doc && typeof doc.phase === 'string' && PHASE_RE.test(doc.phase)) return doc.phase;
  } catch (_) {
    /* fall through */
  }
  return 'harness';
}

function assertPhase(repoRoot, phase) {
  if (!PHASE_RE.test(phase) || phase.includes('..') || phase.includes('/') || phase.includes('\\')) {
    throw new CliError(`invalid --phase: ${phase}`);
  }
  const file = path.join(repoRoot, 'cursor-plugin', 'maps', 'phases', `${phase}.json`);
  if (!fs.existsSync(file)) throw new CliError(`phase file not found: ${phase}`);
}

function loadLedgerOptional(ledgerPath, required) {
  if (!fs.existsSync(ledgerPath)) {
    if (required) throw new CliError(`ledger not found: ${ledgerPath}`);
    return null;
  }
  let doc;
  try {
    doc = loadLedger(ledgerPath);
  } catch (err) {
    const msg = err instanceof SyntaxError
      ? 'invalid JSON'
      : String((err && err.message) || err).split('\n')[0];
    if (required) throw new CliError(`ledger unreadable: ${msg}`);
    return null;
  }
  const errors = validateLedger(doc);
  if (errors.length) {
    if (required) throw new CliError(`ledger invalid: ${errors[0]}`);
    return null;
  }
  return doc;
}

function unique(list) {
  const seen = new Set();
  const out = [];
  for (const item of list) {
    if (!item || seen.has(item)) continue;
    seen.add(item);
    out.push(item);
  }
  return out;
}

function ledgerBlock(doc, phase) {
  if (!doc) return '';
  const s = summarize(doc);
  const lines = [];
  lines.push('## review-ledger');
  lines.push('');
  lines.push(`entries=${s.entryTotal} reviews=${s.reviewTotal} clean=${s.reviewClean}`);
  lines.push('');
  const open = (doc.entries || []).filter(e => e && e.status === 'open');
  if (open.length) {
    lines.push('Open findings:');
    for (const e of open) {
      lines.push(`- ${e.id} [${e.class}/${e.severity}] ${e.text}`);
    }
    lines.push('');
  } else {
    lines.push('Open findings: none');
    lines.push('');
  }
  const closed = (doc.entries || [])
    .filter(e => e && e.status === 'closed' && (!phase || e.phase === phase))
    .slice(-8);
  if (closed.length) {
    lines.push(`Recently closed (${phase || 'all'}):`);
    for (const e of closed) {
      lines.push(`- ${e.id} ${e.class}: ${e.text}`);
    }
    lines.push('');
  }
  return lines.join('\n');
}

function hardConstraints(role) {
  const lines = [];
  lines.push('## Hard constraints');
  lines.push('');
  lines.push('- Do not open a PR and do not merge a PR.');
  lines.push('- Do not edit root `package.json`, `yarn.lock` (`git checkout -- yarn.lock`), `rules/`, or `.cursor/rules/`.');
  lines.push('- Do not run `install-local.js` in any form.');
  lines.push('- Temp files only under `/tmp/ecc-*`; delete them after the run.');
  lines.push('- If `scripts/memory-mcp.mjs` mode changed, restore with `git checkout -- scripts/memory-mcp.mjs`.');
  if (role === 'review' || role === 'final') {
    lines.push('- This run is **read-only**: no edits, no commits, and no push.');
    lines.push('- Point 0: confirm markers `ECC-NATIVE-A1` and `ECC-NATIVE-F1`; read `.cursor/skills/ecc-cursor-dev-loop/SKILL.md`; if `node_modules` is missing, install with the command from `.cursor/environment.json`.');
  }
  if (role === 'merge') {
    lines.push('- Merge into `main` with `--no-ff`. Do not open a PR.');
    lines.push('- After the merge, run `node scripts/cursor-plugin/verify.js` on `main`.');
  }
  if (role === 'fix') {
    lines.push('- Commit and push on the named branch. Do not open a PR. Do not merge to `main`.');
  }
  lines.push('');
  return lines.join('\n');
}

function generatePrompt(opts) {
  const {
    role, repoRoot, branch, baseSha, headSha, phase,
    files, newFiles, goal, findings, ledger,
  } = opts;
  const lines = [];
  lines.push('Read and follow `docs/cursor-plugin/AGENT-RULES.md` for the entire turn.');
  lines.push('');
  lines.push(`# Prompt: cursor-plugin ${role}`);
  lines.push('');
  lines.push(`Role: ${role}`);
  lines.push(`Branch: \`${branch}\``);
  lines.push(`HEAD=${headSha}`);
  lines.push(`base=${baseSha}`);
  lines.push(`Phase: ${phase}`);
  lines.push('');
  lines.push('Start:');
  lines.push('');
  lines.push('```bash');
  lines.push(`git fetch origin && git checkout -B ${branch} ${headSha}`);
  lines.push('```');
  lines.push('');
  lines.push('## Files');
  lines.push('');
  const refs = [];
  for (const conv of CONVENTION_FILES) {
    const formatted = formatRef(repoRoot, conv);
    if (formatted.startsWith('@')) refs.push(formatted);
  }
  for (const f of files || []) {
    const formatted = formatRef(repoRoot, f);
    if (formatted) refs.push(formatted);
  }
  for (const f of unique(refs)) lines.push(f);
  if ((newFiles || []).length) {
    lines.push('');
    lines.push('New files (plain paths, not yet on disk):');
    for (const f of newFiles) lines.push(toPosix(f).replace(/^\.\//, ''));
  }
  lines.push('');
  if (goal && (role === 'fix' || role === 'merge')) {
    lines.push('## Goal');
    lines.push('');
    lines.push(goal);
    lines.push('');
  } else if (goal) {
    lines.push('## Goal');
    lines.push('');
    lines.push(goal);
    lines.push('');
  }
  if (role === 'fix') {
    lines.push('## Findings');
    lines.push('');
    lines.push(findings && findings.trim() ? findings.trim() : '(none listed)');
    lines.push('');
  }
  const lb = ledgerBlock(ledger, phase);
  if (lb) {
    lines.push(lb);
  }
  lines.push(hardConstraints(role));
  lines.push('## Checks');
  lines.push('');
  lines.push('```bash');
  lines.push(`node scripts/cursor-plugin/verify.js --phase ${phase}`);
  lines.push('```');
  lines.push('');
  lines.push('Paste the `## SUMMARY` block into the report verbatim.');
  lines.push('');
  if (role === 'review' || role === 'final') {
    lines.push('Report sections: findings, branch rules, checks, verdict (CLEAN / NOT CLEAN).');
    lines.push('');
  }
  return `${lines.join('\n')}\n`;
}

function looksLikeRepoPath(p) {
  const s = String(p || '');
  if (!s || s.includes('://')) return false;
  if (s.includes('/')) return true;
  if (KNOWN_ROOT_FILES.has(s)) return true;
  return /\.[A-Za-z0-9]+$/.test(s) && !s.includes('@');
}

function extractAtPaths(text) {
  const src = String(text || '');
  const re = /(^|[\s(`\-])@([^\s)`'"]+)/gm;
  const out = [];
  let m;
  while ((m = re.exec(src))) {
    let p = m[2].replace(/[.,;:!?]+$/g, '');
    if (!p) continue;
    if (p.includes('@')) continue;
    if (!looksLikeRepoPath(p) && !isGlob(p)) continue;
    out.push(p);
  }
  return out;
}

function extractShaMentions(text) {
  const src = String(text || '');
  const re = /\b(HEAD|base|main|starting_ref)\s*[=:]\s*([^\s`]+)/gi;
  const out = [];
  let m;
  while ((m = re.exec(src))) {
    out.push({ key: m[1], value: m[2].replace(/[.,;]+$/g, '') });
  }
  return out;
}

function extractCounters(text) {
  const src = String(text || '');
  const re = /\b(entries|reviews|clean)=(\d+)/g;
  const out = [];
  let m;
  while ((m = re.exec(src))) out.push({ key: m[1], value: Number(m[2]) });
  return out;
}

function lintPrompt(text, opts = {}) {
  const repoRoot = path.resolve(opts.repoRoot || process.cwd());
  const checks = [];
  const add = (id, ok, details) => checks.push({ id, ok, details });

  const atPaths = extractAtPaths(text);
  const atFails = [];
  for (const p of atPaths) {
    if (isGlob(p)) {
      atFails.push(`@${p}: glob mask is not allowed`);
      continue;
    }
    if (!isInsideRepo(repoRoot, p) || !existingInside(repoRoot, p)) {
      atFails.push(`@${p}: missing or outside repo`);
    }
  }
  add(
    'at-paths-exist',
    atFails.length === 0,
    atFails.length ? atFails.join('; ') : `${atPaths.length} @ path(s) ok`
  );

  const mentions = extractShaMentions(text);
  const shaFails = [];
  for (const item of mentions) {
    if (!SHA_RE.test(item.value)) {
      shaFails.push(`${item.key}=${item.value}: expected 40-char hex SHA`);
      continue;
    }
    const kind = catFileType(repoRoot, item.value);
    if (kind !== 'commit') {
      shaFails.push(`${item.key}=${item.value}: not a commit in repo (${kind || 'missing'})`);
    }
  }
  add(
    'sha-format',
    shaFails.length === 0,
    shaFails.length ? shaFails.join('; ') : `${mentions.length} SHA mention(s) ok`
  );

  const body = String(text || '');
  const hasYarn = /yarn\.lock/.test(body);
  const hasInstall = /install-local\.js/.test(body);
  const hasPrBan = /\bPR\b/.test(body) || /pull request/i.test(body);
  const hasReadOnly = /read-only/i.test(body);
  const looksReview = hasReadOnly || /\brole:\s*(review|final)\b/i.test(body)
    || /# Prompt: cursor-plugin (review|final)\b/i.test(body);
  const hardFails = [];
  if (!hasYarn) hardFails.push('missing yarn.lock constraint');
  if (!hasInstall) hardFails.push('missing install-local.js constraint');
  if (looksReview) {
    if (!hasReadOnly && !hasPrBan) hardFails.push('review/final prompt missing read-only or PR ban');
  } else if (!hasPrBan) {
    hardFails.push('missing PR ban');
  }
  add(
    'hard-constraints',
    hardFails.length === 0,
    hardFails.length ? hardFails.join('; ') : 'required constraints present'
  );

  const counters = extractCounters(text);
  let ledgerDoc = opts.ledgerDoc || null;
  if (!ledgerDoc && opts.ledgerPath) {
    ledgerDoc = loadLedgerOptional(opts.ledgerPath, false);
  }
  if (!ledgerDoc) {
    const def = defaultLedgerPath(repoRoot);
    ledgerDoc = loadLedgerOptional(def, false);
  }
  const counterFails = [];
  if (counters.length && ledgerDoc) {
    const s = summarize(ledgerDoc);
    const expect = { entries: s.entryTotal, reviews: s.reviewTotal, clean: s.reviewClean };
    for (const c of counters) {
      if (c.value !== expect[c.key]) {
        counterFails.push(`${c.key}=${c.value} stale (ledger ${c.key}=${expect[c.key]})`);
      }
    }
  } else if (counters.length && !ledgerDoc) {
    counterFails.push('ledger counters present but ledger is missing or invalid');
  }
  add(
    'ledger-counters',
    counterFails.length === 0,
    counterFails.length ? counterFails.join('; ') : (
      counters.length ? `${counters.length} counter(s) match ledger` : 'no counters to check'
    )
  );

  const commitPush = /commit and push/i.test(body)
    || /commit\s*\+\s*push/i.test(body)
    || /закоммить и запушь/i.test(body);
  const roleFails = [];
  if (looksReview && commitPush) {
    roleFails.push('read-only/review/final prompt also instructs commit and push');
  }
  add(
    'role-consistency',
    roleFails.length === 0,
    roleFails.length ? roleFails.join('; ') : 'role markers consistent'
  );

  const ok = checks.every(c => c.ok);
  return { ok, checks };
}

function formatLintTable(result) {
  const lines = [];
  lines.push('check              result  detail');
  for (const c of result.checks) {
    const name = c.id.padEnd(18, ' ');
    const st = (c.ok ? 'PASS' : 'FAIL').padEnd(6, ' ');
    lines.push(`${name} ${st}  ${c.details}`);
  }
  lines.push(result.ok ? 'PROMPT-CHECK: PASS' : 'PROMPT-CHECK: FAIL');
  return `${lines.join('\n')}\n`;
}

function parsePromptGenArgs(argv) {
  const args = {
    role: null,
    repo: process.cwd(),
    branch: null,
    base: null,
    head: 'HEAD',
    phase: null,
    files: [],
    filesSet: false,
    newFiles: [],
    goal: null,
    findingsFile: null,
    ledger: null,
    ledgerSet: false,
    out: null,
    check: null,
    json: false,
    help: false,
  };
  for (let i = 2; i < argv.length; i += 1) {
    const raw = argv[i];
    if (raw === '--help' || raw === '-h') {
      args.help = true;
      continue;
    }
    if (raw === '--json') {
      args.json = true;
      continue;
    }
    let flag = raw;
    let inline = null;
    const eq = raw.indexOf('=');
    if (raw.startsWith('--') && eq !== -1) {
      flag = raw.slice(0, eq);
      inline = raw.slice(eq + 1);
    }
    if (BOOL_FLAGS.has(flag)) {
      throw new CliError(`boolean flag does not take a value: ${raw}`);
    }
    if (!VALUE_FLAGS.has(flag)) {
      throw new CliError(`unknown option: ${raw}`);
    }
    if (inline === 'true' || inline === 'false') {
      throw new CliError(`flag ${flag} requires a value, not ${inline}`);
    }
    let value = inline;
    if (value == null) {
      value = argv[++i];
      if (value == null) throw new CliError(`missing value for ${flag}`);
      if (flag !== '--goal' && String(value).startsWith('--')) {
        throw new CliError(`missing value for ${flag}`);
      }
    }
    if (flag === '--role') args.role = value;
    else if (flag === '--repo') args.repo = value;
    else if (flag === '--branch') args.branch = value;
    else if (flag === '--base') args.base = value;
    else if (flag === '--head') args.head = value;
    else if (flag === '--phase') args.phase = value;
    else if (flag === '--files') {
      args.filesSet = true;
      args.files.push(...splitList(value));
    } else if (flag === '--new-files') {
      args.newFiles.push(...splitList(value));
    } else if (flag === '--goal') args.goal = value;
    else if (flag === '--findings-file') args.findingsFile = value;
    else if (flag === '--ledger') {
      args.ledger = value;
      args.ledgerSet = true;
    } else if (flag === '--out') args.out = value;
    else if (flag === '--check') args.check = value;
  }
  if (args.help) return args;
  if (args.check != null && args.role) {
    throw new CliError('--role and --check are mutually exclusive');
  }
  if (args.json && args.check == null) {
    throw new CliError('--json is only valid with --check');
  }
  if (args.check == null && !args.role) {
    throw new CliError('--role is required unless --check is set');
  }
  if (args.role && !ROLES.has(args.role)) {
    throw new CliError(`invalid --role: ${args.role}`);
  }
  if (args.check === '') throw new CliError('missing value for --check');
  return args;
}

function readStdin() {
  return fs.readFileSync(0, 'utf8');
}

function resolveGenerateContext(args) {
  const repoRoot = path.resolve(args.repo);
  if (!fs.existsSync(repoRoot) || !fs.statSync(repoRoot).isDirectory()) {
    throw new CliError(`repo not found: ${repoRoot}`);
  }
  let branch = args.branch;
  if (!branch) {
    branch = currentBranch(repoRoot);
    if (!branch) throw new CliError('detached HEAD: pass --branch');
  }
  const baseRef = args.base || defaultBaseRef(repoRoot);
  if (!baseRef) throw new CliError('cannot resolve default base (origin/main or main)');
  const baseSha = resolveCommit(repoRoot, baseRef);
  if (!baseSha) throw new CliError(`cannot resolve --base ${baseRef} to a commit`);
  const headSha = resolveCommit(repoRoot, args.head || 'HEAD');
  if (!headSha) throw new CliError(`cannot resolve --head ${args.head || 'HEAD'} to a commit`);
  const phase = args.phase || readPhaseDefault(repoRoot);
  assertPhase(repoRoot, phase);

  let files;
  if (args.filesSet) {
    files = unique(args.files.map(p => toPosix(p).replace(/^\.\//, '')));
  } else {
    files = diffExistingFiles(repoRoot, baseSha, headSha);
  }
  const newFiles = unique(args.newFiles.map(p => toPosix(p).replace(/^\.\//, '')));

  let findings = '';
  if (args.findingsFile) {
    const fp = path.resolve(args.findingsFile);
    if (!fs.existsSync(fp) || !fs.statSync(fp).isFile()) {
      throw new CliError(`findings file not found: ${args.findingsFile}`);
    }
    findings = fs.readFileSync(fp, 'utf8');
  }

  const ledgerPath = args.ledgerSet
    ? path.resolve(args.ledger)
    : defaultLedgerPath(repoRoot);
  const ledger = loadLedgerOptional(ledgerPath, args.ledgerSet);

  return {
    role: args.role,
    repoRoot,
    branch,
    baseSha,
    headSha,
    phase,
    files,
    newFiles,
    goal: args.goal,
    findings,
    ledger,
    out: args.out,
  };
}

function writePrompt(text, outPath) {
  if (!outPath) {
    process.stdout.write(text);
    return;
  }
  const abs = path.resolve(outPath);
  if (fs.existsSync(abs) && fs.statSync(abs).isDirectory()) {
    throw new CliError(`--out path is a directory: ${outPath}`);
  }
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, text);
}

module.exports = {
  ROLES,
  PHASE_RE,
  CliError,
  formatRef,
  generatePrompt,
  lintPrompt,
  formatLintTable,
  extractAtPaths,
  parsePromptGenArgs,
  resolveGenerateContext,
  writePrompt,
  readStdin,
  loadLedgerOptional,
  defaultLedgerPath,
};
