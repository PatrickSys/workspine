const { test } = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const { isDeepStrictEqual } = require('node:util');
const { advanceUpstream, cleanup, createTempProject, initTrackedWorkspace, runCliAsMain, withEnv } = require('./gsdd.helpers.cjs');

const CLI_PATH = path.join(__dirname, '..', 'bin', 'gsdd.mjs');
const RISK = 'canonical_dirty_behind_upstream';
const rememberArgs = (text) => [text, '--type', 'decision', '--scope', 'repo'];
const guarded = (...argv) => ({ classification: 'guarded', argv });
const readOnly = (...argv) => ({ classification: 'read-only', argv });
const exempt = (reason, ...argv) => ({ classification: 'exempt', reason, argv });

function commandCatalog({ promoteId, rejectId, invalidateId, planPath }) {
  const shared = {
    'file-op': [exempt('Raw workspace utility used to rotate pause and resume checkpoints.', 'delete', '.work/.continue-here.md', '--missing', 'ok')],
    'git-identity': [readOnly('check')],
    'lifecycle-preflight': [guarded('plan', '1', '--json'), readOnly('progress', '--json')],
    'lifecycle-transition': [guarded('plan', '--plan', planPath, '--authority', 'workflow', '--json')],
    'phase-status': [guarded('1', 'in_progress')],
    remember: [guarded(...rememberArgs('New fixture decision'))],
    verify: [readOnly('1')],
    next: [
      readOnly(), readOnly('--json'),
      guarded('question', 'add', '--id', 'new-question', '--prompt', 'Add a question?'),
      guarded('question', 'answer', '--id', 'open-question', '--answer', 'Yes'),
      guarded('decision', 'record', '--id', 'new-decision', '--title', 'Fixture', '--body', 'Use the fixture.'),
      guarded('dogfood', 'capture', '--id', 'new-finding', '--title', 'Fixture', '--body', 'Check the fixture.'),
      guarded('graph', 'rebuild'),
    ],
  };
  return {
    public: {
      ...shared,
      decisions: [
        readOnly('query', 'fixture'),
        guarded('promote', promoteId, '--authority', 'owner', '--approval-ref', 'fixture-review'),
        guarded('reject', rejectId, '--reason', 'Fixture rejected'),
        guarded('invalidate', invalidateId, '--reason', 'Fixture replaced'),
      ],
      init: [exempt('Bootstraps or repairs repo-local framework surfaces.', '--auto', '--tools', 'agents')],
      install: [exempt('Installs global framework surfaces.', '--global', '--tools', 'agents')],
      update: [exempt('Repairs generated framework surfaces.')],
      setup: [exempt('Bootstraps the local or global framework.', '--auto', '--tools', 'agents')],
      models: [
        readOnly('show'),
        guarded('profile', 'quality'),
        guarded('agent-profile', '--agent', 'plan-checker', '--profile', 'quality'),
        guarded('clear-agent-profile', '--agent', 'plan-checker'),
        guarded('set', '--runtime', 'opencode', '--agent', 'plan-checker', '--model', 'anthropic/claude-opus-4-6'),
        guarded('clear', '--runtime', 'opencode', '--agent', 'plan-checker'),
      ],
      rigor: [readOnly(), readOnly('show'), guarded('low'), guarded('plan', 'low')],
      health: [readOnly('--json')],
      journey: [readOnly('--json')],
      'find-phase': [readOnly('1')],
      scaffold: [guarded('phase', '2', 'second')],
      help: [readOnly()],
    },
    helper: {
      ...shared,
      'control-map': [readOnly('--json')],
      decisions: [readOnly('query', 'fixture')],
    },
  };
}

function commandNames(entryPath) {
  const source = fs.readFileSync(entryPath, 'utf8');
  const match = source.match(/const COMMANDS = \{([\s\S]*?)\};/);
  assert.ok(match, 'Entry point must define COMMANDS');
  const names = [...match[1].matchAll(/'?([a-z-]+)'?\s*:/g)].map((item) => item[1]);
  // The public setup facade is assigned after the COMMANDS object.
  names.push(...[...source.matchAll(/^COMMANDS\.([a-z-]+)\s*=/gm)].map((item) => item[1]));
  return names.sort();
}

