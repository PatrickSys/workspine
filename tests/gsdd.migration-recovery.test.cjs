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

async function migrationJournalFixture(t) {
  const { writeFileAtomic } = await import('../bin/lib/atomic-write.mjs');
  const { createMigrationWriteJournal, writeFileSync } = await import('../bin/lib/migration-writes.mjs');
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'workspine-journal-write-'));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  const receipt = { migrated_at: 'test', pre_migration_tree_sha256: 'test' };
  const openJournal = () => {
    const journal = createMigrationWriteJournal(cwd, writeFileAtomic);
    journal.attach(receipt);
    return journal;
  };
  return { cwd, openJournal, writeFileSync };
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
        fs.writeSync(1, 'paused at migration checkpoint');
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

function legacyProbeHook(pause = false) {
  return importHook(`
    import fs from 'node:fs';
    import { syncBuiltinESMExports } from 'node:module';
    import { resolve } from 'node:path';
    const { mkdtempSync } = fs;
    fs.mkdtempSync = (prefix, ...args) => {
      const directory = mkdtempSync(prefix, ...args);
      if (prefix === resolve('.workspine-recovery-')) {
        if (${pause}) {
          fs.writeSync(1, 'paused at migration checkpoint');
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 30_000);
          process.exit(74);
        }
        process.exit(73);
      }
      return directory;
    };
    syncBuiltinESMExports();
  `);
}

async function withPausedMigration(cwd, whilePaused, entry = MAIN_CLI, args = MIGRATE, hook = renameHook('.work', 'pause')) {
  let child;
  const paused = new Promise((resolve, reject) => {
    child = execFile(process.execPath, [entry, ...args], childOptions(cwd, hook), (error) => {
      reject(error ?? new Error('Migration exited before reaching the rename.'));
    });
    let output = '';
    child.stdout.on('data', (data) => {
      output += data;
      if (output.includes('paused at migration checkpoint')) resolve();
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

test('migration commands agree when an empty legacy probe cannot be verified', async (t) => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'workspine-unverified-probe-'));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  fs.mkdirSync(path.join(cwd, '.planning'));
  writeJson(path.join(cwd, '.planning', 'config.json'), { initVersion: 'v1.1' });
  fs.mkdtempSync(path.join(cwd, '.workspine-recovery-'));
  const before = snapshot(cwd);
  const hook = importHook("Object.defineProperty(process, 'platform', { value: 'win32' });");
  const guidance = /Stop any running migration, preserve this workspace, and restore a pre-migration backup/;

  for (const args of [MIGRATE, HEALTH, ['init', '--migrate']]) {
    await t.test(args.join(' '), async () => {
      const result = await cli(MAIN_CLI, args, cwd, hook);
      expectStatus(result, 1);
      if (args === HEALTH) {
        const { errors } = JSON.parse(result.output);
        assert.match(errors.find(({ id }) => id === 'E1').fix, guidance);
        assert.doesNotMatch(result.output, /workspine init --migrate/);
      } else {
        assert.match(result.output, guidance);
      }
      assert.deepEqual(snapshot(cwd), before);
    });
  }
});

test('a journaled exclusive write preserves an existing destination', async (t) => {
  const { writeFileAtomic } = await import('../bin/lib/atomic-write.mjs');
  const { createMigrationWriteJournal, writeFileSync } = await import('../bin/lib/migration-writes.mjs');
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'workspine-exclusive-write-'));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  const launcher = path.join(cwd, LAUNCHER);
  fs.mkdirSync(path.dirname(launcher), { recursive: true });
  fs.writeFileSync(launcher, 'original');
  const journal = createMigrationWriteJournal(cwd, writeFileAtomic);
  journal.attach({ migrated_at: 'test', pre_migration_tree_sha256: 'test' });

  assert.throws(() => journal.run(() => writeFileSync(launcher, 'new', { flag: 'wx' })), { code: 'EEXIST' });
  assert.equal(fs.readFileSync(launcher, 'utf8'), 'original');
  const newPath = path.join(path.dirname(launcher), 'new.mjs');
  journal.run(() => writeFileSync(newPath, '6e6577', { flag: 'wx', encoding: 'hex' }));
  assert.equal(fs.readFileSync(newPath, 'utf8'), 'new');
  journal.restore();
  assert.equal(fs.existsSync(newPath), false);
  assert.equal(fs.readFileSync(launcher, 'utf8'), 'original');
});

