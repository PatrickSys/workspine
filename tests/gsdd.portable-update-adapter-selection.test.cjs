const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { cleanup, createTempProject, readJson, runCliAsMain, setNonInteractiveStdin, withEnv } = require('./gsdd.helpers.cjs');

test('health ignores unselected runtime directories in a portable install', async (t) => {
  const project = createTempProject();
  const home = createTempProject();
  t.after(() => { cleanup(project); cleanup(home); });
  await withEnv({ GSDD_TEST_HOME: home, WORKSPINE_UPDATE_AWARENESS: '0' }, async () => {
    const setup = await runCliAsMain(project, ['setup', '--yes']);
    assert.equal(setup.exitCode, 0, setup.output);
    const manifestPath = path.join(project, '.work', 'generation-manifest.json');
    const manifest = readJson(manifestPath);
    assert.deepEqual(manifest.adapterSelection, []);
    for (const dir of ['.claude', '.opencode', '.codex']) fs.mkdirSync(path.join(project, dir));

    const health = await runCliAsMain(project, ['health', '--json']);
    assert.equal(health.exitCode, 0, health.output);
    assert.ok(!JSON.parse(health.stdout).warnings.some(({ id }) => id === 'W11'), health.stdout);

    delete manifest.adapterSelection;
    fs.writeFileSync(manifestPath, JSON.stringify(manifest));
    const legacy = await runCliAsMain(project, ['health', '--json']);
    assert.equal(legacy.exitCode, 0, legacy.output);
    assert.ok(JSON.parse(legacy.stdout).warnings.some(({ id }) => id === 'W11'), legacy.stdout);
  });
});

test('update repairs a portable install after an unrelated Codex directory appears', async () => {
  const project = createTempProject();
  const home = createTempProject();
  const restoreStdin = setNonInteractiveStdin();
  try {
    await withEnv({ GSDD_TEST_HOME: home, WORKSPINE_UPDATE_AWARENESS: '0' }, async () => {
      const init = await runCliAsMain(project, ['init']);
      assert.equal(init.exitCode, 0, init.output);
      const manifest = path.join(project, '.work', 'generation-manifest.json');
      assert.deepEqual(readJson(manifest).adapterSelection, []);

      const skill = path.join(project, '.agents', 'skills', 'work-plan', 'SKILL.md');
      const expectedSkill = fs.readFileSync(skill, 'utf8');
      fs.writeFileSync(skill, 'stale portable skill\n');

      const codex = path.join(project, '.codex');
      fs.mkdirSync(codex);
      const config = path.join(codex, 'config.toml');
      fs.writeFileSync(config, 'model = "gpt-5.2"\n');

      const update = await runCliAsMain(project, ['update']);
      assert.equal(update.exitCode, 0, update.output);
      assert.equal(fs.readFileSync(skill, 'utf8'), expectedSkill);
      assert.deepEqual(readJson(manifest).adapterSelection, []);
      assert.deepEqual(fs.readdirSync(codex), ['config.toml']);
      assert.equal(fs.readFileSync(config, 'utf8'), 'model = "gpt-5.2"\n');
    });
  } finally {
    restoreStdin();
    cleanup(project);
    cleanup(home);
  }
});

test('update repairs a portable install in a repository that has CLAUDE.md', async () => {
  const project = createTempProject();
  const home = createTempProject();
  const restoreStdin = setNonInteractiveStdin();
  try {
    await withEnv({ GSDD_TEST_HOME: home, WORKSPINE_UPDATE_AWARENESS: '0' }, async () => {
      fs.writeFileSync(path.join(project, 'CLAUDE.md'), '# Project notes\n');
      const setup = await runCliAsMain(project, ['setup', '--yes']);
      assert.equal(setup.exitCode, 0, setup.output);
      const manifest = path.join(project, '.work', 'generation-manifest.json');
      assert.deepEqual(readJson(manifest).adapterSelection, []);
      assert.equal(fs.existsSync(path.join(project, '.claude')), false);

      const skill = path.join(project, '.agents', 'skills', 'work-plan', 'SKILL.md');
      const expectedSkill = fs.readFileSync(skill, 'utf8');
      fs.writeFileSync(skill, 'stale portable skill\n');

      const update = await runCliAsMain(project, ['update']);
      assert.equal(update.exitCode, 0, update.output);
      assert.equal(fs.readFileSync(skill, 'utf8'), expectedSkill);
      assert.deepEqual(readJson(manifest).adapterSelection, []);
      assert.equal(fs.existsSync(path.join(project, '.claude')), false);
      assert.equal(fs.readFileSync(path.join(project, 'CLAUDE.md'), 'utf8'), '# Project notes\n');
    });
  } finally {
    restoreStdin();
    cleanup(project);
    cleanup(home);
  }
});

test('portable health ignores unrelated Codex config but flags an actual target collision', async (t) => {
  const project = createTempProject();
  t.after(() => cleanup(project));
  const codex = path.join(project, '.codex');
  fs.mkdirSync(codex);
  fs.writeFileSync(path.join(codex, 'config.toml'), 'model = "gpt-5.2"\n');
  const health = async () => JSON.parse((await runCliAsMain(project, ['health', '--json'])).stdout);
  for (const args of [['setup', '--yes'], ['update']]) {
    const result = await runCliAsMain(project, args);
    assert.equal(result.exitCode, 0, result.output);
    assert.deepEqual(readJson(path.join(project, '.work/generation-manifest.json')).adapterSelection, []);
    assert.equal((await health()).status, 'healthy');
    assert.deepEqual(fs.readdirSync(codex), ['config.toml']);
  }
  fs.mkdirSync(path.join(codex, 'agents'));
  fs.writeFileSync(path.join(codex, 'agents/work-plan-checker.toml'), '# custom\n');
  const warning = (await health()).warnings.find(({ id }) => id === 'W11');
  assert.match(warning.fix, /manual.*work-plan-checker\.toml/);
  assert.doesNotMatch(warning.fix, /work-approach-explorer/);
});

test('portable health flags a dangling symlink in an unselected runtime target', async (t) => {
  const project = createTempProject();
  const home = createTempProject();
  t.after(() => { cleanup(project); cleanup(home); });
  await withEnv({ GSDD_TEST_HOME: home, WORKSPINE_UPDATE_AWARENESS: '0' }, async () => {
    const setup = await runCliAsMain(project, ['setup', '--yes']);
    assert.equal(setup.exitCode, 0, setup.output);
    assert.deepEqual(readJson(path.join(project, '.work', 'generation-manifest.json')).adapterSelection, []);
    const agentsDir = path.join(project, '.codex', 'agents');
    fs.mkdirSync(agentsDir, { recursive: true });
    const target = path.join(agentsDir, 'work-plan-checker.toml');
    try {
      fs.symlinkSync(path.join(project, 'missing-codex-agent.toml'), target, 'file');
    } catch (error) {
      if (['EPERM', 'EACCES', 'ENOSYS'].includes(error.code)) {
        t.skip(`symlink creation unavailable in this environment: ${error.code}`);
        return;
      }
      throw error;
    }

    const health = await runCliAsMain(project, ['health', '--json']);
    assert.equal(health.exitCode, 0, health.output);
    const report = JSON.parse(health.stdout);
    const warning = report.warnings.find(({ id }) => id === 'W11');
    assert.ok(warning, health.stdout);
    assert.match(warning.message, /\.codex\/agents\/work-plan-checker\.toml \[collision\]/);
    assert.match(warning.fix, /manual.*work-plan-checker\.toml/);
  });
});
