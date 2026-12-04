const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');
const { cleanup, createTempProject, runCliAsMain } = require('./gsdd.helpers.cjs');

test('verification handoff agrees with phase closure on an annotated passed status', async (t) => {
  const root = fs.realpathSync(createTempProject());
  t.after(() => cleanup(root));
  const phaseDir = '.work/phases/01-settings';
  const plan = `${phaseDir}/01-PLAN.md`;
  const summary = `${phaseDir}/01-SUMMARY.md`;
  const verification = `${phaseDir}/01-VERIFICATION.md`;
  const write = (file, contents) => fs.writeFileSync(path.join(root, file), contents);

  fs.mkdirSync(path.join(root, phaseDir), { recursive: true });
  write('.work/state.json', '{}\n');
  write('.work/ROADMAP.md', '- [-] **Phase 1: Settings**\n');
  write(plan, '---\nstatus: approved\n---\n# Settings plan\n');
  write(summary, '---\nstatus: complete\n---\n# Settings summary\n');
  write(verification, '---\nstatus: "passed" # Settings checks passed\n---\n# Settings verification\n');

  async function run(...args) {
    const result = await runCliAsMain(root, [...args, '--no-update-notice']);
    assert.equal(result.exitCode, 0, result.output);
    return JSON.parse(result.stdout);
  }

  await run('lifecycle-transition', 'approve', '--plan', plan,
    '--authority', 'owner', '--approval-ref', 'settings-owner-approval', '--json');
  await run('lifecycle-transition', 'execute', '--plan', plan, '--authority', 'workflow', '--json');
  await run('lifecycle-transition', 'verify', '--plan', plan,
    '--artifact', summary, '--authority', 'workflow', '--json');
  await run('phase-status', 'phases/01-settings', 'done');

  const audit = await run('lifecycle-transition', 'audit', '--plan', plan,
    '--artifact', verification, '--authority', 'workflow', '--json');
  assert.equal(audit.state.current_state, 'audit');
  assert.equal(audit.state.workflow.verification.status, 'passed');
});
