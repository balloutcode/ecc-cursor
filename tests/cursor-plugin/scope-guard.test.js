/**
 * Scope classification + scope-guard fixtures.
 *
 * Run with: node tests/cursor-plugin/scope-guard.test.js
 * (picked up by tests/run-all.js; ECC_TEST_ONLY=cursor-plugin selects it)
 */

'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const {
  loadScope,
  resolveScope,
  classifyPath,
  classifyGitPath,
  classifyChange,
  parseNameStatusLine,
  normalizeRepoPath,
} = require('../../scripts/lib/cursor-plugin/scope');
const {
  envWithoutGitConfigOverrides,
  parseNameStatusZ,
  normalizeGitPath,
} = require('../../scripts/lib/cursor-plugin/git-paths');

const REPO_ROOT = path.resolve(__dirname, '..', '..');
const SCOPE_PATH = path.join(REPO_ROOT, 'cursor-plugin', 'maps', 'scope.json');
const SCOPE_GUARD = path.join(REPO_ROOT, 'scripts', 'cursor-plugin', 'scope-guard.js');

function test(name, fn) {
  try {
    fn();
    console.log(`  PASS: ${name}`);
    return true;
  } catch (err) {
    console.log(`  FAIL: ${name}`);
    console.log(`    Error: ${err.message}`);
    return false;
  }
}