test('a journaled write records the requested encoding', async (t) => {
  const { cwd, openJournal, writeFileSync } = await migrationJournalFixture(t);
  fs.mkdirSync(path.join(cwd, '.work'));
  const hex = path.join(cwd, '.work', 'new.mjs');
  const base64 = path.join(cwd, '.work', 'other.mjs');
  openJournal().run(() => {
    writeFileSync(hex, '6e6577', { encoding: 'hex' });
    writeFileSync(base64, 'b3RoZXI=', 'base64');
  });
  assert.deepEqual(fs.readFileSync(hex), Buffer.from('new'));
  assert.deepEqual(fs.readFileSync(base64), Buffer.from('other'));

  const interrupted = openJournal();
  interrupted.loadInterrupted();
  interrupted.restore();
  assert.equal(fs.existsSync(hex), false);
  assert.equal(fs.existsSync(base64), false);
});

test('a journaled append keeps existing gitignore rules after finishing', async (t) => {
  const { cwd, openJournal, writeFileSync } = await migrationJournalFixture(t);
  const target = path.join(cwd, '.gitignore');
  const original = 'node_modules/\n';
  const addition = '.work/.local/\n';
  const flags = ['a', 'sa+', fs.constants.O_APPEND | fs.constants.O_WRONLY];
  for (const flag of flags) {
    fs.writeFileSync(target, original);
    const journal = openJournal();
    journal.run(() => writeFileSync(target, addition, { flag }));
    openJournal().loadInterrupted();
    journal.finish();
    assert.equal(fs.readFileSync(target, 'utf8'), original + addition);
  }
});

test('a journaled non-truncating write keeps the untouched suffix', async (t) => {
  const { cwd, openJournal, writeFileSync } = await migrationJournalFixture(t);
  const target = path.join(cwd, 'goal.md');
  const missing = path.join(cwd, 'missing.md');
  fs.writeFileSync(target, 'original');
  const journal = openJournal();
  journal.run(() => {
    assert.throws(() => writeFileSync(missing, 'new', { flag: 'r+' }), { code: 'ENOENT' });
    writeFileSync(target, 'new', { flag: 'r+' });
  });
  journal.finish();
  assert.equal(fs.readFileSync(target, 'utf8'), 'newginal');
  assert.equal(fs.existsSync(missing), false);
});

test('a journaled copy preserves a destination excluded by the filter', async (t) => {
  const { cpSync } = await import('../bin/lib/migration-writes.mjs');
  const { cwd, openJournal } = await migrationJournalFixture(t);
  const source = path.join(cwd, 'template.md');
  const target = path.join(cwd, 'goal.md');
  fs.writeFileSync(source, 'new');
  fs.writeFileSync(target, 'original');
  const journal = openJournal();
  journal.run(() => cpSync(source, target, {
    filter(from, to) {
      assert.equal(from, source);
      assert.equal(to, target);
      return false;
    },
  }));
  journal.finish();
  assert.equal(fs.readFileSync(target, 'utf8'), 'original');
});

