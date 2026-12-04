const { test } = require('node:test');
const assert = require('node:assert/strict');
const { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } = require('node:fs');
const { dirname, join } = require('node:path');
const { cleanup, createTempProject, readJson, runCliAsMain, withEnv } = require('./gsdd.helpers.cjs');

const teamRules = '# Team rules\n\nKeep this before.\n\n';
const fencedExample = '```markdown\n<!-- BEGIN GSDD -->\nTeam example\n<!-- END GSDD -->\n```\n\n';
const managedBlock = '<!-- BEGIN GSDD -->\nOld governance\n<!-- END GSDD -->';
const malformedMarkers = /AGENTS\.md has malformed GSDD markers/;
const refusalCases = [
  ['unmarked', teamRules, /AGENTS\.md exists without a generation manifest/],
  ['example-only', teamRules + fencedExample, /AGENTS\.md exists without a generation manifest/],
  ['lone BEGIN marker', `${teamRules}<!-- BEGIN GSDD -->\nOld governance\n`, malformedMarkers],
  ['lone END marker', `${teamRules}Old governance\n<!-- END GSDD -->\n`, malformedMarkers],
  ['reversed markers', `${teamRules}<!-- END GSDD -->\nOld governance\n<!-- BEGIN GSDD -->\n`, malformedMarkers],
  ['duplicate blocks', `${teamRules}${managedBlock}\n\n${managedBlock}\n`, malformedMarkers],
  ['unclosed fence', `${teamRules}\`\`\`markdown\n${managedBlock}\n`, /AGENTS\.md has an unclosed Markdown fence/],
];

function runInProject(cwd, ...args) {
  return withEnv({ HOME: cwd, USERPROFILE: cwd, GSDD_WORKSPACE_ROOT: undefined },
    () => runCliAsMain(cwd, args));
}

for (const adapter of ['cursor', 'copilot', 'gemini']) {
  test(`init refreshes an existing bounded AGENTS.md through ${adapter}`, async (t) => {
    const cwd = createTempProject();
    t.after(() => cleanup(cwd));

    const file = join(cwd, 'AGENTS.md');
    const prefix = (teamRules + fencedExample).replaceAll('\n', '\r\n');
    const suffix = '\r\n\r\nKeep this after.\r\n';
    writeFileSync(file, `${prefix}${managedBlock.replaceAll('\n', '\r\n')}${suffix}`);

    const result = await runInProject(cwd, 'init', '--auto', '--tools', adapter);

    assert.equal(result.exitCode, 0, result.output);
    const updated = readFileSync(file, 'utf8');
    assert.ok(updated.startsWith(prefix));
    assert.ok(updated.endsWith(suffix));
    assert.match(updated, /<!-- BEGIN GSDD -->\n## GSDD Governance \(Generated\)/);
    assert.doesNotMatch(updated, /Old governance/);
    const manifest = readJson(join(cwd, '.work', 'generation-manifest.json'));
    assert.equal(manifest.adapterFiles['AGENTS.md']?.source, 'bin/adapters/agents.mjs');
    assert.equal(manifest.adapterFiles['AGENTS.md']?.adapter, adapter);
  });

  for (const [label, content, expectedError] of refusalCases) {
    test(`init through ${adapter} refuses ${label} AGENTS.md and preserves its bytes`, async (t) => {
      const cwd = createTempProject();
      t.after(() => cleanup(cwd));

      const file = join(cwd, 'AGENTS.md');
      const original = Buffer.from(content);
      writeFileSync(file, original);
      const result = await runInProject(cwd, 'init', '--auto', '--tools', adapter);

      assert.equal(result.exitCode, 1, result.output);
      assert.match(result.output, expectedError);
      assert.deepEqual(readFileSync(file), original);
      assert.deepEqual(readdirSync(cwd), ['AGENTS.md']);
    });
  }
}

const claudeTarget = '.claude/skills/work-plan/SKILL.md';
for (const [tools, relativePath] of [
  ['claude', claudeTarget],
  ['opencode', '.opencode/commands/work-plan.md'],
  ['codex', '.codex/agents/work-plan-checker.toml'],
  ['cursor,claude', claudeTarget],
]) {
  test(`init through ${tools} refuses unowned ${relativePath} with bounded AGENTS.md`, async (t) => {
    const cwd = createTempProject();
    t.after(() => cleanup(cwd));

    const agentsFile = join(cwd, 'AGENTS.md');
    const nativeFile = join(cwd, relativePath);
    const agentsBytes = Buffer.from(`${teamRules}${managedBlock}\n`);
    const nativeBytes = Buffer.from('Consumer instructions\r\n');
    writeFileSync(agentsFile, agentsBytes);
    mkdirSync(dirname(nativeFile), { recursive: true });
    writeFileSync(nativeFile, nativeBytes);

    const result = await runInProject(cwd, 'init', '--auto', '--tools', tools);

    assert.equal(result.exitCode, 1, result.output);
    assert.ok(result.output.includes(`Refusing adapter update: ${relativePath} exists without a generation manifest`),
      result.output);
    assert.deepEqual(readFileSync(nativeFile), nativeBytes);
    assert.deepEqual(readFileSync(agentsFile), agentsBytes);
    assert.ok(!existsSync(join(cwd, '.work')));
  });
}

test('default setup leaves an existing root AGENTS.md outside manifest ownership', async (t) => {
  const cwd = createTempProject();
  t.after(() => cleanup(cwd));
  const file = join(cwd, 'AGENTS.md');
  const original = Buffer.from(`${teamRules}${managedBlock}\n`);
  writeFileSync(file, original);

  const result = await runInProject(cwd, 'setup', '--yes');

  assert.equal(result.exitCode, 0, result.output);
  assert.deepEqual(readFileSync(file), original);
  const manifest = readJson(join(cwd, '.work', 'generation-manifest.json'));
  assert.ok(!Object.hasOwn(manifest.adapterFiles, 'AGENTS.md'));
});

test('update refuses malformed owned governance before replacing other generated files', async (t) => {
  const cwd = createTempProject();
  t.after(() => cleanup(cwd));
  const init = await runInProject(cwd, 'init', '--auto', '--tools', 'cursor');
  assert.equal(init.exitCode, 0, init.output);

  const file = join(cwd, 'AGENTS.md');
  const malformed = Buffer.from(`${teamRules}<!-- BEGIN GSDD -->\n`);
  writeFileSync(file, malformed);
  const skill = join(cwd, '.agents', 'skills', 'work-plan', 'SKILL.md');
  const localSkill = Buffer.from('Local skill edits\n');
  writeFileSync(skill, localSkill);

  const result = await runInProject(cwd, 'update');

  assert.equal(result.exitCode, 1, result.output);
  assert.match(result.output, malformedMarkers);
  assert.deepEqual(readFileSync(file), malformed);
  assert.deepEqual(readFileSync(skill), localSkill);
});
