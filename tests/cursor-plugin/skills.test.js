/**
 * Phase-4 tests for the ecc-cursor build: skills transform.
 *
 * Covers: Cursor frontmatter allowlist (name == folder, description present,
 * no allowed-tools/tools; argument-hint kept and YAML-quoted), path-map
 * rewrites (one fixture per rule), per-skill overrides, .claude/ allowlist,
 * $ARGUMENTS / ${CLAUDE_PLUGIN_ROOT} elimination, paths: injection for
 * language skills, symlink rejection, built-in slash-command collisions,
 * link integrity (skill->skill/agent/script), false-positive safety and
 * idempotency of the transform.
 *
 * Run with: node tests/cursor-plugin/skills.test.js
 * (picked up by tests/run-all.js; ECC_TEST_ONLY=cursor-plugin selects it)
 */

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const REPO_ROOT = path.resolve(__dirname, '..', '..');
const OUT_ROOT = path.join(REPO_ROOT, 'build', 'cursor-plugin', 'everything-grok-build');
const REPORT_PATH = path.join(REPO_ROOT, 'build', 'cursor-plugin', 'report.json');
const S = require('../../scripts/lib/cursor-plugin/skills');
const R = require('../../scripts/lib/cursor-plugin/rules');
const T = require('../../scripts/lib/cursor-plugin/transforms');
const N = require('../../scripts/lib/cursor-plugin/agent-names');
const { createAgentRefTransform } = require('../../scripts/lib/cursor-plugin/agent-refs');
const { checkLinks, unresolvedRelativeLinks, missingCommandPaths } = require('../../scripts/cursor-plugin/check-links');
const { lineHasMarker, stripAllowlisted } = require('../../scripts/lib/cursor-plugin/claude-bundle-scan');
const {
  validateSkills,
  findBundleSymlinks,
  validateSkillFrontmatterDoc,
  pluginRootFromArgv,
  validateSymlinks,
  validateMcp,
  cliErrorMessage,
  SKILL_FRONTMATTER_ALLOWLIST,
} = require('../../scripts/cursor-plugin/validate');

function runNode(args, options = {}) {
  return spawnSync(process.execPath, args, {
    encoding: 'utf8',
    cwd: options.cwd || REPO_ROOT,
    env: { ...process.env, ...(options.env || {}) },
    input: options.input,
    timeout: options.timeout || 120000,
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

function walkText(root) {
  const out = [];
  const walk = d => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const full = path.join(d, e.name);
      if (e.isDirectory()) {
        if (e.name === '__pycache__' || e.name === 'node_modules') continue;
        walk(full);
      } else if (e.isFile() && !e.name.endsWith('.pyc')) out.push(full);
    }
  };
  if (fs.existsSync(root)) walk(root);
  return out;
}

function walkMd(root) {
  const out = [];
  const walk = d => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const full = path.join(d, e.name);
      if (e.isDirectory()) walk(full);
      else if (e.isFile() && e.name.endsWith('.md')) out.push(full);
    }
  };
  walk(root);
  return out;
}

function topLevelKeys(frontmatter) {
  const keys = [];
  for (const line of frontmatter.split(/\r?\n/)) {
    const m = line.match(/^([A-Za-z][\w-]*):/);
    if (m) keys.push(m[1]);
  }
  return keys;
}

/** Transform factory with the real maps but a synthetic built-skill set. */
function makeTransform(builtSkills) {
  const namespaces = R.listRuleNamespaces(REPO_ROOT);
  return S.createSkillTransform({
    pathMap: S.loadPathMap(REPO_ROOT),
    builtSkills: builtSkills || new Set(['my-skill']),
    namespaceGlobs: S.collectNamespaceGlobs(REPO_ROOT),
    namespaces,
    ruleRefs: R.createRuleRefTransform(namespaces),
    agentRefs: createAgentRefTransform(N.loadAgentNameMap(REPO_ROOT)),
  });
}

