const { test } = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync, writeFileSync } = require('node:fs');
const { join } = require('node:path');
const { cleanup, createTempProject, runCliAsMain, withEnv } = require('./gsdd.helpers.cjs');

test('init refreshes an existing bounded AGENTS.md through the Cursor adapter', async (t) => {
  const cwd = createTempProject();
  t.after(() => cleanup(cwd));

  const file = join(cwd, 'AGENTS.md');
  const prefix = '# Team rules\n\nKeep this before.\n\n';
  const suffix = '\n\nKeep this after.\n';
  writeFileSync(file, `${prefix}<!-- BEGIN GSDD -->\nOld governance\n<!-- END GSDD -->${suffix}`);

  const result = await withEnv({ HOME: cwd, USERPROFILE: cwd, GSDD_WORKSPACE_ROOT: undefined },
    () => runCliAsMain(cwd, ['init', '--auto', '--tools', 'cursor']));

  assert.equal(result.exitCode, 0, result.output);
  const updated = readFileSync(file, 'utf8');
  assert.ok(updated.startsWith(prefix));
  assert.ok(updated.endsWith(suffix));
  assert.match(updated, /<!-- BEGIN GSDD -->\n## GSDD Governance \(Generated\)/);
  assert.doesNotMatch(updated, /Old governance/);
});
