/**
 * Bundle gate: .claude/ may remain only on the category-(a) allowlist
 * in cursor-plugin/maps/claude-bundle-allowlist.json.
 *
 * Run with: node tests/cursor-plugin/claude-paths.test.js
 * (picked up by tests/run-all.js; ECC_TEST_ONLY=cursor-plugin selects it)
 */

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const {
  scanClaudeBundle,
  scanBarePluginRoot,
  scanUnbalancedMarkdownFences,
  walkBundleFiles,
  lineHasMarker,
  lineHasBareClaudeWord,
  lineHasBashToolName,
  lineHasBareEccPluginRoot,
} = require('../../scripts/lib/cursor-plugin/claude-bundle-scan');
const T = require('../../scripts/lib/cursor-plugin/transforms');
const { claudeScanExitCode } = require('../../scripts/cursor-plugin/build');

const REPO_ROOT = path.resolve(__dirname, '..', '..');
const OUT_ROOT = path.join(REPO_ROOT, 'build', 'cursor-plugin', 'everything-grok-build');
const REPORT_PATH = path.join(REPO_ROOT, 'build', 'cursor-plugin', 'report.json');
const ALLOWLIST_PATH = path.join(REPO_ROOT, 'cursor-plugin', 'maps', 'claude-bundle-allowlist.json');

