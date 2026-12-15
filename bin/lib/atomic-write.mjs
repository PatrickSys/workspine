import {
  closeSync,
  fchmodSync,
  fsyncSync,
  openSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'fs';
import { createHash, randomUUID } from 'crypto';
import { basename, dirname, join } from 'path';
import { migrationMutation, migrationTempPath, withMigrationWrite } from './migration-writes.mjs';

const DEFAULT_OPERATIONS = Object.freeze({
  openSync,
  writeFileSync,
  fsyncSync,
  closeSync,
  renameSync,
  unlinkSync,
});

function defaultCreateTempPath(filePath) {
  return migrationTempPath(filePath) ?? join(
    dirname(filePath),
    `.${basename(filePath)}.${process.pid}.${randomUUID()}.tmp`,
  );
}

export function createAtomicFileWriter({
  operations = DEFAULT_OPERATIONS,
  createTempPath = defaultCreateTempPath,
} = {}) {
  const {
    openSync: openFile,
    writeFileSync: writeFile,
    fsyncSync: syncFile,
    closeSync: closeFile,
    renameSync: renameFile,
    unlinkSync: unlinkFile,
  } = operations;

  return function writeFileAtomic(filePath, content, { mode, createMode, tempPath = createTempPath(filePath) } = {}) {
    let fd = null;
    let ownsTempPath = false;

    try {
      fd = migrationMutation('openSync', tempPath, () => openFile(tempPath, 'wx', mode ?? createMode));
      ownsTempPath = true;
      migrationMutation('writeFileSync', tempPath, () => writeFile(fd, content));
      // A replacement must keep the original permissions even under a stricter umask.
      if (mode !== undefined) migrationMutation('fchmodSync', tempPath, () => fchmodSync(fd, mode));
      migrationMutation('fsyncSync', tempPath, () => syncFile(fd));
      closeFile(fd);
      fd = null;
      migrationMutation('renameSync', filePath, () => renameFile(tempPath, filePath));
      ownsTempPath = false;
    } catch (error) {
      if (fd !== null) {
        try {
          closeFile(fd);
        } catch {
          // Best-effort close after a failed write.
        }
      }
      if (ownsTempPath) {
        try {
          migrationMutation('unlinkSync', tempPath, () => unlinkFile(tempPath));
        } catch {
          // Best-effort cleanup only for the temp created by this invocation.
        }
      }
      throw error;
    }
  };
}

const replaceFile = createAtomicFileWriter();

export function writeFileAtomic(filePath, content, options) {
  return withMigrationWrite(filePath, () => replaceFile(filePath, content, options), {
    atomic: true,
    expected: () => createHash('sha256').update(content).digest('hex'),
  });
}
