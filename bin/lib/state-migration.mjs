import { createHash } from 'crypto';
import { closeSync, fsyncSync, lstatSync, openSync, readFileSync, readdirSync, renameSync, unlinkSync, writeFileSync } from 'fs';
import { join, relative } from 'path';
import { writeFileAtomic } from './atomic-write.mjs';
import { readManifest } from './manifest.mjs';
import { LEGACY_SIGNATURE, resolveStateDir } from './state-dir.mjs';

const RECEIPT_NAME = 'migration-receipt.json';
const PENDING_RECORD_NAME = '.workspine-migration-pending.json';
export const MIGRATION_RECOVERY_REFUSAL = 'A previous migration to .work/ did not finish or has retained recovery files. No files were written. Run `npx -y workspine health` to inspect the state before retrying.';

function normalizedRelative(root, filePath) {
  return relative(root, filePath).replace(/\\/g, '/');
}

function formatReceipt(receipt) {
  return `${JSON.stringify(receipt, null, 2)}\n`;
}

function collectEntries(root, directory = root, entries = []) {
  const children = readdirSync(directory, { withFileTypes: true })
    .sort((left, right) => left.name.localeCompare(right.name, 'en'));
  for (const child of children) {
    const filePath = join(directory, child.name);
    const stat = lstatSync(filePath);
    if (stat.isSymbolicLink()) throw new Error(`Refusing linked legacy entry: ${normalizedRelative(root, filePath)}`);
    const entryPath = normalizedRelative(root, filePath);
    if (stat.isDirectory()) {
      entries.push({ path: `${entryPath}/`, type: 'directory' });
      collectEntries(root, filePath, entries);
    } else if (stat.isFile()) {
      const bytes = readFileSync(filePath);
      entries.push({
        path: entryPath,
        type: 'file',
        size: bytes.length,
        sha256: createHash('sha256').update(bytes).digest('hex'),
      });
    } else {
      throw new Error(`Refusing unsupported legacy entry: ${entryPath}`);
    }
  }
  return entries;
}

export function digestLegacyTree(legacyDir) {
  const entries = collectEntries(legacyDir);
  const digestInput = entries.map((entry) => JSON.stringify(entry)).join('\n');
  return {
    entryCount: entries.length,
    sha256: createHash('sha256').update(digestInput).digest('hex'),
    entries,
  };
}

function hasUnfinishedReceipt(workDir) {
  const receiptPath = join(workDir, RECEIPT_NAME);
  try {
    if (!lstatSync(workDir, { throwIfNoEntry: false })?.isDirectory()) return false;
    const receiptStat = lstatSync(receiptPath, { throwIfNoEntry: false });
    if (!receiptStat) return false;
    if (!receiptStat.isFile()) return true;

    const receipt = JSON.parse(readFileSync(receiptPath, 'utf8'));
    if (receipt?.schema_version !== 1 || receipt.signature !== LEGACY_SIGNATURE) return true;
    if (receipt.status !== undefined) return receipt.status !== 'complete';

    // Older receipts have no status. A manifest-owned launcher generated for
    // .work is evidence of the final generation pass, unlike a legacy timestamp.
    const helper = 'bin/gsdd.mjs';
    const expectedHash = readManifest(workDir)?.runtimeHelpers?.[helper];
    if (typeof expectedHash !== 'string') return true;
    const helperPath = join(workDir, helper);
    if (!lstatSync(join(workDir, 'bin')).isDirectory() || !lstatSync(helperPath).isFile()) return true;
    const bytes = readFileSync(helperPath);
    if (!bytes.includes('Usage: node .work/bin/gsdd.mjs ')) return true;
    if (createHash('sha256').update(bytes).digest('hex') === expectedHash) return false;
    // Latin-1 preserves every byte except the CRs removed from CRLF pairs.
    const normalized = bytes.toString('latin1').replace(/\r\n/g, '\n');
    return createHash('sha256').update(normalized, 'latin1').digest('hex') !== expectedHash;
  } catch {
    return true;
  }
}

