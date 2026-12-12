const assert = require('node:assert/strict');
const { execFile } = require('node:child_process');
const { createHash } = require('node:crypto');
const { once } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');

const REPO = path.resolve(__dirname, '..');
const MAIN_CLI = path.join(REPO, 'bin', 'gsdd.mjs');
const RECEIPT = '.work/migration-receipt.json';
const MANIFEST = '.work/generation-manifest.json';
const LAUNCHER = '.work/bin/gsdd.mjs';
const MARKER = '.workspine-migration-pending.json';
const CANARY = Buffer.from([0, 1, 13, 10, 255]);
const COMMANDS = [['setup', '--yes'], ['init'], ['update']];
const MIGRATE = ['setup', '--migrate', '--yes'];
const HEALTH = ['health', '--json'];

function childOptions(cwd, options) {
  return {
    cwd,
    encoding: 'utf8',
    env: {
      ...process.env,
      GSDD_TEST_HOME: path.join(cwd, 'isolated-agent-home'),
      WORKSPINE_UPDATE_AWARENESS: '0',
      GSDD_UPDATE_AWARENESS: '0',
      ...options,
    },
  };
}

async function run(command, args, cwd, options = {}) {
  return new Promise((resolve, reject) => {
    execFile(command, args, childOptions(cwd, options), (error, stdout, stderr) => {
      if (error && !Number.isInteger(error.code)) return reject(error);
      resolve({ status: error?.code ?? 0, output: stdout + stderr });
    });
  });
}

function cli(entry, args, cwd, options) {
  return run(process.execPath, [entry, ...args], cwd, options);
}

function expectStatus(result, status) {
  assert.equal(result.status, status, result.output);
}

