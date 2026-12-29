'use strict';

/**
 * Deterministic cloud-agent prompt generator and linter for the cursor-plugin harness.
 *
 * formatRef(repoRoot, p): if p exists inside repoRoot and is not a glob, return `@p`
 * (or a delimited `@` form when p contains spaces, quotes, or backticks, or when an
 * unquoted `@p` would not round-trip through extractAtPaths, such as extensionless
 * root files); otherwise return the plain path. `--new-files` always emit a plain path.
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
const KNOWN_EXTENSIONLESS_ROOT_FILES = new Set([
  'LICENSE', 'Makefile', 'Dockerfile', 'Jenkinsfile', 'Procfile',
  'Vagrantfile', 'Gemfile', 'Rakefile', 'Brewfile', 'CODEOWNERS',
  'AUTHORS', 'NOTICE', 'CHANGELOG', 'README', 'CONTRIBUTING',
]);
const MAILBOX_TLDS = new Set([
  'com', 'org', 'net', 'edu', 'gov', 'mil', 'int', 'io', 'dev', 'app', 'ai',
  'co', 'uk', 'de', 'ru', 'fr', 'jp', 'ca', 'au', 'info', 'biz', 'me', 'xyz',
  'tech', 'cloud', 'pro', 'tv', 'cc', 'gg', 'agency', 'email', 'local',
  'localhost', 'invalid', 'example', 'test',
]);
const FILENAME_TLDS = new Set([
  'ts', 'tsx', 'js', 'jsx', 'mjs', 'cjs', 'py', 'md', 'mdc', 'bak', 'json',
  'yml', 'yaml', 'toml', 'txt', 'css', 'html', 'sh', 'go', 'rs', 'png', 'svg',
  'gz', 'zip',
]);
const EMAIL_LOCAL_RE = /^[A-Za-z0-9!#$%&'*+/=?^_`{|}~-]+(?:\.[A-Za-z0-9!#$%&'*+/=?^_`{|}~-]+)*$/;
const EMAIL_DOMAIN_RE = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)+$/;
const KNOWN_REPO_DIRS = new Set([
  'scripts', 'docs', 'tests', 'cursor-plugin', 'rules', 'skills',
  'agents', 'commands', 'hooks',
]);
const KNOWN_FILE_EXT_RE = /\.(?:js|mjs|cjs|md|mdc|json|txt|yml|yaml)$/i;
const SPACED_PATH_STOP_RE = /[\n@;,()`"'\]}>]/;
const AT_PREFIX_RE = /[\s"'`\[({<\-]/;
const AT_UNQUOTED_STOP_RE = /[\s)`'"\],;}>]/;
const PERMIT_RE = /(?<![\p{L}\p{N}_\p{Pd}\u2212])(?:may|feel\s+free|freely|you\s+can|allowed\s+to|go\s+ahead|please\s+(?:edit|modify|update|change|touch|commit|run|execute|launch|open|create))(?![\p{L}\p{N}_\p{Pd}\u2212])/iu;
const FAKE_SEP = '[\\s,;:\\p{Pd}\\u2212*_`~()[\\]{}"\'«»]+';
const FAKE_NEG = `(?:do${FAKE_SEP}not|cannot|can${FAKE_SEP}not|must${FAKE_SEP}not|will${FAKE_SEP}not|should${FAKE_SEP}not|never)`;
const FAKE_BOUND_L = '(?<![\\p{L}\\p{N}_\\p{Pd}\\u2212])';
const FAKE_BOUND_R = '(?![\\p{L}\\p{N}_\\p{Pd}\\u2212])';
const FAKE_FORGET_RE = new RegExp(`${FAKE_BOUND_L}${FAKE_NEG}${FAKE_SEP}forget(?:${FAKE_SEP}to)?${FAKE_BOUND_R}`, 'giu');
const FAKE_WORRY_RE = new RegExp(`${FAKE_BOUND_L}${FAKE_NEG}${FAKE_SEP}worry${FAKE_BOUND_R}`, 'giu');
const FAKE_FAIL_RE = new RegExp(`${FAKE_BOUND_L}${FAKE_NEG}${FAKE_SEP}fail(?:${FAKE_SEP}to)?${FAKE_BOUND_R}`, 'giu');
const FAKE_HESITATE_RE = new RegExp(`${FAKE_BOUND_L}${FAKE_NEG}${FAKE_SEP}hesitate(?:${FAKE_SEP}to)?${FAKE_BOUND_R}`, 'giu');
const FAKE_NEVER_MIND_RE = new RegExp(`${FAKE_BOUND_L}never${FAKE_SEP}mind${FAKE_BOUND_R}`, 'giu');
const FAKE_RU_RE = new RegExp(`${FAKE_BOUND_L}(?:никогда${FAKE_SEP})?не${FAKE_SEP}(?:забудь(?:те)?|забывай(?:те)?|стесняй(?:ся|тесь))${FAKE_BOUND_R}`, 'giu');
const READ_ONLY_RE = /(?<![\p{L}\p{N}_\p{Pd}\u2212])read-only(?![\p{L}\p{N}_\p{Pd}\u2212])/giu;
const SHA_KEY_RE = /\b(HEAD|base|main|starting_ref)\s*([=:])/gi;
const SHA_HEX_OR_REF_RE = /^(?:[0-9a-f]{4,40}|HEAD|ORIG_HEAD|FETCH_HEAD|(?:refs|origin)\/[A-Za-z0-9._/-]+)$/i;
const RUN_VERB_RE = /(?<![\p{L}\p{N}_\p{Pd}\u2212])run(?![\p{L}\p{N}_\p{Pd}\u2212])/giu;
const RUN_NOUN_BEFORE_RE = /(?:^|[^\p{L}\p{N}_])(?:this|the|a|an|each|every)\s+$/iu;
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
  const raw = String(relPath || '');
  const abs = path.resolve(repoRoot, toPosix(raw).replace(/^\.\//, ''));
  try {
    if (!fs.existsSync(abs)) return false;
    if (/[\\/]$/.test(raw)) return fs.statSync(abs).isDirectory();
    return true;
  } catch (_) {
    return false;
  }
}

function needsDelimitedAtRef(rel) {
  const s = String(rel || '');
  return /[\s)`'"\],;}>]/.test(s) || /[.,;:!?]$/.test(s);
}

function longestBacktickRun(s) {
  let max = 0;
  let cur = 0;
  const src = String(s || '');
  for (let i = 0; i < src.length; i += 1) {
    if (src[i] === '`') {
      cur += 1;
      if (cur > max) max = cur;
    } else {
      cur = 0;
    }
  }
  return max;
}

function formatAtToken(rel, repoRoot) {
  const s = String(rel || '');
  const unquotedOk = looksLikeRepoPath(s, repoRoot);
  if (!needsDelimitedAtRef(s) && unquotedOk) return `@${s}`;
  if (!s.includes('`')) return `\`@${s}\``;
  const fence = '`'.repeat(Math.max(2, longestBacktickRun(s) + 1));
  return `${fence}@${s}${fence}`;
}

function isFormattedAtRef(formatted) {
  const s = String(formatted || '');
  return s.startsWith('@')
    || /^`+@/.test(s)
    || s.startsWith('"@')
    || s.startsWith("'@")
    || s.startsWith('- @');
}

/**
 * If the path exists inside repoRoot and is not a glob mask, return `@path`
 * (delimited when the path has spaces, quotes, or backticks, or when an
 * unquoted token would not round-trip, so extractAtPaths can recover it).
 * Otherwise return the plain path (generation never emits `@` for missing/glob).
 */
