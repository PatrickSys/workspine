const assert = require('node:assert/strict');
const { mkdirSync, readFileSync, writeFileSync } = require('node:fs');
const { join } = require('node:path');
const { test } = require('node:test');
const { pathToFileURL } = require('node:url');
const { cleanup, createTempProject, runCliAsMain } = require('./gsdd.helpers.cjs');

test('work-execute summary example passes the execution-to-verification transition', async (t) => {
  const root = createTempProject();
  t.after(() => cleanup(root));
  const { ensureWorkStructure } = await import(pathToFileURL(join(__dirname, '../bin/lib/work-context.mjs')).href);
  ensureWorkStructure(root);
  const phaseDir = '.work/phases/01-foundation';
  const plan = `${phaseDir}/01-01-PLAN.md`;
  const summary = `${phaseDir}/01-01-SUMMARY.md`;
  mkdirSync(join(root, phaseDir), { recursive: true });
  writeFileSync(join(root, plan), '---\nstatus: approved\n---\n\n# Foundation plan\n');
  const transition = (target, ...args) => runCliAsMain(root, [
    'lifecycle-transition', target, '--plan', plan, '--json', '--no-update-notice', ...args,
  ]);
  const approval = await transition('approve', '--authority', 'owner', '--approval-ref', 'review-2026-12-02');
  assert.equal(approval.exitCode, 0, approval.output);
  const execution = await transition('execute', '--authority', 'workflow');
  assert.equal(execution.exitCode, 0, execution.output);

  const workflow = readFileSync(join(__dirname, '../distilled/workflows/execute.md'), 'utf8');
  const example = workflow.match(/### 4\. Write Phase Summary[\s\S]*?```markdown\r?\n([\s\S]*?)\r?\n```/)[1];
  writeFileSync(join(root, summary), example.replace('{date}', '2026-12-02').replace('{count}', '1') + '\n');

  const result = await transition('verify', '--artifact', summary, '--authority', 'workflow');
  assert.equal(result.exitCode, 0, result.output);
  assert.equal(JSON.parse(result.stdout).state.workflow.current_state, 'verify');
});
