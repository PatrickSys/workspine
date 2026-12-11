import { createHash } from 'crypto';
import { lstatSync, readFileSync, readdirSync, renameSync, unlinkSync } from 'fs';
import { join, relative } from 'path';
import { writeFileAtomic } from './atomic-write.mjs';
import { readManifest } from './manifest.mjs';
import { LEGACY_SIGNATURE, resolveStateDir } from './state-dir.mjs';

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

export function hasUnfinishedMigration(workDir) {
  const receiptPath = join(workDir, 'migration-receipt.json');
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
    return !bytes.includes('Usage: node .work/bin/gsdd.mjs ')
      || createHash('sha256').update(bytes).digest('hex') !== expectedHash;
  } catch {
    return true;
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
  const receiptPath = join(state.dir, 'migration-receipt.json');

  rename(state.legacyDir, state.dir);
  try {
    writeReceipt(receiptPath, formatReceipt(receipt));
  } catch (error) {
    try {
      rename(state.dir, state.legacyDir);
    } catch (rollbackError) {
      throw new AggregateError([error, rollbackError], `${String(error?.message ?? error)}\nCould not restore .planning/: ${String(rollbackError?.message ?? rollbackError)}`);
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
