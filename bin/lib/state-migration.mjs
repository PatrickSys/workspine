import { createHash } from 'crypto';
import { lstatSync, mkdirSync, readFileSync, readdirSync, renameSync, rmdirSync, unlinkSync } from 'fs';
import { join, relative } from 'path';
import { isDeepStrictEqual } from 'util';
import { writeFileAtomic } from './atomic-write.mjs';
import { readManifest } from './manifest.mjs';
import { LEGACY_SIGNATURE, resolveStateDir } from './state-dir.mjs';

const RECEIPT_NAME = 'migration-receipt.json';
export const PENDING_RECORD_NAME = '.workspine-migration-pending.json';
const PENDING_RECORD_FILE = 'record.json';
const HISTORICAL_WORK_LAUNCHER_HASHES = new Set([
  '593d878eb2808dd318abccc67d0efef5b90addfc29a7a03f8114d1a1101a9fcf', // Published v0.36.0
  'a05350f46b25837a6f41d0e3874c045fe0bd468c0ca34cc95ba47848be97fa48', // In-tree launcher from #172 and #173
]);
export const MIGRATION_RECOVERY_FIX = 'Stop any running migration, preserve this workspace, and restore a pre-migration backup in a clean workspace. Then run `npx -y workspine setup --migrate --yes` there.';
export const MIGRATION_RECOVERY_REFUSAL = `A previous migration to .work/ did not finish or has retained recovery files. No files were written. Run \`npx -y workspine health\` to inspect the state. ${MIGRATION_RECOVERY_FIX}`;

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

function readMigrationReceipt(workDir) {
  if (!lstatSync(workDir, { throwIfNoEntry: false })?.isDirectory()) return null;
  const receiptPath = join(workDir, RECEIPT_NAME);
  const stat = lstatSync(receiptPath, { throwIfNoEntry: false });
  if (!stat) return null;
  if (!stat.isFile()) throw new Error('Migration receipt must be a regular file.');
  const receipt = JSON.parse(readFileSync(receiptPath, 'utf8'));
  if (receipt?.schema_version !== 1 || receipt.signature !== LEGACY_SIGNATURE) {
    throw new Error('Migration receipt has an unsupported schema or signature.');
  }
  return receipt;
}

function migrationReceiptStatus(workDir, receipt) {
  if (!receipt) return 'absent';
  if (receipt.status === 'complete' || receipt.status === 'pending') return receipt.status;
  if (receipt.status !== undefined) return 'unverified';
  return hasHistoricalGeneration(workDir, receipt) ? 'historical' : 'unverified';
}

function hasHistoricalGeneration(workDir, receipt) {
  // A manifest-owned .work launcher is evidence of the final generation pass.
  const helper = 'bin/gsdd.mjs';
  if (!lstatSync(join(workDir, 'generation-manifest.json'), { throwIfNoEntry: false })?.isFile()) return false;
  const manifest = readManifest(workDir);
  const expectedHash = manifest?.runtimeHelpers?.[helper];
  if (typeof expectedHash !== 'string') return false;
  const generated = Date.parse(manifest.generatedAt);
  const migrated = Date.parse(receipt.migrated_at);
  const now = Date.now();
  if (!Number.isFinite(generated) || !Number.isFinite(migrated) || generated > now) return false;
  const bin = lstatSync(join(workDir, 'bin'), { throwIfNoEntry: false });
  if (bin && !bin.isDirectory()) return false;
  const helperPath = join(workDir, helper);
  const launcher = lstatSync(helperPath, { throwIfNoEntry: false });
  if (!launcher) {
    // A dated final manifest can stand in for the missing bytes only for
    // launchers known to have shipped or been generated before promotion.
    return generated >= migrated && HISTORICAL_WORK_LAUNCHER_HASHES.has(expectedHash);
  }
  if (!launcher.isFile()) return false;
  // An intact launcher can still prove ownership after a clock correction.
  if (generated < migrated && migrated <= now) return false;
  const bytes = readFileSync(helperPath);
  if (!bytes.includes('Usage: node .work/bin/gsdd.mjs ')) return false;
  if (createHash('sha256').update(bytes).digest('hex') === expectedHash) return true;
  // Latin-1 preserves every byte except the CRs removed from CRLF pairs.
  const normalized = bytes.toString('latin1').replace(/\r\n/g, '\n');
  return createHash('sha256').update(normalized, 'latin1').digest('hex') === expectedHash;
}

export function recordHistoricalMigrationCompletion(workDir, recovery) {
  if (recovery.receipt !== 'historical') return;
  try {
    const receipt = readMigrationReceipt(workDir);
    if (receipt?.status === 'complete') return;
    if (!receipt || receipt.status !== undefined || !hasHistoricalGeneration(workDir, receipt)) {
      throw new Error('The receipt or final generation evidence could no longer be verified.');
    }
    // Commit the proof before the caller can replace the launcher or manifest.
    writeFileAtomic(join(workDir, RECEIPT_NAME), formatReceipt({ ...receipt, status: 'complete' }));
  } catch (error) {
    throw new Error(`Could not record historical migration completion in ${RECEIPT_NAME}: ${String(error?.message ?? error)}\n${MIGRATION_RECOVERY_REFUSAL}`, { cause: error });
  }
}