function runTests() {
  console.log('\n=== Testing cursor-plugin scope-guard ===\n');
  let passed = 0;
  let failed = 0;
  const check = (name, fn) => {
    if (test(name, fn)) passed += 1;
    else failed += 1;
  };

  const scope = loadScope(SCOPE_PATH);

  check('loads scope.json with five allowed roots', () => {
    assert.strictEqual(scope.allowedRoots.length, 5);
    assert.ok(scope.allowedRoots.includes('scripts/cursor-plugin/'));
    assert.ok(scope.allowedRoots.includes('docs/cursor-plugin/'));
    assert.ok(scope.phases && typeof scope.phases.profiles === 'object');
  });

  check('allowed path under scripts/cursor-plugin', () => {
    assert.strictEqual(classifyPath('scripts/cursor-plugin/build.js', scope), 'allowed');
  });

  check('allowed path under docs/cursor-plugin', () => {
    assert.strictEqual(classifyPath('docs/cursor-plugin/AGENT-RULES.md', scope), 'guard');
  });

  check('upstream skills path is out of scope', () => {
    assert.strictEqual(classifyPath('skills/tdd-workflow/SKILL.md', scope), 'out_of_scope');
  });

  check('upstream agents path is out of scope', () => {
    assert.strictEqual(classifyPath('agents/planner.md', scope), 'out_of_scope');
  });

  check('root package.json is out of scope', () => {
    assert.strictEqual(classifyPath('package.json', scope), 'out_of_scope');
  });

  check('yarn.lock is out of scope', () => {
    assert.strictEqual(classifyPath('yarn.lock', scope), 'out_of_scope');
  });

  check('.github path is out of scope', () => {
    assert.strictEqual(classifyPath('.github/workflows/ci.yml', scope), 'out_of_scope');
  });

  check('dev harness paths are allowed', () => {
    const devPaths = [
      '.cursor/rules/ecc-cursor-dev-always.mdc',
      '.cursor/rules/ecc-cursor-dev-facts.mdc',
      '.cursor/skills/ecc-cursor-dev-loop/SKILL.md',
      '.claude/settings.json',
      '.cursor/environment.json',
    ];
    for (const p of devPaths) {
      assert.strictEqual(classifyPath(p, scope), 'allowed', p);
      assert.strictEqual(classifyGitPath(p, scope), 'allowed', p);
    }
  });

  check('.cursor/environment.json allowed; .cursor/other.json out of scope', () => {
    assert.strictEqual(classifyPath('.cursor/environment.json', scope), 'allowed');
    assert.strictEqual(classifyPath('.cursor/other.json', scope), 'out_of_scope');
  });

  check('each devHarnessPaths entry appears in always rule and UPSTREAM.md', () => {
    const raw = JSON.parse(fs.readFileSync(SCOPE_PATH, 'utf8'));
    const devPaths = raw.core.devHarnessPaths;
    const always = fs.readFileSync(
      path.join(REPO_ROOT, '.cursor', 'rules', 'ecc-cursor-dev-always.mdc'),
      'utf8'
    );
    const upstream = fs.readFileSync(
      path.join(REPO_ROOT, 'docs', 'cursor-plugin', 'UPSTREAM.md'),
      'utf8'
    );
    for (const p of devPaths) {
      assert.ok(always.includes(p), `missing in always rule: ${p}`);
      assert.ok(upstream.includes(p), `missing in UPSTREAM.md: ${p}`);
    }
  });

  check('dev harness paths in always rule, UPSTREAM, AGENT-RULES ⊆ scope.json devHarnessPaths', () => {
    const raw = JSON.parse(fs.readFileSync(SCOPE_PATH, 'utf8'));
    const allowed = new Set(raw.core.devHarnessPaths);
    const always = fs.readFileSync(
      path.join(REPO_ROOT, '.cursor', 'rules', 'ecc-cursor-dev-always.mdc'),
      'utf8'
    );
    const upstream = fs.readFileSync(
      path.join(REPO_ROOT, 'docs', 'cursor-plugin', 'UPSTREAM.md'),
      'utf8'
    );
    const agentRules = fs.readFileSync(
      path.join(REPO_ROOT, 'docs', 'cursor-plugin', 'AGENT-RULES.md'),
      'utf8'
    );
    const backtickPaths = (text) => {
      const out = [];
      const re = /`(\.(?:cursor|claude)\/[^`]+)`/g;
      let m;
      while ((m = re.exec(text)) !== null) out.push(m[1]);
      return out;
    };
    const alwaysMatch = always.match(
      /devHarnessPaths[^:]*:([\s\S]*?)(?=\n- One branch|\n- Do not)/
    );
    const alwaysList = backtickPaths(alwaysMatch ? alwaysMatch[1] : '');
    for (const p of alwaysList) {
      assert.ok(allowed.has(p), `always rule lists ${p} but not in devHarnessPaths`);
    }
    const upstreamLine = upstream.split('\n').find(l => l.includes('devHarnessPaths')) || '';
    for (const p of backtickPaths(upstreamLine)) {
      assert.ok(allowed.has(p), `UPSTREAM lists ${p} but not in devHarnessPaths`);
    }
    const nativeIdx = agentRules.indexOf('## Native dev harness');
    const nextSection = agentRules.indexOf('\n## ', nativeIdx + 1);
    const nativeSection = agentRules.slice(nativeIdx, nextSection === -1 ? undefined : nextSection);
    const agentList = backtickPaths(nativeSection).filter(
      p => !p.includes('*') && !p.includes('hooks.json') && !p.includes('permissions.json')
    );
    for (const p of agentList) {
      assert.ok(allowed.has(p), `AGENT-RULES lists ${p} but not in devHarnessPaths`);
    }
    for (const p of allowed) {
      assert.ok(agentRules.includes(p), `AGENT-RULES missing devHarness path: ${p}`);
    }
  });

  check('.cursor/environment.json install restores yarn.lock and memory-mcp.mjs', () => {
    if (process.platform === 'win32') {
      console.log('  SKIP: environment.json install (win32)');
      return;
    }
    const envPath = path.join(REPO_ROOT, '.cursor', 'environment.json');
    const raw = fs.readFileSync(envPath, 'utf8');
    assert.ok(raw.endsWith('\n'), 'environment.json must end with a newline');
    const env = JSON.parse(raw);
    assert.ok(env && typeof env === 'object' && !Array.isArray(env), 'JSON object');
    assert.deepStrictEqual(Object.keys(env), ['install']);
    assert.strictEqual(typeof env.install, 'string');
    const expected = 's=0; npm ci --ignore-scripts || s=$?; git checkout -- yarn.lock scripts/memory-mcp.mjs; exit $s';
    assert.strictEqual(env.install, expected);

    const repo = fs.mkdtempSync(path.join('/tmp', 'ecc-env-install-'));
    const fakeBin = fs.mkdtempSync(path.join('/tmp', 'ecc-env-npm-'));
    const gitEnv = {
      ...envWithoutGitConfigOverrides(),
      GIT_AUTHOR_NAME: 'ecc',
      GIT_AUTHOR_EMAIL: 'ecc@example.com',
      GIT_COMMITTER_NAME: 'ecc',
      GIT_COMMITTER_EMAIL: 'ecc@example.com',
      PATH: `${fakeBin}:${process.env.PATH || ''}`,
    };
    const git = (args) => {
      const r = spawnSync('git', args, { cwd: repo, env: gitEnv, encoding: 'utf8' });
      assert.strictEqual(r.status, 0, `git ${args.join(' ')}: ${(r.stderr || r.stdout || '').trim()}`);
    };
    try {
      fs.writeFileSync(path.join(fakeBin, 'npm'), [
        '#!/bin/sh',
        "printf 'DIRTY\\n' >> yarn.lock",
        'chmod 755 scripts/memory-mcp.mjs',
        'exit "${NPM_EXIT:-1}"',
        '',
      ].join('\n'), { mode: 0o755 });
      git(['init', '-b', 'main']);
      git(['config', 'core.filemode', 'true']);
      fs.mkdirSync(path.join(repo, 'scripts'));
      const lockBody = 'lock-v1\n';
      const mcpBody = 'console.log("mcp")\n';
      const lockPath = path.join(repo, 'yarn.lock');
      const mcpPath = path.join(repo, 'scripts', 'memory-mcp.mjs');
      fs.writeFileSync(lockPath, lockBody, { mode: 0o644 });
      fs.writeFileSync(mcpPath, mcpBody, { mode: 0o644 });
      fs.chmodSync(lockPath, 0o644);
      fs.chmodSync(mcpPath, 0o644);
      git(['add', 'yarn.lock', 'scripts/memory-mcp.mjs']);
      git(['-c', 'commit.gpgsign=false', 'commit', '-m', 'init']);
      const modeOf = (rel) => fs.statSync(path.join(repo, rel)).mode & 0o777;
      assert.strictEqual(modeOf('yarn.lock'), 0o644);
      assert.strictEqual(modeOf('scripts/memory-mcp.mjs'), 0o644);

      const shells = [{ bin: 'sh', flags: ['-c', '-ec'] }];
      if (spawnSync('bash', ['-c', 'exit 0'], { encoding: 'utf8' }).status === 0) {
        shells.push({ bin: 'bash', flags: ['-c', '-ec'] });
      }
      for (const npmExit of [1, 0]) {
        for (const { bin, flags } of shells) {
          for (const flag of flags) {
            git(['checkout', '--', 'yarn.lock', 'scripts/memory-mcp.mjs']);
            const r = spawnSync(bin, [flag, env.install], {
              cwd: repo,
              env: { ...gitEnv, NPM_EXIT: String(npmExit) },
              encoding: 'utf8',
            });
            assert.strictEqual(r.status, npmExit, `${bin} ${flag} exit ${npmExit}: ${r.stderr || r.stdout}`);
            assert.strictEqual(fs.readFileSync(lockPath, 'utf8'), lockBody, `yarn.lock ${bin} ${flag} ${npmExit}`);
            assert.strictEqual(fs.readFileSync(mcpPath, 'utf8'), mcpBody, `memory-mcp ${bin} ${flag} ${npmExit}`);
            assert.strictEqual(modeOf('yarn.lock'), 0o644, `yarn.lock mode ${bin} ${flag}`);
            assert.strictEqual(modeOf('scripts/memory-mcp.mjs'), 0o644, `memory-mcp mode ${bin} ${flag}`);
          }
        }
      }
    } finally {
      fs.rmSync(repo, { recursive: true, force: true });
      fs.rmSync(fakeBin, { recursive: true, force: true });
    }
  });

  check('neighbors of dev harness paths stay out of scope', () => {
    const blocked = [
      '.cursor/rules/other.mdc',
      '.cursor/rules/ecc-cursor-dev-extra.mdc',
      '.cursor/rules/ecc-cursor-dev-always.md',
      '.cursor/skills/ecc-cursor-dev-loop/other.md',
      '.claude/other.json',
      '.cursor/hooks.json',
      '.cursor/other.json',
    ];
    for (const p of blocked) {
      assert.strictEqual(classifyPath(p, scope), 'out_of_scope', p);
    }
  });

  check('root AGENTS.md is out of scope; nested AGENTS.md is allowed/guard', () => {
    assert.strictEqual(classifyPath('AGENTS.md', scope), 'out_of_scope');
    assert.strictEqual(classifyPath('cursor-plugin/AGENTS.md', scope), 'allowed');
  });

  check('guard file (scope.json) classified as guard', () => {
    assert.strictEqual(classifyPath('cursor-plugin/maps/scope.json', scope), 'guard');
  });

  check('future guard files are listed even if absent on disk', () => {
    assert.strictEqual(classifyPath('cursor-plugin/maps/bundle-facts.json', scope), 'guard');
    assert.strictEqual(classifyPath('cursor-plugin/maps/review-ledger.json', scope), 'guard');
  });

  check('rename from allowed folder into forbidden path is out of scope', () => {
    const change = parseNameStatusLine(
      'R100\tscripts/cursor-plugin/build.js\tpackage.json'
    );
    assert.ok(change);
    assert.strictEqual(change.fromPath, 'scripts/cursor-plugin/build.js');
    assert.strictEqual(change.path, 'package.json');
    const result = classifyChange(change, scope);
    assert.strictEqual(result.kind, 'out_of_scope');
  });

  check('rename within allowed trees stays allowed', () => {
    const change = parseNameStatusLine(
      'R100\tscripts/cursor-plugin/a.js\tscripts/cursor-plugin/b.js'
    );
    const result = classifyChange(change, scope);
    assert.strictEqual(result.kind, 'allowed');
  });

  check('rename into upstream is out of scope', () => {
    const change = {
      status: 'R',
      fromPath: 'docs/cursor-plugin/PLAN.md',
      path: 'skills/tdd-workflow/SKILL.md',
    };
    assert.strictEqual(classifyChange(change, scope).kind, 'out_of_scope');
  });

  check('R100 from commands/ into docs/cursor-plugin/ is out of scope', () => {
    const change = parseNameStatusLine(
      'R100\tcommands/harness-audit.md\tdocs/cursor-plugin/prompts/x.md'
    );
    const result = classifyChange(change, scope);
    assert.strictEqual(result.kind, 'out_of_scope');
    assert.strictEqual(result.path, 'commands/harness-audit.md');
    assert.strictEqual(result.fromPath, 'commands/harness-audit.md');
    assert.strictEqual(result.toPath, 'docs/cursor-plugin/prompts/x.md');
  });

  check('R100 from root package.json into docs/cursor-plugin/ is out of scope', () => {
    const change = parseNameStatusLine(
      'R100\tpackage.json\tdocs/cursor-plugin/package.json'
    );
    const result = classifyChange(change, scope);
    assert.strictEqual(result.kind, 'out_of_scope');
    assert.strictEqual(result.path, 'package.json');
    assert.strictEqual(result.toPath, 'docs/cursor-plugin/package.json');
  });

  check('R100 from upstream into a guard file is out of scope', () => {
    const change = parseNameStatusLine(
      'R100\tskills/tdd-workflow/SKILL.md\tcursor-plugin/maps/scope.json'
    );
    const result = classifyChange(change, scope);
    assert.strictEqual(result.kind, 'out_of_scope');
    assert.strictEqual(result.path, 'skills/tdd-workflow/SKILL.md');
    assert.strictEqual(result.toPath, 'cursor-plugin/maps/scope.json');
  });

  check('C100 from upstream into allowed tree follows destination only', () => {
    const change = parseNameStatusLine(
      'C100\tcommands/harness-audit.md\tdocs/cursor-plugin/prompts/copied.md'
    );
    const result = classifyChange(change, scope);
    assert.strictEqual(result.kind, 'allowed');
  });

  check('normalizeRepoPath strips ./ and backslashes', () => {
    assert.strictEqual(normalizeRepoPath('.\\scripts\\cursor-plugin\\x.js'), 'scripts/cursor-plugin/x.js');
    assert.strictEqual(normalizeRepoPath('./docs/cursor-plugin/x.md'), 'docs/cursor-plugin/x.md');
  });

  check('Cyrillic docs path is allowed; non-ASCII outside trees is out_of_scope', () => {
    assert.strictEqual(classifyPath('docs/cursor-plugin/заметка.md', scope), 'allowed');
    assert.strictEqual(classifyPath('README-кириллица.md', scope), 'out_of_scope');
  });

  check('classifyGitPath: leading-space and literal-backslash paths are out_of_scope', () => {
    const spacePath = ' scripts/cursor-plugin/x.js';
    const bsPath = 'scripts\\lib\\cursor-plugin\\fake.js';
    // normalizeRepoPath would falsely allow these; classifyGitPath must not.
    assert.strictEqual(classifyPath(spacePath, scope), 'allowed');
    assert.strictEqual(classifyPath(bsPath, scope), 'allowed');
    assert.strictEqual(classifyGitPath(spacePath, scope), 'out_of_scope');
    assert.strictEqual(classifyGitPath(bsPath, scope), 'out_of_scope');
    assert.strictEqual(
      classifyChange({ status: 'A', path: spacePath }, scope).kind,
      'out_of_scope'
    );
    assert.strictEqual(
      classifyChange({ status: 'A', path: bsPath }, scope).kind,
      'out_of_scope'
    );
    // Normal paths unchanged
    assert.strictEqual(classifyGitPath('scripts/cursor-plugin/build.js', scope), 'allowed');
  });

  check('parseNameStatusZ keeps Cyrillic and quote paths (no backslash mangle)', () => {
    const z = [
      'A',
      'docs/cursor-plugin/заметка.md',
      'A',
      'scripts/lib/cursor-plugin/bad"quote.js',
      'A',
      'README-кириллица.md',
      '',
    ].join('\0');
    const records = parseNameStatusZ(z, REPO_ROOT);
    assert.deepStrictEqual(
      records.map(r => r.path),
      [
        'docs/cursor-plugin/заметка.md',
        'scripts/lib/cursor-plugin/bad"quote.js',
        'README-кириллица.md',
      ]
    );
    assert.strictEqual(classifyGitPath(records[0].path, scope), 'allowed');
    assert.strictEqual(classifyGitPath(records[2].path, scope), 'out_of_scope');
    // normalizeGitPath must not turn \\321 into /321
    assert.strictEqual(
      normalizeGitPath('scripts/lib/cursor-plugin/сломан.js'),
      'scripts/lib/cursor-plugin/сломан.js'
    );
  });

  check('scope-guard CLI: leading-space dir and backslash name → OUT OF SCOPE (GIT_CONFIG cleared)', () => {
    const tag = `ecc-sg-${process.pid}`;
    const spaceDir = path.join(REPO_ROOT, ` ${tag}`);
    const spaceFile = path.join(spaceDir, 'cursor-plugin', 'x.js');
    // Literal backslash in the filename only works on non-Windows; path.join
    // on win32 collapses scripts\\lib\\... into an in-scope path.
    const canLiteralBackslash = process.platform !== 'win32';
    const bsFile = canLiteralBackslash
      ? path.join(REPO_ROOT, `scripts\\lib\\cursor-plugin\\fake-${tag}.js`)
      : null;
    if (!canLiteralBackslash) {
      console.log('  SKIP: literal-backslash filename fixture (Windows path.join normalizes \\)');
    }
    const env = envWithoutGitConfigOverrides();
    try {
      fs.mkdirSync(path.dirname(spaceFile), { recursive: true });
      fs.writeFileSync(spaceFile, 'function ({\n');
      if (bsFile) fs.writeFileSync(bsFile, 'function ({\n');
      const result = spawnSync(process.execPath, [SCOPE_GUARD, '--base', 'HEAD'], {
        cwd: REPO_ROOT,
        encoding: 'utf8',
        env,
      });
      assert.strictEqual(result.status, 1, result.stdout + result.stderr);
      assert.ok(/OUT OF SCOPE/.test(result.stdout), result.stdout);
      assert.ok(
        result.stdout.includes(` ${tag}/cursor-plugin/x.js`) ||
          new RegExp(` ${tag.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}/cursor-plugin/x\\.js`)
            .test(result.stdout),
        result.stdout
      );
      if (bsFile) {
        assert.ok(
          result.stdout.includes(`fake-${tag}.js`),
          result.stdout
        );
      }
    } finally {
      fs.rmSync(spaceFile, { force: true });
      fs.rmSync(path.join(spaceDir, 'cursor-plugin'), { recursive: true, force: true });
      fs.rmSync(spaceDir, { recursive: true, force: true });
      if (bsFile) fs.rmSync(bsFile, { force: true });
    }
  });

  check('scope-guard CLI: заметка.md allowed, non-ASCII outside → OUT OF SCOPE (GIT_CONFIG cleared)', () => {
    const tag = `ecc-fix5-${process.pid}`;
    const note = path.join(REPO_ROOT, 'docs', 'cursor-plugin', `заметка-${tag}.md`);
    const outside = path.join(REPO_ROOT, `README-кириллица-${tag}.md`);
    const env = envWithoutGitConfigOverrides();
    try {
      fs.writeFileSync(note, '# ecc fix5 scope-guard fixture\n');
      fs.writeFileSync(outside, 'outside\n');
      const result = spawnSync(process.execPath, [SCOPE_GUARD, '--base', 'HEAD'], {
        cwd: REPO_ROOT,
        encoding: 'utf8',
        env,
      });
      assert.strictEqual(result.status, 1, result.stdout + result.stderr);
      assert.ok(/OUT OF SCOPE/.test(result.stdout), result.stdout);
      assert.ok(
        result.stdout.includes(`README-кириллица-${tag}.md`),
        `outside path missing in:\n${result.stdout}`
      );
      assert.ok(
        !new RegExp(`OUT OF SCOPE:[\\s\\S]*заметка-${tag}\\.md`).test(result.stdout),
        `in-tree note must not be out of scope:\n${result.stdout}`
      );
      assert.ok(
        result.stdout.includes(`заметка-${tag}.md`) || /allowed=\d+/.test(result.stdout),
        result.stdout
      );
    } finally {
      fs.rmSync(note, { force: true });
      fs.rmSync(outside, { force: true });
    }
  });

  check('scope-guard CLI ok for only docs/cursor-plugin/заметка.md (GIT_CONFIG cleared)', () => {
    const note = path.join(REPO_ROOT, 'docs', 'cursor-plugin', `заметка-ecc-ok-${process.pid}.md`);
    const env = envWithoutGitConfigOverrides();
    const existed = fs.existsSync(note);
    const previous = existed ? fs.readFileSync(note) : null;
    try {
      fs.writeFileSync(note, '# note\n');
      const result = spawnSync(process.execPath, [SCOPE_GUARD, '--base', 'HEAD'], {
        cwd: REPO_ROOT,
        encoding: 'utf8',
        env,
      });
      assert.strictEqual(result.status, 0, result.stdout + result.stderr);
      assert.ok(!/OUT OF SCOPE/.test(result.stdout), result.stdout);
      assert.ok(/out_of_scope=0/.test(result.stdout), result.stdout);
    } finally {
      if (existed) fs.writeFileSync(note, previous);
      else fs.rmSync(note, { force: true });
    }
  });

  check('phase profile can only narrow allowedRoots', () => {
    const withProfile = {
      ...scope,
      phases: {
        profiles: {
          'harness-1': {
            allowedRoots: ['docs/cursor-plugin/', 'tests/cursor-plugin/'],
            deniedPaths: ['cursor-plugin/hooks-src/run.js'],
          },
        },
      },
    };
    const resolved = resolveScope(withProfile, 'harness-1');
    assert.strictEqual(classifyPath('docs/cursor-plugin/AGENT-RULES.md', resolved), 'guard');
    assert.strictEqual(classifyPath('scripts/cursor-plugin/build.js', resolved), 'out_of_scope');
    assert.strictEqual(classifyPath('cursor-plugin/hooks-src/run.js', resolved), 'out_of_scope');
  });

  check('phase profile that enlarges roots throws', () => {
    const bad = {
      ...scope,
      phases: {
        profiles: {
          bad: { allowedRoots: ['skills/', 'docs/cursor-plugin/'] },
        },
      },
    };
    assert.throws(() => resolveScope(bad, 'bad'), /enlarges allowedRoots/);
  });

  check('scope-guard.js --help exits 0', () => {
    const result = spawnSync(process.execPath, [SCOPE_GUARD, '--help'], {
      encoding: 'utf8',
      cwd: REPO_ROOT,
    });
    assert.strictEqual(result.status, 0, result.stderr || result.stdout);
    assert.ok(/Usage:/.test(result.stdout));
  });

  check('scope-guard.js without --base exits non-zero', () => {
    const result = spawnSync(process.execPath, [SCOPE_GUARD], {
      encoding: 'utf8',
      cwd: REPO_ROOT,
    });
    assert.notStrictEqual(result.status, 0);
  });

  check('fixture scope file classifies the same denied set', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ecc-scope-'));
    try {
      const fixture = {
        version: 1,
        core: {
          allowedRoots: ['docs/cursor-plugin/'],
          deniedPaths: ['package.json', 'yarn.lock'],
          deniedPrefixes: ['.github/', 'skills/'],
          guardFiles: ['docs/cursor-plugin/AGENT-RULES.md'],
        },
        phases: { profiles: {} },
      };
      const fixturePath = path.join(dir, 'scope.json');
      fs.writeFileSync(fixturePath, JSON.stringify(fixture, null, 2));
      const s = loadScope(fixturePath);
      assert.strictEqual(classifyPath('docs/cursor-plugin/x.md', s), 'allowed');
      assert.strictEqual(classifyPath('package.json', s), 'out_of_scope');
      assert.strictEqual(classifyPath('yarn.lock', s), 'out_of_scope');
      assert.strictEqual(classifyPath('.github/a.yml', s), 'out_of_scope');
      assert.strictEqual(classifyPath('skills/x/SKILL.md', s), 'out_of_scope');
      assert.strictEqual(classifyPath('docs/cursor-plugin/AGENT-RULES.md', s), 'guard');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  console.log(`\nResults: ${passed} passed, ${failed} failed\n`);
  process.exit(failed > 0 ? 1 : 0);
}

runTests();
