'use strict';

/**
 * Build-time ECC -> EGB rebrand for the shipped plugin bundle.
 * Upstream sources stay untouched. Brand tokens are renamed; third-party
 * package ids, attribution URLs, keccak/execCmd substrings, and legacy
 * ECC_* fallbacks in runtime scripts are preserved.
 */

const fs = require('fs');
const path = require('path');
const yaml = require('js-yaml');
const T = require('./transforms');

const TEXT_EXT_RE = /\.(?:md|mdc|js|cjs|mjs|json|py|sh|txt|yml|yaml|toml|svg)$/i;
const CODE_EXT_RE = /\.(?:js|cjs|mjs|py|sh)$/i;
const FRONTMATTER_EXT_RE = /\.(?:md|mdc)$/i;

const PRESERVE_TOKENS = [
  'ecc-universal',
  'ecc-agentshield',
  'ecc-tasteforge',
  'ecc-proof',
  'ECC-Tools',
  'everything-claude-code',
  'claude-settings-lock',
  'post:ecc-metrics-bridge',
  'post:ecc-context-monitor',
  'ecc-statusline',
];

const URL_RE = /https?:\/\/[^\s)\]>'"`]+/gi;
const CRYPTO_ECC_RE = /\b(?:Elliptic Curve(?: Cryptography)?|ECDSA|ECDH|secp256k1|P-256)\b/i;

function toPosix(rel) {
  return String(rel || '').split(path.sep).join('/');
}

function isBrandEccSegment(name) {
  return /(^|[^A-Za-z0-9])ecc([^A-Za-z0-9]|$)/i.test(String(name || ''));
}

function rebrandSegment(name) {
  return String(name || '').replace(/(^|[^A-Za-z0-9])(ecc)(?=[^A-Za-z0-9]|$)/gi, (match, pre, tok) => {
    if (tok === 'ECC') return `${pre}EGB`;
    if (tok === 'Ecc') return `${pre}Egb`;
    return `${pre}egb`;
  });
}

function rebrandRelPath(rel) {
  return toPosix(rel).split('/').map(rebrandSegment).join('/');
}

function walkBundle(root, options = {}) {
  const files = [];
  const dirs = [];
  const walk = dir => {
    if (!fs.existsSync(dir)) return;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const full = path.join(dir, entry.name);
      const rel = toPosix(path.relative(root, full));
      if (entry.isSymbolicLink()) {
        if (options.throwOnSymlink) throw new Error(`symlink in bundle during rebrand: ${rel}`);
        continue;
      }
      if (entry.isDirectory()) {
        dirs.push(rel);
        walk(full);
      } else if (entry.isFile()) {
        files.push(rel);
      }
    }
  };
  walk(root);
  return { files, dirs };
}

function buildRenameMap(root) {
  const { files, dirs } = walkBundle(root, { throwOnSymlink: true });
  const pathMap = new Map();
  const slugMap = new Map();
  const collisions = [];
  const planned = new Set(files);

  const consider = rel => {
    const next = rebrandRelPath(rel);
    if (next === rel) return;
    pathMap.set(rel, next);
    const base = path.posix.basename(rel).replace(/\.(?:md|mdc)$/i, '');
    const nextBase = path.posix.basename(next).replace(/\.(?:md|mdc)$/i, '');
    if (base !== nextBase) slugMap.set(base, nextBase);
    const parent = path.posix.dirname(rel);
    const parentBase = parent === '.' ? '' : path.posix.basename(parent);
    const nextParentBase = path.posix.basename(path.posix.dirname(next));
    if (parentBase && parentBase !== nextParentBase) slugMap.set(parentBase, nextParentBase);
  };

  for (const rel of files) consider(rel);
  for (const rel of dirs) consider(rel);

  const targets = new Map();
  for (const [from, to] of pathMap) {
    if (!files.includes(from) && !dirs.includes(from)) continue;
    if (planned.has(to) && !pathMap.has(to) && to !== from) {
      collisions.push(`${from} -> ${to} collides with existing ${to}`);
    }
    if (targets.has(to) && targets.get(to) !== from) {
      collisions.push(`${from} and ${targets.get(to)} both rename to ${to}`);
    }
    targets.set(to, from);
  }
  if (collisions.length) {
    throw new Error(`egb rebrand filename collision:\n${collisions.join('\n')}`);
  }
  return { pathMap, slugMap, files, dirs };
}