test('a journaled copy honors no-overwrite options', async (t) => {
  const { cpSync } = await import('../bin/lib/migration-writes.mjs');
  const { cwd, openJournal } = await migrationJournalFixture(t);
  const source = path.join(cwd, 'template.md');
  const target = path.join(cwd, 'goal.md');
  fs.writeFileSync(source, 'new');
  fs.writeFileSync(target, 'original');
  const journal = openJournal();
  assert.throws(() => journal.run(() => cpSync(source, target, {
    force: false, errorOnExist: true,
  })), { code: 'ERR_FS_CP_EEXIST' });
  journal.run(() => cpSync(source, target, { force: false }));
  assert.equal(fs.readFileSync(target, 'utf8'), 'original');
  assert.equal(journal.recoveryDirectory, null);

  fs.unlinkSync(target);
  journal.run(() => cpSync(source, target, { force: false, errorOnExist: true }));
  journal.finish();
  assert.equal(fs.readFileSync(target, 'utf8'), 'new');
});

test('a journaled write honors private creation modes and umask', { skip: process.platform === 'win32' }, async (t) => {
  const { cwd, openJournal, writeFileSync } = await migrationJournalFixture(t);
  fs.chmodSync(cwd, 0o755);
  const goal = path.join(cwd, 'goal.md');
  const gitignore = path.join(cwd, '.gitignore');
  const journal = openJournal();
  const previousUmask = process.umask(0o022);
  try {
    journal.run(() => writeFileSync(goal, 'private draft', { mode: 0o600 }));
    assert.equal(fs.statSync(goal).mode & 0o777, 0o600);
    journal.run(() => writeFileSync(goal, 'revised draft', { mode: 0o644 }));
    assert.equal(fs.statSync(goal).mode & 0o777, 0o600);

    process.umask(0o077);
    journal.run(() => writeFileSync(gitignore, 'local/\n', { mode: 0o666 }));
    assert.equal(fs.statSync(gitignore).mode & 0o777, 0o600);
    journal.finish();
    assert.equal(fs.readFileSync(goal, 'utf8'), 'revised draft');
  } finally {
    process.umask(previousUmask);
  }
});

test('retry restores a torn legacy gitignore write only for a verified prefix', async (t) => {
  const { writeFileAtomic } = await import('../bin/lib/atomic-write.mjs');
  const { createMigrationWriteJournal, withMigrationWrite } = await import('../bin/lib/migration-writes.mjs');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'workspine-gitignore-retry-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const original = 'node_modules/\n';
  for (const commitDocs of [true, false]) {
    const cwd = path.join(root, `partial-gitignore-${commitDocs}`);
    fs.mkdirSync(path.join(cwd, '.planning'), { recursive: true });
    writeJson(path.join(cwd, '.planning', 'config.json'), { initVersion: 'v1.1', commitDocs });
    const gitignore = path.join(cwd, '.gitignore');
    fs.writeFileSync(gitignore, original);
    expectStatus(await cli(MAIN_CLI, MIGRATE, cwd, renameHook(RECEIPT, 'after', 'pending')), 73);
    const journal = createMigrationWriteJournal(cwd, writeFileAtomic);
    journal.attach(json(path.join(cwd, RECEIPT)));
    const first = `${original}.work/\n`;
    const output = `${commitDocs ? original : first}.work/.local/\n`;
    const partial = 'node_';
    const legacyWrite = (expected, bytes) =>
      withMigrationWrite(gitignore, () => fs.writeFileSync(gitignore, bytes), {
        expected: () => createHash('sha256').update(expected).digest('hex'),
      });
    journal.run(() => {
      if (!commitDocs) legacyWrite(first, first);
      legacyWrite(output, partial);
    });
    assert.equal(fs.readFileSync(path.join(journal.recoveryDirectory, 'files', '.gitignore'), 'utf8'), original);

    fs.writeFileSync(gitignore, 'user_');
    const before = snapshot(cwd);
    const refused = await cli(MAIN_CLI, MIGRATE, cwd);
    expectStatus(refused, 1);
    assert.match(refused.output, /Migration output changed after interruption: \.gitignore/);
    assert.deepEqual(snapshot(cwd), before);

    fs.writeFileSync(gitignore, partial);
    expectStatus(await cli(MAIN_CLI, MIGRATE, cwd), 0);
    assert.equal(fs.readFileSync(gitignore, 'utf8'), output);
    assert.equal(json(path.join(cwd, RECEIPT)).status, 'complete');
  }
});

