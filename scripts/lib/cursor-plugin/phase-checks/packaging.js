'use strict';

/**
 * Phase 8 review-plugin-submission gate.
 * Validates the built bundle against the official plugin schema, marketplace
 * submission fields, hygiene, reproducible builds, and MCP template hygiene.
 */

const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const { validatePluginManifest } = require('../plugin-schema');
const { inspectMarketplaceBundle } = require('../marketplace-schema');
const { scanClaudeBundle } = require('../claude-bundle-scan');
const { unresolvedRelativeLinks } = require('../../../cursor-plugin/check-links');

const PLUGIN_REL = ['build', 'cursor-plugin', 'everything-grok-build'];
const SECRET_VALUE = /ghp_[A-Za-z0-9]|github_pat_[A-Za-z0-9]|npm_[A-Za-z0-9]|sk-[A-Za-z0-9]|xox[baprs]-[A-Za-z0-9]|AKIA[0-9A-Z]{16}|Bearer\s+[A-Za-z0-9._-]+|BEGIN (?:RSA |OPENSSH )?PRIVATE KEY/;
const PLACEHOLDER_USER = /^(?:name|user|username|example|yourname|you)$/i;
const HOME_UNIX_RE = /\/Users\/([A-Za-z][A-Za-z0-9._-]*)/g;
const HOME_LINUX_RE = /\/home\/([A-Za-z][A-Za-z0-9._-]*)/g;
const HOME_BOX_RE = /\/home\/box(?:\/|$|[^A-Za-z0-9._-])/;
const HOME_WIN_RE = /[A-Za-z]:\\+Users\\+([A-Za-z][A-Za-z0-9._-]*)/g;
const FORBIDDEN_BASENAMES = new Set(['.DS_Store', 'Thumbs.db', '.env', 'node_modules', '.git']);

function pluginRoot(repoRoot) {
  return path.join(repoRoot, ...PLUGIN_REL);
}

function toPosix(rel) {
  return String(rel).split(path.sep).join('/');
}

function walkBundle(root) {
  const files = [];
  const symlinks = [];
  const forbidden = [];
  const walk = dir => {
    let names;
    try {
      names = fs.readdirSync(dir).sort((a, b) => a.localeCompare(b));
    } catch (err) {
      forbidden.push(`${toPosix(path.relative(root, dir) || '.')} unreadable (${err.code || err.message})`);
      return;
    }
    for (const name of names) {
      const full = path.join(dir, name);
      const rel = toPosix(path.relative(root, full));
      let st;
      try {
        st = fs.lstatSync(full);
      } catch (err) {
        forbidden.push(`${rel} unreadable (${err.code || err.message})`);
        continue;
      }
      if (st.isSymbolicLink()) {
        symlinks.push(rel);
        continue;
      }
      if (FORBIDDEN_BASENAMES.has(name) || name.startsWith('.env.') || name.endsWith('.pem') || name.endsWith('.key')) {
        forbidden.push(rel);
      }
      if (st.isDirectory()) walk(full);
      else if (st.isFile()) files.push(rel);
    }
  };
  if (!fs.existsSync(root)) return { files, symlinks, forbidden: ['bundle root missing'] };
  const rootStat = fs.lstatSync(root);
  if (rootStat.isSymbolicLink()) return { files, symlinks: ['.'], forbidden };
  walk(root);
  return { files, symlinks, forbidden };
}

function readTextIfPossible(file) {
  const buf = fs.readFileSync(file);
  if (buf.includes(0)) return null;
  const text = buf.toString('utf8');
  if (Buffer.from(text, 'utf8').compare(buf) !== 0) return null;
  return text;
}

function hardcodedPathHits(text) {
  const hits = [];
  HOME_UNIX_RE.lastIndex = 0;
  let match;
  while ((match = HOME_UNIX_RE.exec(text)) !== null) {
    if (!PLACEHOLDER_USER.test(match[1])) hits.push(match[0]);
  }
  HOME_LINUX_RE.lastIndex = 0;
  while ((match = HOME_LINUX_RE.exec(text)) !== null) {
    if (PLACEHOLDER_USER.test(match[1])) continue;
    // DaVinci Resolve ships its Linux scripting modules under the resolve account home.
    if (match[1] === 'resolve' && text.includes('/home/resolve/Developer/Scripting/Modules')) continue;
    hits.push(match[0]);
  }
  if (HOME_BOX_RE.test(text) && !hits.includes('/home/box')) hits.push('/home/box');
  HOME_WIN_RE.lastIndex = 0;
  while ((match = HOME_WIN_RE.exec(text)) !== null) {
    if (!PLACEHOLDER_USER.test(match[1])) hits.push(match[0]);
  }
  return hits;
}

