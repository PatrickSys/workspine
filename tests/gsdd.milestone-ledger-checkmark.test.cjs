const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createTempProject, cleanup, runCliAsMain } = require('./gsdd.helpers.cjs');

test('new-milestone accepts a completed ledger heading with a retained roadmap', async (t) => {
  const root = createTempProject();
  t.after(() => cleanup(root));
  const work = path.join(root, '.work');
  fs.mkdirSync(work);
  fs.writeFileSync(path.join(work, 'SPEC.md'), '# Spec\n');
  fs.writeFileSync(path.join(work, 'ROADMAP.md'), [
    '# Roadmap',
    '### v1.2.0 Build',
    '- [x] **Phase 28: Build**',
    '',
  ].join('\n'));
  fs.writeFileSync(path.join(work, 'MILESTONES.md'), [
    '# Milestones',
    '## ✅ v1.2.0 — Build (2026-12-01)',
    '',
    '**Completed:** Built the first milestone.',
    '',
  ].join('\n'));
  fs.writeFileSync(path.join(work, 'v1.2.0-MILESTONE-AUDIT.md'), '---\nstatus: passed\n---\n');

  const result = await runCliAsMain(root, ['lifecycle-preflight', 'new-milestone', '--no-update-notice']);
  const preflight = JSON.parse(result.stdout);
  assert.equal(preflight.lifecycle.currentMilestone.archiveState, 'archived', JSON.stringify(preflight.blockers));
  assert.equal(preflight.allowed, true, JSON.stringify(preflight.blockers));
  assert.equal(result.exitCode, 0);
});

test('new-milestone still blocks when the ledger heading has no completion marker', async (t) => {
  const root = createTempProject();
  t.after(() => cleanup(root));
  const work = path.join(root, '.work');
  fs.mkdirSync(work);
  fs.writeFileSync(path.join(work, 'SPEC.md'), '# Spec\n');
  fs.writeFileSync(path.join(work, 'ROADMAP.md'), [
    '# Roadmap',
    '### v1.2.0 Build',
    '- [x] **Phase 28: Build**',
    '',
  ].join('\n'));
  fs.writeFileSync(path.join(work, 'MILESTONES.md'), [
    '# Milestones',
    '## v1.2.0 — Build (2026-12-01)',
    '',
    '**Completed:** Built the first milestone.',
    '',
  ].join('\n'));
  fs.writeFileSync(path.join(work, 'v1.2.0-MILESTONE-AUDIT.md'), '---\nstatus: passed\n---\n');

  const result = await runCliAsMain(root, ['lifecycle-preflight', 'new-milestone', '--no-update-notice']);
  const preflight = JSON.parse(result.stdout);
  assert.notEqual(preflight.lifecycle.currentMilestone.archiveState, 'archived');
  assert.equal(preflight.allowed, false);
});
