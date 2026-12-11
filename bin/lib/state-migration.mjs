import { createHash } from 'crypto';
import { lstatSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmdirSync, rmSync, unlinkSync } from 'fs';
import { join, relative } from 'path';
import { writeFileAtomic } from './atomic-write.mjs';
import { readManifest } from './manifest.mjs';
import { LEGACY_SIGNATURE, resolveStateDir } from './state-dir.mjs';

const RECEIPT_NAME = 'migration-receipt.json';
export const PENDING_RECORD_NAME = '.workspine-migration-pending.json';
const PENDING_RECORD_FILE = 'record.json';
// Published v0.36.0 .work/ launcher. The legacy .planning/ launcher has a different hash.
const V036_WORK_LAUNCHER_HASH = '593d878eb2808dd318abccc67d0efef5b90addfc29a7a03f8114d1a1101a9fcf';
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

function migrationReceiptStatus(workDir) {
  try {
    const receipt = readMigrationReceipt(workDir);
    if (!receipt) return 'absent';
    if (receipt.status === 'complete' || receipt.status === 'pending') return receipt.status;
    if (receipt.status !== undefined) return 'unverified';

    return hasHistoricalGeneration(workDir) ? 'historical' : 'unverified';
  } catch {
    return 'unverified';
  }
}

function hasHistoricalGeneration(workDir) {
  // A manifest-owned .work launcher is evidence of the final generation pass.
  const helper = 'bin/gsdd.mjs';
  const expectedHash = readManifest(workDir)?.runtimeHelpers?.[helper];
  if (typeof expectedHash !== 'string') return false;
  const bin = lstatSync(join(workDir, 'bin'), { throwIfNoEntry: false });
  if (bin && !bin.isDirectory()) return false;
  const helperPath = join(workDir, helper);
  const launcher = lstatSync(helperPath, { throwIfNoEntry: false });
  if (!launcher) {
    // The released .work launcher hash still identifies the final manifest
    // when update has to recreate the launcher itself.
    return expectedHash === V036_WORK_LAUNCHER_HASH && lstatSync(join(workDir, 'generation-manifest.json')).isFile();
  }
  if (!launcher.isFile()) return false;
  const bytes = readFileSync(helperPath);
  if (!bytes.includes('Usage: node .work/bin/gsdd.mjs ')) return false;
  if (createHash('sha256').update(bytes).digest('hex') === expectedHash) return true;
  // Latin-1 preserves every byte except the CRs removed from CRLF pairs.
  const normalized = bytes.toString('latin1').replace(/\r\n/g, '\n');
  return createHash('sha256').update(normalized, 'latin1').digest('hex') === expectedHash;
}

export function recordHistoricalMigrationCompletion(workDir, recovery) {
  if (recovery.receipt !== 'historical') return;
  const receipt = readMigrationReceipt(workDir);
  if (receipt?.status === 'complete') return;
  if (!receipt || receipt.status !== undefined || !hasHistoricalGeneration(workDir)) throw new Error(MIGRATION_RECOVERY_REFUSAL);

  // Keep the verified completion independent of the launcher and manifest
  // the caller is about to replace. Preserve all original receipt fields.
  try {
    writeFileAtomic(join(workDir, RECEIPT_NAME), formatReceipt({ ...receipt, status: 'complete' }));
  } catch (error) {
    console.error(`WARNING: Could not record historical migration completion in ${RECEIPT_NAME}: ${String(error?.message ?? error)}`);
  }
}

function isUnwrittenLegacyRecord(path, stat) {
  if (stat.isDirectory()) return readdirSync(path).length === 0;
  if (!stat.isFile()) return false;
  if (stat.size === 0) return true;
  try {
    readFileSync(path);
    return false;
  } catch (error) {
    return error?.code === 'EACCES' || error?.code === 'EPERM';
  }
}

export function inspectMigrationRecovery(state) {
  const receipt = migrationReceiptStatus(state.dir);
  if (receipt === 'pending' || receipt === 'unverified') {
    return { receipt, pending: `${state.name}/${RECEIPT_NAME}`, staleMarker: null };
  }

  const finished = state.status === 'current' && (receipt === 'complete' || receipt === 'historical');
  const path = join(state.root, PENDING_RECORD_NAME);
  try {
    const stat = lstatSync(path, { throwIfNoEntry: false });
    if (!stat) return { receipt, pending: null, staleMarker: null };
    if (finished || (state.status === 'legacy_migratable' && isUnwrittenLegacyRecord(path, stat))) {
      return { receipt, pending: null, staleMarker: stat };
    }
  } catch {
    // Unknown marker state matters only when completion could not be established.
  }
  return { receipt, pending: finished ? null : PENDING_RECORD_NAME, staleMarker: null };
}

function removePublishedRecord(path) {
  try {
    const entries = readdirSync(path, { withFileTypes: true });
    if (entries.some((entry) => entry.name !== PENDING_RECORD_FILE || !entry.isFile())) {
      throw new Error('Pending migration record directory contains unexpected entries.');
    }
    if (entries.length > 0) unlinkSync(join(path, PENDING_RECORD_FILE));
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error;
  }
  try {
    rmdirSync(path);
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error;
  }
}

export function clearStaleMigrationRecord(state, { staleMarker }) {
  if (!staleMarker) return null;
  const path = join(state.root, PENDING_RECORD_NAME);
  try {
    if (state.status === 'legacy_migratable' && resolveStateDir(state.root).status !== 'legacy_migratable') {
      return MIGRATION_RECOVERY_REFUSAL;
    }
    const current = lstatSync(path, { throwIfNoEntry: false });
    if (!current) return null;
    if (current.dev !== staleMarker.dev || current.ino !== staleMarker.ino) {
      return state.status === 'current' ? null : MIGRATION_RECOVERY_REFUSAL;
    }
    if (state.status === 'legacy_migratable') {
      if (!isUnwrittenLegacyRecord(path, current)) return MIGRATION_RECOVERY_REFUSAL;
      // Neither operation can clear a newly published nonempty directory.
      if (current.isDirectory()) rmdirSync(path);
      else unlinkSync(path);
    } else if (current.isDirectory()) {
      removePublishedRecord(path);
    } else {
      unlinkSync(path);
    }
    console.error(`Removed stale migration record ${PENDING_RECORD_NAME}.`);
    return null;
  } catch (error) {
    if (error?.code === 'ENOENT') return null;
    if (state.status === 'legacy_migratable') return MIGRATION_RECOVERY_REFUSAL;
    console.error(`WARNING: Could not remove stale migration record ${PENDING_RECORD_NAME}: ${String(error?.message ?? error)}`);
    return null;
  }
}

function publishPendingRecord(path, receipt) {
  // Publish a nonempty directory in one rename. A retry clearing an older
  // incomplete marker file cannot unlink this directory, even if it races us.
  const staging = mkdtempSync(`${path}.`);
  try {
    writeFileAtomic(join(staging, PENDING_RECORD_FILE), formatReceipt(receipt));
    renameSync(staging, path);
  } catch (error) {
    rmSync(staging, { recursive: true, force: true });
    throw error;
  }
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
  const releasePendingRecord = () => removePublishedRecord(pendingPath);

  // Keep the exclusive record outside both roots through the move and rollback.
  publishPendingRecord(pendingPath, receipt);
  let moved = false;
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
