const { test } = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync, writeFileSync } = require('node:fs');
const { join } = require('node:path');
const { cleanup, createTempProject, runCliAsMain, withEnv } = require('./gsdd.helpers.cjs');

const teamRules = '# Team rules\n\nKeep this before.\n\n';
const fencedExample = '```markdown\n<!-- BEGIN GSDD -->\nTeam example\n<!-- END GSDD -->\n```\n\n';
const refusalCases = [
  ['unmarked', teamRules, /AGENTS\.md exists without a generation manifest/],
  ['example-only', teamRules + fencedExample, /AGENTS\.md exists without a generation manifest/],
  ['partial-marker', `${teamRules}<!-- BEGIN GSDD -->\nOld governance\n`, /AGENTS\.md has malformed GSDD markers/],
];

for (const adapter of ['cursor', 'copilot', 'gemini']) {
  test(`init refreshes an existing bounded AGENTS.md through ${adapter}`, async (t) => {
    const cwd = createTempProject();
    t.after(() => cleanup(cwd));

    const file = join(cwd, 'AGENTS.md');
    const prefix = teamRules + fencedExample;
    const suffix = '\n\nKeep this after.\n';
    writeFileSync(file, `${prefix}<!-- BEGIN GSDD -->\nOld governance\n<!-- END GSDD -->${suffix}`);

    const result = await withEnv({ HOME: cwd, USERPROFILE: cwd, GSDD_WORKSPACE_ROOT: undefined },
      () => runCliAsMain(cwd, ['init', '--auto', '--tools', adapter]));

    assert.equal(result.exitCode, 0, result.output);
    const updated = readFileSync(file, 'utf8');
    assert.ok(updated.startsWith(prefix));
    assert.ok(updated.endsWith(suffix));
    assert.match(updated, /<!-- BEGIN GSDD -->\n## GSDD Governance \(Generated\)/);
    assert.doesNotMatch(updated, /Old governance/);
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
