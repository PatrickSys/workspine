const { test } = require('node:test');
const assert = require('node:assert/strict');
const { mkdirSync, readFileSync, writeFileSync } = require('node:fs');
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
];

for (const adapter of ['cursor', 'copilot', 'gemini']) {
  test(`init refreshes an existing bounded AGENTS.md through ${adapter}`, async (t) => {
    const cwd = createTempProject();
    t.after(() => cleanup(cwd));

    const file = join(cwd, 'AGENTS.md');
    const prefix = teamRules + fencedExample;
    const suffix = '\n\nKeep this after.\n';
    writeFileSync(file, `${prefix}${managedBlock}${suffix}`);

    const result = await withEnv({ HOME: cwd, USERPROFILE: cwd, GSDD_WORKSPACE_ROOT: undefined },
      () => runCliAsMain(cwd, ['init', '--auto', '--tools', adapter]));

    assert.equal(result.exitCode, 0, result.output);
    const updated = readFileSync(file, 'utf8');
    assert.ok(updated.startsWith(prefix));
    assert.ok(updated.endsWith(suffix));
    assert.match(updated, /<!-- BEGIN GSDD -->\n## GSDD Governance \(Generated\)/);
    assert.doesNotMatch(updated, /Old governance/);
    const manifest = readJson(join(cwd, '.work', 'generation-manifest.json'));
    assert.equal(manifest.adapterFiles['AGENTS.md']?.source, 'bin/adapters/agents.mjs');
  });

  for (const [label, content, expectedError] of refusalCases) {
    test(`init through ${adapter} refuses ${label} AGENTS.md and preserves its bytes`, async (t) => {
      const cwd = createTempProject();
      t.after(() => cleanup(cwd));

      const file = join(cwd, 'AGENTS.md');
      const original = Buffer.from(content);
      writeFileSync(file, original);
      const result = await withEnv({ HOME: cwd, USERPROFILE: cwd, GSDD_WORKSPACE_ROOT: undefined },
        () => runCliAsMain(cwd, ['init', '--auto', '--tools', adapter]));

      assert.equal(result.exitCode, 1, result.output);
      assert.match(result.output, expectedError);
      assert.deepEqual(readFileSync(file), original);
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

    const result = await withEnv({ HOME: cwd, USERPROFILE: cwd, GSDD_WORKSPACE_ROOT: undefined },
      () => runCliAsMain(cwd, ['init', '--auto', '--tools', tools]));

    assert.equal(result.exitCode, 1, result.output);
    assert.ok(result.output.includes(`Refusing adapter update: ${relativePath} exists without a generation manifest`),
      result.output);
    assert.deepEqual(readFileSync(nativeFile), nativeBytes);
    assert.deepEqual(readFileSync(agentsFile), agentsBytes);
  });
}