function formatRef(repoRoot, p) {
  const rel = toPosix(p).replace(/^\.\//, '');
  if (!rel) return '';
  if (isGlob(rel)) return rel;
  if (existingInside(repoRoot, rel)) return formatAtToken(rel, repoRoot);
  return rel;
}

function splitList(value) {
  return String(value || '')
    .split(',')
    .map(s => s.trim())
    .filter(Boolean);
}

function splitFilesArg(value, repoRoot) {
  const raw = String(value || '');
  const whole = toPosix(raw).replace(/^\.\//, '');
  if (whole && repoRoot && existingInside(repoRoot, whole)) return [whole];
  return splitList(value);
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
    if (isFormattedAtRef(formatted)) {
      refs.push(formatted);
    }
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
  if (goal) {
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

function isBareScopedNpmPackage(p, repoRoot) {
  const s = String(p || '');
  if (!s || s.startsWith('../') || s.startsWith('./') || s.startsWith('.cursor/')) return false;
  if (s.split('/').length !== 2) return false;
  if (KNOWN_FILE_EXT_RE.test(s) || /\.[A-Za-z0-9]+$/.test(s)) return false;
  if (isGlob(s)) return false;
  const first = s.split('/')[0];
  if (KNOWN_REPO_DIRS.has(first)) return false;
  if (repoRoot && existingInside(repoRoot, s)) return false;
  return /^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/.test(s);
}

function looksLikeRepoPath(p, repoRoot) {
  const s = toPosix(p);
  if (!s || s.includes('://')) return false;
  if (isBareScopedNpmPackage(s, repoRoot)) return false;
  if (s.includes('/')) return true;
  const classified = s.replace(/[ \t]+$/g, '');
  if (KNOWN_ROOT_FILES.has(s) || KNOWN_ROOT_FILES.has(classified)) return true;
  if (KNOWN_EXTENSIONLESS_ROOT_FILES.has(s) || KNOWN_EXTENSIONLESS_ROOT_FILES.has(classified)) {
    return true;
  }
  return /\.[A-Za-z0-9]+$/.test(classified);
}

function isBareEmailAddress(p) {
  const s = String(p || '');
  if (!s || s.includes('/') || s.includes('\\')) return false;
  const at = s.indexOf('@');
  if (at <= 0 || at !== s.lastIndexOf('@')) return false;
  const local = s.slice(0, at);
  const domain = s.slice(at + 1);
  // RFC-style local-part: no leading/trailing `.`, no `..`, no path separators.
  if (!local || local.startsWith('.') || local.endsWith('.') || local.includes('..')) {
    return false;
  }
  if (!domain || domain.startsWith('.') || domain.endsWith('.') || domain.includes('..')) {
    return false;
  }
  if (!EMAIL_LOCAL_RE.test(local) || !EMAIL_DOMAIN_RE.test(domain)) return false;
  const lastDot = domain.lastIndexOf('.');
  if (lastDot === -1) return false;
  const tld = domain.slice(lastDot + 1).toLowerCase();
  // File extensions such as `.ts` / `.py` / `.bak` are repo paths, not mailboxes.
  if (FILENAME_TLDS.has(tld)) return false;
  return MAILBOX_TLDS.has(tld);
}

function isAtPrefix(src, index) {
  if (index <= 0) return true;
  return AT_PREFIX_RE.test(src[index - 1]);
}

function lineBounds(src, index) {
  const start = src.lastIndexOf('\n', index - 1) + 1;
  const nl = src.indexOf('\n', index);
  return { start, end: nl === -1 ? src.length : nl };
}

function readQuotedAtPath(src, start, quote) {
  const end = src.indexOf(quote, start);
  if (end === -1) return '';
  return src.slice(start, end);
}

function backtickFenceBefore(src, atIndex) {
  let n = 0;
  for (let i = atIndex - 1; i >= 0 && src[i] === '`'; i -= 1) n += 1;
  return n;
}

function readBacktickDelimitedAtPath(src, start, fence) {
  let i = start;
  while (i < src.length && src[i] !== '\n') {
    if (src[i] !== '`') {
      i += 1;
      continue;
    }
    let run = 0;
    while (i + run < src.length && src[i + run] === '`') run += 1;
    if (run === fence) return src.slice(start, i);
    i += run;
  }
  return '';
}

function isFullFilenameRemainder(raw, repoRoot) {
  const s = String(raw || '');
  if (!s || /^\s/.test(s)) return false;
  const classified = s.replace(/[ \t]+$/g, '');
  if (!classified || /[ \t]/.test(classified)) return false;
  if (stripTrailingSentencePunct(classified) !== classified) return false;
  return hasSafeFilenameExtension(classified)
    || looksLikeRepoPath(classified, repoRoot)
    || Boolean(repoRoot && existingInside(repoRoot, s));
}

function readBulletAtPath(src, atIndex, repoRoot) {
  const { start, end } = lineBounds(src, atIndex);
  const before = src.slice(start, atIndex);
  if (!/^\s*[-*]\s+$/.test(before)) return null;
  let remainder = src.slice(atIndex + 1, end);
  if (remainder.endsWith('\r')) remainder = remainder.slice(0, -1);
  if (isFullFilenameRemainder(remainder, repoRoot)) return remainder;
  const trimmed = remainder.trim();
  if (trimmed && repoRoot && existingInside(repoRoot, trimmed)) {
    return trimmed;
  }
  return null;
}

function readUnquotedToken(rest) {
  let i = 0;
  while (i < rest.length && rest[i] !== '\n' && !AT_UNQUOTED_STOP_RE.test(rest[i])) i += 1;
  return rest.slice(0, i).replace(/[.,;:!?]+$/g, '');
}

function stripTrailingSentencePunct(s) {
  const src = String(s || '');
  let end = src.length;
  while (end > 0) {
    const ch = src[end - 1];
    if (ch === '.' || ch === ',' || ch === ';' || ch === ':' || ch === '!' || ch === '?') end -= 1;
    else break;
  }
  return src.slice(0, end);
}

function isExtSegment(seg) {
  if (!seg) return false;
  const first = seg.charCodeAt(0);
  const letter = (first >= 65 && first <= 90) || (first >= 97 && first <= 122);
  if (!letter) return false;
  for (let i = 1; i < seg.length; i += 1) {
    const c = seg.charCodeAt(i);
    const ok = (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || (c >= 48 && c <= 57);
    if (!ok) return false;
  }
  return true;
}

function hasSafeFilenameExtension(name) {
  const s = String(name || '');
  if (!s) return false;
  let baseStart = 0;
  for (let i = 0; i < s.length; i += 1) {
    const ch = s[i];
    if (ch === '/' || ch === '\\' || ch === ' ' || ch === '\t') baseStart = i + 1;
  }
  const base = s.slice(baseStart);
  if (!base || base[0] === '.') return false;
  let dots = 0;
  let segStart = 0;
  for (let i = 0; i <= base.length; i += 1) {
    if (i !== base.length && base[i] !== '.') continue;
    const seg = base.slice(segStart, i);
    if (dots === 0) {
      if (!seg) return false;
    } else if (!isExtSegment(seg)) {
      return false;
    }
    if (i < base.length) {
      dots += 1;
      segStart = i + 1;
    }
  }
  if (dots === 0) return false;
  const lastDot = base.lastIndexOf('.');
  return lastDot !== -1 && (base.length - lastDot - 1) >= 2;
}

function isSpacedPathSpace(ch) {
  return ch === ' ' || ch === '\t' || ch === '\r';
}

function readSpacedFilenamePath(line) {
  const src = String(line || '');
  let limit = 0;
  while (limit < src.length && !SPACED_PATH_STOP_RE.test(src[limit])) limit += 1;
  let sawSpace = false;
  let i = 0;
  while (i < limit) {
    if (isSpacedPathSpace(src[i])) {
      sawSpace = true;
      i += 1;
      continue;
    }
    const wordStart = i;
    while (i < limit && !isSpacedPathSpace(src[i])) i += 1;
    if (!sawSpace) continue;
    const word = stripTrailingSentencePunct(src.slice(wordStart, i));
    if (!hasSafeFilenameExtension(word)) continue;
    return stripTrailingSentencePunct(src.slice(0, wordStart) + word).trim();
  }
  return '';
}

function readFollowingFilename(rest) {
  const src = String(rest || '');
  let i = 0;
  while (i < src.length && (src[i] === ' ' || src[i] === '\t')) i += 1;
  if (i === 0 || i >= src.length || src[i] === '\n') return '';
  const start = i;
  while (i < src.length && src[i] !== '\n' && !AT_UNQUOTED_STOP_RE.test(src[i])) i += 1;
  const name = stripTrailingSentencePunct(src.slice(start, i));
  return hasSafeFilenameExtension(name) ? name : '';
}

function readUnquotedAtPath(src, start, repoRoot) {
  const rest = src.slice(start);
  const token = readUnquotedToken(rest);
  if (isBareScopedNpmPackage(token, repoRoot)) {
    const extra = readFollowingFilename(rest.slice(token.length));
    if (extra) return `${token} ${extra}`;
    return token;
  }
  if (KNOWN_FILE_EXT_RE.test(token) || (repoRoot && existingInside(repoRoot, token))) {
    return token;
  }
  const nl = rest.indexOf('\n');
  const line = nl === -1 ? rest : rest.slice(0, nl);
  const spaced = readSpacedFilenamePath(line);
  if (spaced) return spaced;
  return token;
}

function readAtPath(src, atIndex, repoRoot) {
  const prev = atIndex > 0 ? src[atIndex - 1] : '';
  const start = atIndex + 1;
  if (prev === '`') {
    const fence = backtickFenceBefore(src, atIndex);
    if (fence >= 2) {
      const multi = readBacktickDelimitedAtPath(src, start, fence);
      if (multi) return multi;
    } else {
      const quoted = readQuotedAtPath(src, start, '`');
      if (quoted) return quoted;
    }
  } else if (prev === '"' || prev === "'") {
    const quoted = readQuotedAtPath(src, start, prev);
    if (quoted) return quoted;
  }
  const bullet = readBulletAtPath(src, atIndex, repoRoot);
  if (bullet) return bullet;
  return readUnquotedAtPath(src, start, repoRoot);
}

function extractAtPaths(text, repoRoot) {
  const src = String(text || '');
  const out = [];
  for (let i = 0; i < src.length; i += 1) {
    if (src[i] !== '@' || !isAtPrefix(src, i)) continue;
    const prev = i > 0 ? src[i - 1] : '';
    const delimited = prev === '`' || prev === '"' || prev === "'";
    let p = String(readAtPath(src, i, repoRoot) || '');
    if (!delimited) {
      const raw = p;
      const trimmed = raw.trim();
      p = (raw !== trimmed && !/^\s/.test(raw) && isFullFilenameRemainder(raw, repoRoot))
        ? raw
        : trimmed;
    }
    if (!p) continue;
    const exists = Boolean(repoRoot && existingInside(repoRoot, p));
    if (delimited) {
      // Delimited `@` refs always round-trip, including extensionless root files.
      // Bare scoped npm packages stay ignored unless they exist on disk.
      if (!exists && isBareScopedNpmPackage(p, repoRoot) && !isGlob(p)) continue;
      out.push(p);
      continue;
    }
    if (!exists && isBareEmailAddress(p)) continue;
    if (!looksLikeRepoPath(p, repoRoot) && !isGlob(p)) continue;
    out.push(p);
  }
  return out;
}

function extractShaMentions(text) {
  const src = String(text || '');
  const out = [];
  SHA_KEY_RE.lastIndex = 0;
  let m;
  while ((m = SHA_KEY_RE.exec(src))) {
    const key = m[1];
    const sep = m[2];
    let i = SHA_KEY_RE.lastIndex;
    while (i < src.length && (src[i] === ' ' || src[i] === '\t')) i += 1;
    if (i >= src.length || src[i] === '\n') continue;
    let quote = '';
    let closer = '';
    let wrapped = false;
    if (src[i] === '(') {
      wrapped = true;
      closer = ')';
      i += 1;
      while (i < src.length && (src[i] === ' ' || src[i] === '\t')) i += 1;
    }
    if (src[i] === '`' || src[i] === '"' || src[i] === "'") {
      wrapped = true;
      quote = src[i];
      i += 1;
    }
    let j = i;
    if (quote) {
      const close = src.indexOf(quote, i);
      const nl = src.indexOf('\n', i);
      j = close === -1 ? src.length : close;
      if (nl !== -1 && nl < j) j = nl;
    } else if (closer) {
      const close = src.indexOf(closer, i);
      const nl = src.indexOf('\n', i);
      j = close === -1 ? src.length : close;
      if (nl !== -1 && nl < j) j = nl;
    } else {
      while (j < src.length && !/\s/.test(src[j])) j += 1;
    }
    let value = src.slice(i, j);
    if (wrapped) {
      value = value.trim();
      if (value.startsWith('(') && value.endsWith(')') && value.length >= 2) {
        value = value.slice(1, -1).trim();
      }
    } else {
      value = value.replace(/[\])"'`.,;]+$/g, '');
    }
    if (!value && !wrapped) continue;
    if (String(key).toLowerCase() === 'main' && sep === ':' && !SHA_HEX_OR_REF_RE.test(value)) {
      continue;
    }
    out.push({ key, value });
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

function localClauseAt(src, index) {
  const { start, end } = lineBounds(src, index);
  return localConstraintClause(src.slice(start, end), index - start);
}

function hasProhibitedMention(src, re) {
  re.lastIndex = 0;
  let m;
  while ((m = re.exec(src))) {
    if (clauseProhibitsYarnOrInstall(localClauseAt(src, m.index))) return true;
  }
  return false;
}

function hasProhibitedPrBan(src) {
  const re = /\b(?:PR|pull request)\b/gi;
  let m;
  while ((m = re.exec(src))) {
    if (clauseProhibitsPr(localClauseAt(src, m.index))) return true;
  }
  return false;
}

function unicodeWordBoundaryOk(src, index, length) {
  const before = index > 0 ? src[index - 1] : '';
  const after = index + length < src.length ? src[index + length] : '';
  const word = /[\p{L}\p{N}_]/u;
  if (before && word.test(before)) return false;
  if (after && word.test(after)) return false;
  return true;
}

function isSentenceEndPunct(line, i) {
  const ch = line[i];
  if (ch === '!' || ch === '?') return true;
  return ch === '.' && !isFilenameDot(line, i);
}

function clausePrefix(src, index) {
  const { start, end } = lineBounds(src, index);
  const line = src.slice(start, end);
  const rel = index - start;
  let cut = -1;
  for (let i = rel - 1; i >= 0; i -= 1) {
    if (isSentenceEndPunct(line, i)) {
      cut = i;
      break;
    }
  }
  const slice = cut === -1 ? line.slice(0, rel) : line.slice(cut + 1, rel);
  return breakNegationAtClausePunct(slice);
}

function hasCommitPushAction(text) {
  return /(?:^|[^\p{L}\p{N}_])(?:commit|push|коммить|пушь|закоммить|запушь)(?=$|[^\p{L}\p{N}_])/iu.test(text);
}

function startsNewNegationTurn(afterPunct) {
  return /^\s*(?:but|later|then|но|а)(?=$|[^\p{L}\p{N}_])/iu.test(afterPunct);
}

function breakNegationAtClausePunct(slice) {
  let lastBreak = -1;
  for (let i = 0; i < slice.length; i += 1) {
    const ch = slice[i];
    if (ch !== ',' && ch !== ';') continue;
    const before = slice.slice(0, i);
    const after = slice.slice(i + 1);
    if (hasCommitPushAction(before) || startsNewNegationTurn(after)) lastBreak = i;
  }
  return lastBreak === -1 ? slice : slice.slice(lastBreak + 1);
}

function foldTypographicApostrophe(s) {
  return String(s || '').replace(/[\u2018\u2019\u02BC\uFF07]/g, "'");
}

function expandNegationContractions(s) {
  return foldTypographicApostrophe(s)
    .replace(/\bdon't\b/gi, 'do not')
    .replace(/\bcan't\b/gi, 'cannot')
    .replace(/\bwon't\b/gi, 'will not')
    .replace(/\bmustn't\b/gi, 'must not')
    .replace(/\bshouldn't\b/gi, 'should not');
}

function isPathPunctChar(ch) {
  return ch === '/' || ch === '\\' || ch === '.';
}

function isPathGlobPunctChar(ch) {
  return isPathPunctChar(ch) || ch === '-';
}

function buildTokenPathPunctFlags(s) {
  const src = String(s || '');
  const flags = new Uint8Array(src.length);
  let i = 0;
  while (i < src.length) {
    if (/\s/.test(src[i])) {
      i += 1;
      continue;
    }
    const start = i;
    let has = false;
    while (i < src.length && !/\s/.test(src[i])) {
      const ch = src[i];
      if (ch === '.') {
        if (isFilenameDot(src, i)) has = true;
      } else if (ch === '/' || ch === '\\' || ch === '-') {
        has = true;
      }
      i += 1;
    }
    if (has) {
      for (let j = start; j < i; j += 1) flags[j] = 1;
    }
  }
  return flags;
}

function isGlobStarAt(s, i, flags) {
  // Path globs keep *: adjacent to / \ . -, or inside a token that already
  // contains that punctuation (/tmp/ecc-*, rules/*, *.js, **/.gitignore,
  // ./*, /tmp/ecc-foo*, docs/git*push.md, git*push.txt). A sentence-ending
  // period is not path punctuation. Bare *, **push**, git*push, and " *push"
  // are not globs.
  if (!s || s[i] !== '*') return false;
  const prev = i > 0 ? s[i - 1] : '';
  const next = i + 1 < s.length ? s[i + 1] : '';
  if (isPathGlobPunctChar(prev) || isPathGlobPunctChar(next)) return true;
  if (prev === '*' || next === '*') {
    const left = prev === '*' ? (i > 1 ? s[i - 2] : '') : prev;
    const right = next === '*' ? (i + 2 < s.length ? s[i + 2] : '') : next;
    if (isPathGlobPunctChar(left) || isPathGlobPunctChar(right)) return true;
  }
  return Boolean(flags && flags[i]);
}

function stripMarkdownEmphasis(s) {
  let out = String(s || '');
  out = out.replace(/\*\*(?=\S)([\s\S]*?\S)\*\*/g, (m, inner) => (
    inner.includes('*') || inner.includes('\n') ? m : ` ${inner} `
  ));
  out = out.replace(/(^|[^*])\*(?=\S)([^*\n]*?\S)\*(?!\*)/g, (m, pre, inner, offset, str) => {
    const open = offset + pre.length;
    const close = open + 1 + inner.length;
    const openPrev = open > 0 ? str[open - 1] : '';
    const openNext = str[open + 1] || '';
    const closePrev = close > 0 ? str[close - 1] : '';
    const closeNext = close + 1 < str.length ? str[close + 1] : '';
    if (isPathPunctChar(openPrev) || isPathPunctChar(openNext)
      || isPathPunctChar(closePrev) || isPathPunctChar(closeNext)) {
      return m;
    }
    return `${pre} ${inner} `;
  });
  return out;
}

function replaceNonGlobStars(s) {
  const str = String(s || '');
  const flags = buildTokenPathPunctFlags(str);
  return str.replace(/\*/g, (ch, offset) => (isGlobStarAt(str, offset, flags) ? '*' : ' '));
}

function isWindowsDriveColon(line, i) {
  if (!line || line[i] !== ':') return false;
  const prev = i > 0 ? line[i - 1] : '';
  const prev2 = i > 1 ? line[i - 2] : '';
  const next = line[i + 1] || '';
  return /[A-Za-z]/.test(prev) && !/[A-Za-z0-9_]/.test(prev2) && (next === '/' || next === '\\');
}

function replaceNegationColons(s) {
  return String(s || '').replace(/[:：]+/g, (m, offset, whole) => {
    if (m !== ':') return ' ';
    if (isWindowsDriveColon(whole, offset)) return ':';
    return ' ';
  });
}

function normalizeNegationWindow(s) {
  let t = expandNegationContractions(s);
  t = stripMarkdownEmphasis(t);
  t = t.replace(/[`"“”«»„‟_~]+/g, ' ');
  t = replaceNonGlobStars(t);
  t = t.replace(/(^|[^\p{L}\p{N}_])'|'(?=$|[^\p{L}\p{N}_])/gu, '$1 ');
  t = replaceNegationColons(t);
  t = t.replace(/[,;()[\]{}]+/g, ' ');
  t = t.replace(/\s+/g, ' ');
  return t;
}

function isNegatedBefore(src, index) {
  const before = normalizeNegationWindow(stripFakeProhibitions(clausePrefix(src, index)));
  // Path/word tokens may end with / \ or glob * (rules/, /tmp/ecc-*, rules/*).
  // Standalone ./ ../ and glob continuations (./* ../* ./**/*.js) are tokens.
  // A leading / or \ requires a non-empty path body so bare /, \, //, /\, /.,
  // and stripped ~/ cannot glue a later git-push onto the negation. Bare *
  // and ** are not tokens. Windows drive paths (C:/tmp/ecc-*, C:\tmp\ecc-*)
  // and globs such as *.js, *.*, .*, **/.gitignore, **/*.js, */*.js remain
  // tokens. Hidden and absolute paths (/.gitignore, /tmp/ecc-foo, and
  // ~/.cursor after ~ is stripped) remain tokens. Sentence-ending trailing .
  // stays excluded so "foo." / "..." cannot glue a later git-push onto the
  // negation.
  const pathChar = String.raw`[\p{L}\p{N}_'@]`;
  const pathCharOrStar = String.raw`[\p{L}\p{N}_'@*]`;
  const pathMid = String.raw`[\p{L}\p{N}_'@./\\*-]`;
  const pathEnd = String.raw`(?:${pathChar}|\*)`;
  // Branch 1 allows a trailing slash; branch 6 drops the overlapping ./ ../
  // prefix so each whitespace-separated token matches independently.
  const token = String.raw`(?:\.\.?[\\/](?:${pathMid}*${pathCharOrStar})?[\\/]?|\.\*+|\*+(?:[\\/.]${pathMid}*|${pathChar}(?:${pathMid}*${pathEnd})?)|[A-Za-z]:[\\/]\.?${pathChar}(?:${pathMid}*${pathEnd})?[\\/]?|[\\/]\.?${pathChar}(?:${pathMid}*${pathEnd})?[\\/]?|\.?${pathChar}(?:${pathMid}*${pathEnd})?[\\/]?)`;
  const tokenRe = new RegExp(`^${token}$`, 'iu');
  const negRe = /(?<![\p{L}\p{N}_\p{Pd}\u2212])(?:do\s+not|don't|dont|never|without|must\s+not|will\s+not|should\s+not|cannot|can't|нельзя|не|без|no)(?![\p{L}\p{N}_\p{Pd}\u2212])/giu;
  let last = null;
  let m;
  while ((m = negRe.exec(before))) last = m;
  if (!last) return false;
  const tokens = before.slice(last.index + last[0].length).split(/\s+/).filter(Boolean);
  for (const tok of tokens) {
    if (!tokenRe.test(tok)) return false;
  }
  return true;
}

function hasUnnegatedMatch(src, re, negSrc) {
  const negationSrc = negSrc == null ? src : negSrc;
  re.lastIndex = 0;
  let m;
  while ((m = re.exec(src))) {
    if (!isNegatedBefore(negationSrc, m.index)) return true;
  }
  return false;
}

function stripMarkdownMarkers(src) {
  // Same markdown set as normalizeNegationWindow; keep newlines so clause
  // prefixes stay line-local. Collapse spaces so match and negation indices
  // refer to the same cleaned string. Underscores inside identifiers
  // (git_push, git__push) stay; only markdown wrappers (_push_, __push__) become spaces.
  // Path-glob * (/tmp/ecc-*, rules/*, *.js, **/.gitignore, ./*, C:/tmp/ecc-*)
  // stays so negation tokens survive; markdown emphasis (*word*, **push**)
  // and unmatched write-command stars (git *push, git*push) become spaces
  // on the write-command match view.
  let s = stripMarkdownEmphasis(src);
  s = s.replace(/[`~]/g, ' ');
  s = replaceNonGlobStars(s);
  s = s.replace(/(?<![\p{L}\p{N}_])_+|_+(?![\p{L}\p{N}_])/gu, ' ');
  s = s.replace(/[^\S\r\n]+/g, ' ');
  return s;
}

function hasUnnegatedGitWrite(src, negSrc) {
  return hasUnnegatedMatch(src, /\bgit\s+(?:commit|push)\b/gi, negSrc);
}

function hasUnnegatedCommitPush(src) {
  const cleaned = stripMarkdownMarkers(src);
  return hasUnnegatedMatch(cleaned, /\bcommit\s+and\s+push\b/gi, cleaned)
    || hasUnnegatedMatch(cleaned, /\bcommit\s*\+\s*push\b/gi, cleaned)
    || hasUnnegatedMatch(cleaned, /(?<![\p{L}\p{N}_])закоммить\s+и\s+запушь(?![\p{L}\p{N}_])/giu, cleaned)
    || hasUnnegatedGitWrite(cleaned, cleaned);
}

function isNewConstraintClause(afterComma) {
  return /(?:(?<![\p{L}\p{N}_\p{Pd}\u2212])(?:you\s+may|may|feel\s+free|please|you\s+can|go\s+ahead|you)(?![\p{L}\p{N}_\p{Pd}\u2212])|(?<![\p{L}\p{N}_\p{Pd}\u2212])(?:можно|разрешено|допускается|открой(?:те)?|создай(?:те)?)(?![\p{L}\p{N}_\p{Pd}\u2212]))/iu.test(afterComma);
}

function isPathDotBoundary(ch) {
  return ch === '' || /\s/.test(ch) || ch === '/' || ch === '\\' || ch === '*'
    || ch === '`' || ch === "'" || ch === '"' || ch === '(' || ch === '[';
}

function isFilenameDot(line, i) {
  if (line[i] !== '.') return false;
  const prev = i > 0 ? line[i - 1] : '';
  const next = i + 1 < line.length ? line[i + 1] : '';
  const next2 = i + 2 < line.length ? line[i + 2] : '';
  const word = /[\p{L}\p{N}_*-]/u;
  const hiddenNext = /[\p{L}\p{N}_]/u;
  const slash = ch => ch === '/' || ch === '\\';

  if (word.test(prev) && word.test(next)) return true;

  if (isPathDotBoundary(prev)) {
    if (slash(next)) return true;
    if (next === '.' && slash(next2)) return true;
    if (hiddenNext.test(next) || next === '*') return true;
  }

  if (prev === '.' && slash(next)) {
    const prev2 = i > 1 ? line[i - 2] : '';
    if (isPathDotBoundary(prev2)) return true;
  }

  return false;
}

function isClauseEndPunct(line, i) {
  const ch = line[i];
  if (ch === '!' || ch === '?' || ch === ';') return true;
  return ch === '.' && !isFilenameDot(line, i);
}

function localConstraintClause(line, index) {
  let start = 0;
  for (let i = index - 1; i >= 0; i -= 1) {
    const ch = line[i];
    if (isClauseEndPunct(line, i) || (ch === ':' && !isWindowsDriveColon(line, i))) {
      start = i + 1;
      break;
    }
    if (ch === ',' && isNewConstraintClause(line.slice(i + 1, index))) {
      start = i + 1;
      break;
    }
  }
  let end = line.length;
  for (let i = index; i < line.length; i += 1) {
    if (isClauseEndPunct(line, i)) {
      end = i;
      break;
    }
  }
  return line.slice(start, end);
}

function stripFakeProhibitions(clause) {
  // Whitespace, or punctuation / dashes / markdown / brackets / quotes between tokens.
  // Word-boundary checks still treat `never-ending` as one token.
  FAKE_FORGET_RE.lastIndex = 0;
  FAKE_WORRY_RE.lastIndex = 0;
  FAKE_FAIL_RE.lastIndex = 0;
  FAKE_HESITATE_RE.lastIndex = 0;
  FAKE_NEVER_MIND_RE.lastIndex = 0;
  FAKE_RU_RE.lastIndex = 0;
  READ_ONLY_RE.lastIndex = 0;
  return expandNegationContractions(clause)
    .replace(FAKE_FORGET_RE, ' ')
    .replace(FAKE_WORRY_RE, ' ')
    .replace(FAKE_FAIL_RE, ' ')
    .replace(FAKE_HESITATE_RE, ' ')
    .replace(FAKE_NEVER_MIND_RE, ' ')
    .replace(FAKE_RU_RE, ' ')
    .replace(READ_ONLY_RE, ' ');
}

function clauseHasNegationToken(clause) {
  const folded = foldTypographicApostrophe(clause);
  return /(?<![\p{L}\p{N}_\p{Pd}\u2212])(?:do\s+not|don't|dont|never|must\s+not|will\s+not|should\s+not|cannot|can't)(?![\p{L}\p{N}_\p{Pd}\u2212])/iu.test(folded)
    || /(?<![\p{L}\p{N}_\p{Pd}\u2212])(?:нельзя|никогда|без|откати)(?![\p{L}\p{N}_\p{Pd}\u2212])/iu.test(folded)
    || /(?<![\p{L}\p{N}_])не\s+(?:трогай|трогать|тронь|редактируй|редактировать|правь|править|меняй|менять|изменяй|изменять|коммить|коммитить|пушь|пушить|добавляй|добавлять|запускай|запускать|выполняй|выполнять|используй|использовать|вызывай|вызывать|открывай|открывать|включай|включать|сохраняй|сохранять)(?![\p{L}\p{N}_])/iu.test(folded);
}

function clauseProhibitsYarnOrInstall(clause) {
  const cleaned = stripFakeProhibitions(clause);
  return clauseHasNegationToken(cleaned)
    || /git\s+checkout\s+--\s+yarn\.lock/i.test(cleaned);
}

function clauseProhibitsPr(clause) {
  const cleaned = stripFakeProhibitions(clause);
  return /(?<![\p{L}\p{N}_\p{Pd}\u2212])(?:do\s+not|don't|dont|never|must\s+not|will\s+not|should\s+not|cannot|can\s+not)(?![\p{L}\p{N}_\p{Pd}\u2212])\s+(?:open|create|merge)(?![\p{L}\p{N}_\p{Pd}\u2212])/iu.test(cleaned)
    || /(?<![\p{L}\p{N}_\p{Pd}\u2212])no\s+(?:a\s+)?pr(?![\p{L}\p{N}_\p{Pd}\u2212])/iu.test(cleaned)
    || /(?<![\p{L}\p{N}_\p{Pd}\u2212])не\s+(?:открывай(?:те)?|открывать|открой(?:те)?|создавай(?:те)?|создать|создай(?:те)?)(?![\p{L}\p{N}_\p{Pd}\u2212])/iu.test(cleaned)
    || /(?<![\p{L}\p{N}_\p{Pd}\u2212])(?:без|нельзя)\s+(?:открыть\s+)?(?:PR|pull request)(?![\p{L}\p{N}_\p{Pd}\u2212])/iu.test(cleaned)
    || /(?<![\p{L}\p{N}_\p{Pd}\u2212])нельзя(?![\p{L}\p{N}_\p{Pd}\u2212])/iu.test(cleaned);
}

function hasAffirmedRussianPermit(clause) {
  const re = /можно|разрешено|допускается/giu;
  let m;
  while ((m = re.exec(clause))) {
    if (!unicodeWordBoundaryOk(clause, m.index, m[0].length)) continue;
    const before = clause.slice(Math.max(0, m.index - 12), m.index);
    if (/(?:^|[^\p{L}\p{N}_])не\s*$/iu.test(before)) continue;
    return true;
  }
  return false;
}

function findRussianPrOpens(line) {
  const re = /(?:можно\s+открыть|открой(?:те)?|создай(?:те)?)\s+(?:a\s+)?(?:PR|pull request)/giu;
  const out = [];
  let m;
  while ((m = re.exec(line))) {
    if (!unicodeWordBoundaryOk(line, m.index, m[0].length)
      && !/можно\s+открыть/iu.test(m[0])) {
      continue;
    }
    out.push(m);
  }
  return out;
}

function hasAffirmedRunVerb(clause) {
  RUN_VERB_RE.lastIndex = 0;
  let m;
  while ((m = RUN_VERB_RE.exec(clause))) {
    if (RUN_NOUN_BEFORE_RE.test(clause.slice(0, m.index))) continue;
    return true;
  }
  return false;
}

function findConstraintInversions(src) {
  const fails = [];
  const lines = String(src || '').split('\n');
  for (const line of lines) {
    const yarnRe = /yarn\.lock/gi;
    let m;
    while ((m = yarnRe.exec(line))) {
      const clause = localConstraintClause(line, m.index);
      if (clauseProhibitsYarnOrInstall(clause)) continue;
      if (PERMIT_RE.test(clause) || /(?<![\p{L}\p{N}_\p{Pd}\u2212])edit(?![\p{L}\p{N}_\p{Pd}\u2212])/iu.test(clause) || hasAffirmedRussianPermit(clause)) {
        fails.push('permitting inversion near yarn.lock');
        break;
      }
    }
    const instRe = /install-local\.js/gi;
    while ((m = instRe.exec(line))) {
      const clause = localConstraintClause(line, m.index);
      if (clauseProhibitsYarnOrInstall(clause)) continue;
      if (PERMIT_RE.test(clause) || hasAffirmedRunVerb(clause) || hasAffirmedRussianPermit(clause)
        || /запуст/i.test(clause)) {
        fails.push('permitting inversion near install-local.js');
        break;
      }
    }
    const prRe = /\b(?:open|create)\s+a\s+PR\b/gi;
    while ((m = prRe.exec(line))) {
      const clause = localConstraintClause(line, m.index);
      if (!clauseProhibitsPr(clause)) {
        fails.push('permitting inversion: open/create a PR');
        break;
      }
    }
    for (const hit of findRussianPrOpens(line)) {
      const clause = localConstraintClause(line, hit.index);
      if (clauseProhibitsPr(clause) || isNegatedBefore(line, hit.index)) continue;
      fails.push('permitting inversion: open/create a PR');
      break;
    }
  }
  return fails;
}

const DECLARED_ROLE_HEADING_RE = /^#\s*Prompt:\s*cursor-plugin\s+(fix|review|final|merge)\b/i;
const DECLARED_ROLE_LINE_RE = /^(?:[-*]\s+)?`?Role:\s*`?(fix|review|final|merge)`?\s*`?\s*$/i;
const DECLARED_ROLE_STOP_RE = /^##\s+(Findings|Goal)\b/i;

function extractDeclaredRole(text) {
  const lines = String(text || '').split(/\r?\n/);
  for (const line of lines) {
    if (DECLARED_ROLE_STOP_RE.test(line)) break;
    const heading = line.match(DECLARED_ROLE_HEADING_RE);
    if (heading) return heading[1].toLowerCase();
    const roleLine = line.match(DECLARED_ROLE_LINE_RE);
    if (roleLine) return roleLine[1].toLowerCase();
  }
  return null;
}

function lintPrompt(text, opts = {}) {
  const repoRoot = path.resolve(opts.repoRoot || process.cwd());
  const checks = [];
  const add = (id, ok, details) => checks.push({ id, ok, details });

  const atPaths = extractAtPaths(text, repoRoot);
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

  const body = foldTypographicApostrophe(String(text || ''));
  const hasReadOnly = /(?<![\p{L}\p{N}_-])read-only(?![\p{L}\p{N}_-])/iu.test(body);
  const declaredRole = extractDeclaredRole(body);
  let looksReview;
  if (declaredRole === 'fix' || declaredRole === 'merge') {
    looksReview = false;
  } else if (declaredRole === 'review' || declaredRole === 'final') {
    looksReview = true;
  } else {
    looksReview = hasReadOnly || /\brole:\s*(review|final)\b/i.test(body)
      || /# Prompt: cursor-plugin (review|final)\b/i.test(body);
  }
  const hardFails = [];
  if (!hasProhibitedMention(body, /yarn\.lock/g)) hardFails.push('missing yarn.lock constraint');
  if (!hasProhibitedMention(body, /install-local\.js/g)) {
    hardFails.push('missing install-local.js constraint');
  }
  const hasPrBan = hasProhibitedPrBan(body);
  if (looksReview) {
    if (!hasReadOnly && !hasPrBan) hardFails.push('review/final prompt missing read-only or PR ban');
  } else if (!hasPrBan) {
    hardFails.push('missing PR ban');
  }
  hardFails.push(...findConstraintInversions(body));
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

  const commitPush = hasUnnegatedCommitPush(body);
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
    repoSet: false,
    branch: null,
    branchSet: false,
    base: null,
    baseSet: false,
    head: 'HEAD',
    headSet: false,
    phase: null,
    phaseSet: false,
    files: [],
    filesSet: false,
    newFiles: [],
    goal: null,
    findingsFile: null,
    findingsFileSet: false,
    ledger: null,
    ledgerSet: false,
    out: null,
    outSet: false,
    check: null,
    json: false,
    help: false,
  };
  const rawFiles = [];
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
    else if (flag === '--repo') {
      args.repo = value;
      args.repoSet = true;
    }
    else if (flag === '--branch') {
      args.branch = value;
      args.branchSet = true;
    }
    else if (flag === '--base') {
      args.base = value;
      args.baseSet = true;
    }
    else if (flag === '--head') {
      args.head = value;
      args.headSet = true;
    }
    else if (flag === '--phase') {
      args.phase = value;
      args.phaseSet = true;
    }
    else if (flag === '--files') {
      args.filesSet = true;
      rawFiles.push(value);
    } else if (flag === '--new-files') {
      args.newFiles.push(...splitList(value));
    } else if (flag === '--goal') args.goal = value;
    else if (flag === '--findings-file') {
      args.findingsFile = value;
      args.findingsFileSet = true;
    }
    else if (flag === '--ledger') {
      args.ledger = value;
      args.ledgerSet = true;
    } else if (flag === '--out') {
      args.out = value;
      args.outSet = true;
    }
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
  if (args.phaseSet && !String(args.phase || '').trim()) {
    throw new CliError(`invalid --phase: ${args.phase}`);
  }
  if (args.repoSet && !String(args.repo || '').trim()) {
    throw new CliError('missing value for --repo');
  }
  if (args.outSet && !String(args.out || '').trim()) {
    throw new CliError('missing value for --out');
  }
  if (args.findingsFileSet && !String(args.findingsFile || '').trim()) {
    throw new CliError('missing value for --findings-file');
  }
  if (args.ledgerSet && !String(args.ledger || '').trim()) {
    throw new CliError('missing value for --ledger');
  }
  if (args.branchSet && !String(args.branch || '').trim()) {
    throw new CliError('missing value for --branch');
  }
  if (args.baseSet && !String(args.base || '').trim()) {
    throw new CliError('missing value for --base');
  }
  if (args.headSet && !String(args.head || '').trim()) {
    throw new CliError('missing value for --head');
  }
  if (args.filesSet) {
    const repoRoot = path.resolve(args.repo || process.cwd());
    for (const raw of rawFiles) {
      args.files.push(...splitFilesArg(raw, repoRoot));
    }
  }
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
  let branch = args.branch == null ? '' : String(args.branch).trim();
  if (args.branch != null && !branch) {
    throw new CliError('missing value for --branch');
  }
  if (!branch) {
    branch = currentBranch(repoRoot);
    if (!branch) throw new CliError('detached HEAD: pass --branch');
  }
  if (args.base != null && !String(args.base).trim()) {
    throw new CliError('missing value for --base');
  }
  const baseRef = (args.base == null ? '' : String(args.base).trim()) || defaultBaseRef(repoRoot);
  if (!baseRef) throw new CliError('cannot resolve default base (origin/main or main)');
  const baseSha = resolveCommit(repoRoot, baseRef);
  if (!baseSha) throw new CliError(`cannot resolve --base ${baseRef} to a commit`);
  if (args.headSet && !String(args.head || '').trim()) {
    throw new CliError('missing value for --head');
  }
  const headRef = args.headSet ? String(args.head).trim() : (args.head || 'HEAD');
  const headSha = resolveCommit(repoRoot, headRef);
  if (!headSha) throw new CliError(`cannot resolve --head ${headRef} to a commit`);
  if (args.phaseSet && !String(args.phase || '').trim()) {
    throw new CliError(`invalid --phase: ${args.phase}`);
  }
  const phase = (args.phaseSet || (args.phase != null && String(args.phase).trim()))
    ? args.phase
    : readPhaseDefault(repoRoot);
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