function runTests() {
  console.log('\n=== Testing cursor-plugin skills transform (phase 4) ===\n');
  let passed = 0;
  let failed = 0;
  const t = (name, fn) => (test(name, fn) ? passed++ : failed++);

  // 1. build runs, report numbers
  let report = null;
  t('build.js exits 0', () => {
    const r = runNode([path.join('scripts', 'cursor-plugin', 'build.js')]);
    assert.strictEqual(r.status, 0, `build failed:\n${r.stderr}\n${r.stdout}`);
    report = JSON.parse(fs.readFileSync(REPORT_PATH, 'utf8'));
  });
  if (!report) {
    console.log(`\n=== ${passed} passed, ${++failed} failed ===\n`);
    process.exit(1);
  }

  t('report.skills: 305 upstream skills, 68 lang skills with paths, 53 path rules, 2 allowlisted', () => {
    assert.strictEqual(report.skills.total, 305);
    assert.strictEqual(report.counts.skills, 308); // 305 + 3 context skills
    assert.strictEqual(report.skills.langSkillsWithPaths, 68);
    assert.strictEqual(report.skills.langSkillNames.length, 68);
    assert.strictEqual(report.skills.pathMapRules, 53);
    assert.strictEqual(report.skills.allowlisted.length, 2);
    assert.deepStrictEqual([...report.skills.allowlisted].sort(), ['continuous-learning-v2', 'token-card']);
    assert.strictEqual(report.skills.allowedToolsRestated, 2); // inherit-legacy-style, videodb
    assert.ok(report.skills.pathRewrites > 0, 'no path rewrites recorded');
    assert.ok(report.skills.agentRefsRenamed > 0, 'no agent refs renamed');
  });

  // 2. built skill frontmatter
  const builtSkillsRoot = path.join(OUT_ROOT, 'skills');
  const builtSkillDirs = fs.readdirSync(builtSkillsRoot, { withFileTypes: true })
    .filter(d => d.isDirectory()).map(d => d.name);

  t('every built skill: SKILL.md with name == folder and description', () => {
    assert.strictEqual(builtSkillDirs.length, 308);
    for (const name of builtSkillDirs) {
      const file = path.join(builtSkillsRoot, name, 'SKILL.md');
      assert.ok(fs.existsSync(file), `SKILL.md missing for ${name}`);
      const fm = T.splitFrontmatter(fs.readFileSync(file, 'utf8')).frontmatter;
      assert.ok(fm, `no frontmatter: ${name}`);
      assert.strictEqual(T.getFrontmatterField(fm, 'name'), name, `name != folder: ${name}`);
      assert.ok(T.getFrontmatterField(fm, 'description'), `no description: ${name}`);
    }
  });

  t('frontmatter keys within the Cursor allowlist everywhere', () => {
    const allow = S.FRONTMATTER_ALLOWLIST;
    for (const name of builtSkillDirs) {
      const fm = T.splitFrontmatter(fs.readFileSync(path.join(builtSkillsRoot, name, 'SKILL.md'), 'utf8')).frontmatter;
      for (const key of topLevelKeys(fm)) {
        assert.ok(allow.has(key), `skill ${name}: unsupported frontmatter key '${key}'`);
      }
    }
  });

  // 3. forbidden tokens
  t('0 allowed-tools / tools keys, 0 $ARGUMENTS, 0 ${CLAUDE_PLUGIN_ROOT} in built skills', () => {
    for (const file of walkMd(builtSkillsRoot)) {
      const content = fs.readFileSync(file, 'utf8');
      const rel = path.relative(OUT_ROOT, file);
      assert.ok(!/^allowed-tools:/m.test(content), `allowed-tools in ${rel}`);
      assert.ok(!content.includes('$ARGUMENTS'), `$ARGUMENTS in ${rel}`);
      assert.ok(!content.includes('${CLAUDE_PLUGIN_ROOT}'), `\${CLAUDE_PLUGIN_ROOT} in ${rel}`);
      const fm = T.splitFrontmatter(content).frontmatter;
      if (fm) {
        assert.ok(!/^tools:/m.test(fm), `tools: key in ${rel}`);
        assert.ok(!/^user-invocable:/m.test(fm), `user-invocable: key in ${rel}`);
      }
    }
  });

  t('argument-hint is preserved and emitted as a quoted YAML string', () => {
    const yaml = require('js-yaml');
    const gained = [];
    for (const name of builtSkillDirs) {
      const fm = T.splitFrontmatter(fs.readFileSync(path.join(builtSkillsRoot, name, 'SKILL.md'), 'utf8')).frontmatter;
      if (!/^argument-hint:/m.test(fm)) continue;
      gained.push(name);
      const line = fm.split(/\r?\n/).find(l => l.startsWith('argument-hint:'));
      assert.ok(/^argument-hint: "/.test(line), `${name} argument-hint is not double-quoted: ${line}`);
      const doc = yaml.load(fm, { schema: yaml.JSON_SCHEMA });
      assert.strictEqual(typeof doc['argument-hint'], 'string', `${name} argument-hint is not a string`);
    }
    gained.sort();
    assert.deepStrictEqual(gained, ['egb-recipes', 'tdd-workflow', 'videodb']);
    const videodb = T.splitFrontmatter(fs.readFileSync(path.join(builtSkillsRoot, 'videodb', 'SKILL.md'), 'utf8')).frontmatter;
    assert.ok(videodb.includes('argument-hint: "[task description]"'), videodb);
    const recipes = yaml.load(
      T.splitFrontmatter(fs.readFileSync(path.join(builtSkillsRoot, 'egb-recipes', 'SKILL.md'), 'utf8')).frontmatter,
      { schema: yaml.JSON_SCHEMA }
    );
    assert.strictEqual(recipes['argument-hint'], '<workflow description | empty=list all>');
  });

  t('sanitizeFrontmatter quotes argument-hint values with YAML special characters', () => {
    const cases = [
      ['argument-hint: [task description]', 'argument-hint: "[task description]"'],
      ['argument-hint: <workflow description | empty=list all>', 'argument-hint: "<workflow description | empty=list all>"'],
      ['argument-hint: use #tag', 'argument-hint: "use"'],
      ['argument-hint: use#tag', 'argument-hint: "use#tag"'],
      ['argument-hint: "already: quoted"', 'argument-hint: "already: quoted"'],
      ['argument-hint: path:to', 'argument-hint: "path:to"'],
    ];
    for (const [input, expected] of cases) {
      const clean = S.sanitizeFrontmatter(`name: demo\ndescription: d\n${input}\n`, {});
      assert.ok(clean.frontmatter.includes(expected), `${input} -> ${clean.frontmatter}`);
      assert.ok(!clean.dropped.includes('argument-hint'), 'argument-hint dropped');
    }
    const tr = makeTransform();
    const src = '---\nname: my-skill\ndescription: d\nargument-hint: [foo #bar]\n---\n\n# Body\n';
    const once = tr(src, { skillName: 'my-skill', isSkillMd: true });
    assert.ok(once.content.includes('argument-hint: "[foo #bar]"'), once.content);
    const twice = tr(once.content, { skillName: 'my-skill', isSkillMd: true });
    assert.strictEqual(twice.content, once.content);
    const colon = S.ensureQuotedSkillScalars('name: demo\ndescription: wait until phase 7: then go\n');
    assert.ok(colon.includes('description: "wait until phase 7: then go"'), colon);
  });

  t('ensureQuotedSkillScalars quotes unquoted YAML # so skills-frontmatter stays clean', () => {
    const yaml = require('js-yaml');
    const fmCheck = require('../../scripts/lib/cursor-plugin/phase-checks/skills-frontmatter');
    const raw = 'fix #123 bug';
    assert.strictEqual(S.unquoteSkillYamlScalar(raw), 'fix');
    assert.strictEqual(S.skillScalarYamlSafe('description', raw, 'fix'), false);
    const quoted = S.ensureQuotedSkillScalars('name: my-skill\ndescription: fix #123 bug');
    assert.ok(quoted.includes('description: "fix"'), quoted);
    assert.ok(!/description:\s+fix #123/.test(quoted), quoted);
    assert.strictEqual(fmCheck.unquotedHashFootgun(quoted), null);
    const loaded = yaml.load(quoted, { schema: yaml.JSON_SCHEMA });
    assert.strictEqual(loaded.description, 'fix');
    const keptQuoted = S.ensureQuotedSkillScalars('description: "foo" # comment');
    assert.strictEqual(S.unquoteSkillYamlScalar('"foo" # comment'), 'foo');
    assert.ok(keptQuoted.includes('description: "foo" # comment') || keptQuoted.includes('description: "foo"'), keptQuoted);
    assert.strictEqual(fmCheck.unquotedHashFootgun(keptQuoted), null);
    const hint = S.ensureQuotedSkillScalars('argument-hint: foo # comment');
    assert.strictEqual(hint, 'argument-hint: "foo"');
    assert.strictEqual(fmCheck.unquotedHashFootgun(hint), null);
  });

  t('built continuous-learning-v2 description stays valid YAML after the phase-7 rewrite', () => {
    const yaml = require('js-yaml');
    const fm = T.splitFrontmatter(
      fs.readFileSync(path.join(builtSkillsRoot, 'continuous-learning-v2', 'SKILL.md'), 'utf8')
    ).frontmatter;
    const doc = yaml.load(fm, { schema: yaml.JSON_SCHEMA });
    assert.strictEqual(typeof doc.description, 'string');
    assert.ok(doc.description.includes('~/.cursor/egb/memory/'), doc.description);
    assert.ok(!/until phase [67]|phase 7:/.test(doc.description), doc.description);
  });

  // 4. .claude/ only on allowlisted lines
  t('0 .claude/ outside the path-map allowlist', () => {
    const allowlist = S.loadPathMap(REPO_ROOT).claudeAllowlist;
    for (const name of builtSkillDirs) {
      for (const file of walkText(path.join(builtSkillsRoot, name))) {
        const lines = fs.readFileSync(file, 'utf8').split(/\r?\n/);
        lines.forEach((line, i) => {
          if (!lineHasMarker(line)) return;
          const entry = allowlist[name];
          assert.ok(!entry || !entry.patterns.includes('*'), `${name} claudeAllowlist uses a star mask`);
          const patterns = entry && entry.patterns ? entry.patterns : [];
          const residual = stripAllowlisted(line, patterns.filter(p => p && p !== '*').map(contains => ({ contains })));
          const rel = path.relative(path.join(builtSkillsRoot, name), file);
          assert.ok(!lineHasMarker(residual), `.claude outside allowlist: ${name}/${rel}:${i + 1}: ${line.trim().slice(0, 100)}`);
        });
      }
    }
  });

  t('allowlist drift guard: allowlisted content still present in the build', () => {
    const allowlist = S.loadPathMap(REPO_ROOT).claudeAllowlist;
    for (const [name, entry] of Object.entries(allowlist)) {
      const skillDir = path.join(builtSkillsRoot, name);
      assert.ok(fs.existsSync(path.join(skillDir, 'SKILL.md')), `allowlisted skill not in build: ${name}`);
      const content = walkText(skillDir).map(file => fs.readFileSync(file, 'utf8')).join('\n');
      assert.ok(!entry.patterns.includes('*'), `${name} claudeAllowlist uses a star mask`);
      for (const p of entry.patterns) {
        assert.ok(content.includes(p), `allowlist stale for ${name}: '${p}' not found`);
      }
    }
  });

  t('executable stocktake blocks use ~/.cursor/ecc; prose may keep the placeholder', () => {
    const rules = S.compilePathRules(S.loadPathMap(REPO_ROOT), new Set(['continuous-learning', 'skill-stocktake']));
    const learned = S.applyPathRulesToLine('LEARNED_SKILLS_PATH="${HOME}/.claude/skills/learned"', rules, { code: true });
    assert.strictEqual(learned.out, 'LEARNED_SKILLS_PATH="${HOME}/.cursor/ecc/skills/learned"');
    const tilde = S.applyPathRulesToLine('save ~/.claude/skills/learned/', rules, { code: true });
    assert.strictEqual(tilde.out, 'save ~/.cursor/ecc/skills/learned/');
    const prose = S.applyPathRulesToLine('save ~/.claude/skills/learned/', rules);
    assert.strictEqual(prose.out, 'save <ECC_AGENT_DATA_HOME>/skills/learned/');
    const stock = fs.readFileSync(path.join(builtSkillsRoot, 'skill-stocktake', 'SKILL.md'), 'utf8');
    assert.ok(stock.includes('~/.cursor/egb/skills/skill-stocktake/results.json'), 'executable results cache was not retargeted');
    const executable = stock.split('\n').filter(line => /bash |RESULTS_JSON=|<<< /.test(line));
    for (const line of executable) {
      assert.ok(!line.includes('<ECC_AGENT_DATA_HOME>'), `angle brackets in executable stocktake line: ${line.trim().slice(0, 140)}`);
    }
  });

  t('bare ECC_PLUGIN_ROOT shell forms get the three-tier resolver', () => {
    const rules = S.compilePathRules(S.loadPathMap(REPO_ROOT), new Set(['my-skill']));
    const full = T.PLUGIN_ROOT_SHELL_RESOLVER;
    const cases = [
      ['bash $ECC_PLUGIN_ROOT/skills/x/scripts/a.sh', `bash ${full}/skills/x/scripts/a.sh`],
      ['"$ECC_PLUGIN_ROOT"/commands \\', `"${full}"/commands \\`],
      ['echo ${ECC_PLUGIN_ROOT}', `echo ${full}`],
      [`node "${full}/scripts/x.js"`, `node "${full}/scripts/x.js"`],
      [
        'process.env.ECC_PLUGIN_ROOT||process.env.CURSOR_PLUGIN_ROOT',
        'process.env.ECC_PLUGIN_ROOT||process.env.CURSOR_PLUGIN_ROOT',
      ],
      [
        'node "${ECC_PLUGIN_ROOT:-$CURSOR_PLUGIN_ROOT}/scripts/x.js"',
        `node "${full}/scripts/x.js"`,
      ],
    ];
    for (const [input, expected] of cases) {
      assert.strictEqual(S.applyPathRulesToLine(input, rules).out, expected, input);
    }
  });

  // 5. path-map rule fixtures (one per rule)
  t('every path-map rule transforms its own fixture', () => {
    const pathMap = S.loadPathMap(REPO_ROOT);
    const tr = makeTransform();
    for (const rule of pathMap.rules) {
      assert.ok(rule.example && typeof rule.example.in === 'string', `rule ${rule.id} has no example fixture`);
      const r = tr(`${rule.example.in}\n`, { skillName: 'fixture-skill', isSkillMd: false });
      assert.strictEqual(r.content, `${rule.example.out}\n`, `rule ${rule.id}: '${rule.example.in}' -> '${r.content.trim()}'`);
    }
  });

  t('path-map rules are idempotent (second pass changes nothing)', () => {
    const pathMap = S.loadPathMap(REPO_ROOT);
    const tr = makeTransform();
    for (const rule of pathMap.rules) {
      const once = tr(`${rule.example.out}\n`, { skillName: 'fixture-skill', isSkillMd: false });
      assert.strictEqual(once.content, `${rule.example.out}\n`, `rule ${rule.id} is not idempotent on its own output`);
    }
  });

  // 6. per-skill overrides
  t('every skill override fires on the source and lands in the build', () => {
    const pathMap = S.loadPathMap(REPO_ROOT);
    const exclusions = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'cursor-plugin', 'maps', 'exclusions.json'), 'utf8'));
    for (const [skill, overrides] of Object.entries(pathMap.skillOverrides)) {
      const srcDir = path.join(REPO_ROOT, 'skills', skill);
      const srcFiles = walkMd(srcDir);
      for (const ov of overrides) {
        const srcHit = srcFiles.find(file => fs.readFileSync(file, 'utf8').includes(ov.match));
        assert.ok(srcHit, `override ${ov.id}: match not found in source skills/${skill} (upstream drift)`);
        if (exclusions.skills[skill]) continue;
        const rel = path.relative(srcDir, srcHit);
        const repoRel = `skills/${skill}/${rel.split('\\').join('/')}`;
        if (exclusions.files && exclusions.files[repoRel]) continue;
        const builtSkill = skill.replace(/(^|[^A-Za-z0-9])ecc(?=[^A-Za-z0-9]|$)/gi, '$1egb');
        const built = fs.readFileSync(path.join(builtSkillsRoot, builtSkill, rel), 'utf8');
        const { rewriteBrandText } = require('../../scripts/lib/cursor-plugin/egb-rebrand');
        const expectedMatch = rewriteBrandText(ov.match);
        const expectedReplace = ov.replace ? rewriteBrandText(ov.replace) : '';
        assert.ok(!built.includes(ov.match) || expectedMatch !== ov.match, `override ${ov.id}: match survived in the build`);
        if (ov.replace) assert.ok(built.includes(expectedReplace) || built.includes(ov.replace), `override ${ov.id}: replacement not in the build`);
      }
    }
  });

  // 7. excluded-skill references are gone
  t('no references to excluded skills (dmux-workflows, hermes-imports) in built markdown', () => {
    for (const file of walkMd(OUT_ROOT)) {
      const content = fs.readFileSync(file, 'utf8');
      const rel = path.relative(OUT_ROOT, file);
      assert.ok(!content.includes('dmux-workflows'), `dmux-workflows referenced in ${rel}`);
      assert.ok(!content.includes('hermes-imports'), `hermes-imports referenced in ${rel}`);
    }
  });

  // 8. paths: injection
  t('paths: injected for language skills from rule globs; denylist respected', () => {
    const read = name => fs.readFileSync(path.join(builtSkillsRoot, name, 'SKILL.md'), 'utf8');
    const ts = T.splitFrontmatter(read('typescript-patterns')).frontmatter;
    assert.ok(/^paths:/m.test(ts), 'typescript-patterns has no paths:');
    assert.ok(ts.includes('"**/*.ts"'), 'typescript-patterns paths lack **/*.ts');
    const rn = T.splitFrontmatter(read('react-native-patterns')).frontmatter;
    assert.ok(/^paths:/m.test(rn), 'react-native-patterns has no paths:');
    assert.ok(!rn.includes('"**/*.jsx"'), 'react-native-patterns must use react-native (not react) globs');
    const denied = T.splitFrontmatter(read('web-perimeter-owasp-2025-audit')).frontmatter;
    assert.ok(!/^paths:/m.test(denied), 'denylisted skill got paths:');
    for (const name of report.skills.langSkillNames) {
      const fm = T.splitFrontmatter(read(name)).frontmatter;
      assert.ok(/^paths:/m.test(fm), `${name} listed in report but has no paths:`);
    }
  });

  // 9. allowed-tools restated in the body
  t('allowed-tools restated as a Recommended tools paragraph (inherit-legacy-style, videodb)', () => {
    for (const name of ['inherit-legacy-style', 'videodb']) {
      const built = fs.readFileSync(path.join(builtSkillsRoot, name, 'SKILL.md'), 'utf8');
      assert.ok(!/^allowed-tools:/m.test(built), `${name} still has allowed-tools key`);
      assert.ok(built.includes('\n\n## Recommended tools\n'), `${name} missing Recommended tools paragraph`);
      const restated = built.split('## Recommended tools')[1];
      assert.ok(!/\bBash\b/.test(restated), `${name} restatement still says Bash`);
      assert.ok(!restated.includes('AskUserQuestion'), `${name} restatement still lists AskUserQuestion`);
    }
  });

  // 10. link integrity from skills
  t('check-links: 0 broken skill/agent/rule/command targets referenced from skills/', () => {
    const { broken } = checkLinks();
    for (const type of ['skills', 'agents', 'rules', 'commands']) {
      for (const [target, sites] of broken[type].entries()) {
        const fromSkills = [...sites].filter(s => s.startsWith('skills/'));
        assert.strictEqual(fromSkills.length, 0, `broken ${type} target '${target}' referenced from ${fromSkills.join(', ')}`);
      }
    }
  });

  t('relative markdown links with ../ are resolved, including a missing target', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ecc-links-'));
    try {
      fs.writeFileSync(path.join(dir, 'here.md'), 'See [gone](../missing.md) and [ok](./here.md).\n```\n[example](../path/to/related-entry.md)\n```\n');
      const missing = unresolvedRelativeLinks(fs.readFileSync(path.join(dir, 'here.md'), 'utf8'), path.join(dir, 'here.md'), dir);
      assert.deepStrictEqual(missing.map(hit => hit.target), ['../missing.md']);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  t('bare relative markdown links (name.md / dir/name.md) are checked; URLs skipped', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ecc-bare-links-'));
    try {
      fs.mkdirSync(path.join(dir, 'sub'));
      fs.writeFileSync(path.join(dir, 'here.md'), '');
      fs.writeFileSync(path.join(dir, 'sub', 'ok.md'), '');
      fs.writeFileSync(path.join(dir, 'doc.md'), [
        'See [gone](missing.md) and [ok](here.md) and [sub](sub/ok.md).',
        'Also [nested-miss](sub/gone.md#anchor) and [ext](https://example.com/missing.md).',
        'Absolute [/abs](/tmp/nope.md) and [#hash](#only) stay unchecked.',
      ].join('\n'));
      const missing = unresolvedRelativeLinks(
        fs.readFileSync(path.join(dir, 'doc.md'), 'utf8'),
        path.join(dir, 'doc.md'),
        dir
      );
      assert.deepStrictEqual(missing.map(hit => hit.target).sort(), ['missing.md', 'sub/gone.md']);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  t('missingCommandPaths flags node, bash, and docker paths that are not in the tree', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ecc-cmd-paths-'));
    try {
      fs.mkdirSync(path.join(root, 'scripts', 'hooks'), { recursive: true });
      fs.mkdirSync(path.join(root, 'skills', 'demo', 'examples'), { recursive: true });
      fs.writeFileSync(path.join(root, 'scripts', 'present.js'), '');
      fs.writeFileSync(path.join(root, 'skills', 'demo', 'examples', 'local.sh'), '');
      const skill = path.join(root, 'skills', 'demo', 'SKILL.md');
      fs.writeFileSync(skill, [
        'node scripts/present.js',
        'node scripts/missing.js',
        'bash examples/local.sh',
        'docker compose -f docker/plugin-setup/compose.yaml config --quiet',
        'See docker/plugin-setup/compose.yaml in prose.',
        'https://example.com/examples/not-a-command.js',
        'node tests/scripts/missing.test.js',
      ].join('\n'));
      const js = path.join(root, 'scripts', 'eval-harness.js');
      fs.writeFileSync(js, [
        "const script = path.join(__dirname, '..', 'examples', 'eval-harness', 'run-example.js');",
        "const resolved = path.resolve(__dirname, 'effect-fence.js');",
        "const config = path.join('.cursor', 'ecc-agent-data.json');",
        "const preload = path.join(__dirname, 'effect-fence.js');",
        "const nested = path.join(__dirname, 'lib', 'helper.js');",
        "const outputJson = path.join(__dirname, 'out.json');",
        "const outputBundle = path.join(__dirname, 'dist', 'bundle.js');",
        "const py = os.path.join(os.path.dirname(__file__), 'helper.py')",
        "const pyAbs = os.path.join(os.path.dirname(os.path.abspath(__file__)), 'abs-helper.py')",
      ].join('\n'));
      const nestedJs = path.join(root, 'scripts', 'hooks', 'nested.js');
      fs.writeFileSync(nestedJs, "const parentLib = path.join(__dirname, '..', 'lib', 'x.js');\n");
      const tokens = (file) => [...new Set(missingCommandPaths(fs.readFileSync(file, 'utf8'), file, root).map(hit => hit.token))].sort();
      const skillHits = tokens(skill);
      assert.deepStrictEqual(skillHits, ['docker/plugin-setup/compose.yaml', 'scripts/missing.js', 'tests/scripts/missing.test.js']);
      const jsHits = tokens(js);
      assert.deepStrictEqual(jsHits, [
        'examples/eval-harness/run-example.js',
        'scripts/abs-helper.py',
        'scripts/effect-fence.js',
        'scripts/helper.py',
        'scripts/lib/helper.js',
      ]);
      assert.ok(!jsHits.includes('scripts/dist/bundle.js'), 'dist/bundle.js must not be flagged as a missing script');
      assert.deepStrictEqual(tokens(nestedJs), ['scripts/lib/x.js']);
      fs.writeFileSync(path.join(root, 'scripts', 'effect-fence.js'), '');
      const present = tokens(js);
      assert.deepStrictEqual(present, [
        'examples/eval-harness/run-example.js',
        'scripts/abs-helper.py',
        'scripts/helper.py',
        'scripts/lib/helper.js',
      ]);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  t('applyToolTokens collapses duplicate Edit/Write lists without hanging separators', () => {
    const { applyToolTokens } = require('../../scripts/lib/cursor-plugin/skills');
    assert.strictEqual(applyToolTokens('Edit|MultiEdit').out, 'Edit');
    assert.strictEqual(applyToolTokens('"Edit|MultiEdit|Write"').out, '"Edit|Write"');
    assert.strictEqual(applyToolTokens('Edit/Write/Edit/Write').out, 'Edit/Write');
    assert.strictEqual(applyToolTokens('Edit/MultiEdit').out, 'Edit');
    assert.strictEqual(applyToolTokens('Edit, MultiEdit, Write').out, 'Edit, Write');
    assert.strictEqual(applyToolTokens('Edit or MultiEdit').out, 'Edit');
    // Non-tool / table / no-duplicate cases must stay unchanged.
    assert.strictEqual(applyToolTokens('Edit, Editor settings').out, 'Edit, Editor settings');
    assert.strictEqual(applyToolTokens('| Edit | Write |').out, '| Edit | Write |');
    assert.strictEqual(applyToolTokens('| Shell | Shell |').out, '| Shell | Shell |');
    assert.strictEqual(applyToolTokens('|Shell|Shell|').out, '|Shell|Shell|');
    assert.strictEqual(applyToolTokens('Edit\\Edit').out, 'Edit\\Edit');
    assert.strictEqual(applyToolTokens('Edit/Write, Shell').out, 'Edit/Write, Shell');
  });

  t('check-links: excluded skills no longer broken; baseline does not grow', () => {
    const { broken, total } = checkLinks();
    assert.ok(!broken.skills.has('dmux-workflows'), 'dmux-workflows still a broken target');
    assert.ok(!broken.skills.has('hermes-imports'), 'hermes-imports still a broken target');
    const linkHits = [...(broken.links ? broken.links.keys() : [])].join(' | ');
    const commandHits = [...(broken.commandPaths ? broken.commandPaths.keys() : [])].join(' | ');
    assert.strictEqual(total, 0, `broken targets remain: ${total} ${linkHits} ${commandHits}`);
  });

  t('every node script referenced from built skills resolves in the build (repo scripts/ or skill-local)', () => {
    const SCRIPT_RE = /(?:^|[\s"'`(=])((?:\.{1,2}\/)?scripts\/[\w@+.,~/-]+\.(?:js|cjs|mjs))\b/gm;
    const missing = new Set();
    for (const file of walkMd(builtSkillsRoot)) {
      const skillName = path.relative(builtSkillsRoot, file).split(path.sep)[0];
      const content = fs.readFileSync(file, 'utf8');
      let m;
      while ((m = SCRIPT_RE.exec(content)) !== null) {
        let ref = m[1];
        if (ref.startsWith('./')) ref = ref.slice(2);
        if (ref.startsWith('../')) continue;
        if (fs.existsSync(path.join(OUT_ROOT, ref))) continue;
        if (fs.existsSync(path.join(builtSkillsRoot, skillName, ref))) continue; // intra-skill scripts/
        missing.add(`${ref} <- ${T.toPosix(path.relative(OUT_ROOT, file))}`);
      }
    }
    assert.deepStrictEqual([...missing].sort(), []);
  });

  // 11. transform safety: false positives and idempotency on real files
  t('transform is idempotent on real skill files', () => {
    const tr = makeTransform(new Set(builtSkillDirs));
    for (const name of ['typescript-patterns', 'cost-tracking', 'skill-host-compat', 'tdd-workflow', 'inherit-legacy-style', 'continuous-learning-v2', 'plan-canvas']) {
      const src = fs.readFileSync(path.join(REPO_ROOT, 'skills', name, 'SKILL.md'), 'utf8');
      const once = tr(src, { skillName: name, isSkillMd: true });
      const twice = tr(once.content, { skillName: name, isSkillMd: true });
      assert.strictEqual(twice.content, once.content, `transform not idempotent for ${name}`);
    }
  });

  t('false positives: plain prose agent words and emails are untouched', () => {
    const tr = makeTransform();
    const prose = [
      'A senior software architect reviewed the design.',
      'Contact planner@example.com for details.',
      'The network architecture planner role is documented elsewhere.',
      'Auto-extracted by spec-miner.',
    ].join('\n');
    const r = tr(`${prose}\n`, { skillName: 'fixture-skill', isSkillMd: false });
    assert.strictEqual(r.content, `${prose}\n`);
  });

  t('agent references in skills are renamed to ecc-* (spot check)', () => {
    const src = fs.readFileSync(path.join(REPO_ROOT, 'skills', 'tdd-workflow', 'SKILL.md'), 'utf8');
    const built = fs.readFileSync(path.join(builtSkillsRoot, 'tdd-workflow', 'SKILL.md'), 'utf8');
    if (/\becc:tdd-guide\b|`tdd-guide`/.test(src)) {
      assert.ok(built.includes('egb-tdd-guide'), 'tdd-guide reference not renamed');
    }
    // renamed references must point at built agents
    const agentsDir = fs.readdirSync(path.join(OUT_ROOT, 'agents')).map(f => f.slice(0, -3));
    for (const m of built.matchAll(/\begb-[a-z0-9-]+\b/g)) {
      if (m[0] === 'egb-plugin-root') continue;
      assert.ok(agentsDir.includes(m[0]) || !/^egb-(planner|architect|tdd-guide)$/.test(m[0]), `unknown egb agent ${m[0]}`);
    }
  });

  // 12. context skills untouched by the skill transform
  t('context skills keep their generated form (disable-model-invocation, name == folder)', () => {
    for (const name of ['egb-context-dev', 'egb-context-research', 'egb-context-review']) {
      const built = fs.readFileSync(path.join(builtSkillsRoot, name, 'SKILL.md'), 'utf8');
      const fm = T.splitFrontmatter(built).frontmatter;
      assert.strictEqual(T.getFrontmatterField(fm, 'name'), name);
      assert.strictEqual(T.getFrontmatterField(fm, 'disable-model-invocation'), 'true');
      assert.ok(!/^paths:/m.test(fm), `context skill ${name} got paths:`);
    }
  });

  t('built skills do not collide with Grok Build built-in slash commands', () => {
    assert.ok(S.BUILTIN_SLASH_COMMANDS.has('review'));
    assert.ok(S.BUILTIN_SLASH_COMMANDS.has('canvas'));
    assert.ok(S.BUILTIN_SLASH_COMMANDS.has('shell'));
    assert.ok(S.BUILTIN_SLASH_COMMANDS.has('create-skill'));
    assert.ok(S.BUILTIN_SLASH_COMMANDS.has('learn'));
    assert.ok(S.BUILTIN_SLASH_COMMANDS.has('history'));
    assert.ok(S.BUILTIN_SLASH_COMMANDS.has('hooks-trust'));
    assert.ok(S.BUILTIN_SLASH_COMMAND_NAMES.includes('migrate-to-skills'));
    assert.ok(S.BUILTIN_SLASH_COMMANDS.has('subscribe'));
    assert.ok(S.BUILTIN_SLASH_COMMANDS.has('side'));
    assert.ok(S.BUILTIN_SLASH_COMMANDS.has('in-cloud'));
    assert.ok(S.BUILTIN_SLASH_COMMANDS.has('agent-review'));
    assert.ok(!S.BUILTIN_SLASH_COMMANDS.has('multitask'));
    for (const name of builtSkillDirs) {
      assert.ok(!S.collidesWithBuiltinSlashCommand(name), `built-in collision: ${name}`);
    }
    assert.strictEqual(builtSkillDirs.length, 308);
  });

  t('YAML scalar comments and escapes round-trip through quote/unquote', () => {
    assert.strictEqual(S.unquoteSkillYamlScalar('foo # comment'), 'foo');
    assert.strictEqual(S.unquoteSkillYamlScalar('"foo" # comment'), 'foo');
    assert.strictEqual(S.unquoteSkillYamlScalar('hello # comment'), 'hello');
    const escaped = S.quoteSkillYamlScalar('x\u0001y');
    assert.strictEqual(escaped, '"x\\u0001y"');
    assert.strictEqual(S.unquoteSkillYamlScalar(escaped), 'x\u0001y');
    assert.strictEqual(S.quoteSkillYamlScalar(S.unquoteSkillYamlScalar(escaped)), escaped);
    const clean = S.sanitizeFrontmatter('name: demo\ndescription: d\nargument-hint: "x\\u0001y"\n', {});
    assert.ok(clean.frontmatter.includes('argument-hint: "x\\u0001y"'), clean.frontmatter);
    assert.ok(!clean.frontmatter.includes('argument-hint: "x\\\\u0001y"'), clean.frontmatter);
    const commented = S.sanitizeFrontmatter('name: demo\ndescription: hello # comment\nargument-hint: foo # comment\n', {});
    assert.ok(commented.frontmatter.includes('argument-hint: "foo"'), commented.frontmatter);
    assert.strictEqual(S.unquoteSkillYamlScalar('hello # comment'), 'hello');
    const quotedComment = S.sanitizeFrontmatter('name: demo\ndescription: d\nargument-hint: "foo" # comment\n', {});
    assert.ok(quotedComment.frontmatter.includes('argument-hint: "foo"'), quotedComment.frontmatter);
    const empty = S.sanitizeFrontmatter('name: demo\ndescription: d\nargument-hint: ""\n', {});
    assert.ok(!/^argument-hint:/m.test(empty.frontmatter), empty.frontmatter);
    const blank = S.sanitizeFrontmatter('name: demo\ndescription: d\nargument-hint: "   "\n', {});
    assert.ok(!/^argument-hint:/m.test(blank.frontmatter), blank.frontmatter);
    const kept = S.sanitizeFrontmatter('name: demo\ndescription: d\nuser-invocable: false\n', {});
    assert.ok(/^user-invocable: false$/m.test(kept.frontmatter), kept.frontmatter);
  });

  t('language skill paths stay present after argument-hint restore', () => {
    for (const name of report.skills.langSkillNames) {
      const fm = T.splitFrontmatter(fs.readFileSync(path.join(builtSkillsRoot, name, 'SKILL.md'), 'utf8')).frontmatter;
      assert.ok(/^paths:/m.test(fm), `${name} lost paths:`);
    }
  });

  // 13. validate
  t('validate.js exits 0', () => {
    const r = runNode([path.join('scripts', 'cursor-plugin', 'validate.js')]);
    assert.strictEqual(r.status, 0, `validate failed:\n${r.stderr}\n${r.stdout}`);
  });

  t('validate.js rejects a symlink inside a temp bundle copy', () => {
    const tmp = fs.mkdtempSync(path.join('/tmp', 'ecc-validate-symlink-'));
    try {
      fs.cpSync(OUT_ROOT, tmp, { recursive: true });
      const linkPath = path.join(tmp, 'skills', 'tdd-workflow', 'alias.md');
      fs.symlinkSync('SKILL.md', linkPath);
      const r = runNode([path.join('scripts', 'cursor-plugin', 'validate.js'), '--root', tmp]);
      assert.notStrictEqual(r.status, 0, `validate should fail on symlink:\n${r.stdout}\n${r.stderr}`);
      const out = `${r.stdout}\n${r.stderr}`;
      assert.ok(out.includes('symlink in plugin bundle: skills/tdd-workflow/alias.md'), out);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  t('validate.js rejects a skill that collides with a built-in slash command', () => {
    const tmp = fs.mkdtempSync(path.join('/tmp', 'ecc-validate-collision-'));
    try {
      fs.cpSync(OUT_ROOT, tmp, { recursive: true });
      const skillDir = path.join(tmp, 'skills', 'review');
      fs.mkdirSync(skillDir, { recursive: true });
      fs.writeFileSync(
        path.join(skillDir, 'SKILL.md'),
        '---\nname: review\ndescription: "collision fixture"\n---\n\n# Review\n'
      );
      const r = runNode([path.join('scripts', 'cursor-plugin', 'validate.js'), '--root', tmp]);
      assert.notStrictEqual(r.status, 0, `validate should fail on collision:\n${r.stdout}\n${r.stderr}`);
      const out = `${r.stdout}\n${r.stderr}`;
      assert.ok(out.includes('skill collides with built-in slash command: skills/review'), out);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
    for (const name of ['learn', 'history', 'hooks-trust']) {
      const tmp = fs.mkdtempSync(path.join('/tmp', `ecc-validate-collision-${name}-`));
      try {
        fs.cpSync(OUT_ROOT, tmp, { recursive: true });
        const skillDir = path.join(tmp, 'skills', name);
        fs.mkdirSync(skillDir, { recursive: true });
        fs.writeFileSync(
          path.join(skillDir, 'SKILL.md'),
          `---\nname: ${name}\ndescription: "collision fixture"\n---\n\n# ${name}\n`
        );
        const r = runNode([path.join('scripts', 'cursor-plugin', 'validate.js'), '--root', tmp]);
        assert.notStrictEqual(r.status, 0, `validate should fail on ${name} collision:\n${r.stdout}\n${r.stderr}`);
        const out = `${r.stdout}\n${r.stderr}`;
        assert.ok(out.includes(`skill collides with built-in slash command: skills/${name}`), out);
      } finally {
        fs.rmSync(tmp, { recursive: true, force: true });
      }
    }
  });

  function withValidateSkills(skills, fn) {
    const tmp = fs.mkdtempSync(path.join('/tmp', 'ecc-validate-skills-'));
    try {
      fs.mkdirSync(path.join(tmp, 'skills'), { recursive: true });
      for (const [name, body] of Object.entries(skills)) {
        const dir = path.join(tmp, 'skills', name);
        fs.mkdirSync(dir, { recursive: true });
        fs.writeFileSync(path.join(dir, 'SKILL.md'), body);
      }
      const failures = [];
      validateSkills(tmp, msg => failures.push(msg));
      return fn(failures, tmp);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }

  t('validateSkills rejects built-in collisions including uppercase Review', () => {
    const cases = [
      ['canvas', 'canvas', 'skill collides with built-in slash command: skills/canvas'],
      ['shell', 'shell', 'skill collides with built-in slash command: skills/shell'],
      ['create-skill', 'create-skill', 'skill collides with built-in slash command: skills/create-skill'],
      ['review', 'review', 'skill collides with built-in slash command: skills/review'],
      ['learn', 'learn', 'skill collides with built-in slash command: skills/learn'],
      ['history', 'history', 'skill collides with built-in slash command: skills/history'],
      ['hooks-trust', 'hooks-trust', 'skill collides with built-in slash command: skills/hooks-trust'],
    ];
    for (const [dir, name, expected] of cases) {
      withValidateSkills({
        [dir]: `---\nname: ${name}\ndescription: "collision fixture"\n---\n\n# ${name}\n`,
      }, failures => {
        assert.ok(failures.includes(expected), `${dir}: ${failures.join(' | ')}`);
      });
    }
    withValidateSkills({
      Review: '---\nname: Review\ndescription: "collision fixture"\n---\n\n# Review\n',
    }, failures => {
      assert.ok(failures.includes('skill name must be lowercase: skills/Review'), failures.join(' | '));
      assert.ok(failures.includes('skill folder must be lowercase: skills/Review'), failures.join(' | '));
      assert.ok(failures.includes('skill collides with built-in slash command: skills/Review'), failures.join(' | '));
    });
  });

  t('validateSkills enforces YAML types, comments, and user-invocable', () => {
    withValidateSkills({
      demo: '---\nname: demo\ndescription: "does work"\nargument-hint: foo # comment\n---\n\n# demo\n',
    }, failures => {
      assert.ok(failures.some(msg => msg.includes('unquoted YAML #')), failures.join(' | '));
    });
    withValidateSkills({
      demo: '---\nname: demo\ndescription: "does work"\nargument-hint: "foo" # comment\n---\n\n# demo\n',
    }, failures => {
      assert.deepStrictEqual(failures, []);
    });
    withValidateSkills({
      demo: '---\nname: demo\ndescription: "does work"\nargument-hint: ""\n---\n\n# demo\n',
    }, failures => {
      assert.ok(failures.includes('skill argument-hint must be a non-empty string: skills/demo'), failures.join(' | '));
    });
    withValidateSkills({
      demo: '---\nname: demo\ndescription: "does work"\nargument-hint: "   "\n---\n\n# demo\n',
    }, failures => {
      assert.ok(failures.includes('skill argument-hint must be a non-empty string: skills/demo'), failures.join(' | '));
    });
    withValidateSkills({
      demo: '---\nname: demo\ndescription: "does work"\nargument-hint: [a, b]\n---\n\n# demo\n',
    }, failures => {
      assert.ok(failures.includes('skill argument-hint must be a string: skills/demo'), failures.join(' | '));
    });
    withValidateSkills({
      demo: '---\nname: demo\ndescription: "does work"\nargument-hint: {a: b}\n---\n\n# demo\n',
    }, failures => {
      assert.ok(failures.includes('skill argument-hint must be a string: skills/demo'), failures.join(' | '));
    });
    withValidateSkills({
      demo: '---\nname: demo\ndescription: "does work"\nuser-invocable: false\n---\n\n# demo\n',
    }, failures => {
      assert.deepStrictEqual(failures, []);
    });
    withValidateSkills({
      demo: '---\nname: demo\ndescription: "does work"\ndisable-model-invocation: yes\n---\n\n# demo\n',
    }, failures => {
      assert.ok(failures.includes('skill disable-model-invocation must be a boolean: skills/demo'), failures.join(' | '));
    });
    withValidateSkills({
      demo: '---\nname: demo\ndescription: "does work"\nuser-invocable: "false"\n---\n\n# demo\n',
    }, failures => {
      assert.ok(failures.includes('skill user-invocable must be a boolean: skills/demo'), failures.join(' | '));
    });
    withValidateSkills({
      demo: '---\nname: demo\ndescription: "does work"\npaths: []\n---\n\n# demo\n',
    }, failures => {
      assert.ok(failures.includes('skill paths must be a non-empty string or a non-empty array of non-empty strings: skills/demo'), failures.join(' | '));
    });
    withValidateSkills({
      demo: '---\nname: demo\ndescription: "does work"\nmetadata: "nope"\n---\n\n# demo\n',
    }, failures => {
      assert.ok(failures.includes('skill metadata must be a plain object: skills/demo'), failures.join(' | '));
    });
  });

  t('validateSkills accepts nested block scalars, indicator comments, and indented YAML comments', () => {
    const passBodies = [
      '---\nname: demo\ndescription: "does work"\nmetadata:\n  note: |-\n    foo #bar\n---\n\n# demo\n',
      '---\nname: demo\ndescription: "does work"\nmetadata:\n  note: >-\n    foo #bar\n---\n\n# demo\n',
      '---\nname: demo\ndescription: "does work"\nmetadata:\n  note: |\n    foo #bar\n---\n\n# demo\n',
      '---\nname: demo\ndescription: "does work"\nmetadata:\n  note: |2\n    foo #bar\n---\n\n# demo\n',
      '---\nname: demo\ndescription: >- # header comment\n  foo #bar stays\n---\n\n# demo\n',
      '---\nname: demo\ndescription: | # comment\n  foo #bar stays\n---\n\n# demo\n',
      '---\nname: demo\ndescription: |- # comment\n  foo #bar stays\n---\n\n# demo\n',
      '---\nname: demo\ndescription: |2- # comment\n  foo #bar stays\n---\n\n# demo\n',
      '---\nname: demo\ndescription: "does work"\npaths:\n  # keep hashes\n  - foo\n---\n\n# demo\n',
      '---\nname: demo\ndescription: "does work"\nmetadata:\n  # keep hashes\n  note: ok\n---\n\n# demo\n',
      '---\nname: demo\ndescription: >- #\n  foo #bar stays\n---\n\n# demo\n',
      '---\nname: demo\ndescription: "does work"\nmetadata:\n  note: |- # comment\n    foo #bar\n---\n\n# demo\n',
    ];
    for (const body of passBodies) {
      withValidateSkills({ demo: body }, failures => {
        assert.deepStrictEqual(failures, [], `${body}\n${failures.join(' | ')}`);
      });
    }
    withValidateSkills({
      demo: '---\nname: demo\ndescription: "does work"\nmetadata:\n  note: |-\n    foo #bar\n  other: bad #oops\n---\n\n# demo\n',
    }, failures => {
      assert.ok(failures.some(msg => msg.includes("unquoted YAML # in 'metadata'")), failures.join(' | '));
    });
    const validateSrc = fs.readFileSync(path.join(REPO_ROOT, 'scripts', 'cursor-plugin', 'validate.js'), 'utf8');
    assert.ok(!validateSrc.includes('phase-checks'), validateSrc);
    assert.ok(!validateSrc.includes('skills-frontmatter'), validateSrc);
    assert.strictEqual(typeof S.unquotedHashFootgun, 'function');
    assert.strictEqual(S.unquotedHashFootgun('metadata:\n  note: |-\n    foo #bar'), null);
    assert.strictEqual(S.unquotedHashFootgun('metadata:\n  note: |-\n    foo #bar\n  other: bad #oops'), 'metadata');
  });

  t('validateSkills catches a UTF-8 BOM before an unquoted YAML # key', () => {
    assert.strictEqual(S.unquotedHashFootgun('\uFEFFdescription: foo #bar'), 'description');
    assert.strictEqual(S.unquotedHashFootgun('name: demo\n\uFEFFdescription: foo #bar'), '\uFEFFdescription');
    withValidateSkills({
      demo: '---\n\uFEFFdescription: foo #bar\nname: demo\n---\n\n# demo\n',
    }, failures => {
      assert.ok(failures.some(msg => msg.includes('unquoted YAML #') && msg.includes('description')), failures.join(' | '));
    });
  });

  t('validateSkills accepts multiline quoted scalars and still flags a later plain #', () => {
    assert.strictEqual(S.unquotedHashFootgun('description: "foo\n  bar #baz"'), null);
    assert.strictEqual(S.unquotedHashFootgun('description: "foo\n  bar" #c'), null);
    assert.strictEqual(S.unquotedHashFootgun("description: 'foo\n  bar '' #baz'"), null);
    assert.strictEqual(S.unquotedHashFootgun('description: "foo\n  bar"\nargument-hint: bad #oops'), 'argument-hint');
    withValidateSkills({
      demo: '---\nname: demo\ndescription: "foo\n  bar #baz"\n---\n\n# demo\n',
    }, failures => {
      assert.deepStrictEqual(failures, []);
    });
    withValidateSkills({
      demo: '---\nname: demo\ndescription: "foo\n  bar" #c\n---\n\n# demo\n',
    }, failures => {
      assert.deepStrictEqual(failures, []);
    });
    withValidateSkills({
      demo: "---\nname: demo\ndescription: 'foo\n  bar '' #baz'\n---\n\n# demo\n",
    }, failures => {
      assert.deepStrictEqual(failures, []);
    });
    withValidateSkills({
      demo: '---\nname: demo\ndescription: "foo\n  bar"\nargument-hint: bad #oops\n---\n\n# demo\n',
    }, failures => {
      assert.ok(failures.some(msg => msg.includes('unquoted YAML #') && msg.includes('argument-hint')), failures.join(' | '));
    });
  });

  t('validateSkills accepts block scalars with YAML node properties', () => {
    assert.strictEqual(S.unquotedHashFootgun('description: &x |-\n  foo #bar'), null);
    assert.strictEqual(S.unquotedHashFootgun('description: !!str |-\n  foo #bar'), null);
    withValidateSkills({
      demo: '---\nname: demo\ndescription: &x |-\n  foo #bar\n---\n\n# demo\n',
    }, failures => {
      assert.deepStrictEqual(failures, []);
    });
    withValidateSkills({
      demo: '---\nname: demo\ndescription: !!str |-\n  foo #bar\n---\n\n# demo\n',
    }, failures => {
      assert.deepStrictEqual(failures, []);
    });
  });

  t('validateSkills treats NBSP before # as part of the scalar', () => {
    assert.strictEqual(S.unquotedHashFootgun('description: foo\u00a0#bar'), null);
    withValidateSkills({
      demo: '---\nname: demo\ndescription: foo\u00a0#bar\n---\n\n# demo\n',
    }, failures => {
      assert.deepStrictEqual(failures, []);
    });
  });

  t('validateSkills catches review-6 F1 F2 F3 hash oracle cases', () => {
    const caught = [
      ['description: Use "widget #1" in the UI', 'description'],
      ['argument-hint: use "foo #bar"', 'argument-hint'],
      ['description : foo #bar', 'description'],
      ['description\t: foo #bar', 'description'],
      ['"description": foo #bar', 'description'],
      ['? description\n: foo #bar', 'description'],
      ['argument-hint : bad #oops', 'argument-hint'],
    ];
    for (const [fm, key] of caught) {
      assert.strictEqual(S.unquotedHashFootgun(fm), key, fm);
      const body = key === 'argument-hint'
        ? `---\nname: demo\ndescription: "does work"\n${fm}\n---\n\n# demo\n`
        : `---\nname: demo\n${fm}\n---\n\n# demo\n`;
      withValidateSkills({ demo: body }, failures => {
        assert.ok(failures.some(msg => msg.includes('unquoted YAML #') && msg.includes(key)), `${fm}: ${failures.join(' | ')}`);
      });
    }
    const passed = [
      'description: "foo #bar"',
      'paths: ["foo\n  bar #baz"]',
      'metadata: {note: "foo\n  bar #baz"}',
      'description: &x "foo\n  bar #baz"',
      'description: !!str "foo\n  bar #baz"',
      'description: C# and F#',
    ];
    for (const fm of passed) {
      assert.strictEqual(S.unquotedHashFootgun(fm), null, fm);
      const body = fm.startsWith('description:')
        ? `---\nname: demo\n${fm}\n---\n\n# demo\n`
        : `---\nname: demo\ndescription: "does work"\n${fm}\n---\n\n# demo\n`;
      withValidateSkills({ demo: body }, failures => {
        assert.deepStrictEqual(failures, [], `${fm}: ${failures.join(' | ')}`);
      });
    }
  });

  t('validateSkills accepts review-7 decoded PUA, proto keys, and still flags PUA exhaustion', () => {
    const f1Cases = [
      'name: demo\ndescription: "\\uE000 keep #hash"',
      'name: demo\nmetadata:\n  note: "\\uE000"\ndescription: "keep #hash"',
    ];
    for (const fm of f1Cases) {
      assert.strictEqual(S.unquotedHashFootgun(fm), null, fm);
      withValidateSkills({
        demo: `---\n${fm}\n---\n\n# demo\n`,
      }, failures => {
        assert.deepStrictEqual(failures, [], `${fm}: ${failures.join(' | ')}`);
      });
    }
    const f2 = 'name: demo\ndescription: "does work"\nmetadata:\n  __proto__: "ok #x"';
    assert.strictEqual(S.unquotedHashFootgun(f2), null, f2);
    withValidateSkills({
      demo: `---\n${f2}\n---\n\n# demo\n`,
    }, failures => {
      assert.deepStrictEqual(failures, [], failures.join(' | '));
    });
    const filled = Array.from({ length: 256 }, (_, i) => String.fromCharCode(0xE000 + i)).join('');
    const f3 = `name: demo\ndescription: foo #bar\nmetadata:\n  note: "${filled}"`;
    assert.strictEqual(S.unquotedHashFootgun(f3), 'description', f3);
    withValidateSkills({
      demo: `---\n${f3}\n---\n\n# demo\n`,
    }, failures => {
      assert.ok(failures.some(msg => msg.includes("unquoted YAML # in 'description'")), failures.join(' | '));
    });
  });

  t('validateSkills accepts cyclic YAML aliases and still flags an unquoted hash', () => {
    const quoted = 'name: demo\ndescription: "does work"\nmetadata: &a\n  k: *a\n  note: "keep #hash"';
    assert.strictEqual(S.unquotedHashFootgun(quoted), null, quoted);
    withValidateSkills({
      demo: `---\n${quoted}\n---\n\n# demo\n`,
    }, failures => {
      assert.deepStrictEqual(failures, [], `${quoted}: ${failures.join(' | ')}`);
    });
    const cyclicArray = 'name: demo\ndescription: "keep #hash"\npaths: &a\n  - *a';
    assert.strictEqual(S.unquotedHashFootgun(cyclicArray), null, cyclicArray);
    const unquoted = 'name: demo\ndescription: "does work"\nmetadata: &a\n  k: *a\n  note: bad #oops';
    assert.strictEqual(S.unquotedHashFootgun(unquoted), 'metadata', unquoted);
    withValidateSkills({
      demo: `---\n${unquoted}\n---\n\n# demo\n`,
    }, failures => {
      assert.ok(failures.some(msg => msg.includes("unquoted YAML # in 'metadata'")), failures.join(' | '));
    });
  });

  t('validateSkills hash oracle branches for nested arrays, sentinels, and comments', () => {
    assert.strictEqual(S.unquotedHashFootgun('paths:\n  - keep\n  - foo #bar'), 'paths');
    assert.strictEqual(S.unquotedHashFootgun('metadata:\n  a: 1\n  b: foo #bar'), 'metadata');
    assert.strictEqual(S.unquotedHashFootgun('description: yes #tag'), 'description');
    assert.strictEqual(S.unquotedHashFootgun('disable-model-invocation: true # note'), 'disable-model-invocation');
    assert.strictEqual(S.unquotedHashFootgun('description: foo\t#bar'), 'description');
    assert.strictEqual(S.unquotedHashFootgun('name: "x\uE000y"\ndescription: foo #bar'), 'description');
    assert.strictEqual(S.unquotedHashFootgun('paths: # note\n  - foo'), null);
    withValidateSkills({
      demo: '---\nname: demo\ndescription: "does work"\npaths:\n  - keep\n  - foo #bar\n---\n\n# demo\n',
    }, failures => {
      assert.ok(failures.some(msg => msg.includes("unquoted YAML # in 'paths'")), failures.join(' | '));
    });
    withValidateSkills({
      demo: '---\nname: demo\ndescription: yes #tag\n---\n\n# demo\n',
    }, failures => {
      assert.ok(failures.some(msg => msg.includes("unquoted YAML # in 'description'")), failures.join(' | '));
    });
    withValidateSkills({
      demo: '---\nname: demo\ndescription: "does work"\ndisable-model-invocation: true # note\n---\n\n# demo\n',
    }, failures => {
      assert.ok(failures.some(msg => msg.includes("unquoted YAML # in 'disable-model-invocation'")), failures.join(' | '));
    });
    withValidateSkills({
      demo: '---\nname: demo\ndescription: "does work"\npaths: # note\n  - foo\n---\n\n# demo\n',
    }, failures => {
      assert.deepStrictEqual(failures, []);
    });
  });

  t('validateSkills reports SKILL.md as a directory without throwing EISDIR', () => {
    const tmp = fs.mkdtempSync(path.join('/tmp', 'ecc-validate-skillmd-dir-'));
    try {
      fs.mkdirSync(path.join(tmp, 'skills', 'demo', 'SKILL.md'), { recursive: true });
      const failures = [];
      assert.doesNotThrow(() => {
        validateSkills(tmp, msg => failures.push(msg));
      });
      assert.ok(failures.some(msg => msg.includes('SKILL.md is not a file')), failures.join(' | '));
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  t('validateSkills rejects unquoted YAML # in description and indented paths', () => {
    withValidateSkills({
      demo: '---\nname: demo\ndescription: fix #123 bug\n---\n\n# demo\n',
    }, failures => {
      assert.ok(failures.length > 0, 'expected validateSkills to reject description: fix #123 bug');
      assert.ok(failures.some(msg => msg.includes('unquoted YAML #') && msg.includes('description')), failures.join(' | '));
    });
    withValidateSkills({
      demo: '---\nname: demo\ndescription: "does work"\npaths:\n  - foo #bar\n---\n\n# demo\n',
    }, failures => {
      assert.ok(failures.length > 0, 'expected validateSkills to reject paths block list with unquoted #');
      assert.ok(failures.some(msg => msg.includes('unquoted YAML #') && msg.includes('paths')), failures.join(' | '));
    });
  });

  t('findBundleSymlinks reports broken root, nested, directory, deep, and loop links', () => {
    const tmp = fs.mkdtempSync(path.join('/tmp', 'ecc-symlink-shapes-'));
    try {
      const missingRoot = path.join(tmp, 'missing-root');
      fs.symlinkSync(path.join(tmp, 'no-such-target'), missingRoot);
      assert.deepStrictEqual(findBundleSymlinks(missingRoot), ['.']);
      assert.deepStrictEqual(findBundleSymlinks(path.join(tmp, 'does-not-exist')), []);

      const bundle = path.join(tmp, 'bundle');
      fs.mkdirSync(path.join(bundle, 'skills', 'demo', 'a', 'b'), { recursive: true });
      fs.writeFileSync(path.join(bundle, 'skills', 'demo', 'SKILL.md'), 'x');
      fs.symlinkSync('missing.md', path.join(bundle, 'skills', 'demo', 'broken.md'));
      assert.ok(findBundleSymlinks(bundle).includes('skills/demo/broken.md'));

      fs.mkdirSync(path.join(bundle, 'real-dir'));
      fs.symlinkSync(path.join(bundle, 'real-dir'), path.join(bundle, 'dir-link'));
      assert.ok(findBundleSymlinks(bundle).includes('dir-link'));

      fs.symlinkSync('SKILL.md', path.join(bundle, 'skills', 'demo', 'a', 'b', 'deep.md'));
      assert.ok(findBundleSymlinks(bundle).includes('skills/demo/a/b/deep.md'));

      fs.symlinkSync('loop-b', path.join(bundle, 'loop-a'));
      fs.symlinkSync('loop-a', path.join(bundle, 'loop-b'));
      const hits = findBundleSymlinks(bundle);
      assert.ok(hits.includes('loop-a'), hits.join(','));
      assert.ok(hits.includes('loop-b'), hits.join(','));
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  t('validate.js --root with no value exits 1 with a single-line stderr and no stack', () => {
    const r = runNode([path.join('scripts', 'cursor-plugin', 'validate.js'), '--root']);
    assert.strictEqual(r.status, 1, `stdout:\n${r.stdout}\nstderr:\n${r.stderr}`);
    const err = String(r.stderr || '').trim();
    assert.strictEqual(err, 'Missing --root value');
    assert.ok(!/^\s*at\s/m.test(r.stderr), r.stderr);
    assert.ok(!String(r.stderr).includes('Error:'), r.stderr);
  });

  t('validate.js --root= empty exits 1 with a single-line stderr and no stack', () => {
    const r = runNode([path.join('scripts', 'cursor-plugin', 'validate.js'), '--root=']);
    assert.strictEqual(r.status, 1, `stdout:\n${r.stdout}\nstderr:\n${r.stderr}`);
    const err = String(r.stderr || '').trim();
    assert.strictEqual(err, 'Missing --root value');
    assert.ok(!/^\s*at\s/m.test(r.stderr), r.stderr);
    assert.ok(!String(r.stderr).includes('Error:'), r.stderr);
  });

  t('skill helper predicates reject edge names, paths, and objects', () => {
    assert.strictEqual(S.isLowercaseSkillName('a'), true);
    assert.strictEqual(S.isLowercaseSkillName('1abc'), true);
    assert.strictEqual(S.isLowercaseSkillName('abc-1'), true);
    assert.strictEqual(S.isLowercaseSkillName('Abc'), false);
    assert.strictEqual(S.isLowercaseSkillName('-abc'), false);
    assert.strictEqual(S.isLowercaseSkillName('abc!'), false);
    assert.strictEqual(S.isLowercaseSkillName(''), false);
    assert.strictEqual(S.isLowercaseSkillName(1), false);
    assert.strictEqual(S.collidesWithBuiltinSlashCommand('Canvas'), true);
    assert.strictEqual(S.collidesWithBuiltinSlashCommand('not-a-builtin'), false);
    assert.strictEqual(S.collidesWithBuiltinSlashCommand(''), false);
    assert.strictEqual(S.collidesWithBuiltinSlashCommand(null), false);
    assert.strictEqual(S.collidesWithBuiltinSlashCommand(1), false);
    assert.strictEqual(S.isNonEmptyTrimmedString('x'), true);
    assert.strictEqual(S.isNonEmptyTrimmedString('  x  '), true);
    assert.strictEqual(S.isNonEmptyTrimmedString('   '), false);
    assert.strictEqual(S.isNonEmptyTrimmedString(''), false);
    assert.strictEqual(S.isNonEmptyTrimmedString(1), false);
    assert.strictEqual(S.isValidSkillPaths('x'), true);
    assert.strictEqual(S.isValidSkillPaths('  '), false);
    assert.strictEqual(S.isValidSkillPaths(['a']), true);
    assert.strictEqual(S.isValidSkillPaths([]), false);
    assert.strictEqual(S.isValidSkillPaths(['']), false);
    assert.strictEqual(S.isValidSkillPaths(['  ']), false);
    assert.strictEqual(S.isValidSkillPaths([1]), false);
    assert.strictEqual(S.isValidSkillPaths(''), false);
    assert.strictEqual(S.isValidSkillPaths(null), false);
    assert.strictEqual(S.isPlainObject({}), true);
    assert.strictEqual(S.isPlainObject([]), false);
    assert.strictEqual(S.isPlainObject(null), false);
    assert.strictEqual(S.isPlainObject('x'), false);
    assert.strictEqual(S.same(0, false), false);
    assert.strictEqual(S.same(1, '1'), false);
    assert.strictEqual(S.same('a', 'a'), true);
    assert.strictEqual(S.notSame(0, false), true);
    assert.strictEqual(S.notSame(1, '1'), true);
    assert.strictEqual(S.notSame('a', 'a'), false);
    assert.strictEqual(S.hasOwn({ a: 1 }, 'a'), true);
    assert.strictEqual(S.hasOwn(Object.create({ a: 1 }), 'a'), false);
    assert.deepStrictEqual(S.sortNames(['b', 'a', 'c']), ['a', 'b', 'c']);
  });

  t('YAML scalar quote, unquote, and ensureQuoted cover escapes and hash comments', () => {
    assert.strictEqual(S.quoteSkillYamlScalar('a\\b'), '"a\\\\b"');
    assert.strictEqual(S.quoteSkillYamlScalar('a"b'), '"a\\"b"');
    assert.strictEqual(S.quoteSkillYamlScalar('a\nb'), '"a\\nb"');
    assert.strictEqual(S.quoteSkillYamlScalar('a\rb'), '"a\\rb"');
    assert.strictEqual(S.quoteSkillYamlScalar('a\tb'), '"a\\tb"');
    assert.strictEqual(S.quoteSkillYamlScalar('a\u0001b'), '"a\\u0001b"');
    assert.strictEqual(S.quoteSkillYamlScalar(1), '"1"');
    assert.strictEqual(S.quoteSkillYamlScalar('a\u2028b'), '"a\\u2028b"');
    assert.strictEqual(S.quoteSkillYamlScalar('a\u2029b'), '"a\\u2029b"');
    assert.strictEqual(S.unquoteSkillYamlScalar(null), '');
    assert.strictEqual(S.unquoteSkillYamlScalar(''), '');
    assert.strictEqual(S.unquoteSkillYamlScalar('  '), '');
    assert.strictEqual(S.unquoteSkillYamlScalar(undefined), '');
    assert.strictEqual(S.unquoteSkillYamlScalar('"a\\nb"'), 'a\nb');
    assert.strictEqual(S.unquoteSkillYamlScalar("'it''s'"), "it's");
    assert.strictEqual(S.unquoteSkillYamlScalar('true'), 'true');
    assert.strictEqual(S.unquoteSkillYamlScalar('True # comment'), 'True');
    assert.strictEqual(S.unquoteSkillYamlScalar('~ # comment'), '~');
    assert.strictEqual(S.unquoteSkillYamlScalar('0x10 # comment'), '0x10');
    assert.strictEqual(S.unquoteSkillYamlScalar('12'), '12');
    assert.strictEqual(S.unquoteSkillYamlScalar('[unterminated'), '[unterminated');
    assert.strictEqual(S.skillScalarYamlSafe('description', '"ok"', 'ok'), true);
    assert.strictEqual(S.skillScalarYamlSafe('description', 'ok # x', 'ok'), false);
    assert.strictEqual(S.skillScalarYamlSafe('description', 'other', 'ok'), false);
    assert.strictEqual(S.skillScalarYamlSafe('description', "'ok # x'", 'ok # x'), true);
    assert.strictEqual(S.skillScalarYamlSafe('description', '[unterminated', 'x'), false);
    assert.strictEqual(S.skillScalarYamlSafe('description', null, ''), false);
    const kept = S.ensureQuotedSkillScalars('name: demo\ndescription: |\n  block\nargument-hint: ""\n');
    assert.ok(kept.includes('description: |'), kept);
    assert.ok(!kept.includes('argument-hint:'), kept);
    const cont = S.ensureQuotedSkillScalars('description: foo\n  continued');
    assert.strictEqual(cont, 'description: foo\n  continued');
    assert.strictEqual(S.ensureQuotedSkillScalars('description: >\n  block'), 'description: >\n  block');
    assert.strictEqual(S.ensureQuotedSkillScalars('description: foo\n\tcontinued'), 'description: foo\n\tcontinued');
    assert.strictEqual(S.ensureQuotedSkillScalars('argument-hint: use me'), 'argument-hint: "use me"');
    assert.strictEqual(S.ensureQuotedSkillScalars('paths: foo'), 'paths: foo');
    const quoted = S.ensureQuotedSkillScalars('description: wait: here');
    assert.ok(quoted.includes('description: "wait: here"'), quoted);
    const clean = S.sanitizeFrontmatter('name: demo\ndescription: d\nargument-hint: "  "\n', {});
    assert.ok(clean.dropped.includes('argument-hint'), JSON.stringify(clean));
    const keptHint = S.sanitizeFrontmatter('name: demo\ndescription: d\nargument-hint: use me\n', {});
    assert.ok(keptHint.frontmatter.includes('argument-hint: "use me"'), keptHint.frontmatter);
    const blockHint = S.sanitizeFrontmatter('name: demo\ndescription: d\nargument-hint:\n  use me\n', {});
    assert.ok(blockHint.frontmatter.includes('argument-hint:'), blockHint.frontmatter);
  });

  t('unquotedHashFootgun nested arrays, objects, comments, and sentinels', () => {
    assert.strictEqual(S.unquotedHashFootgun('paths:\n  - a\n  - foo #bar'), 'paths');
    assert.strictEqual(S.unquotedHashFootgun('metadata:\n  a: keep\n  b: foo #bar'), 'metadata');
    assert.strictEqual(S.unquotedHashFootgun('metadata:\n  nest:\n    note: foo #bar'), 'metadata');
    assert.strictEqual(S.unquotedHashFootgun('description: #leading'), 'description');
    assert.strictEqual(S.unquotedHashFootgun('paths: # note\n  - foo'), null);
    assert.strictEqual(S.unquotedHashFootgun('metadata: # note\n  note: ok'), null);
    assert.strictEqual(S.unquotedHashFootgun('\uFEFF  # indented comment\ndescription: foo #bar'), 'description');
    assert.strictEqual(S.unquotedHashFootgun('description: foo #bar\n'), 'description');
    assert.strictEqual(S.unquotedHashFootgun('name: demo'), null);
    const filled = Array.from({ length: 256 }, (_, i) => String.fromCharCode(0xE000 + i)).join('');
    assert.strictEqual(S.unquotedHashFootgun(`description: foo #bar\nmetadata:\n  note: "${filled}"`), 'description');
    assert.strictEqual(S.unquotedHashFootgun('description: foo#bar'), null);
    assert.strictEqual(S.unquotedHashFootgun('# only comment #here'), null);
    assert.strictEqual(S.unquotedHashFootgun('description: "keep"\n# comment #x'), null);
    assert.strictEqual(S.unquotedHashFootgun(['description: foo #bar']), null);
    assert.strictEqual(S.unquotedHashFootgun('metadata:\n  a: 1\n  b:\n    c: foo #bar'), 'metadata');
    assert.strictEqual(S.unquotedHashFootgun('no-colon #bar'), null);
    assert.strictEqual(S.pickHashSentinel('plain'), '\uE000');
    assert.strictEqual(S.pickHashSentinel('\uE000'), '\uE001');
    assert.strictEqual(S.deepEqual([1], { 0: 1 }), false);
    const cyclicArr = ['keep\uE000hash'];
    cyclicArr.push(cyclicArr);
    const restoredArr = S.restoreHashSentinel(cyclicArr, '\uE000');
    assert.strictEqual(restoredArr[0], 'keep#hash');
    assert.strictEqual(restoredArr[1], restoredArr);
    const cyclicObj = { note: 'keep\uE000hash' };
    cyclicObj.k = cyclicObj;
    const restoredObj = S.restoreHashSentinel(cyclicObj, '\uE000');
    assert.strictEqual(restoredObj.note, 'keep#hash');
    assert.strictEqual(restoredObj.k, restoredObj);
    const leftCycle = { note: 'keep#hash' };
    leftCycle.k = leftCycle;
    const rightCycle = { note: 'keep#hash' };
    rightCycle.k = rightCycle;
    assert.strictEqual(S.deepEqual(leftCycle, rightCycle), true);
    const leftArr = ['keep#hash'];
    leftArr.push(leftArr);
    const rightArr = ['keep#hash'];
    rightArr.push(rightArr);
    assert.strictEqual(S.deepEqual(leftArr, rightArr), true);
    assert.strictEqual(S.commentOnlyYamlLine('\uFEFF# x'), true);
    assert.strictEqual(S.emptyValueBeforeHash('paths: # note', 7), true);
    assert.strictEqual(S.collectionRestructured({ paths: ['foo'] }, { paths: 'x' }), true);
    assert.strictEqual(S.deepEqual(Object('ab'), 'ab'), false);
    assert.strictEqual(S.deepEqual({ a: undefined }, { b: undefined }), false);
    assert.strictEqual(S.emptyValueBeforeHash(': #', 2), true);
    assert.strictEqual(S.emptyValueBeforeHash('   #', 3), false);
    assert.strictEqual(S.quoteSkillYamlScalar('a\\b\\c'), '"a\\\\b\\\\c"');
    assert.strictEqual(S.skillScalarYamlSafe('description', '  "ok # x"', 'ok # x'), true);
    assert.strictEqual(S.ensureQuotedSkillScalars('argument-hint:'), '');
    assert.strictEqual(S.unquotedHashFootgun('x: 012\ndescription: "ok # inside"'), null);
    assert.strictEqual(S.unquotedHashFootgun('# comment\rdescription: foo #bar'), 'description');
    assert.strictEqual(S.unquotedHashFootgun('{ paths: [a,\r#b\n] }'), null);
    assert.strictEqual(S.unquotedHashFootgun(': #123'), '');
    assert.strictEqual(S.unquotedHashFootgun('name: demo\n? description\n: #123'), 'description');
    assert.strictEqual(S.collectionRestructured({ metadata: { tags: ['a'] } }, { metadata: { tags: '# c' } }), true);
  });

  t('unquotedHashFootgun accepts legal collection comments and still flags scalar truncation', () => {
    const legal = [
      'name: demo\ndescription: "does work"\nmetadata:\n  tags: # comment\n    - alpha\n    - beta',
      'paths: &p # comment\n  - a',
      'metadata:\n  "a:b": # comment\n    - item',
      'metadata:\n  \'a:b\': # comment\n    - item',
      'paths: [\n  "a", # comment\n  "b"\n  ]',
      'metadata: {\n  a: 1, # comment\n  b: 2\n  }',
      'paths: !!seq # comment\n  - a',
      'paths:\n  - # comment\n    a',
    ];
    for (const fm of legal) {
      assert.strictEqual(S.unquotedHashFootgun(fm), null, fm);
    }
    assert.strictEqual(S.unquotedHashFootgun('description: foo #bar'), 'description');
    assert.strictEqual(S.unquotedHashFootgun('paths: [a #bar]'), null);
    assert.strictEqual(S.unquotedHashFootgun('metadata: { a: foo #bar }'), null);
    assert.strictEqual(S.unquotedHashFootgun(': #123'), '');
    assert.strictEqual(S.unquotedHashFootgun('name: demo\n? description\n: #123'), 'description');
    assert.strictEqual(S.unquotedHashFootgun('metadata:\n  tags:\n    - foo #bar'), 'metadata');
    withValidateSkills({
      demo: '---\nname: demo\ndescription: "does work"\nmetadata:\n  tags: # comment\n    - alpha\n    - beta\n---\n\n# demo\n',
    }, failures => {
      assert.deepStrictEqual(failures, []);
    });
    withValidateSkills({
      demo: '---\nname: demo\ndescription: "does work"\npaths: [a #bar]\n---\n\n# demo\n',
    }, failures => {
      assert.ok(failures.length > 0, failures.join(' | '));
    });
    withValidateSkills({
      demo: '---\nname: demo\ndescription: "does work"\nmetadata: { a: foo #bar }\n---\n\n# demo\n',
    }, failures => {
      assert.ok(failures.length > 0, failures.join(' | '));
    });
  });

  t('review-10 F1 empty sequence hash items are footguns; nested seq comments stay legal', () => {
    const caught = [
      ['metadata:\n  tags:\n    - #123', 'metadata'],
      ['metadata:\n  tags:\n    - #123 extra', 'metadata'],
      ['paths:\n  - #123', 'paths'],
      ['metadata:\n  tags:\n    - foo #bar', 'metadata'],
    ];
    for (const [fm, key] of caught) {
      assert.strictEqual(S.unquotedHashFootgun(fm), key, fm);
    }
    assert.strictEqual(S.unquotedHashFootgun('paths:\n  - # comment\n    a'), null);
    withValidateSkills({
      demo: '---\nname: demo\ndescription: "does work"\nmetadata:\n  tags:\n    - #123\n---\n\n# demo\n',
    }, failures => {
      assert.ok(failures.some(msg => msg.includes("unquoted YAML # in 'metadata'")), failures.join(' | '));
    });
    withValidateSkills({
      demo: '---\nname: demo\ndescription: "does work"\nmetadata:\n  tags:\n    - #123 extra\n---\n\n# demo\n',
    }, failures => {
      assert.ok(failures.some(msg => msg.includes("unquoted YAML # in 'metadata'")), failures.join(' | '));
    });
    withValidateSkills({
      demo: '---\nname: demo\ndescription: "does work"\npaths:\n  - # comment\n    a\n---\n\n# demo\n',
    }, failures => {
      assert.deepStrictEqual(failures, []);
    });
  });

  t('review-11 F1 F2 sibling empty seq hash items and nested comment variants', () => {
    assert.strictEqual(S.unquotedHashFootgun('paths:\n  - #123\n  - b'), 'paths');
    assert.strictEqual(S.unquotedHashFootgun('paths:\n  - #123\nother: 1'), 'paths');
    assert.strictEqual(S.unquotedHashFootgun('paths:\n  - # comment\n    # second comment\n    a'), null);
    assert.strictEqual(S.unquotedHashFootgun('paths:\n  - #123\n    # only nested comment'), 'paths');
    assert.strictEqual(S.unquotedHashFootgun('paths:\n  - # comment\n\n    a'), null);
    assert.strictEqual(S.unquotedHashFootgun('paths:\n  - # comment\n    \n    a'), null);
    withValidateSkills({
      demo: '---\nname: demo\ndescription: "does work"\npaths:\n  - #123\n  - b\n---\n\n# demo\n',
    }, failures => {
      assert.ok(failures.some((m) => m.includes("unquoted YAML #")), failures.join(' | '));
    });
    withValidateSkills({
      demo: '---\nname: demo\ndescription: "does work"\nmetadata:\n  tags:\n    - #123\n    - b\n---\n\n# demo\n',
    }, failures => {
      assert.ok(failures.some((m) => m.includes("unquoted YAML #")), failures.join(' | '));
    });
  });

  t('validateSkills fails closed when SKILL.md is unreadable', () => {
    if (!(process.getuid && process.getuid() === 0)) {
    const tmp = fs.mkdtempSync(path.join('/tmp', 'ecc-validate-eacces-'));
    const md = path.join(tmp, 'skills', 'demo', 'SKILL.md');
    try {
      fs.mkdirSync(path.dirname(md), { recursive: true });
      fs.writeFileSync(md, '---\nname: demo\ndescription: "does work"\n---\n\n# demo\n');
      fs.chmodSync(md, 0);
      const failures = [];
      validateSkills(tmp, msg => failures.push(msg));
      assert.deepStrictEqual(failures, ['skill SKILL.md unreadable: skills/demo (EACCES)']);
    } finally {
      try { fs.chmodSync(md, 0o644); } catch { /* ignore */ }
      fs.rmSync(tmp, { recursive: true, force: true });
    }
    }
    const tmp2 = fs.mkdtempSync(path.join('/tmp', 'ecc-validate-eread-'));
    const md2 = path.join(tmp2, 'skills', 'demo', 'SKILL.md');
    const origRead = fs.readFileSync;
    try {
      fs.mkdirSync(path.dirname(md2), { recursive: true });
      fs.writeFileSync(md2, '---\nname: demo\ndescription: "does work"\n---\n\n# demo\n');
      fs.readFileSync = function patchedRead(p, ...rest) {
        if (String(p) === md2) throw new Error('simulated skill read failure');
        return origRead.call(fs, p, ...rest);
      };
      const failures = [];
      validateSkills(tmp2, msg => failures.push(msg));
      assert.deepStrictEqual(failures, ['skill SKILL.md unreadable: skills/demo (simulated skill read failure)']);
    } finally {
      fs.readFileSync = origRead;
      fs.rmSync(tmp2, { recursive: true, force: true });
    }
  });

  t('validateSkillFrontmatterDoc reports exact skill frontmatter failures', () => {
    const failures = [];
    const failFn = msg => failures.push(msg);
    validateSkillFrontmatterDoc(null, 'demo', failFn);
    validateSkillFrontmatterDoc(['x'], 'demo', failFn);
    validateSkillFrontmatterDoc({ name: 'demo', description: 'does work', license: 'MIT' }, 'demo', failFn);
    validateSkillFrontmatterDoc({ description: 'does work' }, 'demo', failFn);
    validateSkillFrontmatterDoc({ name: 'Demo', description: 'does work' }, 'Demo', failFn);
    validateSkillFrontmatterDoc({ name: 'other', description: 'does work' }, 'demo', failFn);
    validateSkillFrontmatterDoc({ name: 'demo', description: '   ' }, 'demo', failFn);
    validateSkillFrontmatterDoc({ name: 'demo', description: 'does work', 'argument-hint': 1 }, 'demo', failFn);
    validateSkillFrontmatterDoc({ name: 'demo', description: 'does work', 'argument-hint': '  ' }, 'demo', failFn);
    validateSkillFrontmatterDoc({ name: 'demo', description: 'does work', 'disable-model-invocation': 'yes' }, 'demo', failFn);
    validateSkillFrontmatterDoc({ name: 'demo', description: 'does work', 'user-invocable': 'false' }, 'demo', failFn);
    validateSkillFrontmatterDoc({ name: 'demo', description: 'does work', paths: [] }, 'demo', failFn);
    validateSkillFrontmatterDoc({ name: 'demo', description: 'does work', metadata: [] }, 'demo', failFn);
    validateSkillFrontmatterDoc({ name: 'review', description: 'does work' }, 'review', failFn);
    const protoDoc = Object.create({ 'argument-hint': 1, paths: [], metadata: [] });
    protoDoc.name = 'demo';
    protoDoc.description = 'does work';
    validateSkillFrontmatterDoc(protoDoc, 'demo', failFn);
    validateSkillFrontmatterDoc({ name: 'demo', description: 'does work', 'argument-hint': 'ok' }, 'demo', failFn);
    assert.deepStrictEqual(failures, [
      'skill frontmatter must be a mapping: skills/demo',
      'skill frontmatter must be a mapping: skills/demo',
      "skill with unsupported frontmatter key 'license': skills/demo",
      'skill without name in frontmatter: skills/demo',
      'skill name must be lowercase: skills/Demo',
      'skill folder must be lowercase: skills/Demo',
      "skill name 'other' != folder 'demo'",
      'skill without description: skills/demo',
      'skill argument-hint must be a string: skills/demo',
      'skill argument-hint must be a non-empty string: skills/demo',
      'skill disable-model-invocation must be a boolean: skills/demo',
      'skill user-invocable must be a boolean: skills/demo',
      'skill paths must be a non-empty string or a non-empty array of non-empty strings: skills/demo',
      'skill metadata must be a plain object: skills/demo',
      'skill collides with built-in slash command: skills/review',
    ]);
  });

  t('validateSkills reports exact missing, unreadable, mapping, and hash failures', () => {
    withValidateSkills({
      demo: '---\nname: demo\ndescription: "does work"\n---\n\n# demo\n',
    }, (failures, tmp) => {
      fs.unlinkSync(path.join(tmp, 'skills', 'demo', 'SKILL.md'));
      failures.length = 0;
      validateSkills(tmp, msg => failures.push(msg));
      assert.deepStrictEqual(failures, ['skill without SKILL.md: skills/demo']);
    });
    withValidateSkills({
      other: '# no frontmatter\n',
    }, failures => {
      assert.ok(failures.includes('skill without name in frontmatter: skills/other'), failures.join(' | '));
      assert.ok(failures.includes('skill without description: skills/other'), failures.join(' | '));
    });
    withValidateSkills({
      demo: '---\n- just a list\n---\n\n# demo\n',
    }, failures => {
      assert.ok(failures.includes('skill frontmatter must be a mapping: skills/demo'), failures.join(' | '));
    });
    withValidateSkills({
      demo: '---\nname: demo\ndescription: "unterminated\n---\n\n# demo\n',
    }, failures => {
      assert.ok(failures.includes('skill invalid YAML frontmatter: skills/demo'), failures.join(' | '));
    });
    withValidateSkills({
      demo: '---\nname: demo\ndescription: fix #123 bug\n---\n\n# demo\n',
    }, failures => {
      assert.ok(failures.includes("skill unquoted YAML # in 'description': skills/demo"), failures.join(' | '));
    });
    const tmp = fs.mkdtempSync(path.join('/tmp', 'ecc-validate-noskills-'));
    try {
      const failures = [];
      assert.strictEqual(validateSkills(tmp, msg => failures.push(msg)), 0);
      assert.deepStrictEqual(failures, []);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
    withValidateSkills({
      zzz: '---\nname: zzz\ndescription: "does work"\n---\n\n# zzz\n',
      aaa: '---\nname: aaa\ndescription: "does work"\n---\n\n# aaa\n',
    }, (failures, tmpDir) => {
      fs.writeFileSync(path.join(tmpDir, 'skills', 'README.md'), 'nope\n');
      failures.length = 0;
      const count = validateSkills(tmpDir, msg => failures.push(msg));
      assert.strictEqual(count, 2);
      assert.deepStrictEqual(failures, []);
    });
  });

  t('findBundleSymlinks and pluginRootFromArgv cover empty, missing, and flag forms', () => {
    assert.deepStrictEqual(findBundleSymlinks(''), []);
    assert.deepStrictEqual(findBundleSymlinks(null), []);
    const missing = path.join('/tmp', 'ecc-missing-plugin-root-' + Date.now());
    assert.deepStrictEqual(findBundleSymlinks(missing), []);
    assert.strictEqual(pluginRootFromArgv([]).endsWith(path.join('build', 'cursor-plugin', 'everything-grok-build')), true);
    assert.strictEqual(pluginRootFromArgv(null).endsWith(path.join('build', 'cursor-plugin', 'everything-grok-build')), true);
    const rooted = pluginRootFromArgv(['--root', '/tmp/ecc-root-a']);
    assert.strictEqual(rooted, path.resolve('/tmp/ecc-root-a'));
    const eq = pluginRootFromArgv(['--root=/tmp/ecc-root-b']);
    assert.strictEqual(eq, path.resolve('/tmp/ecc-root-b'));
    assert.throws(() => pluginRootFromArgv(['--root']), /Missing --root value/);
    assert.throws(() => pluginRootFromArgv(['--root=']), /Missing --root value/);
    assert.strictEqual(pluginRootFromArgv(['--other', 'x']).endsWith(path.join('build', 'cursor-plugin', 'everything-grok-build')), true);
    const r = runNode([path.join('scripts', 'cursor-plugin', 'validate.js'), '--root']);
    assert.strictEqual(String(r.stderr || '').trim(), 'Missing --root value');
    const okCli = runNode([path.join('scripts', 'cursor-plugin', 'validate.js')]);
    assert.strictEqual(okCli.status, 0, okCli.stderr);
    assert.strictEqual(String(okCli.stdout).trim().split('\n')[0], 'everything-grok-build validate: agents 72, commands 107, skills 308, rules 99');
    assert.strictEqual(String(okCli.stdout).trim().split('\n').pop(), 'validate OK (0 warning(s))');
    const failCli = runNode([path.join('scripts', 'cursor-plugin', 'validate.js'), '--root', path.join('/tmp', 'ecc-validate-cli-missing-' + Date.now())]);
    assert.strictEqual(failCli.status, 1, failCli.stderr);
    assert.ok(/validate FAILED: \d+ failure\(s\), 0 warning\(s\)/.test(failCli.stderr), failCli.stderr);
    const missingReadme = fs.mkdtempSync(path.join('/tmp', 'ecc-validate-noreadme-'));
    try {
      fs.cpSync(OUT_ROOT, missingReadme, { recursive: true });
      fs.unlinkSync(path.join(missingReadme, 'README.md'));
      const ran = runNode([path.join('scripts', 'cursor-plugin', 'validate.js'), '--root', missingReadme]);
      assert.notStrictEqual(ran.status, 0);
      assert.ok(String(ran.stderr).includes('README.md missing'), ran.stderr);
    } finally {
      fs.rmSync(missingReadme, { recursive: true, force: true });
    }
    const missingLicense = fs.mkdtempSync(path.join('/tmp', 'ecc-validate-nolicense-'));
    try {
      fs.cpSync(OUT_ROOT, missingLicense, { recursive: true });
      fs.unlinkSync(path.join(missingLicense, 'LICENSE'));
      const ran = runNode([path.join('scripts', 'cursor-plugin', 'validate.js'), '--root', missingLicense]);
      assert.notStrictEqual(ran.status, 0);
      assert.ok(String(ran.stderr).includes('LICENSE missing'), ran.stderr);
    } finally {
      fs.rmSync(missingLicense, { recursive: true, force: true });
    }
  });

  t('skill helpers and YAML quoting pin remaining mutation edges', () => {
    assert.ok(S.SKILL_NAME_RE instanceof RegExp);
    assert.strictEqual(S.SKILL_NAME_RE.test('abc-1'), true);
    assert.strictEqual(S.SKILL_NAME_RE.test('Abc'), false);
    assert.strictEqual(S.ensureQuotedSkillScalars('description:\twait: here'), 'description: "wait: here"');
    assert.strictEqual(S.ensureQuotedSkillScalars('description: wait: here'), 'description: "wait: here"');
    assert.strictEqual(
      S.ensureQuotedSkillScalars('description: wait: here\n  continued'),
      'description: wait: here\n  continued',
    );
    assert.strictEqual(S.ensureQuotedSkillScalars('description: |'), 'description: |');
    assert.strictEqual(S.ensureQuotedSkillScalars('description: >'), 'description: >');
    assert.strictEqual(S.ensureQuotedSkillScalars('description:  |'), 'description:  |');
    assert.strictEqual(S.ensureQuotedSkillScalars('description: | # h'), 'description: | # h');
    assert.strictEqual(S.ensureQuotedSkillScalars('description: >- # h'), 'description: >- # h');
    assert.strictEqual(S.ensureQuotedSkillScalars('description: \u00a0| # h'), 'description: \u00a0| # h');
    assert.strictEqual(S.ensureQuotedSkillScalars('description: a: b | c'), 'description: "a: b | c"');
    assert.strictEqual(S.ensureQuotedSkillScalars('description: a: b > c'), 'description: "a: b > c"');
    assert.strictEqual(
      S.ensureQuotedSkillScalars('description: wait: here\ncontinued line'),
      'description: "wait: here"\ncontinued line',
    );
    assert.strictEqual(S.ensureQuotedSkillScalars('argument-hint: "  "'), '');
    assert.strictEqual(S.unquoteSkillYamlScalar(12), '12');
    assert.strictEqual(S.unquoteSkillYamlScalar(true), 'true');
    assert.strictEqual(S.skillScalarYamlSafe('description', undefined, ''), false);
    assert.strictEqual(S.skillScalarYamlSafe('description', null, ''), false);
  });

  t('validate helpers pin mapping, collisions, schema, MCP, and CLI errors', () => {
    const failures = [];
    const failFn = msg => failures.push(msg);
    validateSkillFrontmatterDoc('nope', 'demo', failFn);
    validateSkillFrontmatterDoc({ name: 'abc!', description: 'does work' }, 'abc!', failFn);
    validateSkillFrontmatterDoc({ name: 'review', description: 'does work' }, 'demo', failFn);
    validateSkillFrontmatterDoc({ name: 'demo', description: 'does work' }, 'Review', failFn);
    assert.deepStrictEqual(failures, [
      'skill frontmatter must be a mapping: skills/demo',
      'skill name must be lowercase: skills/abc!',
      'skill folder must be lowercase: skills/abc!',
      "skill name 'review' != folder 'demo'",
      'skill collides with built-in slash command: skills/demo',
      "skill name 'demo' != folder 'Review'",
      'skill folder must be lowercase: skills/Review',
      'skill collides with built-in slash command: skills/Review',
    ]);

    withValidateSkills({
      demo: '---\nname: demo\ndescription: 0123\n---\n\n# demo\n',
    }, found => {
      assert.deepStrictEqual(found, []);
    });
    withValidateSkills({
      demo: '# no frontmatter\n',
    }, found => {
      assert.deepStrictEqual(found, [
        'skill without name in frontmatter: skills/demo',
        'skill without description: skills/demo',
      ]);
    });
    withValidateSkills({
      demo: '---\nname: demo\ndescription: "unterminated\n---\n\n# demo\n',
    }, found => {
      assert.deepStrictEqual(found, ['skill invalid YAML frontmatter: skills/demo']);
    });
    const dirTmp = fs.mkdtempSync(path.join('/tmp', 'ecc-validate-skillmd-dir2-'));
    try {
      fs.mkdirSync(path.join(dirTmp, 'skills', 'demo', 'SKILL.md'), { recursive: true });
      const found = [];
      validateSkills(dirTmp, msg => found.push(msg));
      assert.deepStrictEqual(found, ['skill SKILL.md is not a file: skills/demo']);
    } finally {
      fs.rmSync(dirTmp, { recursive: true, force: true });
    }

    const linkTmp = fs.mkdtempSync(path.join('/tmp', 'ecc-validate-symlink-order-'));
    try {
      fs.symlinkSync('missing-z', path.join(linkTmp, 'z-link'));
      fs.symlinkSync('missing-a', path.join(linkTmp, 'a-link'));
      const origReaddir = fs.readdirSync;
      fs.readdirSync = function unsortedReaddir(dir, ...rest) {
        const names = origReaddir.call(fs, dir, ...rest);
        if (Array.isArray(names) && names.includes('z-link') && names.includes('a-link')) {
          return ['z-link', 'a-link'].concat(names.filter(name => name !== 'z-link' && name !== 'a-link'));
        }
        return names;
      };
      try {
        assert.deepStrictEqual(findBundleSymlinks(linkTmp), ['a-link', 'z-link']);
      } finally {
        fs.readdirSync = origReaddir;
      }
      const hits = [];
      assert.deepStrictEqual(validateSymlinks(linkTmp, msg => hits.push(msg)), ['a-link', 'z-link']);
      assert.deepStrictEqual(hits, [
        'symlink in plugin bundle: a-link',
        'symlink in plugin bundle: z-link',
      ]);
      assert.doesNotThrow(() => validateSymlinks(linkTmp));
    } finally {
      fs.rmSync(linkTmp, { recursive: true, force: true });
    }

    const seen = [];
    const origLstat = fs.lstatSync;
    fs.lstatSync = function patchedRoot(p, ...rest) {
      seen.push(String(p));
      return origLstat.call(fs, p, ...rest);
    };
    try {
      assert.deepStrictEqual(validateSymlinks(), []);
    } finally {
      fs.lstatSync = origLstat;
    }
    assert.ok(seen.some(p => p === OUT_ROOT || p.startsWith(OUT_ROOT + path.sep)), seen.join(' | '));

    assert.ok(SKILL_FRONTMATTER_ALLOWLIST.has('description'));
    assert.strictEqual(typeof validateMcp, 'function');
    assert.strictEqual(pluginRootFromArgv([1, '--root=/tmp/ecc-root-c']), path.resolve('/tmp/ecc-root-c'));

    assert.strictEqual(cliErrorMessage(new Error('first\nsecond')), 'first');
    assert.strictEqual(cliErrorMessage(new Error('')), 'Error');
    assert.strictEqual(cliErrorMessage('plain'), 'plain');
    assert.strictEqual(cliErrorMessage(null), 'null');
    assert.strictEqual(cliErrorMessage({ message: 12 }), '12');
    assert.strictEqual(cliErrorMessage({}), '[object Object]');

    const loaded = runNode(['-e', "require('./scripts/cursor-plugin/validate'); console.log('loaded-validate')"]);
    assert.strictEqual(loaded.status, 0, loaded.stderr);
    assert.ok(String(loaded.stdout).includes('loaded-validate'), loaded.stdout);
    assert.ok(!String(loaded.stdout).includes('everything-grok-build validate'), loaded.stdout);

    const mcpTmp = fs.mkdtempSync(path.join('/tmp', 'ecc-validate-mcp-'));
    try {
      fs.cpSync(OUT_ROOT, mcpTmp, { recursive: true });
      fs.writeFileSync(path.join(mcpTmp, 'mcp.json'), JSON.stringify({
        mcpServers: { demo: { env: { TOKEN: '${UNDECLARED_TOKEN}' } } },
      }));
      const ran = runNode([path.join('scripts', 'cursor-plugin', 'validate.js'), '--root', mcpTmp]);
      assert.notStrictEqual(ran.status, 0, ran.stdout + ran.stderr);
      assert.ok(String(ran.stderr).includes('mcp.json uses ${UNDECLARED_TOKEN}'), ran.stderr);
    } finally {
      fs.rmSync(mcpTmp, { recursive: true, force: true });
    }

    const mcpNoManifest = fs.mkdtempSync(path.join('/tmp', 'ecc-validate-mcp-nomanifest-'));
    try {
      fs.cpSync(OUT_ROOT, mcpNoManifest, { recursive: true });
      fs.unlinkSync(path.join(mcpNoManifest, '.cursor-plugin', 'plugin.json'));
      fs.writeFileSync(path.join(mcpNoManifest, 'mcp.json'), JSON.stringify({
        mcpServers: { demo: { env: { TOKEN: '${UNDECLARED_TOKEN}' } } },
      }));
      const ran = runNode([path.join('scripts', 'cursor-plugin', 'validate.js'), '--root', mcpNoManifest]);
      assert.notStrictEqual(ran.status, 0, ran.stdout + ran.stderr);
      assert.ok(String(ran.stderr).includes('.cursor-plugin/plugin.json missing'), ran.stderr);
      assert.ok(!String(ran.stderr).includes('UNDECLARED_TOKEN'), ran.stderr);
    } finally {
      fs.rmSync(mcpNoManifest, { recursive: true, force: true });
    }
  });

  console.log(`\n=== ${passed} passed, ${failed} failed ===\n`);
  process.exit(failed > 0 ? 1 : 0);
}

runTests();