export function inspectMigrationRecovery(state) {
  let receiptData;
  let receipt = 'unverified';
  try {
    receiptData = readMigrationReceipt(state.dir);
    receipt = migrationReceiptStatus(state.dir, receiptData);
  } catch {
    // Unreadable receipt or generation evidence cannot establish completion.
  }
  if (receipt === 'pending' || receipt === 'unverified') {
    return { receipt, pending: `${state.name}/${RECEIPT_NAME}` };
  }

  const finished = state.status === 'current' && (receipt === 'complete' || receipt === 'historical');
  const path = join(state.root, PENDING_RECORD_NAME);
  try {
    const stat = lstatSync(path, { throwIfNoEntry: false });
    if (!stat) return { receipt };
    if (finished) {
      const marker = readPendingRecord(path, stat);
      if (markerMatchesReceipt(marker, receiptData)) return { receipt, staleMarker: marker };
    }
  } catch {
    // Preserve unreadable or unexpected contents at the reserved path.
  }
  if (finished) return { receipt, preservedMarker: true };
  return { receipt, pending: PENDING_RECORD_NAME };
}

function readPendingRecord(path, stat) {
  let recordPath = path;
  let recordStat = stat;
  if (stat.isDirectory()) {
    const entries = readdirSync(path);
    if (entries.length !== 1 || entries[0] !== PENDING_RECORD_FILE) {
      throw new Error('Pending migration record directory does not contain exactly one record.');
    }
    recordPath = join(path, PENDING_RECORD_FILE);
    recordStat = lstatSync(recordPath);
  }
  if (!recordStat.isFile()) throw new Error('Pending migration record must be a regular file.');
  return { stat, recordStat, recordPath, data: JSON.parse(readFileSync(recordPath, 'utf8')) };
}

function markerMatchesReceipt(marker, receipt) {
  return isDeepStrictEqual(marker.data, { ...receipt, status: 'pending' });
}

function sameFileIdentity(left, right) {
  return right && left.dev === right.dev && left.ino === right.ino
    && left.size === right.size && left.mtimeMs === right.mtimeMs && left.ctimeMs === right.ctimeMs;
}

function removeMatchingPendingRecord(path, receipt, original) {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (!stat) return false;
  if (!sameFileIdentity(original.stat, stat)) throw new Error('Pending migration record changed.');
  const current = readPendingRecord(path, stat);
  if (!markerMatchesReceipt(current, receipt)
    || !sameFileIdentity(original.stat, lstatSync(path, { throwIfNoEntry: false }))
    || !sameFileIdentity(original.recordStat, lstatSync(current.recordPath, { throwIfNoEntry: false }))) {
    throw new Error('Pending migration record changed or does not match the receipt.');
  }
  unlinkSync(current.recordPath);
  if (current.recordPath !== path) rmdirSync(path);
  return true;
}

export function clearStaleMigrationRecord(state, { staleMarker, preservedMarker }) {
  if (preservedMarker) {
    console.error(`WARNING: Preserving ${PENDING_RECORD_NAME}. Its contents could not be verified against the migration receipt. Run \`npx -y workspine health\` for details.`);
    return false;
  }
  if (!staleMarker) return false;
  try {
    const receipt = readMigrationReceipt(state.dir);
    if (receipt?.status !== 'complete') throw new Error('The migration receipt does not record completion.');
    if (!removeMatchingPendingRecord(join(state.root, PENDING_RECORD_NAME), receipt, staleMarker)) return false;
    console.error(`Removed stale migration record ${PENDING_RECORD_NAME}.`);
    return true;
  } catch (error) {
    console.error(`WARNING: Could not remove stale migration record ${PENDING_RECORD_NAME}: ${String(error?.message ?? error)}`);
    return false;
  }
}

function publishPendingRecord(path, receipt) {
  // Claim the path exclusively. Even an empty directory blocks another migration.
  mkdirSync(path, { mode: 0o700 });
  const original = lstatSync(path);
  try {
    writeFileAtomic(join(path, PENDING_RECORD_FILE), formatReceipt(receipt));
  } catch (error) {
    try {
      const current = lstatSync(path, { throwIfNoEntry: false });
      if (current?.dev === original.dev && current.ino === original.ino) rmdirSync(path);
    } catch (cleanupError) {
      if (cleanupError?.code !== 'ENOENT') {
        throw new AggregateError([error, cleanupError], `${String(error?.message ?? error)}\nCould not remove the unpublished pending migration record: ${String(cleanupError?.message ?? cleanupError)}`);
      }
    }
    throw error;
  }
  return readPendingRecord(path, lstatSync(path));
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
  // Keep the exclusive record outside both roots through the move and rollback.
  const marker = publishPendingRecord(pendingPath, receipt);
  let moved = false;
  function releasePendingRecord() {
    if (moved && !isDeepStrictEqual(readMigrationReceipt(state.dir), { ...receipt, status: 'complete' })) {
      throw new Error('The completed migration receipt changed before pending record cleanup.');
    }
    return removeMatchingPendingRecord(pendingPath, receipt, marker);
  }

  try {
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
        moved = false;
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