function shield(text, shielded) {
  let out = String(text);
  const hold = value => {
    const key = `\u0000EGBHOLD${shielded.length}\u0000`;
    shielded.push(value);
    return key;
  };
  out = out.replace(URL_RE, match => hold(match));
  out = out.replace(/\b[A-Za-z0-9_.-]+\/ECC(?:[#@][^\s)`'"\]]*)?/g, match => hold(match));
  out = out.replace(/\bnpx ecc-universal ecc\b/g, match => hold(match));
  out = out.replace(/--package ecc-universal ecc\b/g, match => hold(match));
  out = out.replace(/`ecc(?:\s[^`]*)?`/g, match => hold(match));
  out = out.replace(/\becc (?:setup|install|ito|nasiko)\b/g, match => hold(match));
  out = out.replace(/"name": "ecc-universal"/g, match => hold(match));
  for (const token of PRESERVE_TOKENS) {
    if (!token) continue;
    out = out.split(token).join(hold(token));
  }
  return out;
}

function unshield(text, shielded) {
  return String(text).replace(/\u0000EGBHOLD(\d+)\u0000/g, (_, index) => shielded[Number(index)]);
}

function rewriteBrandText(text, options = {}) {
  const shielded = [];
  let out = shield(text, shielded);
  const code = Boolean(options.code);
  const preserveLegacyEnvDocs = Boolean(options.preserveLegacyEnvDocs);

  const pluginRootHold = [];
  const holdRoot = value => {
    const key = `\u0000EGBROOT${pluginRootHold.length}\u0000`;
    pluginRootHold.push(value);
    return key;
  };
  out = out.replace(
    /\$\{ECC_PLUGIN_ROOT:-\$\{CURSOR_PLUGIN_ROOT:-([^}]*)\}\}/g,
    (_, rest) => holdRoot(`\${EGB_PLUGIN_ROOT:-\${ECC_PLUGIN_ROOT:-\${CURSOR_PLUGIN_ROOT:-${rest}}}`)
  );
  out = out.replace(/\$\{ECC_PLUGIN_ROOT\}/g, () => holdRoot('${EGB_PLUGIN_ROOT:-${ECC_PLUGIN_ROOT}}'));
  out = out.replace(/\$ECC_PLUGIN_ROOT(?![A-Za-z0-9_])/g, () => holdRoot('${EGB_PLUGIN_ROOT:-$ECC_PLUGIN_ROOT}'));

  out = out.replace(/~\/\.cursor\/ecc\b/g, '~/.cursor/egb');
  out = out.replace(/\.cursor\/ecc\b/g, '.cursor/egb');
  out = out.replace(/\.cursor\\ecc\b/g, '.cursor\\egb');
  out = out.replace(/~\/\.ecc\b/g, '~/.egb');
  out = out.replace(/(^|[^A-Za-z0-9_])\.ecc\//g, '$1.egb/');
  out = out.replace(/(^|[^A-Za-z0-9_])\.ecc\b/g, '$1.egb');
  out = out.replace(/\.ecc-design\b/g, '.egb-design');
  out = out.replace(/ecc-agent-data\.json/g, 'egb-agent-data.json');
  out = out.replace(/DEFAULT_CURSOR_ECC_DIR_SEGMENTS/g, 'DEFAULT_CURSOR_EGB_DIR_SEGMENTS');

  out = out.replace(/(^|[^A-Za-z0-9])ecc-/gi, (_, pre) => `${pre}egb-`);
  out = out.replace(/(^|[^A-Za-z0-9])ECC-/g, (_, pre) => `${pre}EGB-`);
  out = out.replace(/-ecc(?![A-Za-z0-9])/gi, '-egb');
  out = out.replace(/-ECC(?![A-Za-z0-9])/g, '-EGB');
  out = out.replace(/\becc_/g, 'egb_');
  out = out.replace(/\becc(?=[A-Z])/g, 'egb');
  out = out.replace(/\bEcc(?=[A-Z])/g, 'Egb');

  if (!code && !preserveLegacyEnvDocs) {
    out = out.replace(/\bECC_AGENT_DATA_HOME\b/g, 'EGB_DATA_HOME');
    out = out.replace(/\bECC_([A-Z0-9_]+)\b/g, 'EGB_$1');
    out = out.replace(/process\.env\.EGB_([A-Z0-9_]+)(?![A-Z0-9_])(?!\s*\|\|\s*process\.env\.ECC_)(?!\s*=)/g, (match, name) => {
      const legacy = name === 'DATA_HOME' ? 'ECC_AGENT_DATA_HOME' : `ECC_${name}`;
      return `((process.env.EGB_${name} != null && String(process.env.EGB_${name}).trim() !== '') ? process.env.EGB_${name} : process.env.${legacy})`;
    });
  }

  out = out.replace(/\bECC\b/g, (match, offset, source) => {
    const window = source.slice(Math.max(0, offset - 48), offset + 48);
    if (CRYPTO_ECC_RE.test(window)) return match;
    return 'EGB';
  });
  out = out.replace(/\becc\b/g, 'egb');
  out = out.replace(/Everything Claude Code/g, 'Everything Grok Build');

  out = unshield(out, shielded);
  return out.replace(/\u0000EGBROOT(\d+)\u0000/g, (_, index) => pluginRootHold[Number(index)]);
}

function primaryEnvName(legacyName) {
  return legacyName === 'ECC_AGENT_DATA_HOME' ? 'EGB_DATA_HOME' : legacyName.replace(/^ECC_/, 'EGB_');
}

function envFallbackExpr(objectExpr, legacyName) {
  const primary = `${objectExpr}.${primaryEnvName(legacyName)}`;
  const legacy = `${objectExpr}.${legacyName}`;
  return `((${primary} != null && String(${primary}).trim() !== '') ? ${primary} : ${legacy})`;
}

function envIndexFallbackExpr(primary, legacy) {
  const primaryExpr = `process.env['${primary}']`;
  const legacyExpr = `process.env['${legacy}']`;
  return `((${primaryExpr} != null && String(${primaryExpr}).trim() !== '') ? ${primaryExpr} : ${legacyExpr})`;
}

function rewriteCodeEnvFallbacks(text) {
  let out = String(text);
  out = out.replace(/\b(process\.env|env|ctx\.env)\.(ECC_[A-Z0-9_]+)\b(?!\s*=)/g, (match, obj, name, offset, source) => {
    const before = source.slice(Math.max(0, offset - 80), offset);
    if (before.includes('??') || before.includes(primaryEnvName(name))) return match;
    return envFallbackExpr(obj, name);
  });
  out = out.replace(/process\.env\[['"](ECC_[A-Z0-9_]+)['"]\]/g, (match, name) => {
    return envIndexFallbackExpr(primaryEnvName(name), name);
  });
  out = out.replace(/os\.environ\.get\(\s*['"](ECC_[A-Z0-9_]+)['"]\s*\)/g, (match, name) => {
    const primary = primaryEnvName(name);
    return `((str(os.environ.get('${primary}') or '').strip() and os.environ.get('${primary}')) or os.environ.get('${name}'))`;
  });
  return out;
}

function isDualAwareRuntime(rel) {
  return rel === 'hooks/adapter-full.js'
    || rel === 'hooks/clv2-store.js'
    || rel === 'hooks/run.js'
    || rel === 'hooks/clv2-gate.js';
}

function preservesLegacyEnvDocs(rel) {
  return rel === 'README.md' || rel === 'CHANGELOG.md' || rel === '.cursor-plugin/plugin.json';
}

function patchAgentDataHome(text) {
  let out = String(text);
  out = out.replace(
    "const AGENT_DATA_HOME_ENV = 'ECC_AGENT_DATA_HOME';",
    "const AGENT_DATA_HOME_ENV = 'EGB_DATA_HOME';\nconst LEGACY_AGENT_DATA_HOME_ENV = 'ECC_AGENT_DATA_HOME';"
  );
  out = out.replace(
    "const DEFAULT_CURSOR_ECC_DIR_SEGMENTS = ['.cursor', 'ecc'];",
    "const DEFAULT_CURSOR_EGB_DIR_SEGMENTS = ['.cursor', 'egb'];\nconst DEFAULT_CURSOR_ECC_DIR_SEGMENTS = DEFAULT_CURSOR_EGB_DIR_SEGMENTS;"
  );
  out = out.replace(
    "const DEFAULT_CURSOR_EGB_DIR_SEGMENTS = ['.cursor', 'ecc'];",
    "const DEFAULT_CURSOR_EGB_DIR_SEGMENTS = ['.cursor', 'egb'];"
  );
  out = out.replace(
    "path.join('.cursor', 'ecc-agent-data.json')",
    "path.join('.cursor', 'egb-agent-data.json')"
  );
  out = out.replace(
    "path.join('.cursor', 'egb-agent-data.json')",
    "path.join('.cursor', 'egb-agent-data.json')"
  );
  if (!out.includes('LEGACY_AGENT_DATA_HOME_ENV')) {
    out = out.replace(
      'const fromEnv = expandHomePath(process.env[AGENT_DATA_HOME_ENV]);',
      'const fromEnv = expandHomePath((process.env[AGENT_DATA_HOME_ENV] != null && String(process.env[AGENT_DATA_HOME_ENV]).trim() !== "") ? process.env[AGENT_DATA_HOME_ENV] : process.env[LEGACY_AGENT_DATA_HOME_ENV]);'
    );
  } else if (!out.includes('process.env[LEGACY_AGENT_DATA_HOME_ENV]')) {
    out = out.replace(
      /const fromEnv = expandHomePath\([^)]+\);/,
      'const fromEnv = expandHomePath((process.env[AGENT_DATA_HOME_ENV] != null && String(process.env[AGENT_DATA_HOME_ENV]).trim() !== "") ? process.env[AGENT_DATA_HOME_ENV] : process.env[LEGACY_AGENT_DATA_HOME_ENV]);'
    );
  }
  out = out.replace(
    'parsed.agentDataHome || parsed.ECC_AGENT_DATA_HOME',
    'parsed.agentDataHome || parsed.EGB_DATA_HOME || parsed.ECC_AGENT_DATA_HOME'
  );
  out = out.replace(
    'parsed.agentDataHome || parsed.EGB_AGENT_DATA_HOME',
    'parsed.agentDataHome || parsed.EGB_DATA_HOME || parsed.ECC_AGENT_DATA_HOME'
  );
  out = out.replace(/ECC_AGENT_DATA_HOME:/g, 'EGB_DATA_HOME:');
  out = out.replace(
    "return path.join(getHomeDirFromEnv(), ...DEFAULT_CURSOR_ECC_DIR_SEGMENTS);",
    "return path.join(getHomeDirFromEnv(), ...DEFAULT_CURSOR_EGB_DIR_SEGMENTS);"
  );
  out = out.replace(
    "return path.join(getHomeDirFromEnv(), ...DEFAULT_CURSOR_EGB_DIR_SEGMENTS);",
    "return path.join(getHomeDirFromEnv(), ...DEFAULT_CURSOR_EGB_DIR_SEGMENTS);"
  );
  if (!out.includes("egb-agent-data.json") || !out.includes('ecc-agent-data.json')) {
    out = out.replace(
      'return readProjectConfigAt(path.join(path.resolve(projectDir), PROJECT_CONFIG_RELATIVE));',
      "const primary = readProjectConfigAt(path.join(path.resolve(projectDir), PROJECT_CONFIG_RELATIVE));\n"
        + "  if (primary) return primary;\n"
        + "  return readProjectConfigAt(path.join(path.resolve(projectDir), '.cursor', 'ecc-agent-data.json'));"
    );
  }
  return out;
}

function rewriteFrontmatterName(content, rel) {
  if (!FRONTMATTER_EXT_RE.test(rel)) return content;
  const parts = T.splitFrontmatter(content);
  if (!parts.frontmatter) return content;
  let doc;
  try {
    doc = yaml.load(parts.frontmatter, { schema: yaml.JSON_SCHEMA });
  } catch (err) {
    throw new Error(`invalid YAML frontmatter after rebrand: ${rel}: ${err.message}`);
  }
  if (!doc || typeof doc !== 'object' || Array.isArray(doc) || typeof doc.name !== 'string') {
    return content;
  }
  const nextName = rebrandSegment(doc.name);
  if (nextName === doc.name) {
    yaml.load(parts.frontmatter, { schema: yaml.JSON_SCHEMA });
    return content;
  }
  const updated = parts.frontmatter.replace(
    /^name:[ \t]*.*$/m,
    `name: ${nextName}`
  );
  const rendered = `---\n${updated}\n---\n${parts.body.replace(/^\r?\n/, '')}`;
  const again = T.splitFrontmatter(rendered);
  const parsed = yaml.load(again.frontmatter, { schema: yaml.JSON_SCHEMA });
  if (!parsed || parsed.name !== nextName) {
    throw new Error(`frontmatter name rewrite failed: ${rel}`);
  }
  return rendered;
}

function rewriteFileContent(rel, content) {
  const code = CODE_EXT_RE.test(rel);
  let out = preservesLegacyEnvDocs(rel)
    ? content
    : rewriteBrandText(content, { code });
  if (code && !isDualAwareRuntime(rel)) out = rewriteCodeEnvFallbacks(out);
  if (rel === 'scripts/lib/agent-data-home.js' || rel.endsWith('/agent-data-home.js')) {
    out = patchAgentDataHome(out);
  }
  if (rel === 'package.json') {
    const pkg = JSON.parse(content);
    const frozenDescription = pkg.description;
    const frozenName = pkg.name;
    out = rewriteBrandText(content, { code: false });
    const next = JSON.parse(out);
    next.name = frozenName;
    next.description = frozenDescription;
    out = `${JSON.stringify(next, null, 2)}\n`;
  }
  if (rel === '.cursor-plugin/plugin.json') {
    const manifest = JSON.parse(out);
    if (typeof manifest.description === 'string') {
      manifest.description = manifest.description.replace(/\bfrom EGB\b/, 'from ECC');
    }
    out = `${JSON.stringify(manifest, null, 2)}\n`;
  }
  if (rel.endsWith('.json')) JSON.parse(out);
  out = rewriteFrontmatterName(out, rel);
  return out;
}

function applyRenames(root, pathMap) {
  const entries = [...pathMap.entries()]
    .filter(([from]) => {
      const src = path.join(root, from);
      return fs.existsSync(src) && fs.lstatSync(src).isFile();
    })
    .sort((a, b) => b[0].length - a[0].length);
  for (const [from, to] of entries) {
    const src = path.join(root, from);
    const dest = path.join(root, to);
    if (!fs.existsSync(src)) continue;
    if (fs.existsSync(dest) && path.resolve(src) !== path.resolve(dest)) {
      throw new Error(`egb rebrand collision: ${to}`);
    }
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.renameSync(src, dest);
  }
  const leftovers = [];
  const walk = dir => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
        if (isBrandEccSegment(entry.name)) leftovers.push(toPosix(path.relative(root, full)));
      }
    }
  };
  walk(root);
  leftovers.sort((a, b) => b.length - a.length);
  for (const rel of leftovers) {
    const src = path.join(root, rel);
    if (!fs.existsSync(src)) continue;
    const dest = path.join(root, rebrandRelPath(rel));
    if (fs.existsSync(dest)) continue;
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.renameSync(src, dest);
  }
  const prune = dir => {
    if (!fs.existsSync(dir)) return;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.isDirectory()) prune(path.join(dir, entry.name));
    }
    if (dir !== root && fs.readdirSync(dir).length === 0) fs.rmdirSync(dir);
  };
  prune(root);
}

function rebrandBundle(root) {
  if (!root || !fs.existsSync(root)) throw new Error(`egb rebrand missing bundle: ${root}`);
  const rename = buildRenameMap(root);
  const rewritten = [];
  for (const rel of rename.files) {
    const abs = path.join(root, rel);
    const buf = fs.readFileSync(abs);
    if (buf.includes(0) || !TEXT_EXT_RE.test(rel)) continue;
    const text = buf.toString('utf8');
    if (Buffer.from(text, 'utf8').compare(buf) !== 0) continue;
    const next = rewriteFileContent(rel, text);
    if (next !== text) {
      fs.writeFileSync(abs, next);
      rewritten.push(rel);
    }
  }
  applyRenames(root, rename.pathMap);
  return {
    renamed: [...rename.pathMap.entries()]
      .filter(([from]) => rename.files.includes(from) || rename.dirs.includes(from))
      .map(([from, to]) => ({ from, to }))
      .sort((a, b) => a.from.localeCompare(b.from)),
    rewritten: rewritten.sort(),
    slugs: Object.fromEntries([...rename.slugMap.entries()].sort((a, b) => a[0].localeCompare(b[0]))),
  };
}

function inspectEgbBundle(root) {
  const errors = [];
  if (!root || !fs.existsSync(root)) return ['egb bundle missing'];
  try {
    return inspectEgbBundleInner(root, errors);
  } catch (err) {
    errors.push(`egb inspect unreadable: ${err.code || err.message}`);
    return errors;
  }
}

function inspectEgbBundleInner(root, errors) {
  for (const rel of listBrandEccNames(root)) errors.push(`ecc filename remains: ${rel}`);
  const manifestPath = path.join(root, '.cursor-plugin', 'plugin.json');
  if (fs.existsSync(manifestPath)) {
    try {
      const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
      if (manifest.logo && !fs.existsSync(path.join(root, manifest.logo))) {
        errors.push(`plugin logo missing: ${manifest.logo}`);
      }
      for (const key of ['rules', 'agents', 'skills', 'commands', 'hooks']) {
        if (typeof manifest[key] === 'string' && !fs.existsSync(path.join(root, manifest[key]))) {
          errors.push(`plugin path missing: ${manifest[key]}`);
        }
      }
    } catch (err) {
      errors.push(`plugin.json invalid: ${err.message}`);
    }
  }
  const hooksPath = path.join(root, 'hooks', 'hooks.json');
  if (fs.existsSync(hooksPath)) {
    try {
      const doc = JSON.parse(fs.readFileSync(hooksPath, 'utf8'));
      const text = JSON.stringify(doc);
      const scriptRe = /hooks\/[A-Za-z0-9._-]+\.js/g;
      let match;
      while ((match = scriptRe.exec(text)) !== null) {
        if (!fs.existsSync(path.join(root, match[0]))) errors.push(`hooks.json missing script ${match[0]}`);
      }
    } catch (err) {
      errors.push(`hooks.json invalid: ${err.message}`);
    }
  }
  const scriptsRoot = path.join(root, 'scripts');
  const walkJs = dir => {
    if (!fs.existsSync(dir)) return;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walkJs(full);
      else if (/\.(?:js|cjs|mjs)$/.test(entry.name)) {
        const content = fs.readFileSync(full, 'utf8');
        const req = /require\(\s*['"](\.[^'"]+)['"]\s*\)/g;
        let match;
        while ((match = req.exec(content)) !== null) {
          const resolved = path.resolve(path.dirname(full), match[1]);
          const candidates = [resolved, `${resolved}.js`, `${resolved}.cjs`, `${resolved}.mjs`, path.join(resolved, 'index.js')];
          if (!candidates.some(candidate => fs.existsSync(candidate))) {
            errors.push(`broken require ${toPosix(path.relative(root, full))} -> ${match[1]}`);
          }
        }
      }
    }
  };
  walkJs(scriptsRoot);
  const guide = path.join(root, 'commands', 'egb-egb-guide.md');
  if (!fs.existsSync(guide) && fs.existsSync(path.join(root, 'commands'))) {
    errors.push('missing renamed command egb-egb-guide.md');
  }
  if (!fs.existsSync(path.join(root, 'skills', 'egb-guide', 'SKILL.md')) && fs.existsSync(path.join(root, 'skills'))) {
    errors.push('missing renamed skill egb-guide');
  }
  if (fs.existsSync(path.join(root, 'skills', 'nodejs-keccak256')) === false && fs.existsSync(path.join(root, 'skills'))) {
    errors.push('nodejs-keccak256 was renamed');
  }
  return errors;
}

function listBrandEccNames(root) {
  const hits = [];
  let files = [];
  let dirs = [];
  try {
    ({ files, dirs } = walkBundle(root));
  } catch (err) {
    return [];
  }
  for (const rel of [...dirs, ...files]) {
    const base = path.posix.basename(rel);
    if (isBrandEccSegment(base)) hits.push(rel);
  }
  return hits.sort();
}

module.exports = {
  PRESERVE_TOKENS,
  isBrandEccSegment,
  rebrandSegment,
  rebrandRelPath,
  rewriteBrandText,
  rewriteCodeEnvFallbacks,
  rewriteFileContent,
  rewriteFrontmatterName,
  buildRenameMap,
  rebrandBundle,
  listBrandEccNames,
  inspectEgbBundle,
  walkBundle,
};
