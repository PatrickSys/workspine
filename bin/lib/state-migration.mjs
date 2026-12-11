import { createHash } from 'crypto';
import { accessSync, chmodSync, closeSync, constants, lstatSync, openSync, readFileSync, readdirSync, renameSync, rmdirSync, unlinkSync, writeFileSync } from 'fs';
import { dirname, join, relative, sep } from 'path';
import { writeFileAtomic } from './atomic-write.mjs';
import { readManifest } from './manifest.mjs';
import { LEGACY_SIGNATURE, resolveStateDir } from './state-dir.mjs';

function normalizedRelative(root, filePath) {
  return relative(root, filePath).replace(/\\/g, '/');
}

function inspectTarget(root, path, directory) {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (stat && (directory ? !stat.isDirectory() : !stat.isFile())) {
    const required = directory ? 'a directory' : 'a regular file';
    throw new Error(`Refusing migration: ${normalizedRelative(root, path)} must be ${required}. Move it aside and retry.`);
  }
  return stat;
}

function assertWritable(root, path, stat) {
  try {
    if (stat.isDirectory()) {
      accessSync(path, constants.W_OK | constants.X_OK);
    } else {
      // Check the read-only attribute on Windows as well as effective access.
      // Opening without truncation also checks ACLs that accessSync may miss.
      if ((stat.mode & 0o222) === 0) throw new Error('read-only file');
      closeSync(openSync(path, 'r+'));
    }
  } catch (error) {
    throw new Error(`Refusing migration: ${normalizedRelative(root, path) || '.'} is not writable. Restore write permission and retry; nothing was moved.`, { cause: error });
  }
}

// Paths inside the state root are inspected under .planning and restored at
// the same relative locations under .work if initialization fails.
export function prepareMigrationWrites({ root, legacyDir, workDir, targets }) {
  const snapshots = new Map();
  const checkedDirectories = new Set();
  const checkDirectory = (path, stat) => {
    if (checkedDirectories.has(path)) return;
    assertWritable(root, path, stat);
    checkedDirectories.add(path);
  };
  checkDirectory(root, lstatSync(root));

  for (const { path, directory = false, replace = false, write = true, writeWhenPresent, changesMode = false } of targets) {
    const parts = relative(root, path).split(sep);
    let parent = root;
    let parentStat = lstatSync(root);
    for (const [index, part] of parts.entries()) {
      const current = join(parent, part);
      const isTarget = index === parts.length - 1;
      const isDirectory = !isTarget || directory;
      const stat = parentStat && inspectTarget(root, current, isDirectory);
      const needsWrite = write && (!isTarget || !stat || (writeWhenPresent?.() ?? true));
      if (needsWrite && parentStat && (!stat || (isTarget && replace))) checkDirectory(parent, parentStat);
      if (needsWrite && isTarget && stat && !isDirectory) {
        if (!replace) assertWritable(root, current, stat);
        if (!snapshots.has(current)) {
          snapshots.set(current, { bytes: readFileSync(current), mode: stat.mode, changesMode, replace });
        }
      } else if (needsWrite && !stat && !snapshots.has(current)) {
        snapshots.set(current, { directory: isDirectory });
      }
      parent = current;
      parentStat = stat;
    }
  }

  const originalRoot = lstatSync(legacyDir);
  return ({ receiptPath, receipt }) => {
    const activeRoot = inspectTarget(root, workDir, true);
    if (!activeRoot || activeRoot.dev !== originalRoot.dev || activeRoot.ino !== originalRoot.ino
      || lstatSync(legacyDir, { throwIfNoEntry: false })) {
      throw new Error('Migration rollback refused because the planning roots changed.');
    }

    for (const [originalPath, snapshot] of [...snapshots].reverse()) {
      const parts = relative(root, originalPath).split(sep);
      if (parts[0] === relative(root, legacyDir)) parts[0] = relative(root, workDir);
      const path = join(root, ...parts);
      if (path === receiptPath) continue;
      let parent = root;
      for (const part of parts.slice(0, -1)) {
        parent = join(parent, part);
        if (!inspectTarget(root, parent, true)) break;
      }
      const stat = inspectTarget(root, path, snapshot.directory);
      if (snapshot.bytes) {
        const restoreBytes = !stat || !readFileSync(path).equals(snapshot.bytes);
        if (restoreBytes) {
          const restoreFile = snapshot.replace ? writeFileAtomic : writeFileSync;
          restoreFile(path, snapshot.bytes);
        }
        if (restoreBytes || snapshot.changesMode || snapshot.replace) {
          const currentMode = restoreBytes ? lstatSync(path).mode : stat.mode;
          if (currentMode !== snapshot.mode) chmodSync(path, snapshot.mode);
        }
      } else if (stat) {
        if (snapshot.directory) rmdirSync(path);
        else unlinkSync(path);
      }
    }
    unlinkSync(receiptPath);
    try {
      renameSync(workDir, legacyDir);
    } catch (error) {
      writeFileAtomic(receiptPath, formatReceipt(receipt));
      throw error;
    }
  };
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
      throw new AggregateError([error, rollbackError], 'Migration receipt failed and rollback could not restore .planning/.');
    }
    throw error;
  }

  return { receipt, receiptPath, state: resolveStateDir(root) };
}
