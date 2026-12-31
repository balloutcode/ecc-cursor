'use strict';

/**
 * Quote-aware shell helpers for plugin hooks.
 * Splits compound commands and inspects git/rm/dev-server argv without
 * treating quoted message text as flags.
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
const SHELL_BINS = new Set(['sh', 'bash', 'dash', 'zsh']);
const ENV_VALUE_FLAGS = new Set(['-u', '--unset', '-C', '--chdir', '-S', '--split-string']);
const SUDO_VALUE_FLAGS = new Set([
  '-u', '--user', '-g', '--group', '-h', '--host', '-C', '--close-from',
  '-p', '--prompt', '-r', '--role', '-t', '--type', '-U', '--other-user',
  '-D', '--chdir',
]);

function binaryName(token) {
  return String(token || '').replace(/\\/g, '/').split('/').pop().toLowerCase().replace(/\.exe$/, '');
}

function isGitBinary(token) {
  const base = binaryName(token);
  return base === 'git';
}

function isRmBinary(token) {
  return binaryName(token) === 'rm';
}

function splitShellCommands(command) {
  const text = String(command || '');
  const commands = [];
  const nested = [];
  let current = [];
  let token = '';
  let hasToken = false;
  let quote = null;
  let escaped = false;
  const pendingHeredocs = [];

  const flushToken = () => {
    if (hasToken || token !== '') {
      current.push(token);
      token = '';
      hasToken = false;
    }
  };
  const flushCommand = () => {
    flushToken();
    if (current.length) commands.push(current);
    current = [];
  };
  const skipHeredocBodies = start => {
    let i = start;
    for (const delim of pendingHeredocs) {
      if (text[i] === '\n') i += 1;
      while (i < text.length) {
        let line = '';
        while (i < text.length && text[i] !== '\n') {
          line += text[i];
          i += 1;
        }
        if (line === delim || line === `\t${delim}`) break;
        if (text[i] === '\n') i += 1;
      }
    }
    pendingHeredocs.length = 0;
    return i;
  };

  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (escaped) {
      token += ch;
      hasToken = true;
      escaped = false;
      continue;
    }
    if (ch === '\\' && quote !== "'") {
      escaped = true;
      hasToken = true;
      continue;
    }
    if (quote) {
      if (ch === quote) {
        quote = null;
        hasToken = true;
        continue;
      }
      if (quote === '"' && ch === '`') {
        let inner = '';
        i += 1;
        while (i < text.length && text[i] !== '`') {
          if (text[i] === '\\' && i + 1 < text.length) {
            inner += text[i + 1];
            i += 2;
            continue;
          }
          inner += text[i];
          i += 1;
        }
        if (inner) nested.push(inner);
        hasToken = true;
        continue;
      }
      if (quote === '"' && ch === '$' && text[i + 1] === '(') {
        let depth = 1;
        let inner = '';
        i += 2;
        while (i < text.length && depth > 0) {
          if (text[i] === '(') depth += 1;
          else if (text[i] === ')') depth -= 1;
          if (depth > 0) inner += text[i];
          i += 1;
        }
        i -= 1;
        if (inner) nested.push(inner);
        hasToken = true;
        continue;
      }
      token += ch;
      hasToken = true;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      hasToken = true;
      continue;
    }
    if (ch === '`') {
      flushToken();
      let inner = '';
      i += 1;
      while (i < text.length && text[i] !== '`') {
        if (text[i] === '\\' && i + 1 < text.length) {
          inner += text[i + 1];
          i += 2;
          continue;
        }
        inner += text[i];
        i += 1;
      }
      if (inner) nested.push(inner);
      continue;
    }
    if (ch === '$' && text[i + 1] === '(') {
      flushToken();
      let depth = 1;
      let inner = '';
      i += 2;
      while (i < text.length && depth > 0) {
        if (text[i] === '(') depth += 1;
        else if (text[i] === ')') depth -= 1;
        if (depth > 0) inner += text[i];
        i += 1;
      }
      i -= 1;
      if (inner) nested.push(inner);
      continue;
    }
    if (ch === '$' && text[i + 1] === '{') {
      token += '${';
      hasToken = true;
      i += 2;
      let depth = 1;
      while (i < text.length && depth > 0) {
        if (text[i] === '{') depth += 1;
        else if (text[i] === '}') depth -= 1;
        token += text[i];
        i += 1;
      }
      i -= 1;
      continue;
    }
    if (ch === '#' && !hasToken && token === '' && (i === 0 || /\s/.test(text[i - 1]))) {
      while (i + 1 < text.length && text[i + 1] !== '\n') i += 1;
      continue;
    }
    if (ch === '<' && text[i + 1] === '<' && text[i + 2] === '<') {
      flushToken();
      i += 2;
      continue;
    }
    if (ch === '<' && text[i + 1] === '<') {
      flushToken();
      i += 2;
      if (text[i] === '-') i += 1;
      while (text[i] === ' ' || text[i] === '\t') i += 1;
      let delim = '';
      if (text[i] === '"' || text[i] === "'") {
        const delimQuote = text[i];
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
      if (delim) pendingHeredocs.push(delim);
      continue;
    }
    if (ch === '\n') {
      flushCommand();
      if (pendingHeredocs.length) i = skipHeredocBodies(i);
      continue;
    }
    if (ch === ';') {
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
    hasToken = true;
  }
  flushCommand();
  for (const inner of nested) {
    commands.push(...splitShellCommands(inner));
  }
  return commands;
}

function skipAssignments(tokens, index) {
  let i = index;
  while (i < tokens.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[i])) i += 1;
  return i;
}

function skipFlagValues(tokens, index, valueFlags) {
  let i = index;
  while (i < tokens.length && tokens[i].startsWith('-') && tokens[i] !== '-') {
    const tok = tokens[i];
    if (tok === '--') return i + 1;
    if (valueFlags.has(tok)) {
      i += 2;
      continue;
    }
    i += 1;
  }
  return i;
}

function unwrapCommand(tokens, depth = 0) {
  if (!Array.isArray(tokens) || tokens.length === 0 || depth > 8) return [];
  let i = skipAssignments(tokens, 0);
  if (i >= tokens.length) return [];
  const bin = binaryName(tokens[i]);
  if (bin === 'env') {
    i += 1;
    while (i < tokens.length && tokens[i].startsWith('-') && tokens[i] !== '-') {
      const tok = tokens[i];
      if (tok === '--') {
        i += 1;
        break;
      }
      if (tok === '-S' || tok === '--split-string') {
        const script = tokens[i + 1] || '';
        const nested = [];
        for (const inner of splitShellCommands(script)) nested.push(...unwrapCommand(inner, depth + 1));
        return nested;
      }
      if (tok.startsWith('--split-string=')) {
        const script = tok.slice('--split-string='.length);
        const nested = [];
        for (const inner of splitShellCommands(script)) nested.push(...unwrapCommand(inner, depth + 1));
        return nested;
      }
      if (tok.startsWith('-S') && tok.length > 2) {
        const script = tok.slice(2);
        const nested = [];
        for (const inner of splitShellCommands(script)) nested.push(...unwrapCommand(inner, depth + 1));
        return nested;
      }
      if (ENV_VALUE_FLAGS.has(tok)) {
        i += 2;
        continue;
      }
      i += 1;
    }
    i = skipAssignments(tokens, i);
    return unwrapCommand(tokens.slice(i), depth + 1);
  }
  if (bin === 'eval') {
    const script = tokens.slice(i + 1).join(' ');
    const nested = [];
    for (const inner of splitShellCommands(script)) nested.push(...unwrapCommand(inner, depth + 1));
    return nested;
  }
  if (bin === 'sudo') {
    i = skipFlagValues(tokens, i + 1, SUDO_VALUE_FLAGS);
    return unwrapCommand(tokens.slice(i), depth + 1);
  }
  if (bin === 'command' || bin === 'builtin') {
    i += 1;
    while (i < tokens.length && (tokens[i] === '-p' || tokens[i] === '-v' || tokens[i] === '-V' || tokens[i] === '--')) {
      i += 1;
    }
    return unwrapCommand(tokens.slice(i), depth + 1);
  }
  if (SHELL_BINS.has(bin)) {
    i += 1;
    let script = null;
    while (i < tokens.length) {
      const tok = tokens[i];
      if (tok === '--') {
        i += 1;
        break;
      }
      if (tok === '-c' || tok === '-lc' || (tok.startsWith('-') && !tok.startsWith('--') && tok.includes('c'))) {
        script = tokens[i + 1] || '';
        break;
      }
      if (tok.startsWith('-')) {
        i += 1;
        continue;
      }
      break;
    }
    if (script) {
      const nested = [];
      for (const inner of splitShellCommands(script)) nested.push(...unwrapCommand(inner, depth + 1));
      return nested;
    }
  }
  if (bin === 'npx' || bin === 'bunx') {
    i += 1;
    while (i < tokens.length && tokens[i].startsWith('-')) i += 1;
    return unwrapCommand(tokens.slice(i), depth + 1);
  }
  if ((bin === 'npm' || bin === 'pnpm' || bin === 'yarn' || bin === 'bun') && tokens[i + 1] === 'exec') {
    i += 2;
    while (i < tokens.length && tokens[i].startsWith('-')) i += 1;
    return unwrapCommand(tokens.slice(i), depth + 1);
  }
  return [tokens.slice(i)];
}

function collectInvocations(command) {
  const out = [];
  for (const tokens of splitShellCommands(command)) {
    out.push(...unwrapCommand(tokens));
  }
  return out;
}

function configKey(setting) {
  return String(setting || '').split('=', 1)[0].trim().toLowerCase();
}

function isHooksPathKey(setting) {
  const raw = String(setting || '');
  const key = raw.includes('=') ? raw.split('=', 1)[0] : raw.split(/\s+/, 1)[0];
  return configKey(key) === 'core.hookspath';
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
  if (!tokens.length || !isGitBinary(tokens[0])) return null;
  let i = 1;
  while (i < tokens.length) {
    const tok = tokens[i];
    if (tok === '--') {
      i += 1;
      break;
    }
    if (!tok.startsWith('-')) break;
    if (tok.startsWith('--config-env=')) {
      if (isHooksPathKey(tok.slice('--config-env='.length))) return 'core.hooksPath';
      i += 1;
      continue;
    }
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
  for (const tokens of collectInvocations(command)) {
    const hit = gitInvocationBypass(tokens);
    if (hit) return hit;
  }
  return null;
}

function rmOperands(tokens) {
  if (!tokens.length || !isRmBinary(tokens[0])) return null;
  let recursive = false;
  let force = false;
  const paths = [];
  let endFlags = false;
  for (let i = 1; i < tokens.length; i += 1) {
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

function normalizeRmPath(target) {
  let value = String(target || '').trim().replace(/\\/g, '/');
  if (!value) return '';
  value = value.replace(/\/{2,}/g, '/');
  while (value.endsWith('/.') || (value.length > 1 && value.endsWith('/'))) {
    if (value.endsWith('/.')) value = value.slice(0, -2) || '/';
    else value = value.slice(0, -1) || '/';
  }
  if (value === '/.') return '/';
  return value;
}

function isCatastrophicRmPath(target) {
  const normalized = normalizeRmPath(target);
  if (!normalized) return false;
  if (normalized === '/' || normalized === '/*' || normalized === '*' || normalized === './*') return true;
  if (normalized === '~' || normalized === '~/' || normalized === '~/*') return true;
  if (normalized === '$HOME' || normalized === '$HOME/' || normalized === '$HOME/*') return true;
  if (normalized === '${HOME}' || normalized === '${HOME}/' || normalized === '${HOME}/*') return true;
  if (/^[A-Za-z]:\/?\*?$/.test(normalized)) return true;
  return false;
}

function classifyRmCommand(command) {
  let worst = null;
  for (const tokens of collectInvocations(command)) {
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

function isDevServerArgv(tokens) {
  if (!tokens.length) return false;
  const bin = binaryName(tokens[0]);
  const rest = tokens.slice(1);
  if (bin === 'npm' || bin === 'pnpm' || bin === 'yarn' || bin === 'bun') {
    let i = 0;
    while (i < rest.length && rest[i].startsWith('-')) i += 1;
    if (rest[i] === 'run' || rest[i] === 'run-script') i += 1;
    return rest[i] === 'dev' || rest[i] === 'start';
  }
  if (bin === 'next') {
    let i = 0;
    while (i < rest.length && rest[i].startsWith('-')) i += 1;
    return rest[i] === 'dev';
  }
  if (bin === 'vite') {
    if (rest.some(tok => tok === '--version' || tok === '-v' || tok === '--help' || tok === '-h')) return false;
    const sub = rest.find(tok => tok !== '--' && !tok.startsWith('-'));
    if (sub === 'build' || sub === 'preview' || sub === 'optimize') return false;
    return true;
  }
  return false;
}

function findDevServer(command) {
  return collectInvocations(command).some(isDevServerArgv);
}

module.exports = {
  splitShellCommands,
  unwrapCommand,
  collectInvocations,
  findGitBypass,
  classifyRmCommand,
  isCatastrophicRmPath,
  findDevServer,
};