function json(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

function writeJson(file, value) {
  fs.writeFileSync(file, JSON.stringify(value));
}

function hash(file) {
  return createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

function snapshot(target) {
  const stat = fs.lstatSync(target, { throwIfNoEntry: false });
  if (!stat) return null;
  if (stat.isSymbolicLink()) return { link: fs.readlinkSync(target) };
  if (stat.isDirectory()) {
    return Object.fromEntries(fs.readdirSync(target).sort().map((name) => [name, snapshot(path.join(target, name))]));
  }
  return fs.readFileSync(target).toString('base64');
}

function backups(root) {
  return Object.fromEntries(fs.readdirSync(root).filter((name) => name.startsWith('.workspine-recovery-'))
    .map((name) => [name, snapshot(path.join(root, name))]));
}

function importHook(hook) {
  return { NODE_OPTIONS: `--import=data:text/javascript,${encodeURIComponent(hook)}` };
}

function renameHook(target, action, receiptStatus = null) {
  return importHook(`
    import fs from 'node:fs';
    import { syncBuiltinESMExports } from 'node:module';
    import { resolve } from 'node:path';
    const rename = fs.renameSync;
    fs.renameSync = (source, destination) => {
      const matches = destination === resolve(${JSON.stringify(target)})
        && (${JSON.stringify(receiptStatus)} === null
          || JSON.parse(fs.readFileSync(source, 'utf8')).status === ${JSON.stringify(receiptStatus)});
      if (matches && ${JSON.stringify(action)} === 'before') process.exit(73);
      if (matches && ${JSON.stringify(action)} === 'pause') {
        fs.writeSync(1, 'paused before rename');
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 30_000);
        process.exit(74);
      }
      if (matches && ${JSON.stringify(action)} === 'deny') {
        throw Object.assign(new Error('Injected receipt replacement denial'), { code: 'EPERM' });
      }
      rename(source, destination);
      if (matches && ${JSON.stringify(action)} === 'after') process.exit(73);
    };
    syncBuiltinESMExports();
  `);
}

async function withPausedMigration(cwd, whilePaused, entry = MAIN_CLI, args = MIGRATE) {
  const hook = renameHook('.work', 'pause');
  let child;
  const paused = new Promise((resolve, reject) => {
    child = execFile(process.execPath, [entry, ...args], childOptions(cwd, hook), (error) => {
      reject(error ?? new Error('Migration exited before reaching the rename.'));
    });
    let output = '';
    child.stdout.on('data', (data) => {
      output += data;
      if (output.includes('paused before rename')) resolve();
    });
  });
  const stopped = once(child, 'close');
  try {
    await paused;
    await whilePaused();
  } finally {
    if (child.exitCode === null) child.kill('SIGKILL');
    await stopped;
  }
}

function denyMarkerRead() {
  return importHook(`
    import fs from 'node:fs';
    import { syncBuiltinESMExports } from 'node:module';
    import { resolve } from 'node:path';
    const read = fs.readFileSync;
    fs.readFileSync = (file, ...args) => {
      if (file === resolve(${JSON.stringify(MARKER)}, 'record.json')) {
        throw Object.assign(new Error('Injected marker read denial'), { code: 'EACCES' });
      }
      return read(file, ...args);
    };
    syncBuiltinESMExports();
  `);
}

async function migrate(root, entry, name, hook) {
  const workspace = path.join(root, name);
  const legacy = path.join(workspace, '.planning');
  fs.mkdirSync(legacy, { recursive: true });
  fs.writeFileSync(path.join(legacy, 'config.json'), '{"initVersion":"v1.1"}');
  fs.writeFileSync(path.join(legacy, 'consumer.bin'), CANARY);
  fs.writeFileSync(path.join(workspace, '.gitignore'), 'consumer-output/\n');
  expectStatus(await cli(entry, MIGRATE, workspace, hook), hook ? 73 : 0);
  return workspace;
}

test('migration recovery matrix matches release repairs and refuses interrupted migrations', { concurrency: 4 }, async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'workspine-migration-recovery-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  const source = path.join(root, 'release-source');
  const legacySource = path.join(root, 'legacy-source');
  const baseSource = path.join(root, 'base-source');
  await Promise.all([
    ...[[source, 'v0.36.0'], [legacySource, 'v0.27.0']].map(async ([destination, tag]) => {
      expectStatus(await run('git', ['clone', '--shared', '--quiet', '--branch', tag, REPO, destination], root), 0);
    }),
    (async () => {
      expectStatus(await run('git', ['clone', '--shared', '--quiet', '--no-checkout', REPO, baseSource], root), 0);
      expectStatus(await run('git', ['checkout', '--quiet', 'fee4daa36cd6fedf4f96dd484e0f121cb9b3ca0f'], baseSource), 0);
    })(),
  ]);
  const baseCli = path.join(baseSource, 'bin', 'gsdd.mjs');
  const releaseCli = path.join(source, 'bin', 'gsdd.mjs');
  const legacySeed = path.join(root, 'legacy-seed');
  fs.mkdirSync(legacySeed);
  expectStatus(await cli(path.join(legacySource, 'bin', 'gsdd.mjs'), ['init', '--auto', '--tools', 'agents'], legacySeed), 0);
  const planning = path.join(legacySeed, '.planning');
  assert.equal(json(path.join(planning, 'config.json')).initVersion, 'v1.1');
  fs.writeFileSync(path.join(planning, 'consumer.bin'), CANARY);
  const legacyBefore = snapshot(legacySeed);
  async function interruptLegacy(name, entry, point) {
    const workspace = path.join(root, name);
    fs.cpSync(legacySeed, workspace, { recursive: true });
    expectStatus(await cli(entry, MIGRATE, workspace, renameHook('.work', point)), 73);
    return workspace;
  }
  const packageFile = path.join(source, 'package.json');
  // The release workflow sets the published package version before packing.
  writeJson(packageFile, { ...json(packageFile), version: '0.36.0' });
  const [historical, historicalBackup, historicalInterrupted] = await Promise.all([
    migrate(root, releaseCli, 'historical'),
    migrate(root, releaseCli, 'historical-backup', renameHook(MANIFEST, 'after')),
    migrate(root, releaseCli, 'historical-interrupted', renameHook(MANIFEST, 'before')),
  ]);
  assert.equal(json(path.join(historical, RECEIPT)).status, undefined);
  assert.ok(Object.keys(backups(historicalBackup)).length > 0);
  assert.equal(snapshot(path.join(historicalInterrupted, MANIFEST)), null);

  const migratedAt = '2026-12-12T01:00:00Z';
  const earlier = '2026-12-12T00:00:00Z';
  function linkHistoricalManifest(cwd, { sibling, generatedAt, indirect }) {
    const receipt = path.join(cwd, RECEIPT);
    writeJson(receipt, { ...json(receipt), migrated_at: migratedAt });
    const workDir = path.join(cwd, '.work');
    let target = path.join(workDir, 'other-manifest.json');
    if (sibling) {
      const other = path.join(path.dirname(cwd), sibling);
      fs.cpSync(historical, other, { recursive: true });
      const otherReceipt = path.join(other, RECEIPT);
      writeJson(otherReceipt, { ...json(otherReceipt), migrated_at: generatedAt });
      target = path.join(other, MANIFEST);
    }
    writeJson(target, { ...json(path.join(historical, MANIFEST)), generatedAt });
    assert.equal(hash(path.join(cwd, LAUNCHER)), json(target).runtimeHelpers['bin/gsdd.mjs']);
    let destination = path.relative(workDir, target);
    if (indirect) {
      fs.symlinkSync(destination, path.join(workDir, 'redirect.json'), 'file');
      destination = 'redirect.json';
    }
    fs.symlinkSync(destination, path.join(cwd, MANIFEST), 'file');
    return target;
  }

  const clockRollback = path.join(root, 'clock-rollback');
  fs.cpSync(historical, clockRollback, { recursive: true });
  const clockReceipt = path.join(clockRollback, RECEIPT);
  const clockManifest = path.join(clockRollback, MANIFEST);
  writeJson(clockReceipt, { ...json(clockReceipt), migrated_at: '2026-12-11T12:00:00.000Z' });
  writeJson(clockManifest, { ...json(clockManifest), generatedAt: '2026-12-11T12:00:01.000Z' });
  assert.equal(hash(path.join(clockRollback, LAUNCHER)), json(clockManifest).runtimeHelpers['bin/gsdd.mjs']);
  assert.equal(snapshot(path.join(clockRollback, MARKER)), null);
  assert.deepEqual(backups(clockRollback), {});

  const refreshed = path.join(root, 'refreshed');
  fs.cpSync(historical, refreshed, { recursive: true });
  // #172 could refresh the manifest without promoting the statusless receipt.
  expectStatus(await run('git', ['checkout', '--quiet', '--force', '8f0c7def2ab77e98d296d7808977f48f7bf2a4a2'], source), 0);
  expectStatus(await cli(releaseCli, ['update'], refreshed), 0);
  assert.notEqual(hash(path.join(refreshed, MANIFEST)), hash(path.join(historical, MANIFEST)));
  assert.notEqual(hash(path.join(refreshed, LAUNCHER)), hash(path.join(historical, LAUNCHER)));
  assert.equal(json(path.join(refreshed, RECEIPT)).status, undefined);
  expectStatus(await run('git', ['checkout', '--quiet', '--force', 'v0.36.0'], source), 0);
  writeJson(packageFile, { ...json(packageFile), version: '0.36.0' });

  const [releaseBeforeRename, mainBeforeRename, releaseAfterRename, baseBeforeRename] = await Promise.all([
    interruptLegacy('release-before-rename', releaseCli, 'before'),
    interruptLegacy('main-before-rename', MAIN_CLI, 'before'),
    interruptLegacy('release-after-rename', releaseCli, 'after'),
    interruptLegacy('base-before-rename', baseCli, 'before'),
  ]);
  assert.deepEqual(snapshot(releaseBeforeRename), legacyBefore);
  const { [MARKER]: pendingRecord, ...mainBefore } = snapshot(mainBeforeRename);
  assert.ok(pendingRecord['record.json']);
  assert.deepEqual(mainBefore, legacyBefore);
  const { [MARKER]: baseRecord, ...baseBefore } = snapshot(baseBeforeRename);
  assert.deepEqual(Object.keys(baseRecord), ['record.json']);
  assert.deepEqual(baseBefore, legacyBefore);
  assert.deepEqual(snapshot(path.join(releaseAfterRename, '.work')), legacyBefore['.planning']);
  assert.equal(snapshot(path.join(releaseAfterRename, '.planning')), null);
  assert.equal(snapshot(path.join(releaseAfterRename, RECEIPT)), null);
  assert.equal(snapshot(path.join(releaseAfterRename, MARKER)), null);
  assert.match(fs.readFileSync(path.join(releaseAfterRename, LAUNCHER), 'utf8'), /Usage: node \.planning\/bin\/gsdd\.mjs /);
  assert.equal(json(path.join(releaseAfterRename, MANIFEST)).runtimeHelpers['bin/gsdd.mjs'], hash(path.join(releaseAfterRename, LAUNCHER)));

  const [clean, completed, pending, absent] = await Promise.all([
    migrate(root, MAIN_CLI, 'main-clean'),
    migrate(root, MAIN_CLI, 'main-completed', renameHook(RECEIPT, 'after', 'complete')),
    migrate(root, MAIN_CLI, 'pending', renameHook(RECEIPT, 'before', 'complete')),
    migrate(root, MAIN_CLI, 'absent', renameHook('.work', 'after')),
  ]);
  const completeReceipt = json(path.join(completed, RECEIPT));
  assert.equal(completeReceipt.status, 'complete');
  assert.ok(Object.keys(backups(completed)).length > 0);
  assert.equal(json(path.join(pending, RECEIPT)).status, 'pending');
  assert.ok(fs.existsSync(path.join(pending, MANIFEST)));
  assert.equal(snapshot(path.join(absent, RECEIPT)), null);
  assert.ok(fs.existsSync(path.join(absent, MARKER, 'record.json')));

  // git show v0.36.0:bin/lib/{setup,init-flow,state-migration}.mjs:
  // setup keeps existing state, checking only receipt vs manifest timestamps.
  // init/update do not use that gate. They can regenerate during an
  // interruption if the template ownership preflight passes. Neither reads
  // the modern pending marker. For a v0.36.0 interruption before the receipt
  // write there is no record to distinguish it from partial current state.
  // Outcomes are ordered setup, init, update. "refresh" verifies the generated
  // launcher agrees with its manifest, including when it had to be recreated.
  const normal = ['keep', 'refresh', 'refresh'];
  const refuse = ['refuse', 'refuse', 'refuse'];
  const refuseSetup = ['refuse', 'refresh', 'refresh'];
  const rows = [
    { name: 'statusless receipt and original launcher', seed: historical, tag: normal },
    { name: 'statusless receipt and symlinked generation manifest', seed: historical, manifest: 'symlink', tag: normal },
    {
      name: 'interrupted migration linked to an older sibling workspace manifest',
      seed: historicalInterrupted, link: { sibling: 'older', generatedAt: earlier }, tag: refuseSetup, main: refuse,
    },
    {
      name: 'interrupted migration linked through a local symlink to a fresh sibling manifest',
      seed: historicalInterrupted, link: { sibling: 'newer', generatedAt: '2026-12-12T02:00:00Z', indirect: true },
      tag: normal, main: refuse,
    },
    {
      name: 'interrupted migration linked to an older manifest inside .work',
      seed: historicalInterrupted, link: { generatedAt: earlier }, tag: refuseSetup, main: refuse,
    },
    {
      name: 'interrupted migration linked to a manifest inside .work dated exactly at migration',
      seed: historicalInterrupted, link: { generatedAt: migratedAt }, tag: normal,
    },
    {
      name: 'interrupted migration linked to a manifest inside .work with a non-string date',
      seed: historicalInterrupted, link: { generatedAt: [migratedAt] }, tag: refuseSetup, main: refuse,
    },
    {
      name: 'statusless receipt and original launcher after the clock moves back',
      seed: clockRollback,
      tag: normal,
      hook: importHook(`
        import { mock } from 'node:test';
        mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-12-11T11:00:00.000Z') });
      `),
    },
    { name: 'statusless receipt and deleted original launcher', seed: historical, launcher: 'missing', tag: normal },
    { name: 'statusless receipt and deleted launcher after #172 refresh', seed: refreshed, launcher: 'missing', tag: normal },
    { name: 'statusless receipt and retained backups after final manifest', seed: historicalBackup, tag: normal },
    // The release clobbers the edit on init/update. Current keeps the edit on
    // all three commands until the historical generation can be verified.
    { name: 'statusless receipt and locally modified launcher', seed: historical, launcher: 'modified', tag: normal, main: refuse },
    { name: 'unrelated text beside verified historical receipt', seed: historical, marker: 'text', tag: normal, report: true },
    { name: 'unrelated text beside complete receipt', seed: completed, marker: 'text', tag: normal, report: true },
    { name: 'empty record directory beside complete receipt', seed: completed, marker: 'empty', tag: normal, report: true },
    { name: 'unreadable record beside complete receipt', seed: completed, unreadable: true, tag: normal, report: true },
    { name: 'record from another migration beside complete receipt', seed: completed, marker: 'other', tag: normal, report: true },
    { name: 'matching record directory and retained backups beside complete receipt', seed: completed, tag: normal, removeMarker: true },
    { name: 'matching older record file and deleted launcher beside complete receipt', seed: completed, launcher: 'missing', marker: 'file', tag: normal, removeMarker: true },
    { name: 'complete receipt and modified launcher after main cleanup', seed: clean, launcher: 'modified', tag: normal },
    { name: 'pending receipt after main final manifest', seed: pending, tag: normal, main: refuse },
    { name: 'no receipt immediately after main state rename', seed: absent, tag: ['keep', 'refresh', 'refuse'], main: refuse },
    { name: 'statusless receipt before historical final manifest', seed: historicalInterrupted, tag: refuse },
    { name: 'statusless receipt with deleted launcher and unknown manifest hash', seed: refreshed, launcher: 'missing', manifest: 'unknown', tag: normal, main: refuse },
    { name: 'statusless receipt with deleted launcher and pre-migration manifest', seed: historical, launcher: 'missing', manifest: 'predates', tag: ['refuse', 'refresh', 'refresh'], main: refuse },
    { name: 'statusless receipt replacement denied', seed: historical, tag: normal, main: ['keep', 'refuse', 'refuse'], deny: true },
    {
      name: 'v0.36.0 stops before moving an intact v0.27.0 workspace',
      seed: releaseBeforeRename, commands: [MIGRATE, HEALTH], tag: ['migrate', 'migrate-from-health'],
    },
    {
      name: 'main stops before moving an intact v0.27.0 workspace and leaves a pending record',
      seed: mainBeforeRename, commands: [MIGRATE, HEALTH], tag: ['migrate', 'migrate-from-health'],
    },
    {
      name: 'legacy bytes changed after main stops before the move',
      seed: mainBeforeRename, commands: [MIGRATE, ['init', '--migrate']], changedLegacy: true,
      tag: ['migrate', 'migrate'], main: refuse,
    },
    {
      name: 'standalone pending record file beside an intact legacy tree',
      seed: baseBeforeRename, commands: [MIGRATE, ['init', '--migrate']], marker: 'standalone',
      tag: ['migrate', 'migrate'], main: refuse,
    },
    {
      name: 'retained recovery files beside an intact legacy tree and a stopped migration',
      seed: mainBeforeRename, commands: [MIGRATE, ['init', '--migrate']], retainedBackup: true,
      tag: ['migrate', 'migrate'], main: refuse,
    },
    {
      name: 'v0.36.0 stops after moving a v0.27.0 workspace before its receipt',
      seed: releaseAfterRename, commands: [MIGRATE, ['init'], ['update'], HEALTH],
      tag: ['keep', 'repair', 'ownership-refusal', 'health-gap'],
      main: ['repair-guidance', 'repair', 'ownership-refusal', 'health-gap'],
    },
  ];

  const runRow = (row, index) =>
    t.test(row.name, async (rowTest) => {
      for (const [cliName, entry, expected] of [['v0.36.0', releaseCli, row.tag], ['main', MAIN_CLI, row.main ?? row.tag]]) {
        for (const [command, args] of (row.commands ?? COMMANDS).entries()) {
          await rowTest.test(`${cliName} ${args.join(' ')}`, async () => {
            const name = `case-${index}-${cliName}-${command}`;
            const cwd = row.link?.sibling ? path.join(root, name, 'current') : path.join(root, name);
            if (row.interruptBase) await interruptLegacy(name, baseCli, 'before');
            else fs.cpSync(row.seed, cwd, { recursive: true });
            const launcher = path.join(cwd, LAUNCHER);
            const manifest = path.join(cwd, MANIFEST);
            const receipt = path.join(cwd, RECEIPT);
            const marker = path.join(cwd, MARKER);

            if (row.launcher === 'modified') fs.appendFileSync(launcher, '// consumer edit\n');
            else if (row.launcher) fs.unlinkSync(launcher);
            if (row.manifest === 'unknown') {
              const value = json(manifest);
              value.runtimeHelpers['bin/gsdd.mjs'] = 'f'.repeat(64);
              writeJson(manifest, value);
            }
            if (row.manifest === 'predates') writeJson(manifest, { ...json(manifest), generatedAt: '2000-01-01T00:00:00.000Z' });
            if (row.manifest === 'symlink') {
              fs.renameSync(manifest, path.join(cwd, '.work', 'manifest-target.json'));
              fs.symlinkSync('manifest-target.json', manifest, 'file');
            }
            const linkTarget = row.link && linkHistoricalManifest(cwd, row.link);
            const standalone = row.marker === 'standalone' && fs.readFileSync(path.join(marker, 'record.json'));
            if (row.marker) fs.rmSync(marker, { recursive: true, force: true });
            if (standalone) fs.writeFileSync(marker, standalone);
            if (row.marker === 'text') fs.writeFileSync(marker, 'unrelated consumer text\n');
            if (row.marker === 'empty') fs.mkdirSync(marker);
            if (row.marker === 'file') writeJson(marker, { ...completeReceipt, status: 'pending' });
            if (row.marker === 'other') writeJson(marker, { ...completeReceipt, status: 'pending', pre_migration_tree_sha256: 'a'.repeat(64) });
            if (row.changedLegacy) fs.writeFileSync(path.join(cwd, '.planning', 'changed.txt'), 'consumer edit\n');
            if (row.retainedBackup) {
              const retained = path.join(cwd, '.workspine-recovery-retained');
              fs.mkdirSync(retained);
              fs.writeFileSync(path.join(retained, 'backup'), 'preserve\n');
            }

            const before = snapshot(cwd);
            const beforeBackups = backups(cwd);
            const beforeMarker = snapshot(marker);
            const beforeReceipt = fs.existsSync(receipt) && json(receipt);
            const beforeTarget = linkTarget && snapshot(linkTarget);
            const deny = row.deny && command !== 0;
            const hook = deny ? renameHook(RECEIPT, 'deny', 'complete') : row.unreadable ? denyMarkerRead() : row.hook;
            const result = await cli(entry, args, cwd, hook);
            if (linkTarget) assert.deepEqual(snapshot(linkTarget), beforeTarget);
            const outcome = expected[command];
            if (outcome === 'migrate' || outcome === 'migrate-from-health') {
              if (outcome === 'migrate-from-health') {
                expectStatus(result, 1);
                assert.deepEqual(snapshot(cwd), before);
                const health = JSON.parse(result.output);
                const fix = health.errors.find(({ id }) => id === 'E1').fix;
                const repairCommand = /Run `npx -y workspine (init --migrate)`/.exec(fix);
                assert.ok(repairCommand, fix);
                if (cliName === 'main' && beforeMarker) {
                  assert.match(health.warnings.find(({ id }) => id === 'W13').fix, /setup --migrate --yes/);
                }
                expectStatus(await cli(entry, repairCommand[1].split(' '), cwd), 0);
              } else {
                expectStatus(result, 0);
              }
              assert.equal(snapshot(path.join(cwd, '.planning')), null);
              assert.deepEqual(snapshot(marker), cliName === 'main' ? null : beforeMarker);
              assert.equal(json(receipt).status, cliName === 'main' ? 'complete' : undefined);
              assert.deepEqual(fs.readFileSync(path.join(cwd, '.work', 'consumer.bin')), CANARY);
              assert.equal(hash(launcher), json(manifest).runtimeHelpers['bin/gsdd.mjs']);
              return;
            }
            if (outcome === 'health-gap') {
              expectStatus(result, 0);
              assert.deepEqual(snapshot(cwd), before);
              const warning = JSON.parse(result.output).warnings.find(({ id }) => id === 'W13');
              if (cliName === 'main') {
                assert.match(warning.message, /Incomplete legacy migration/);
                assert.match(warning.fix, /npx -y workspine init/);
              } else {
                assert.equal(warning, undefined);
              }
              return;
            }
            if (outcome === 'repair-guidance' || outcome === 'ownership-refusal') {
              expectStatus(result, 1);
              assert.doesNotMatch(result.output, /state already exists|Setup complete|Repository update complete/);
              assert.deepEqual(snapshot(cwd), before);
              if (outcome === 'ownership-refusal') {
                assert.match(result.output, /generation manifest ownership is missing or corrupt/);
                return;
              }
              assert.match(result.output, /Incomplete legacy migration.*npx -y workspine init/);
              expectStatus(await cli(entry, ['init'], cwd), 0);
            } else {
              expectStatus(result, outcome === 'refuse' ? 1 : 0);
            }
            if (outcome === 'refuse') {
              assert.doesNotMatch(result.output, /state already exists|Setup complete|Repository update complete/);
              if (cliName === 'main') assert.match(result.output, /A previous migration to \.work\/ did not finish/);
              if (deny) assert.match(result.output, /Injected receipt replacement denial/);
              assert.deepEqual(snapshot(cwd), before);
              return;
            }

            assert.deepEqual(fs.readFileSync(path.join(cwd, '.work', 'consumer.bin')), CANARY);
            if (row.manifest === 'symlink') {
              assert.equal(hash(path.join(cwd, '.work', 'manifest-target.json')), hash(path.join(row.seed, MANIFEST)));
            }
            assert.deepEqual(backups(cwd), beforeBackups);
            if (cliName === 'main' && row.removeMarker) {
              assert.equal(snapshot(marker), null);
              assert.match(result.output, /Removed stale migration record/);
            } else {
              assert.deepEqual(snapshot(marker), beforeMarker);
              if (cliName === 'main' && row.report) assert.match(result.output, /Preserv\w* .*\.workspine-migration-pending\.json/i);
            }
            if (outcome === 'keep') {
              assert.match(result.output, /state already exists/);
              if (cliName === 'main' && row.removeMarker) delete before[MARKER];
              assert.deepEqual(snapshot(cwd), before);
            } else {
              assert.equal(hash(launcher), json(manifest).runtimeHelpers['bin/gsdd.mjs']);
              if (outcome === 'repair' || outcome === 'repair-guidance') {
                assert.match(fs.readFileSync(launcher, 'utf8'), /Usage: node \.work\/bin\/gsdd\.mjs /);
                assert.equal(snapshot(receipt), null);
              } else if (cliName === 'main') {
                assert.deepEqual(json(receipt), { ...beforeReceipt, status: 'complete' });
              }
            }
          });
        }
      }
    });

  await Promise.all(rows.map(runRow));
  await runRow({
    name: 'base stops before moving an intact v0.27.0 workspace and leaves only record.json',
    interruptBase: true, commands: [MIGRATE, ['init', '--migrate']], tag: ['migrate', 'migrate'],
    main: process.platform === 'linux' ? undefined : refuse,
  }, rows.length);

  await t.test('a live base migration and its live retry both keep exclusive ownership', { skip: process.platform !== 'linux' }, async () => {
    const cwd = path.join(root, 'live-base');
    fs.cpSync(legacySeed, cwd, { recursive: true });
    await withPausedMigration(cwd, async () => {
      assert.deepEqual(fs.readdirSync(path.join(cwd, MARKER)), ['record.json']);
      const before = snapshot(cwd);
      for (const args of [MIGRATE, ['init', '--migrate']]) {
        const retry = await cli(MAIN_CLI, args, cwd);
        expectStatus(retry, 1);
        assert.match(retry.output, /restore a pre-migration backup/);
        assert.deepEqual(snapshot(cwd), before);
      }
    }, baseCli);
    const otherCwd = path.join(root, 'other-live-base');
    fs.cpSync(legacySeed, otherCwd, { recursive: true });
    const checkClaim = async () => {
      const marker = path.join(cwd, MARKER);
      const [owner, ...otherEntries] = fs.readdirSync(marker);
      assert.match(owner, /^owner-/);
      assert.deepEqual(otherEntries, []);
      assert.equal(json(path.join(marker, owner)).status, 'pending');
      const before = snapshot(cwd);
      const retry = await cli(MAIN_CLI, MIGRATE, cwd);
      expectStatus(retry, 1);
      assert.match(retry.output, /restore a pre-migration backup/);
      assert.deepEqual(snapshot(cwd), before);
    };
    await withPausedMigration(otherCwd, () => withPausedMigration(cwd, checkClaim),
      baseCli, [...MIGRATE, '--workspace-root', otherCwd]);
    expectStatus(await cli(MAIN_CLI, MIGRATE, cwd), 0);
    assert.equal(snapshot(path.join(cwd, MARKER)), null);
    assert.deepEqual(fs.readFileSync(path.join(cwd, '.work', 'consumer.bin')), CANARY);
  });

  await t.test('a live migration and a live retry both keep exclusive ownership before the rename', async () => {
    const cwd = path.join(root, 'live-owner');
    fs.cpSync(legacySeed, cwd, { recursive: true });
    for (let attempt = 0; attempt < 2; attempt++) {
      await withPausedMigration(cwd, async () => {
        const before = snapshot(cwd);
        const retry = await cli(MAIN_CLI, MIGRATE, cwd);
        expectStatus(retry, 1);
        assert.match(retry.output, /A previous migration to \.work\/ did not finish/);
        assert.deepEqual(snapshot(cwd), before);
      });
    }
    expectStatus(await cli(MAIN_CLI, MIGRATE, cwd), 0);
    assert.equal(snapshot(path.join(cwd, MARKER)), null);
    assert.deepEqual(fs.readFileSync(path.join(cwd, '.work', 'consumer.bin')), CANARY);
  });
});
