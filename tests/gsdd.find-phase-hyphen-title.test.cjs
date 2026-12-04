const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');
const { cleanup, createTempProject, runCliAsMain } = require('./gsdd.helpers.cjs');

test('find-phase returns the full roadmap phase title', async (t) => {
  const root = createTempProject();
  t.after(() => cleanup(root));
  fs.mkdirSync(path.join(root, '.work'));
  fs.writeFileSync(
    path.join(root, '.work', 'ROADMAP.md'),
    '# Roadmap\n\n- [-] **Phase 1: Self-service checkout** - Enable customers to check out directly.\n',
  );

  const result = await runCliAsMain(root, ['find-phase']);
  assert.equal(result.exitCode, 0, result.output);
  const { phases, currentPhase } = JSON.parse(result.stdout);
  const expected = { number: '1', name: 'Self-service checkout', status: 'in_progress' };
  assert.deepEqual(phases, [expected]);
  assert.deepEqual(currentPhase, expected);
});
