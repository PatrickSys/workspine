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
    const receiptStat = lstatSync(receiptPath, { throwIfNoEntry: false });
    if (!receiptStat) return false;
    if (!receiptStat.isFile()) return true;

    const migratedAt = JSON.parse(readFileSync(receiptPath, 'utf8'))?.migrated_at;
    const generatedAt = readManifest(workDir)?.generatedAt;
    if (typeof migratedAt !== 'string' || typeof generatedAt !== 'string') return true;

    const migrated = Date.parse(migratedAt);
    const generated = Date.parse(generatedAt);
    return Number.isNaN(migrated) || Number.isNaN(generated) || generated < migrated;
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
      throw new AggregateError([error, rollbackError], `${error.message}\nCould not restore .planning/: ${rollbackError.message}`);
    }
    throw error;
  }

  return {
    receipt,
    receiptPath,
    rollback(restoreWrites) {
      const activeRoot = lstatSync(state.dir, { throwIfNoEntry: false });
      const receiptStat = lstatSync(receiptPath, { throwIfNoEntry: false });
      if (!activeRoot?.isDirectory() || activeRoot.dev !== originalRoot.dev || activeRoot.ino !== originalRoot.ino
        || lstatSync(state.legacyDir, { throwIfNoEntry: false }) || !receiptStat?.isFile()
        || readFileSync(receiptPath, 'utf8') !== formatReceipt(receipt)) {
        throw new Error('Migration rollback refused because the planning roots or receipt changed.');
      }
      restoreWrites();
      unlinkSync(receiptPath);
      try {
        rename(state.dir, state.legacyDir);
      } catch (error) {
        try {
          writeReceipt(receiptPath, formatReceipt(receipt));
        } catch (receiptError) {
          throw new AggregateError([error, receiptError], `${error.message}\n${receiptError.message}`);
        }
        throw error;
      }
    },
  };
}