function runNode(args) {
  return spawnSync(process.execPath, args, {
    encoding: 'utf8',
    cwd: REPO_ROOT,
    timeout: 120000,
  });
}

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
  console.log('\n=== Testing cursor-plugin .claude/ allowlist ===\n');
  let passed = 0;
  let failed = 0;
  const t = (name, fn) => (test(name, fn) ? passed++ : failed++);

  t('build.js exits 0', () => {
    const result = runNode([path.join('scripts', 'cursor-plugin', 'build.js')]);
    assert.strictEqual(result.status, 0, `build failed:\n${result.stderr}\n${result.stdout}`);
    assert.ok(!/WARN:/.test(result.stdout), `build warned:\n${result.stdout}`);
  });

  const allowlist = JSON.parse(fs.readFileSync(ALLOWLIST_PATH, 'utf8'));
  const report = JSON.parse(fs.readFileSync(REPORT_PATH, 'utf8'));
  const scan = scanClaudeBundle(OUT_ROOT, allowlist);

  t('build report has no warnings and ships phase 6 hooks', () => {
    assert.deepStrictEqual(report.warnings, []);
    assert.ok(report.counts.hooks.entries > 0);
    assert.strictEqual(report.counts.hooks.entries, report.counts.hooks.events);
  });

  t('bundle scan matches the allowlist by file, substring, and count', () => {
    assert.deepStrictEqual(scan.warnings, []);
  });

  t('bare ECC_PLUGIN_ROOT shell forms are warnings and absent from the build', () => {
    assert.strictEqual(lineHasBareEccPluginRoot('bash $ECC_PLUGIN_ROOT/skills/x/scripts/a.sh'), true);
    assert.strictEqual(lineHasBareEccPluginRoot('"$ECC_PLUGIN_ROOT"/commands'), true);
    assert.strictEqual(lineHasBareEccPluginRoot('echo ${ECC_PLUGIN_ROOT}'), true);
    assert.strictEqual(lineHasBareEccPluginRoot(`node "${T.PLUGIN_ROOT_SHELL_RESOLVER}/scripts/x.js"`), false);
    assert.strictEqual(lineHasBareEccPluginRoot('process.env.ECC_PLUGIN_ROOT||process.env.CURSOR_PLUGIN_ROOT'), false);
    assert.deepStrictEqual(scanBarePluginRoot(OUT_ROOT), []);
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ecc-bare-plugin-root-'));
    try {
      fs.writeFileSync(path.join(dir, 'note.md'), 'bash $ECC_PLUGIN_ROOT/skills/x/scripts/a.sh\n');
      const warnings = scanBarePluginRoot(dir);
      assert.ok(warnings.some(warning => warning.startsWith('bare-plugin-root:')), warnings.join('\n'));
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  t('unbalanced markdown fences are warnings and absent from the build', () => {
    assert.deepStrictEqual(scanUnbalancedMarkdownFences(OUT_ROOT), []);
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ecc-md-fence-'));
    try {
      fs.writeFileSync(path.join(dir, 'ok.md'), '````text\n```bash\necho hi\n```\n````\n');
      assert.deepStrictEqual(scanUnbalancedMarkdownFences(dir), []);
      fs.writeFileSync(path.join(dir, 'bad.md'), '```text\nreport\n```\nmore\n```\n');
      const warnings = scanUnbalancedMarkdownFences(dir);
      assert.ok(warnings.some(warning => warning.includes('markdown-fence:') && warning.includes('bad.md')), warnings.join('\n'));
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  t('bare Claude is a warning the path gate does not raise', () => {
    assert.strictEqual(lineHasMarker('Ask Claude to review the diff.'), false);
    assert.strictEqual(lineHasBareClaudeWord('Ask Claude to review the diff.'), true);
    assert.strictEqual(lineHasBareClaudeWord('CLAUDE_PROJECT_DIR is set'), false);
    assert.strictEqual(lineHasBareClaudeWord('read ~/.claude/homunculus'), false);
    assert.strictEqual(lineHasBareClaudeWord('model claude-sonnet'), true);
    assert.strictEqual(lineHasBareClaudeWord('https://claude.dev/blog'), true);
    assert.strictEqual(lineHasBareClaudeWord('Claude-style'), true);
    assert.strictEqual(lineHasBareClaudeWord('non-Claude'), true);
    assert.strictEqual(lineHasBareClaudeWord('claude-project'), true);
    assert.strictEqual(lineHasBareClaudeWord('claude-in-chrome'), true);
    assert.strictEqual(lineHasBareClaudeWord('Claude.The next'), true);
    assert.strictEqual(lineHasBareClaudeWord('foo.Claude'), true);
    assert.strictEqual(lineHasBareClaudeWord('foo.CLAUDE/bar'), false);
    assert.strictEqual(lineHasMarker("spawn('claud'+'e', ['-p'])"), true);
    assert.strictEqual(lineHasBareClaudeWord('getClaudeDir()'), false);
    assert.strictEqual(lineHasBareClaudeWord('ClaudeBot'), false);
    assert.strictEqual(lineHasBareClaudeWord('claude_session'), false);
    assert.strictEqual(lineHasBareClaudeWord('Ask Claude.'), true);
    assert.strictEqual(lineHasBashToolName('The `Bash` tool is granted'), true);
    assert.strictEqual(lineHasBashToolName('Read, Write, Edit, Bash, Grep, and Glob tools'), true);
    assert.strictEqual(lineHasBashToolName("tool.name === 'Bash'"), true);
    assert.strictEqual(lineHasBashToolName('Use Bash only for read-only inspection'), true);
    assert.strictEqual(lineHasBashToolName('triggers on Bash tool use'), true);
    assert.strictEqual(lineHasBashToolName('### Bash Tool Constraints'), true);
    assert.strictEqual(lineHasBashToolName('any Bash command that attempts a write'), true);
    assert.strictEqual(lineHasBashToolName('adjusts the stale Bash'), true);
    assert.strictEqual(lineHasBashToolName('When Bash is necessary, quote the data'), true);
    assert.strictEqual(lineHasBashToolName('one Bash invocation'), true);
    assert.strictEqual(lineHasBashToolName('The shell scripts require Bash, Node.js, and jq'), false);
    assert.strictEqual(lineHasBashToolName('Always expand ~ as $HOME in Bash calls.'), true);
    assert.strictEqual(lineHasBashToolName('Always expand ~ as $HOME in Shell calls.'), false);
    assert.strictEqual(lineHasBashToolName('Windows/Git-Bash detection'), false);
    assert.strictEqual(lineHasBashToolName('Git Bash / MSYS2'), false);
    assert.strictEqual(lineHasBashToolName('```bash'), false);
    assert.strictEqual(lineHasBashToolName('as Bash decodes them'), false);
    assert.strictEqual(lineHasBashToolName('Bash 3.2 joins words the same way'), false);
    assert.strictEqual(lineHasBashToolName('lowercase bash scripts'), false);
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ecc-bare-claude-'));
    try {
      fs.writeFileSync(path.join(dir, 'note.md'), 'Ask Claude to review the diff.\n');
      const result = scanClaudeBundle(dir, { version: 1, entries: [], words: [] });
      assert.ok(result.warnings.some(warning => warning.startsWith('bare-claude:')), result.warnings.join('\n'));
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
    const bare = scan.warnings.filter(warning => warning.startsWith('bare-claude:'));
    assert.deepStrictEqual(bare, [], bare.join('\n'));
    const bashHits = scan.warnings.filter(warning => warning.startsWith('bash-tool:'));
    assert.deepStrictEqual(bashHits, [], bashHits.join('\n'));
    assert.ok(allowlist.words && allowlist.words.length > 0, 'word allowlist is empty');
    for (const entry of allowlist.words) {
      assert.ok(lineHasBareClaudeWord(entry.contains), entry.contains);
      assert.strictEqual(typeof entry.count, 'number');
      assert.ok(!/^claude$/i.test(entry.contains), entry.contains);
    }
    const bashDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ecc-bash-tool-'));
    try {
      fs.writeFileSync(path.join(bashDir, 'note.md'), 'The `Bash` tool is granted.\nGit Bash / MSYS2 stays.\n');
      const bashScan = scanClaudeBundle(bashDir, { version: 1, entries: [], words: [] });
      assert.ok(bashScan.warnings.some(warning => warning.startsWith('bash-tool:')), bashScan.warnings.join('\n'));
      assert.strictEqual(bashScan.warnings.filter(warning => warning.startsWith('bash-tool:')).length, 1);
    } finally {
      fs.rmSync(bashDir, { recursive: true, force: true });
    }
    const residualDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ecc-bare-residual-'));
    try {
      fs.writeFileSync(path.join(residualDir, 'note.md'), 'See claude-project and Ask Claude.\n');
      const residual = scanClaudeBundle(residualDir, {
        version: 1,
        entries: [],
        words: [{ path: 'note.md', contains: 'claude-project', count: 1 }],
      });
      assert.ok(residual.warnings.some(warning => warning.includes('Ask Claude')), residual.warnings.join('\n'));
    } finally {
      fs.rmSync(residualDir, { recursive: true, force: true });
    }
  });

  t('allowlist is only the homunculus migration and Token Card foreign sources', () => {
    const paths = [...new Set(allowlist.entries.map(entry => entry.path))].sort();
    assert.deepStrictEqual(paths, [
      'skills/continuous-learning-v2/SKILL.md',
      'skills/continuous-learning-v2/scripts/instinct-cli.py',
      'skills/continuous-learning-v2/scripts/migrate-homunculus.sh',
      'skills/token-card/SKILL.md',
    ]);
    for (const entry of allowlist.entries) {
      assert.ok(
        entry.path.startsWith('skills/continuous-learning-v2/') || entry.path === 'skills/token-card/SKILL.md',
        entry.path
      );
      assert.ok(entry.contains.includes('.claude'), `${entry.path} ${entry.contains}`);
      assert.strictEqual(typeof entry.count, 'number');
    }
  });

  t('marker catches .claude before brace, quote, eol, .json, and a claude CLI', () => {
    assert.strictEqual(lineHasMarker('use ~/.claude}'), true);
    assert.strictEqual(lineHasMarker('say ".claude"'), true);
    assert.strictEqual(lineHasMarker('home is ~/.claude'), true);
    assert.strictEqual(lineHasMarker('file ~/.claude.json'), true);
    assert.strictEqual(lineHasMarker('claude -p "hi"'), true);
    assert.strictEqual(lineHasMarker('Claude Code docs'), true);
    assert.strictEqual(lineHasMarker('edit CLAUDE.md'), true);
    assert.strictEqual(lineHasMarker('echo $CLAUDE_CONFIG_DIR'), true);
    assert.strictEqual(lineHasMarker('echo $CLAUDE_PLUGIN_ROOT'), true);
    assert.strictEqual(lineHasMarker('echo $CLAUDE_SKILL_DIR'), true);
    assert.strictEqual(lineHasMarker('echo $CLAUDE_PACKAGE_MANAGER'), true);
    assert.strictEqual(lineHasMarker('grok -p "hi"'), true);
    assert.strictEqual(lineHasMarker('grok --model haiku'), true);
    assert.strictEqual(lineHasMarker('runner --print "hi"'), true);
    assert.strictEqual(lineHasMarker('grok agents'), true);
    assert.strictEqual(lineHasMarker('ExecStart=/usr/local/bin/grok -p "loop"'), true);
    assert.strictEqual(lineHasMarker('args = ["claude", "-p"]'), true);
    assert.strictEqual(lineHasMarker('args = ["grok", "--model", "haiku"]'), true);
    assert.strictEqual(lineHasMarker("spawn('claude', ['-p', 'hi'])"), true);
    assert.strictEqual(lineHasMarker("subprocess.run(['claude', '-p', 'hi'])"), true);
    assert.strictEqual(lineHasMarker('command -v claude'), true);
    assert.strictEqual(lineHasMarker('use ~/.CLAUDE'), true);
    assert.strictEqual(lineHasMarker('CLAUDE CODE docs'), true);
    assert.strictEqual(lineHasMarker('edit claude.md'), true);
    assert.strictEqual(lineHasMarker('Claude -p "hi"'), true);
    assert.strictEqual(lineHasMarker('Grok -p "hi"'), true);
    assert.strictEqual(lineHasMarker('Claude subprocesses keep state'), true);
    assert.strictEqual(lineHasMarker('Continuous Claude keeps state'), true);
    assert.strictEqual(lineHasMarker("spawn('cla'+'ude', ['-p'])"), true);
    assert.strictEqual(lineHasMarker("spawn('clau'+'de', ['-p'])"), true);
    assert.strictEqual(lineHasMarker("spawn('cl'+'aude', ['-p'])"), true);
    assert.strictEqual(lineHasMarker("spawn('c'+'laude', ['-p'])"), true);
    assert.strictEqual(lineHasMarker("spawn('cla'+'u'+'de', ['-p'])"), true);
    assert.strictEqual(lineHasMarker("spawn('claud'+'e', ['-p'])"), true);
    assert.strictEqual(lineHasMarker('spawn("cla" + `ude`, ["-p"])'), true);
    assert.strictEqual(lineHasMarker('spawn(`cla` + "ude", ["-p"])'), true);
    assert.strictEqual(lineHasMarker('spawn(`cla` + `ude`, ["-p"])'), true);
    assert.strictEqual(lineHasMarker('bin = "claude"; spawn(bin, ["-p"])'), true);
    assert.strictEqual(lineHasMarker('args = ["Claude", "-p"]'), true);
    assert.strictEqual(lineHasMarker('args = ["Grok", "-p"]'), true);
    assert.strictEqual(lineHasMarker('Grok agents'), true);
    assert.strictEqual(lineHasMarker('Grok --model haiku'), true);
    assert.strictEqual(lineHasMarker('Claude agents'), true);
    assert.strictEqual(lineHasMarker('Claude --model haiku'), true);
    assert.strictEqual(lineHasMarker('echo $claude_config_dir'), true);
    assert.strictEqual(lineHasMarker('echo $claude_plugin_root'), true);
    assert.strictEqual(lineHasMarker('echo $claude_skill_dir'), true);
    assert.strictEqual(lineHasMarker('echo $claude_package_manager'), true);
    assert.strictEqual(lineHasMarker('foo.CLAUDE/bar'), true);
    assert.strictEqual(lineHasMarker('foo.CLAUDE_CONFIG_DIR'), true);
    assert.strictEqual(lineHasMarker('env.claude_config_dir'), true);
    assert.strictEqual(lineHasMarker('env.CLAUDE_CONFIG_DIR and foo.CLAUDE/bar'), true);
    assert.strictEqual(lineHasMarker('env.CLAUDE_CONFIG_DIR'), false);
    assert.strictEqual(lineHasMarker('process.env.CLAUDE_PLUGIN_ROOT'), false);
    assert.strictEqual(lineHasMarker('process.env.CLAUDE_SKILL_DIR'), false);
    assert.strictEqual(lineHasMarker('process.env.CLAUDE_PACKAGE_MANAGER'), false);
  });

  t('each headless and Claude-instruction form is a bundle violation', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ecc-claude-forms-'));
    const forms = [
      ['dot-claude.txt', 'use ~/.claude/settings'],
      ['product.txt', 'See Claude Code docs'],
      ['agents-md.txt', 'edit CLAUDE.md'],
      ['config-dir.txt', 'echo $CLAUDE_CONFIG_DIR'],
      ['plugin-root.txt', 'echo $CLAUDE_PLUGIN_ROOT'],
      ['skill-dir.txt', 'echo $CLAUDE_SKILL_DIR'],
      ['package-manager.txt', 'echo $CLAUDE_PACKAGE_MANAGER'],
      ['user-json.txt', 'file ~/.claude.json'],
      ['claude-print.txt', 'claude -p "hi"'],
      ['grok-print.txt', 'grok -p "hi"'],
      ['grok-model.txt', 'grok --model haiku'],
      ['print-flag.txt', 'runner --print "hi"'],
      ['grok-agents.txt', 'grok agents'],
      ['execstart.txt', 'ExecStart=/usr/local/bin/grok -p "loop"'],
      ['argv-claude.txt', 'args = ["claude", "-p"]'],
      ['argv-grok.txt', 'args = ["grok", "--model", "haiku"]'],
      ['spawn-claude.txt', "spawn('claude', ['-p', 'hi'])"],
      ['subprocess-claude.txt', "subprocess.run(['claude', '-p', 'hi'])"],
      ['command-v.txt', 'command -v claude'],
      ['tilde-upper.txt', 'use ~/.CLAUDE'],
      ['product-upper.txt', 'CLAUDE CODE docs'],
      ['agents-lower.txt', 'edit claude.md'],
      ['claude-p-case.txt', 'Claude -p "hi"'],
      ['grok-p-case.txt', 'Grok -p "hi"'],
      ['subprocesses.txt', 'Claude subprocesses keep state'],
      ['continuous.txt', 'Continuous Claude keeps state'],
      ['concat.txt', "spawn('cla'+'ude', ['-p'])"],
      ['concat-claud.txt', "spawn('claud'+'e', ['-p'])"],
      ['concat-template.txt', 'spawn("cla" + `ude`, ["-p"])'],
      ['var-bin.txt', 'bin = "claude"; spawn(bin, ["-p"])'],
      ['argv-claude-case.txt', 'args = ["Claude", "-p"]'],
      ['argv-grok-case.txt', 'args = ["Grok", "-p"]'],
      ['grok-agents-case.txt', 'Grok agents'],
      ['grok-model-case.txt', 'Grok --model haiku'],
      ['claude-agents-case.txt', 'Claude agents'],
      ['claude-model-case.txt', 'Claude --model haiku'],
      ['config-dir-lower.txt', 'echo $claude_config_dir'],
      ['plugin-root-lower.txt', 'echo $claude_plugin_root'],
      ['skill-dir-lower.txt', 'echo $claude_skill_dir'],
      ['package-manager-lower.txt', 'echo $claude_package_manager'],
      ['dot-claude-prefix.txt', 'foo.CLAUDE/bar'],
      ['env-name-prefix.txt', 'foo.CLAUDE_CONFIG_DIR'],
      ['env-lower.txt', 'env.claude_config_dir'],
      ['mixed-env-and-path.txt', 'env.CLAUDE_CONFIG_DIR and foo.CLAUDE/bar'],
    ];
    for (const [name, line] of forms) {
      fs.writeFileSync(path.join(root, name), `${line}\n`, 'utf8');
    }
    const result = scanClaudeBundle(root, { entries: [] });
    for (const [name] of forms) {
      assert.ok(
        result.warnings.some(warning => warning.includes(name)),
        `missing violation for ${name}:\n${result.warnings.join('\n')}`,
      );
    }
    fs.rmSync(root, { recursive: true, force: true });
  });

  t('exact env.CLAUDE_<NAME> property access is not a bundle violation', () => {
    for (const line of [
      'env.CLAUDE_CONFIG_DIR',
      'process.env.CLAUDE_PLUGIN_ROOT',
      'process.env.CLAUDE_SKILL_DIR',
      'process.env.CLAUDE_PACKAGE_MANAGER',
    ]) {
      assert.strictEqual(lineHasMarker(line), false, line);
    }
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ecc-claude-env-'));
    fs.writeFileSync(path.join(root, 'env-only.txt'), 'process.env.CLAUDE_CONFIG_DIR\n', 'utf8');
    const result = scanClaudeBundle(root, { entries: [] });
    assert.deepStrictEqual(result.warnings, []);
    fs.rmSync(root, { recursive: true, force: true });
  });

  t('scan warnings force a non-zero build exit', () => {
    assert.strictEqual(claudeScanExitCode([]), 0);
    assert.strictEqual(claudeScanExitCode(['claude-path: example']), 1);
  });

  t('build OK is printed only when there are no warnings', () => {
    const { finishBuild } = require('../../scripts/cursor-plugin/build');
    const lines = [];
    const errors = [];
    const out = { log: line => lines.push(line), error: line => errors.push(line) };
    assert.strictEqual(finishBuild({ warnings: [] }, out), 0);
    assert.ok(lines.some(line => line.startsWith('everything-grok-build build OK')));
    assert.strictEqual(errors.length, 0);
    const failed = { log: () => {}, error: line => errors.push(line) };
    assert.strictEqual(finishBuild({ warnings: ['claude-path: example'] }, failed), 1);
    assert.strictEqual(errors[0], 'claude-path: example');
    assert.ok(errors.some(line => line.includes('everything-grok-build build failed')));
  });

  t('claude and -p split across lines is a bundle violation', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ecc-claude-split-'));
    fs.writeFileSync(path.join(root, 'split.txt'), 'claude\n-p "hi"\n', 'utf8');
    const result = scanClaudeBundle(root, { entries: [] });
    assert.ok(result.warnings.some(warning => warning.includes('split.txt')), result.warnings.join('\n'));
    fs.rmSync(root, { recursive: true, force: true });
  });

  t('a binary name in a variable spawned with -p is a bundle violation', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ecc-claude-var-'));
    fs.writeFileSync(path.join(root, 'var.txt'), 'bin = "claude"\nspawn(bin, ["-p"])\n', 'utf8');
    const result = scanClaudeBundle(root, { entries: [] });
    assert.ok(result.warnings.some(warning => warning.includes('var.txt')), result.warnings.join('\n'));
    fs.rmSync(root, { recursive: true, force: true });
  });

  t('an allowlisted path does not hide a second Claude path on the same line', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ecc-claude-scan-'));
    const rel = 'skills/continuous-learning-v2/SKILL.md';
    const file = path.join(root, rel);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const line = 'read ~/.claude/homunculus and also ~/.claude/settings.json';
    fs.writeFileSync(file, `${line}\n`, 'utf8');
    const result = scanClaudeBundle(root, {
      entries: [{ path: rel, contains: '~/.claude/homunculus', count: 1, reason: 'migration' }],
    });
    assert.ok(result.warnings.some(warning => warning.includes(rel)), result.warnings.join('\n'));
    fs.rmSync(root, { recursive: true, force: true });
  });

  t('bundled resolver defaults to .cursor/ecc without Cursor or Claude env', () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ecc-cursor-home-'));
    const projectDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ecc-cursor-proj-'));
    const bundled = path.join(OUT_ROOT, 'scripts', 'lib', 'agent-data-home.js');
    const script = [
      'const path = require("path");',
      `for (const key of ${JSON.stringify(['CURSOR_VERSION', 'CURSOR_PROJECT_DIR', 'ECC_AGENT_DATA_HOME', 'CLAUDE_CONFIG_DIR', 'CLAUDE_PROJECT_DIR'])}) delete process.env[key];`,
      `process.env.HOME = ${JSON.stringify(home)};`,
      `process.env.USERPROFILE = ${JSON.stringify(home)};`,
      `const resolved = require(${JSON.stringify(bundled)}).resolveAgentDataHome({ projectDir: ${JSON.stringify(projectDir)} });`,
      'if (!resolved.endsWith(path.join(".cursor", "ecc"))) { console.error(resolved); process.exit(1); }',
      'console.log(resolved);',
    ].join('\n');
    const result = spawnSync(process.execPath, ['-e', script], { encoding: 'utf8', cwd: projectDir });
    assert.strictEqual(result.status, 0, `${result.stderr}\n${result.stdout}`);
    assert.ok(result.stdout.trim().endsWith(`${path.sep}.cursor${path.sep}ecc`));
    const bundledHome = fs.readFileSync(bundled, 'utf8');
    assert.ok(!bundledHome.includes('CLAUDE_CONFIG_DIR'));
    const sessions = fs.readFileSync(path.join(OUT_ROOT, 'scripts', 'lib', 'plan-canvas', 'sessions.js'), 'utf8');
    assert.ok(sessions.includes("path.join(require('../agent-data-home').resolveAgentDataHome(), 'plan-canvas')"));
    assert.ok(!sessions.includes('CLAUDE_CONFIG_DIR'));
  });

  t('bytecode caches are not shipped', () => {
    const bundled = walkBundleFiles(OUT_ROOT).map(file => path.relative(OUT_ROOT, file).split(path.sep).join('/'));
    assert.ok(bundled.length > 0, 'bundle walk saw no files');
    assert.ok(!bundled.some(rel => rel.includes('__pycache__') || rel.endsWith('.pyc')));
  });

  t('consumer-plugin-install passes for ~/.cursor/plugins/local/everything-grok-build', () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ecc-plugin-home-'));
    const pluginJson = path.join(home, '.cursor', 'plugins', 'local', 'everything-grok-build', '.cursor-plugin', 'plugin.json');
    fs.mkdirSync(path.dirname(pluginJson), { recursive: true });
    fs.writeFileSync(pluginJson, '{"name":"everything-grok-build"}\n');
    const projectDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ecc-plugin-proj-'));
    const bundled = path.join(OUT_ROOT, 'scripts', 'harness-audit.js');
    const script = [
      `process.env.HOME = ${JSON.stringify(home)};`,
      `process.env.USERPROFILE = ${JSON.stringify(home)};`,
      `const audit = require(${JSON.stringify(bundled)});`,
      `const hit = audit.findPluginInstall(${JSON.stringify(projectDir)});`,
      `if (!hit || !hit.endsWith(${JSON.stringify(path.join('.cursor-plugin', 'plugin.json'))})) { console.error(hit); process.exit(1); }`,
      `const report = audit.buildReport('repo', { rootDir: ${JSON.stringify(projectDir)}, targetMode: 'consumer' });`,
      'const check = report.checks.find(item => item.id === "consumer-plugin-install");',
      'if (!check || !check.pass) { console.error(JSON.stringify(check)); process.exit(2); }',
      'if (!String(check.path).includes(".cursor/plugins/local/everything-grok-build")) { console.error(check.path); process.exit(3); }',
      'const mcp = report.checks.find(item => item.id === "consumer-project-config");',
      'if (!mcp || mcp.path !== ".cursor/") { console.error(mcp && mcp.path); process.exit(4); }',
      'if (!mcp.description || !/MCP or hook configuration/i.test(mcp.description)) { console.error(mcp.description); process.exit(5); }',
    ].join('\n');
    const result = spawnSync(process.execPath, ['-e', script], { encoding: 'utf8' });
    assert.strictEqual(result.status, 0, `${result.stderr}\n${result.stdout}`);
    const audit = fs.readFileSync(bundled, 'utf8');
    assert.ok(audit.includes("'.cursor-plugin', 'plugin.json'") || audit.includes('.cursor-plugin/plugin.json'));
    assert.ok(!audit.includes('.claude'));
  });

  t('project package-manager and plan examples were retargeted', () => {
    const pm = fs.readFileSync(path.join(OUT_ROOT, 'scripts', 'lib', 'package-manager.js'), 'utf8');
    assert.ok(pm.includes("path.join(projectDir, '.cursor', 'ecc', 'package-manager.json')"));
    assert.ok(pm.includes("path.join(projectDir, '.cursor', 'ecc')"));
    assert.ok(pm.includes('Project-specific config (in .cursor/ecc/package-manager.json)'));
    assert.ok(pm.includes("message += '  - Or add to ' + getConfigPath()"), 'selection prompt does not print getConfigPath()');
    assert.ok(pm.includes('getConfigPath'), 'getConfigPath is not exported or called');
    assert.ok(!pm.includes('~/.claude/package-manager.json'), 'global message still hardcodes ~/.claude/package-manager.json');
    const setup = fs.readFileSync(path.join(OUT_ROOT, 'scripts', 'setup-package-manager.js'), 'utf8');
    assert.ok(setup.includes('saves to .cursor/ecc/package-manager.json'));
    assert.ok(setup.includes('Saved to: .cursor/ecc/package-manager.json'));
    assert.ok(setup.includes('Saved to: ${getConfigPath()}'), 'global Saved to does not print getConfigPath()');
    assert.ok(!setup.includes('~/.claude/'), 'setup-package-manager still names ~/.claude/');
    assert.ok(setup.includes('Project package manager and agent data home'), 'setup title was not retargeted');
    const plan = fs.readFileSync(path.join(OUT_ROOT, 'scripts', 'plan-canvas.js'), 'utf8');
    assert.ok(plan.includes('.ecc/plans/feature.plan.md'));
    assert.ok(!plan.includes('.claude/plans/'));
  });

  console.log(`\n=== ${passed} passed, ${failed} failed ===\n`);
  process.exit(failed > 0 ? 1 : 0);
}

runTests();
