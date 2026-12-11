const { test, describe, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { pathToFileURL } = require('url');
const { createTempProject, cleanup } = require('./gsdd.helpers.cjs');

const MODULE = path.join(__dirname, '..', 'bin', 'lib', 'state-migration.mjs');

async function loadMigration() {
  return import(`${pathToFileURL(MODULE).href}?t=${Date.now()}-${Math.random()}`);
}

function writeLegacyTree(root) {
  const legacy = path.join(root, '.planning');
  fs.mkdirSync(path.join(legacy, 'nested', 'empty'), { recursive: true });
  fs.writeFileSync(path.join(legacy, 'config.json'), JSON.stringify({ initVersion: 'v1.1', keep: true }));
  fs.writeFileSync(path.join(legacy, 'nested', 'bytes.bin'), Buffer.from([0, 1, 2, 13, 10, 255]));
  return legacy;
}

function snapshot(root, relative = '') {
  return fs.readdirSync(path.join(root, relative), { withFileTypes: true })
    .sort((a, b) => a.name.localeCompare(b.name))
    .flatMap((entry) => {
      const child = path.join(relative, entry.name);
      return entry.isDirectory()
        ? [{ path: `${child.replace(/\\/g, '/')}/`, type: 'directory' }, ...snapshot(root, child)]
        : [{ path: child.replace(/\\/g, '/'), type: 'file', bytes: fs.readFileSync(path.join(root, child)).toString('base64') }];
    });
}

test('empty legacy probe recovery requires Linux and stopped-publisher evidence', async () => {
  const { decideMigrationRecovery } = await loadMigration();
  const state = { status: 'legacy_migratable' };
  const probe = { name: '.workspine-recovery-AbCdEf' };
  const directories = [probe.name];
  const confirmedStop = () => [probe];

  for (const platform of ['win32', 'darwin']) {
    assert.strictEqual(decideMigrationRecovery(state, {}, directories, {
      platform, findStoppedLegacyProbes: confirmedStop,
    }).action, 'refuse', platform);
  }
  assert.strictEqual(decideMigrationRecovery(state, {}, directories, {
    platform: 'linux', findStoppedLegacyProbes: () => [],
  }).action, 'refuse');
  assert.deepStrictEqual(decideMigrationRecovery(state, {}, directories, {
    platform: 'linux', findStoppedLegacyProbes: confirmedStop,
  }), { action: 'retry', staleProbes: [probe] });
  assert.strictEqual(decideMigrationRecovery(state, {}, [...directories, '.workspine-recovery-retained'], {
    platform: 'linux', findStoppedLegacyProbes: confirmedStop,
  }).action, 'refuse');
});

describe('same-parent legacy state migration', () => {
  let tmp;
  beforeEach(() => { tmp = createTempProject(); });
  afterEach(() => { cleanup(tmp); });

  test('rename preserves every pre-existing path and byte and writes the deterministic receipt', async () => {
    const { migrateLegacyState, digestLegacyTree } = await loadMigration();
    const legacy = writeLegacyTree(tmp);
    const before = snapshot(legacy);
    const digest = digestLegacyTree(legacy);
    const now = new Date('2026-08-11T10:11:12.000Z');

    const result = migrateLegacyState(tmp, { now });
    const work = path.join(tmp, '.work');
    assert.strictEqual(fs.existsSync(legacy), false);
    assert.deepStrictEqual(snapshot(work).filter((entry) => entry.path !== 'migration-receipt.json'), before);
    assert.deepStrictEqual(result.receipt, JSON.parse(fs.readFileSync(path.join(work, 'migration-receipt.json'), 'utf8')));
    assert.deepStrictEqual(result.receipt, {
      schema_version: 1,
      status: 'pending',
      signature: 'S2-config-v1',
      source: '.planning',
      destination: '.work',
      detected_init_version: 'v1.1',
      pre_migration_entry_count: digest.entryCount,
      pre_migration_tree_sha256: digest.sha256,
      migrated_at: now.toISOString(),
      method: 'same-parent-rename',
    });
  });

  for (const [kind, createMarker] of [
    ['an empty directory', (marker) => fs.mkdirSync(marker)],
    ['a directory with a live record', (marker) => {
      fs.mkdirSync(marker);
      fs.writeFileSync(path.join(marker, 'record.json'), '{"status":"pending"}');
    }],
    ['a pending file', (marker) => fs.writeFileSync(marker, '{"status":"pending"}')],
  ]) {
    test(`pending record publication refuses to replace ${kind}`, async () => {
      const { migrateLegacyState } = await loadMigration();
      writeLegacyTree(tmp);
      const marker = path.join(tmp, '.workspine-migration-pending.json');
      createMarker(marker);
      const before = snapshot(tmp);
      const original = fs.lstatSync(marker);

      assert.throws(() => migrateLegacyState(tmp), { code: 'EEXIST' });
      assert.strictEqual(fs.lstatSync(marker).ino, original.ino);
      assert.deepStrictEqual(snapshot(tmp), before);
    });
  }

  test('receipt failure rolls the rename back before any later write', async () => {
    const { migrateLegacyState } = await loadMigration();
    const legacy = writeLegacyTree(tmp);
    const before = snapshot(legacy);
    assert.throws(() => migrateLegacyState(tmp, {
      writeReceipt() {
        throw new Error('injected receipt failure');
      },
    }), /injected receipt failure/);
    assert.strictEqual(fs.existsSync(path.join(tmp, '.work')), false);
    assert.deepStrictEqual(snapshot(legacy), before);
  });

  test('receipt publication and rename rollback preserve both thrown strings', async () => {
    const { migrateLegacyState } = await loadMigration();
    const legacy = writeLegacyTree(tmp);
    assert.throws(() => migrateLegacyState(tmp, {
      writeReceipt() { throw 'injected receipt publication failure'; },
      rename(source, destination) {
        if (destination === legacy) throw 'injected tree rollback failure';
        fs.renameSync(source, destination);
      },
    }), {
      name: 'AggregateError',
      message: 'injected receipt publication failure\nCould not restore .planning/: injected tree rollback failure',
    });
  });

  test('rename rollback and receipt restoration preserve both thrown strings', async () => {
    const { migrateLegacyState } = await loadMigration();
    const legacy = writeLegacyTree(tmp);
    let receiptWrites = 0;
    const migration = migrateLegacyState(tmp, {
      writeReceipt(receiptPath, contents) {
        if (++receiptWrites === 2) throw 'injected receipt restoration failure';
        fs.writeFileSync(receiptPath, contents);
      },
      rename(source, destination) {
        if (destination === legacy) throw 'injected tree rollback failure';
        fs.renameSync(source, destination);
      },
    });
    assert.throws(() => migration.rollback(() => {}), {
      name: 'AggregateError',
      message: 'injected tree rollback failure\ninjected receipt restoration failure',
    });
  });

  test('failed atomic receipt publication cleans its temporary file and preserves a competing destination', async () => {
    const { migrateLegacyState } = await loadMigration();
    const { createAtomicFileWriter } = await import('../bin/lib/atomic-write.mjs');
    const legacy = writeLegacyTree(tmp);
    const before = snapshot(legacy);
    const receiptName = 'migration-receipt.json';
    const competingBytes = Buffer.from('{"competing":true}\n');
    const publicationError = new Error('injected receipt rename failure');
    const writeReceipt = createAtomicFileWriter({
      operations: {
        openSync: fs.openSync,
        writeFileSync: fs.writeFileSync,
        fsyncSync: fs.fsyncSync,
        closeSync: fs.closeSync,
        renameSync(_source, destination) {
          fs.writeFileSync(destination, competingBytes, { flag: 'wx' });
          throw publicationError;
        },
        unlinkSync: fs.unlinkSync,
      },
    });

    assert.throws(() => migrateLegacyState(tmp, { writeReceipt }), (error) => error === publicationError);
    assert.strictEqual(fs.existsSync(path.join(tmp, '.work')), false);
    assert.deepStrictEqual(fs.readFileSync(path.join(legacy, receiptName)), competingBytes);
    assert.deepStrictEqual(snapshot(legacy).filter((entry) => entry.path !== receiptName), before);
  });

  test('rename failure leaves the supported legacy tree untouched', async () => {
    const { migrateLegacyState } = await loadMigration();
    const legacy = writeLegacyTree(tmp);
    const before = snapshot(legacy);
    assert.throws(() => migrateLegacyState(tmp, {
      rename() { throw new Error('injected rename failure'); },
    }), /injected rename failure/);
    assert.strictEqual(fs.existsSync(path.join(tmp, '.work')), false);
    assert.deepStrictEqual(snapshot(legacy), before);
  });
});