function hashFile(file) {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

function listHashedFiles(root) {
  const walked = walkBundle(root);
  const entries = walked.files.map(rel => ({ rel, sha256: hashFile(path.join(root, rel)) }));
  return { ...walked, entries };
}

function rmTemp(dir) {
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch {
    /* best-effort cleanup */
  }
}

function inspectMcp(pluginRootDir, manifest, repoRoot) {
  const errors = [];
  const mcpPath = path.join(pluginRootDir, 'mcp.json');
  const docs = [];
  if (fs.existsSync(mcpPath)) docs.push({ label: 'mcp.json', file: mcpPath });
  const readme = path.join(pluginRootDir, 'README.md');
  if (fs.existsSync(readme)) docs.push({ label: 'README.md', file: readme });

  if (manifest && Object.prototype.hasOwnProperty.call(manifest, 'mcpServers')) {
    const value = manifest.mcpServers;
    if (typeof value === 'string') {
      const target = path.join(pluginRootDir, value);
      if (!fs.existsSync(target)) errors.push(`mcpServers path missing: ${value}`);
    } else if (value && typeof value === 'object') {
      const text = JSON.stringify(value);
      if (SECRET_VALUE.test(text)) errors.push('plugin.json mcpServers contains a secret-like value');
    }
  }

  if (fs.existsSync(mcpPath)) {
    let parsed;
    try {
      parsed = JSON.parse(fs.readFileSync(mcpPath, 'utf8'));
    } catch (err) {
      errors.push(`mcp.json is not valid JSON: ${err.message}`);
      parsed = null;
    }
    if (parsed) {
      if (!parsed.mcpServers || typeof parsed.mcpServers !== 'object' || Array.isArray(parsed.mcpServers)) {
        errors.push('mcp.json must contain an mcpServers object');
      }
      const text = JSON.stringify(parsed);
      if (SECRET_VALUE.test(text)) errors.push('mcp.json contains a secret-like value');
    }
  }

  const catalogPath = path.join(repoRoot, 'cursor-plugin', 'maps', 'mcp-servers.json');
  if (fs.existsSync(catalogPath)) {
    try {
      const catalog = JSON.parse(fs.readFileSync(catalogPath, 'utf8'));
      const text = JSON.stringify(catalog);
      if (SECRET_VALUE.test(text)) errors.push('mcp-servers.json contains a secret-like value');
    } catch (err) {
      errors.push(`mcp-servers.json is not valid JSON: ${err.message}`);
    }
  }

  const homeMcp = path.join(os.homedir(), '.cursor', 'mcp.json');
  const packagingSrc = fs.readFileSync(__filename, 'utf8');
  if (/writeFileSync\([^)]*mcp\.json/.test(packagingSrc) || packagingSrc.includes(homeMcp)) {
    errors.push('packaging check must not write ~/.cursor/mcp.json');
  }
  return errors;
}

function inspectBundle(options = {}) {
  const repoRoot = options.repoRoot;
  const root = options.pluginRoot || pluginRoot(repoRoot);
  const errors = [];
  if (!repoRoot) return { ok: false, errors: ['repoRoot is required'] };
  if (!fs.existsSync(root)) return { ok: false, errors: [`missing bundle ${root}`] };

  const manifestPath = path.join(root, '.cursor-plugin', 'plugin.json');
  if (!fs.existsSync(manifestPath)) {
    return { ok: false, errors: ['missing .cursor-plugin/plugin.json'] };
  }
  let manifest;
  try {
    manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  } catch (err) {
    return { ok: false, errors: [`plugin.json is not valid JSON: ${err.message}`] };
  }

  const schema = validatePluginManifest(manifest, { marketplace: true });
  if (!schema.ok) errors.push(...schema.errors.map(msg => `plugin.json: ${msg}`));

  const marketplace = inspectMarketplaceBundle(root);
  if (!marketplace.ok) errors.push(...marketplace.errors);

  if (typeof manifest.logo === 'string' && manifest.logo && !/^[a-z][a-z0-9+.-]*:/i.test(manifest.logo)) {
    const logoPath = path.join(root, manifest.logo);
    if (!fs.existsSync(logoPath)) errors.push(`logo file missing: ${manifest.logo}`);
  }

  const readmePath = path.join(root, 'README.md');
  if (!fs.existsSync(readmePath)) {
    errors.push('README.md missing');
  } else {
    const readme = fs.readFileSync(readmePath, 'utf8');
    for (const hit of unresolvedRelativeLinks(readme, readmePath, root)) {
      errors.push(`README.md broken relative link: ${hit.target} (line ${hit.line})`);
    }
  }

  const walked = walkBundle(root);
  for (const rel of walked.symlinks) errors.push(`symlink in bundle: ${rel}`);
  for (const rel of walked.forbidden) errors.push(`forbidden bundle file: ${rel}`);

  for (const rel of walked.files) {
    const text = readTextIfPossible(path.join(root, rel));
    if (text == null) continue;
    const hits = hardcodedPathHits(text);
    if (hits.length) errors.push(`hardcoded user-machine path in ${rel}: ${hits[0]}`);
  }

  try {
    const allowlist = JSON.parse(fs.readFileSync(path.join(repoRoot, 'cursor-plugin', 'maps', 'claude-bundle-allowlist.json'), 'utf8'));
    const scan = scanClaudeBundle(root, allowlist);
    if (scan.warnings && scan.warnings.length) {
      errors.push(`claude-only broken path: ${scan.warnings[0]}`);
    }
  } catch (err) {
    errors.push(`claude path scan failed: ${err.message}`);
  }

  errors.push(...inspectMcp(root, manifest, repoRoot));
  return { ok: errors.length === 0, errors, manifest };
}

function checkReproducibleBuild(repoRoot) {
  const stamp = `${process.pid}-${crypto.randomBytes(4).toString('hex')}`;
  const dirA = path.join('/tmp', `ecc-repro-${stamp}-a`);
  const dirB = path.join('/tmp', `ecc-repro-${stamp}-b`);
  const buildJs = path.join(repoRoot, 'scripts', 'cursor-plugin', 'build.js');
  try {
    fs.mkdirSync(dirA, { recursive: true });
    fs.mkdirSync(dirB, { recursive: true });
    for (const out of [dirA, dirB]) {
      const result = spawnSync(process.execPath, [buildJs, '--out', out], {
        cwd: repoRoot,
        encoding: 'utf8',
        timeout: 180000,
        maxBuffer: 20 * 1024 * 1024,
      });
      if (result.status !== 0) {
        const detail = String(result.stderr || result.stdout || 'build failed').split('\n')[0];
        return { ok: false, details: `reproducible build failed: ${detail}` };
      }
    }
    const left = listHashedFiles(dirA);
    const right = listHashedFiles(dirB);
    if (left.files.join('\n') !== right.files.join('\n')) {
      return { ok: false, details: 'reproducible build file lists differ' };
    }
    for (let i = 0; i < left.entries.length; i += 1) {
      if (left.entries[i].sha256 !== right.entries[i].sha256) {
        return { ok: false, details: `reproducible build hash mismatch: ${left.entries[i].rel}` };
      }
    }
    return { ok: true, details: `repro files=${left.files.length}` };
  } finally {
    rmTemp(dirA);
    rmTemp(dirB);
    try {
      for (const name of fs.readdirSync('/tmp')) {
        if (name.startsWith(`ecc-repro-${stamp}`)) rmTemp(path.join('/tmp', name));
      }
    } catch {
      /* ignore */
    }
  }
}

function run(ctx) {
  const repoRoot = ctx && ctx.repoRoot;
  if (typeof repoRoot !== 'string' || repoRoot === '') {
    throw new TypeError('packaging: ctx.repoRoot must be a non-empty string');
  }
  const inspected = inspectBundle({ repoRoot, pluginRoot: ctx.pluginRoot });
  if (!inspected.ok) {
    return { ok: false, details: inspected.errors[0] };
  }
  if (ctx.skipRepro === true) {
    return { ok: true, details: 'schema+marketplace+hygiene+mcp ok' };
  }
  const repro = checkReproducibleBuild(repoRoot);
  if (!repro.ok) return repro;
  return {
    ok: true,
    details: `schema=ok marketplace=ok hygiene=ok mcp=ok ${repro.details}`,
  };
}

module.exports = {
  run,
  inspectBundle,
  checkReproducibleBuild,
  walkBundle,
  hardcodedPathHits,
  pluginRoot,
};
