const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');

for (const reporter of ['tap', 'spec']) {
  test(`runner reports each ${reporter} assertion and its first stack frames without changing known failures`, (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'workspine-runner-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    fs.copyFileSync(path.join(__dirname, 'run-all.cjs'), path.join(dir, 'run-all.cjs'));
    fs.writeFileSync(path.join(dir, 'sample.test.cjs'), `
      const { test } = require('node:test');
      const assert = require('node:assert/strict');
      function checkFirst() { assert.ok(false, 'missing output'); }
      function secondFrame() { checkFirst(); }
      function thirdFrame() { secondFrame(); }
      test('first', function fourthFrame() { thirdFrame(); });
      test('second', function checkSecond() { assert.equal(1, 2, 'wrong count'); });
    `);
    function run(allowed) {
      fs.writeFileSync(path.join(dir, 'known-failures.json'), JSON.stringify({ allowed }));
      return spawnSync(process.execPath, ['run-all.cjs'], {
        cwd: dir, encoding: 'utf8', env: { ...process.env, NODE_OPTIONS: `--test-reporter=${reporter}` },
      });
    }
    const failed = run([]);
    assert.equal(failed.status, 1, failed.stdout + failed.stderr);
    assert.match(failed.stdout, /✖ first[\s\S]*missing output[\s\S]*checkFirst .*sample\.test\.cjs:\d+/);
    assert.match(failed.stdout, /✖ second[\s\S]*wrong count[\s\S]*1 !== 2[\s\S]*checkSecond .*sample\.test\.cjs:\d+/);
    assert.match(failed.stdout, /thirdFrame/);
    assert.doesNotMatch(failed.stdout, /fourthFrame/);
    const known = run(['first', 'second'].map((test) => ({ file: 'tests/sample.test.cjs', test })));
    assert.equal(known.status, 0, known.stdout + known.stderr);
    assert.match(known.stdout, /PASS tests\/sample\.test\.cjs \(known failures only/);
  });
}