test('a retry preserves unrelated bytes at a completed write’s temporary path', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'workspine-scratch-retry-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const legacySource = path.join(root, 'legacy-source');
  expectStatus(await run('git', ['clone', '--shared', '--quiet', '--branch', 'v0.27.0', REPO, legacySource], root), 0);
  const cwd = path.join(root, 'workspace');
  fs.mkdirSync(cwd);
  expectStatus(await cli(path.join(legacySource, 'bin', 'gsdd.mjs'), ['init', '--auto', '--tools', 'agents'], cwd), 0);
  expectStatus(await cli(MAIN_CLI, MIGRATE, cwd, renameHook(MANIFEST, 'after')), 73);
  const [recovery] = Object.keys(backups(cwd));
  const transaction = recovery.slice('.workspine-recovery-'.length);
  const scratch = path.join(cwd, '.work', 'bin', `.gsdd.mjs.${transaction}.migration-tmp`);
  fs.writeFileSync(scratch, 'my notes\n', { flag: 'wx' });
  const before = snapshot(cwd);
  const retry = await cli(MAIN_CLI, MIGRATE, cwd);
  expectStatus(retry, 1);
  assert.match(retry.output, /Migration output changed after interruption: .*\.gsdd\.mjs\..*\.migration-tmp/);
  assert.deepEqual(snapshot(cwd), before);
});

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

  const [releaseBeforeRename, mainBeforeRename, releaseAfterRename, baseBeforeRename, releaseAfterReceipt, releaseDuringRefresh] = await Promise.all([
    interruptLegacy('release-before-rename', releaseCli, 'before'),
    interruptLegacy('main-before-rename', MAIN_CLI, 'before'),
    interruptLegacy('release-after-rename', releaseCli, 'after'),
    interruptLegacy('base-before-rename', baseCli, 'before'),
    (async () => {
      const workspace = path.join(root, 'release-after-receipt');
      fs.cpSync(legacySeed, workspace, { recursive: true });
      expectStatus(await cli(releaseCli, MIGRATE, workspace, renameHook(RECEIPT, 'after')), 73);
      return workspace;
    })(),
    (async () => {
      const workspace = path.join(root, 'release-during-refresh');
      fs.cpSync(legacySeed, workspace, { recursive: true });
      const template = '.work/templates/delegates/approach-explorer.md';
      expectStatus(await cli(releaseCli, MIGRATE, workspace, renameHook(template, 'after')), 73);
      assert.notEqual(snapshot(path.join(workspace, template)), snapshot(path.join(legacySeed, template.replace('.work/', '.planning/'))));
      assert.ok(Object.keys(backups(workspace)).length > 0);
      return workspace;
    })(),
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
  const { 'migration-receipt.json': statuslessReceipt, ...releaseMoved } = snapshot(path.join(releaseAfterReceipt, '.work'));
  assert.ok(statuslessReceipt);
  assert.equal(json(path.join(releaseAfterReceipt, RECEIPT)).status, undefined);
  assert.equal(snapshot(path.join(releaseAfterReceipt, '.planning')), null);
  assert.deepEqual(releaseMoved, legacyBefore['.planning']);
  const releaseProbe = path.join(root, 'release-storage-probe');
  fs.cpSync(legacySeed, releaseProbe, { recursive: true });
  expectStatus(await cli(releaseCli, MIGRATE, releaseProbe, legacyProbeHook()), 73);
  const probeDirectories = backups(releaseProbe);
  assert.deepEqual(Object.values(probeDirectories), [{}]);
  assert.deepEqual(snapshot(path.join(releaseProbe, '.planning')), legacyBefore['.planning']);
  assert.equal(snapshot(path.join(releaseProbe, MARKER)), null);
  assert.equal(snapshot(path.join(releaseProbe, '.work')), null);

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
      name: 'v0.36.0 stops before moving state and leaves an empty storage probe',
      seed: releaseProbe, commands: [MIGRATE, ['init', '--migrate']], tag: ['migrate', 'migrate'],
      main: process.platform === 'linux' ? undefined : refuse, removeProbe: true,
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
      tag: ['migrate', 'migrate'], main: process.platform === 'linux' ? undefined : refuse,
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
    {
      name: 'v0.36.0 stops immediately after publishing its statusless receipt',
      seed: releaseAfterReceipt, commands: [MIGRATE, ['init']],
      tag: ['refuse', 'receipt-repair'],
      main: ['receipt-repair-guidance', 'receipt-repair'],
    },
    {
      name: 'v0.36.0 stops after replacing its first template and retains a backup',
      seed: releaseDuringRefresh, commands: [MIGRATE, ['init']],
      tag: ['refuse', 'receipt-repair'],
      main: ['receipt-repair-guidance', 'receipt-repair'],
    },
    {
      name: 'statusless v0.36.0 receipt repair preserves an unowned adapter',
      seed: releaseAfterReceipt, commands: [['init']],
      consumerAdapter: true, tag: ['adapter-refusal'],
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
            if (row.removeProbe) {
              // cpSync recreates directories with the default mode.
              for (const probe of Object.keys(probeDirectories)) {
                fs.chmodSync(path.join(cwd, probe), fs.statSync(path.join(row.seed, probe)).mode);
              }
            }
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
            if (row.consumerAdapter) {
              const skill = path.join(cwd, '.agents', 'skills', 'work-new-project', 'SKILL.md');
              fs.mkdirSync(path.dirname(skill), { recursive: true });
              fs.writeFileSync(skill, 'consumer edit\n');
            }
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
              if (row.removeProbe && cliName === 'main') {
                for (const probe of Object.keys(beforeBackups)) assert.equal(snapshot(path.join(cwd, probe)), null);
              }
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
            if (['repair-guidance', 'receipt-repair-guidance', 'ownership-refusal', 'adapter-refusal'].includes(outcome)) {
              expectStatus(result, 1);
              assert.doesNotMatch(result.output, /state already exists|Setup complete|Repository update complete/);
              assert.deepEqual(snapshot(cwd), before);
              if (outcome === 'ownership-refusal') {
                assert.match(result.output, /generation manifest ownership is missing or corrupt/);
                return;
              }
              if (outcome === 'adapter-refusal') {
                assert.match(result.output, /Refusing adapter update: .*work-new-project.*not generation-manifest-owned/);
                return;
              }
              const repair = /Incomplete legacy migration.*run `npx -y workspine (init)`/i.exec(result.output);
              assert.ok(repair, result.output);
              expectStatus(await cli(entry, [repair[1]], cwd), 0);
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
              } else if (outcome === 'receipt-repair' || outcome === 'receipt-repair-guidance') {
                assert.match(fs.readFileSync(launcher, 'utf8'), /Usage: node \.work\/bin\/gsdd\.mjs /);
                assert.deepEqual(json(receipt), cliName === 'main' ? { ...beforeReceipt, status: 'complete' } : beforeReceipt);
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

  await t.test('a live migration keeps its empty claim before owner publication', { skip: process.platform !== 'linux' }, async () => {
    const cwd = path.join(root, 'live-empty-claim');
    fs.cpSync(legacySeed, cwd, { recursive: true });
    const hook = importHook(`
      import fs from 'node:fs';
      import { syncBuiltinESMExports } from 'node:module';
      import { resolve } from 'node:path';
      const { mkdirSync } = fs;
      fs.mkdirSync = (target, options) => {
        const result = mkdirSync(target, options);
        if (target === resolve(${JSON.stringify(MARKER)})) {
          fs.writeSync(1, 'paused at migration checkpoint');
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 30_000);
          process.exit(74);
        }
        return result;
      };
      syncBuiltinESMExports();
    `);
    await withPausedMigration(cwd, async () => {
      assert.deepEqual(snapshot(path.join(cwd, MARKER)), {});
      const before = snapshot(cwd);
      for (const args of [MIGRATE, ['init', '--migrate']]) {
        const retry = await cli(MAIN_CLI, args, cwd);
        expectStatus(retry, 1);
        assert.match(retry.output, /A previous migration to \.work\/ did not finish/);
        assert.deepEqual(snapshot(cwd), before);
      }
    }, MAIN_CLI, MIGRATE, hook);
    expectStatus(await cli(MAIN_CLI, MIGRATE, cwd), 0);
    assert.equal(snapshot(path.join(cwd, MARKER)), null);
    assert.deepEqual(fs.readFileSync(path.join(cwd, '.work', 'consumer.bin')), CANARY);
  });

  await t.test('a live v0.36.0 migration keeps its empty storage probe', { skip: process.platform !== 'linux' }, async () => {
    const cwd = path.join(root, 'live-old-storage-probe');
    fs.cpSync(legacySeed, cwd, { recursive: true });
    await withPausedMigration(cwd, async () => {
      const before = snapshot(cwd);
      assert.deepEqual(Object.values(backups(cwd)), [{}]);
      for (const args of [MIGRATE, ['init', '--migrate']]) {
        const retry = await cli(MAIN_CLI, args, cwd);
        expectStatus(retry, 1);
        assert.match(retry.output, /A previous migration to \.work\/ did not finish/);
        assert.deepEqual(snapshot(cwd), before);
      }
      const health = await cli(MAIN_CLI, HEALTH, cwd);
      expectStatus(health, 1);
      assert.match(JSON.parse(health.output).errors.find(({ id }) => id === 'E1').fix, /Stop any running migration/);
      assert.deepEqual(snapshot(cwd), before);
    }, releaseCli, MIGRATE, legacyProbeHook(true));
    const before = snapshot(cwd);
    const health = await cli(MAIN_CLI, HEALTH, cwd);
    expectStatus(health, 1);
    assert.match(JSON.parse(health.output).warnings.find(({ id }) => id === 'W13').fix, /setup --migrate --yes/);
    assert.deepEqual(snapshot(cwd), before);
    expectStatus(await cli(MAIN_CLI, MIGRATE, cwd), 0);
    assert.deepEqual(backups(cwd), {});
    assert.deepEqual(fs.readFileSync(path.join(cwd, '.work', 'consumer.bin')), CANARY);
  });

  await t.test('retry restores a torn legacy launcher write only for a verified prefix', async () => {
    const { writeFileAtomic } = await import('../bin/lib/atomic-write.mjs');
    const { createMigrationWriteJournal, withMigrationWrite } = await import('../bin/lib/migration-writes.mjs');
    const { buildPlanningCliHelperEntries } = await import('../bin/lib/rendering.mjs');
    const { name, version } = json(path.join(REPO, 'package.json'));
    const helpers = buildPlanningCliHelperEntries({ packageName: name, packageVersion: version });
    const output = Buffer.from(helpers.find((entry) => entry.relativePath === 'bin/gsdd.mjs').content);
    const cwd = path.join(root, 'partial-launcher');
    fs.cpSync(legacySeed, cwd, { recursive: true });
    expectStatus(await cli(MAIN_CLI, MIGRATE, cwd, renameHook(RECEIPT, 'after', 'pending')), 73);
    const launcher = path.join(cwd, LAUNCHER);
    const original = fs.readFileSync(launcher);
    const journal = createMigrationWriteJournal(cwd, writeFileAtomic);
    journal.attach(json(path.join(cwd, RECEIPT)));
    // Reproduce the old non-atomic writer stopping after only part of its output.
    const partial = output.subarray(0, Math.floor(output.length / 2));
    journal.run(() => withMigrationWrite(launcher, () => fs.writeFileSync(launcher, partial), {
      expected: () => createHash('sha256').update(output).digest('hex'),
    }));
    assert.deepEqual(fs.readFileSync(launcher), partial);
    assert.deepEqual(fs.readFileSync(path.join(journal.recoveryDirectory, 'files', LAUNCHER)), original);

    const edited = Buffer.from(partial);
    edited[0] ^= 1;
    fs.writeFileSync(launcher, edited);
    const before = snapshot(cwd);
    const refused = await cli(MAIN_CLI, MIGRATE, cwd);
    expectStatus(refused, 1);
    assert.match(refused.output, /Migration output changed after interruption/);
    assert.deepEqual(snapshot(cwd), before);

    fs.writeFileSync(launcher, partial);
    expectStatus(await cli(MAIN_CLI, MIGRATE, cwd), 0);
    assert.deepEqual(fs.readFileSync(launcher), output);
    assert.equal(json(path.join(cwd, RECEIPT)).status, 'complete');
    const archive = fs.readdirSync(cwd).find((name) => name.startsWith('.workspine-migration-originals-'));
    assert.deepEqual(fs.readFileSync(path.join(cwd, archive, 'files', LAUNCHER)), original);
  });

  await t.test('retry discards a torn temporary launcher and keeps the original until rename', async () => {
    const cwd = path.join(root, 'partial-launcher-temp');
    fs.cpSync(legacySeed, cwd, { recursive: true });
    const original = fs.readFileSync(path.join(cwd, '.planning', 'bin', 'gsdd.mjs'));
    expectStatus(await cli(MAIN_CLI, MIGRATE, cwd, renameHook(LAUNCHER, 'before')), 73);
    const launcher = path.join(cwd, LAUNCHER);
    assert.deepEqual(fs.readFileSync(launcher), original);
    const [temp] = fs.readdirSync(path.dirname(launcher)).filter((name) => name.endsWith('.migration-tmp'));
    const scratch = path.join(path.dirname(launcher), temp);
    fs.truncateSync(scratch, 37);
    expectStatus(await cli(MAIN_CLI, MIGRATE, cwd), 0);
    assert.equal(fs.existsSync(scratch), false);
    assert.equal(hash(launcher), json(path.join(cwd, MANIFEST)).runtimeHelpers['bin/gsdd.mjs']);
  });

  await t.test('a retry preserves consumer edits to a generated destination', async () => {
    const cwd = path.join(root, 'edit-after-interruption');
    fs.cpSync(legacySeed, cwd, { recursive: true });
    expectStatus(await cli(MAIN_CLI, MIGRATE, cwd, renameHook(MANIFEST, 'after')), 73);
    fs.appendFileSync(path.join(cwd, LAUNCHER), '// consumer edit after interruption\n');
    const before = snapshot(cwd);
    const retry = await cli(MAIN_CLI, MIGRATE, cwd);
    expectStatus(retry, 1);
    assert.match(retry.output, /Migration output changed after interruption: .work\/bin\/gsdd\.mjs/);
    assert.deepEqual(snapshot(cwd), before);
  });

  await t.test('a retry can itself stop during an atomic restore', async () => {
    const cwd = path.join(root, 'second-interruption');
    fs.cpSync(legacySeed, cwd, { recursive: true });
    expectStatus(await cli(MAIN_CLI, MIGRATE, cwd, renameHook(MANIFEST, 'after')), 73);
    expectStatus(await cli(MAIN_CLI, MIGRATE, cwd, renameHook(LAUNCHER, 'before')), 73);
    expectStatus(await cli(MAIN_CLI, MIGRATE, cwd), 0);
    assert.equal(snapshot(path.join(cwd, MARKER)), null);
    assert.equal(json(path.join(cwd, RECEIPT)).status, 'complete');
    assert.equal(hash(path.join(cwd, LAUNCHER)), json(path.join(cwd, MANIFEST)).runtimeHelpers['bin/gsdd.mjs']);
    assert.deepEqual(fs.readFileSync(path.join(cwd, '.work', 'consumer.bin')), CANARY);
  });
});