function snapshot(root) {
  const entries = new Map();
  function visit(relativeDir) {
    for (const entry of fs.readdirSync(path.join(root, relativeDir), { withFileTypes: true })) {
      if (!relativeDir && entry.name === '.git') continue;
      const relativePath = path.join(relativeDir, entry.name);
      const absolutePath = path.join(root, relativePath);
      if (entry.isDirectory()) {
        entries.set(relativePath, { type: 'directory' });
        visit(relativePath);
      } else if (entry.isSymbolicLink()) {
        entries.set(relativePath, { type: 'symlink', target: fs.readlinkSync(absolutePath) });
      } else {
        entries.set(relativePath, { type: 'file', bytes: fs.readFileSync(absolutePath) });
      }
    }
  }
  visit('');
  return entries;
}

test('stale writer catalog covers public and generated helper commands', async (t) => {
  const root = createTempProject();
  t.after(() => cleanup(root));
  const work = await initTrackedWorkspace(root);
  const helperPath = path.join(work, 'bin', 'gsdd.mjs');
  const planPath = '.work/phases/01-first/01-PLAN.md';
  const catalog = commandCatalog({ promoteId: '', rejectId: '', invalidateId: '', planPath });
  assert.deepEqual(Object.keys(catalog.public).sort(), commandNames(CLI_PATH));
  assert.deepEqual(Object.keys(catalog.helper).sort(), commandNames(helperPath));

  await t.test('stale planning writers refuse and read-only commands leave the workspace intact', async () => {
    await withEnv({ GSDD_UPDATE_AWARENESS: '0' }, async () => {
      async function seed(args) {
        const result = await runCliAsMain(root, args);
        assert.equal(result.exitCode, 0, result.output);
        return JSON.parse(result.output);
      }

      const { record: { id: promoteId } } = await seed(['remember', ...rememberArgs('Fixture to promote')]);
      const { record: { id: rejectId } } = await seed(['remember', ...rememberArgs('Fixture to reject')]);
      const { record: { id: invalidateId } } = await seed(['remember', ...rememberArgs('Fixture to invalidate')]);
      await seed(['decisions', 'promote', invalidateId, '--authority', 'owner', '--approval-ref', 'fixture-review']);
      await seed(['next', 'question', 'add', '--id', 'open-question', '--prompt', 'Keep the fixture?', '--json']);
      await seed(['scaffold', 'phase', '1', 'first']);
      assert.ok(fs.existsSync(path.join(root, planPath)));
      advanceUpstream(root, 'other.txt');
      fs.appendFileSync(path.join(work, 'ROADMAP.md'), '\nLocal edit\n');

      const failures = [];
      const staleCatalog = commandCatalog({ promoteId, rejectId, invalidateId, planPath });
      for (const [entry, commands] of Object.entries(staleCatalog)) {
        for (const [command, invocations] of Object.entries(commands)) {
          for (const { classification, reason, argv } of invocations) {
            if (classification === 'exempt') {
              assert.ok(reason, `${entry} ${command} requires an exemption reason`);
              continue;
            }
            const args = [command, ...argv];
            const label = `${entry} ${args.join(' ')}`;
            const before = snapshot(root);
            let result;
            if (entry === 'helper') {
              const child = spawnSync(process.execPath, [helperPath, ...args], { cwd: root, encoding: 'utf8' });
              assert.ifError(child.error);
              result = { exitCode: child.status, output: child.stdout + child.stderr };
            } else {
              result = await runCliAsMain(root, args);
            }
            const after = snapshot(root);
            const changed = [...new Set([...before.keys(), ...after.keys()])]
              .filter((name) => !isDeepStrictEqual(before.get(name), after.get(name)));
            if (changed.length) failures.push(`${label} changed ${changed.join(', ')}`);
            if (classification === 'guarded' && (result.exitCode !== 1 || !result.output.includes(RISK))) {
              failures.push(`${label} exited ${result.exitCode} without the expected refusal: ${result.output.trim().slice(0, 250)}`);
            }
          }
        }
      }
      assert.equal(failures.length, 0, failures.join('\n'));
    });
  });
});
