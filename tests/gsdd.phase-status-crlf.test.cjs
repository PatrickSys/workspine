const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { cleanup, createTempProject, runCliAsMain, withEnv } = require('./gsdd.helpers.cjs');

test('phase-status updates a CRLF roadmap without changing its line endings', async (t) => {
  const root = createTempProject();
  t.after(() => cleanup(root));
  const work = path.join(root, '.work');
  fs.mkdirSync(work);
  const roadmapPath = path.join(work, 'ROADMAP.md');
  const roadmap = '# Roadmap\r\n\r\n- [ ] **Phase 07: Launch**\r\n\r\n### Phase 07: Launch\r\n**Status**: [ ]\r\n';
  fs.writeFileSync(roadmapPath, roadmap);

  const result = await withEnv({ WORKSPINE_UPDATE_AWARENESS: '0' }, () =>
    runCliAsMain(root, ['phase-status', '7', 'in_progress']));
  assert.equal(result.exitCode, 0, result.output);
  assert.equal(fs.readFileSync(roadmapPath, 'utf8'), roadmap.replaceAll('[ ]', '[-]'));
});
