'use strict';

/**
 * Quote-aware shell helpers for plugin hooks.
 * Splits compound commands and inspects git/rm argv without treating
 * quoted message text as flags.
 */

const COMMIT_VALUE_OPTS = new Set([
  '-m', '--message', '-F', '--file', '-C', '--reuse-message',
  '-c', '--reedit-message', '--author', '--date', '--template',
  '--fixup', '--squash', '--trailer', '--pathspec-from-file',
]);
const PUSH_VALUE_OPTS = new Set([
  '-o', '--push-option', '--receive-pack', '--exec', '--repo',
]);
const GIT_GLOBAL_VALUE_OPTS = new Set([
  '-C', '-c', '--git-dir', '--work-tree', '--namespace', '--config-env',
  '--super-prefix', '--list-cmds',
]);

function isGitBinary(token) {
  const base = String(token || '').replace(/\\/g, '/').split('/').pop().toLowerCase();
  return base === 'git' || base === 'git.exe';
}

function isRmBinary(token) {
  const base = String(token || '').replace(/\\/g, '/').split('/').pop().toLowerCase();
  return base === 'rm' || base === 'rm.exe';
}

function splitShellCommands(command) {
  const text = String(command || '');
  const commands = [];
  let current = [];
  let token = '';
  let quote = null;
  let escaped = false;

  const flushToken = () => {
    if (token !== '') {
      current.push(token);
      token = '';
    }
  };
  const flushCommand = () => {
    flushToken();
    if (current.length) commands.push(current);
    current = [];
  };

  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (escaped) {
      token += ch;
      escaped = false;
      continue;
    }
    if (ch === '\\' && quote !== "'") {
      escaped = true;
      continue;
    }
    if (quote) {
      if (ch === quote) quote = null;
      else token += ch;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === '#' && token === '' && (i === 0 || /\s/.test(text[i - 1]))) {
      while (i + 1 < text.length && text[i + 1] !== '\n') i += 1;
      continue;
    }
    if (ch === '<' && text[i + 1] === '<') {
      flushToken();
      i += 2;
      if (text[i] === '-') i += 1;
      while (text[i] === ' ' || text[i] === '\t') i += 1;
      let delim = '';
      let delimQuote = null;
      if (text[i] === '"' || text[i] === "'") {
        delimQuote = text[i];
        i += 1;
        while (i < text.length && text[i] !== delimQuote) {
          delim += text[i];
          i += 1;
        }
      } else {
        while (i < text.length && !/\s/.test(text[i]) && text[i] !== ';' && text[i] !== '&' && text[i] !== '|') {
          delim += text[i];
          i += 1;
        }
        i -= 1;
      }
      const end = `\n${delim}`;
      const at = text.indexOf(end, i + 1);
      i = at === -1 ? text.length : at + end.length - 1;
      continue;
    }
    if (ch === '\n' || ch === ';') {
      flushCommand();
      continue;
    }
    if ((ch === '&' && text[i + 1] === '&') || (ch === '|' && text[i + 1] === '|')) {
      flushCommand();
      i += 1;
      continue;
    }
    if (ch === '|' || ch === '&') {
      flushCommand();
      continue;
    }
    if (ch === '(' || ch === ')' || ch === '{' || ch === '}') {
      flushCommand();
      continue;
    }
    if (/\s/.test(ch)) {
      flushToken();
      continue;
    }
    token += ch;
  }
  flushCommand();
  return commands;
}

function configKey(setting) {
  return String(setting || '').split('=', 1)[0].trim().toLowerCase();
}

function isHooksPathKey(setting) {
  return configKey(setting) === 'core.hookspath';
}

function shortClusterHasNoVerify(token) {
  if (!token.startsWith('-') || token.startsWith('--') || token === '-') return false;
  const body = token.slice(1);
  for (let i = 0; i < body.length; i += 1) {
    const ch = body[i];
    if (ch === 'n') return true;
    if (ch === 'm' || ch === 'F' || ch === 'C' || ch === 'c' || ch === 't') return false;
  }
  return false;
}