export function findPendingMigrationRecord(state) {
  try {
    if (lstatSync(join(state.root, PENDING_RECORD_NAME), { throwIfNoEntry: false })) return PENDING_RECORD_NAME;
  } catch {
    return PENDING_RECORD_NAME;
  }
  return hasUnfinishedReceipt(state.dir) ? `${state.name}/${RECEIPT_NAME}` : null;
}

export function migrateLegacyState(root, {
  now = new Date(),
  rename = renameSync,
  writeReceipt = writeFileAtomic,
} = {}) {
  const state = resolveStateDir(root);
  if (state.status !== 'legacy_migratable' || state.signature !== LEGACY_SIGNATURE) {
    throw new Error(`Legacy state is not migratable (${state.status}${state.reason ? `: ${state.reason}` : ''}).`);
  }

  const originalRoot = lstatSync(state.legacyDir);
  const digest = digestLegacyTree(state.legacyDir);
  const receipt = {
    schema_version: 1,
    status: 'pending',
    signature: LEGACY_SIGNATURE,
    source: '.planning',
    destination: '.work',
    detected_init_version: state.detectedInitVersion,
    pre_migration_entry_count: digest.entryCount,
    pre_migration_tree_sha256: digest.sha256,
    migrated_at: now.toISOString(),
    method: 'same-parent-rename',
  };
  const receiptPath = join(state.dir, RECEIPT_NAME);
  const pendingPath = join(state.root, PENDING_RECORD_NAME);
  const releasePendingRecord = () => unlinkSync(pendingPath);

  // Keep the exclusive record outside both roots through the move and rollback.
  const fd = openSync(pendingPath, 'wx', 0o600);
  let moved = false;
  try {
    try {
      writeFileSync(fd, formatReceipt(receipt));
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    const activeLegacy = lstatSync(state.legacyDir, { throwIfNoEntry: false });
    if (!activeLegacy?.isDirectory() || activeLegacy.dev !== originalRoot.dev || activeLegacy.ino !== originalRoot.ino
      || lstatSync(state.dir, { throwIfNoEntry: false })) {
      throw new Error('Migration refused because the planning roots changed before the move.');
    }
    rename(state.legacyDir, state.dir);
    moved = true;
    try {
      writeReceipt(receiptPath, formatReceipt(receipt));
    } catch (error) {
      try {
        rename(state.dir, state.legacyDir);
        moved = false;
      } catch (rollbackError) {
        throw new AggregateError([error, rollbackError], `${String(error?.message ?? error)}\nCould not restore .planning/: ${String(rollbackError?.message ?? rollbackError)}`);
      }
      throw error;
    }
  } catch (error) {
    if (!moved) {
      try {
        releasePendingRecord();
      } catch (cleanupError) {
        throw new AggregateError([error, cleanupError], `${String(error?.message ?? error)}\nCould not remove the pending migration record: ${String(cleanupError?.message ?? cleanupError)}`);
      }
    }
    throw error;
  }

  function assertUnchanged(action) {
    const activeRoot = lstatSync(state.dir, { throwIfNoEntry: false });
    const receiptStat = lstatSync(receiptPath, { throwIfNoEntry: false });
    if (!activeRoot?.isDirectory() || activeRoot.dev !== originalRoot.dev || activeRoot.ino !== originalRoot.ino
      || lstatSync(state.legacyDir, { throwIfNoEntry: false }) || !receiptStat?.isFile()
      || readFileSync(receiptPath, 'utf8') !== formatReceipt(receipt)) {
      throw new Error(`Migration ${action} refused because the planning roots or receipt changed.`);
    }
  }

  return {
    receipt,
    receiptPath,
    releasePendingRecord,
    complete() {
      assertUnchanged('completion');
      writeReceipt(receiptPath, formatReceipt({ ...receipt, status: 'complete' }));
    },
    rollback(restoreWrites) {
      assertUnchanged('rollback');
      restoreWrites();
      unlinkSync(receiptPath);
      try {
        rename(state.dir, state.legacyDir);
      } catch (error) {
        try {
          writeReceipt(receiptPath, formatReceipt(receipt));
        } catch (receiptError) {
          throw new AggregateError([error, receiptError], `${String(error?.message ?? error)}\n${String(receiptError?.message ?? receiptError)}`);
        }
        throw error;
      }
    },
  };
}