function gitInvocationBypass(tokens) {
  let i = 0;
  while (i < tokens.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[i])) i += 1;
  while (i < tokens.length && (tokens[i] === 'command' || tokens[i] === 'builtin' || tokens[i] === 'sudo' || tokens[i] === 'env')) {
    i += 1;
    while (i < tokens.length && tokens[i].startsWith('-')) i += 1;
  }
  if (i >= tokens.length || !isGitBinary(tokens[i])) return null;
  i += 1;
  while (i < tokens.length) {
    const tok = tokens[i];
    if (tok === '--') {
      i += 1;
      break;
    }
    if (!tok.startsWith('-')) break;
    if (tok === '-c' || tok === '--config-env') {
      const value = tokens[i + 1] || '';
      if (isHooksPathKey(value)) return 'core.hooksPath';
      i += 2;
      continue;
    }
    if (tok.startsWith('-c') && tok.length > 2) {
      if (isHooksPathKey(tok.slice(2))) return 'core.hooksPath';
      i += 1;
      continue;
    }
    if (GIT_GLOBAL_VALUE_OPTS.has(tok)) {
      i += 2;
      continue;
    }
    i += 1;
  }
  if (i >= tokens.length) return null;
  const sub = tokens[i];
  const args = tokens.slice(i + 1);
  if (sub === 'commit') {
    for (let j = 0; j < args.length; j += 1) {
      const tok = args[j];
      if (tok === '--') break;
      if (tok === '--no-verify' || shortClusterHasNoVerify(tok)) return '--no-verify';
      if (COMMIT_VALUE_OPTS.has(tok)) {
        j += 1;
        continue;
      }
      if ([...COMMIT_VALUE_OPTS].some(opt => opt.startsWith('--') && tok.startsWith(`${opt}=`))) continue;
      if (tok.startsWith('-') && !tok.startsWith('--') && tok.length > 2) {
        const body = tok.slice(1);
        const valueAt = [...body].findIndex(ch => ch === 'm' || ch === 'F' || ch === 'C' || ch === 'c' || ch === 't');
        if (valueAt !== -1 && valueAt < body.length - 1) continue;
        if (valueAt === body.length - 1) j += 1;
      }
    }
  }
  if (sub === 'push') {
    for (let j = 0; j < args.length; j += 1) {
      const tok = args[j];
      if (tok === '--') break;
      if (tok === '--no-verify') return '--no-verify';
      if (PUSH_VALUE_OPTS.has(tok)) {
        j += 1;
        continue;
      }
    }
  }
  return null;
}

function findGitBypass(command) {
  for (const tokens of splitShellCommands(command)) {
    const hit = gitInvocationBypass(tokens);
    if (hit) return hit;
  }
  return null;
}

function rmOperands(tokens) {
  let i = 0;
  while (i < tokens.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[i])) i += 1;
  while (i < tokens.length && (tokens[i] === 'command' || tokens[i] === 'builtin' || tokens[i] === 'sudo')) {
    i += 1;
    while (i < tokens.length && tokens[i].startsWith('-') && tokens[i] !== '--') i += 1;
  }
  if (i >= tokens.length || !isRmBinary(tokens[i])) return null;
  i += 1;
  let recursive = false;
  let force = false;
  const paths = [];
  let endFlags = false;
  for (; i < tokens.length; i += 1) {
    const tok = tokens[i];
    if (!endFlags && tok === '--') {
      endFlags = true;
      continue;
    }
    if (!endFlags && tok.startsWith('-') && tok !== '-') {
      if (tok === '--recursive' || tok === '-r' || tok === '-R') recursive = true;
      else if (tok === '--force' || tok === '-f') force = true;
      else if (!tok.startsWith('--')) {
        if (/[rR]/.test(tok)) recursive = true;
        if (/f/.test(tok)) force = true;
      }
      continue;
    }
    paths.push(tok);
  }
  return { recursive, force, paths };
}

function isCatastrophicRmPath(target) {
  const raw = String(target || '').trim();
  if (!raw) return false;
  const normalized = raw.replace(/\\/g, '/');
  return normalized === '/'
    || normalized === '/*'
    || normalized === '~'
    || normalized === '~/'
    || normalized === '$HOME'
    || normalized === '${HOME}'
    || normalized === '$HOME/'
    || normalized === '${HOME}/';
}

function classifyRmCommand(command) {
  let worst = null;
  for (const tokens of splitShellCommands(command)) {
    const parsed = rmOperands(tokens);
    if (!parsed) continue;
    if (parsed.paths.some(isCatastrophicRmPath) && (parsed.recursive || parsed.force || parsed.paths.length)) {
      return { action: 'deny', reason: 'catastrophic' };
    }
    if (parsed.recursive) worst = { action: 'ask', reason: 'recursive' };
    else if (!worst) worst = { action: 'allow', reason: 'file' };
  }
  return worst;
}

module.exports = {
  splitShellCommands,
  findGitBypass,
  classifyRmCommand,
  isCatastrophicRmPath,
};
