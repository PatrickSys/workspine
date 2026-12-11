import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';

const activeJournal = new AsyncLocalStorage();
const RECOVERY_PREFIX = '.workspine-recovery-';

export function listMigrationRecoveryDirectories(root) {
  let entries;
  try {
    entries = fs.readdirSync(root, { withFileTypes: true });
  } catch (error) {
    if (error?.code === 'ENOENT') return [];
    if (error?.code === 'EACCES' || error?.code === 'EPERM') return null;
    throw error;
  }
  return entries
    .filter((entry) => entry.isDirectory() && entry.name.startsWith(RECOVERY_PREFIX))
    .map((entry) => entry.name)
    .sort();
}

export function migrationRecoveryListingError(root) {
  return `The workspace root could not be listed (${root}). Recovery folders could not be checked.`;
}

// Outside migration, these operations have their ordinary filesystem behavior.
export function withMigrationWrite(path, write, { atomic = false } = {}) {
  const journal = activeJournal.getStore();
  return journal ? journal.write(path, write, atomic) : write();
}

export function writeFileSync(path, ...args) {
  return withMigrationWrite(path, () => fs.writeFileSync(path, ...args));
}

export function cpSync(source, destination, ...args) {
  return withMigrationWrite(destination, () => fs.cpSync(source, destination, ...args));
}

export function chmodSync(path, mode) {
  return withMigrationWrite(path, () => fs.chmodSync(path, mode));
}

export function unlinkSync(path) {
  return withMigrationWrite(path, () => fs.unlinkSync(path), { atomic: true });
}

export function mkdirSync(path, options) {
  const journal = activeJournal.getStore();
  return journal ? journal.mkdir(path, options) : fs.mkdirSync(path, options);
}

// Capture the original state of each destination when its writer runs. An
// unchanged generated file never enters the journal, regardless of its mode.
export function createMigrationWriteJournal(root, replaceFile) {
  const entries = new Map();
  const backups = new Map();
  const recoveryPrefix = join(root, RECOVERY_PREFIX);
  let recoveryDirectory;
  let recoveryIgnored = false;

  const workspacePath = (path) => relative(root, path).split(sep).join('/');
  const hash = (bytes) => createHash('sha256').update(bytes).digest('hex');

  function inspect(path, directory) {
    const stat = fs.lstatSync(path, { throwIfNoEntry: false });
    if (stat && (directory ? !stat.isDirectory() : !stat.isFile())) {
      const required = directory ? 'a directory' : 'a regular file';
      throw new Error(`Refusing migration: ${relative(root, path)} must be ${required}.`);
    }
    return stat;
  }

  function missingDirectories(path) {
    const localPath = relative(root, path);
    if (isAbsolute(localPath) || localPath === '..' || localPath.startsWith(`..${sep}`)) {
      throw new Error('Migration write is outside the workspace.');
    }
    const missing = [];
    let current = root;
    for (const part of localPath ? localPath.split(sep) : []) {
      current = resolve(current, part);
      if (!inspect(current, true)) missing.push(current);
    }
    return missing;
  }

  function ensureRecoveryDirectory() {
    recoveryDirectory ??= fs.mkdtempSync(recoveryPrefix);
    if (!recoveryIgnored) {
      activeJournal.exit(() => replaceFile(join(recoveryDirectory, '.gitignore'), '*\n'));
      recoveryIgnored = true;
    }
    return recoveryDirectory;
  }

  function readBackup({ backup, size, sha256 }) {
    const bytes = fs.readFileSync(join(recoveryDirectory, backup));
    if (bytes.length !== size || hash(bytes) !== sha256) {
      throw new Error(`Migration recovery copy failed verification: ${backup}`);
    }
    return bytes;
  }

  function saveOriginal(path, mode) {
    const saved = backups.get(path);
    if (saved) return saved;

    const bytes = fs.readFileSync(path);
    const backup = `files/${workspacePath(path)}`;
    const destination = join(ensureRecoveryDirectory(), backup);
    fs.mkdirSync(dirname(destination), { recursive: true });
    activeJournal.exit(() => replaceFile(destination, bytes));
    const entry = { backup, size: bytes.length, sha256: hash(bytes), mode };
    readBackup(entry);
    backups.set(path, entry);
    return entry;
  }

  const journal = {
    write(path, operation, atomic) {
      path = resolve(path);
      missingDirectories(dirname(path));
      const previous = entries.get(path);
      const stat = inspect(path, false);
      const entry = previous ?? (stat ? saveOriginal(path, stat.mode) : {});
      // In-place writes may have changed bytes even if they throw. An atomic
      // replacement or unlink only changes the destination on success.
      if (!atomic) entries.set(path, entry);
      const result = operation();
      entry.replaced ||= atomic;
      entries.set(path, entry);
      return result;
    },
    mkdir(path, options) {
      path = resolve(path);
      const missing = missingDirectories(path);
      if (!options?.recursive) {
        const result = fs.mkdirSync(path, options);
        entries.set(path, { directory: true });
        return result;
      }
      for (const directory of missing) {
        fs.mkdirSync(directory, { mode: options.mode });
        entries.set(directory, { directory: true });
      }
      return missing[0];
    },
  };

  return {
    preflight() {
      // Check the parent before moving .planning; allocate backups only when needed.
      try {
        fs.rmdirSync(fs.mkdtempSync(recoveryPrefix));
      } catch (error) {
        throw new Error(`Could not prepare migration recovery storage in ${root}: ${String(error?.message ?? error)}. Nothing was moved.`, { cause: error });
      }
    },
    run: (initialize) => activeJournal.run(journal, initialize),
    get recoveryDirectory() { return recoveryDirectory; },
    retain(firstError, rollbackError) {
      const directory = ensureRecoveryDirectory();
      const files = [...backups].map(([path, { backup, size, sha256, mode }]) => ({
        original: workspacePath(path), backup, size, sha256, mode,
      }));
      replaceFile(join(directory, 'recovery.json'), `${JSON.stringify({
        firstError: String(firstError?.message ?? firstError),
        rollbackError: String(rollbackError?.message ?? rollbackError),
        files,
      }, null, 2)}\n`);
    },
    discard() {
      if (recoveryDirectory) {
        fs.rmSync(recoveryDirectory, { recursive: true, force: true });
      }
    },
    restore() {
      const errors = [];
      for (const [path, entry] of [...entries].reverse()) {
        try {
          missingDirectories(dirname(path));
          const stat = inspect(path, entry.directory);
          if (entry.backup) {
            const original = readBackup(entry);
            if (!stat || !fs.readFileSync(path).equals(original)) {
              if (!stat || entry.replaced) {
                replaceFile(path, original);
              } else {
                if (stat.mode !== entry.mode) fs.chmodSync(path, entry.mode);
                fs.writeFileSync(path, original);
              }
            }
            if (fs.lstatSync(path).mode !== entry.mode) fs.chmodSync(path, entry.mode);
          } else if (stat) {
            if (entry.directory) {
              fs.rmdirSync(path);
            } else {
              // A copied brief can inherit the source's read-only attribute.
              if (process.platform === 'win32' && (stat.mode & 0o222) === 0) fs.chmodSync(path, 0o644);
              fs.unlinkSync(path);
            }
          }
        } catch (error) {
          errors.push(error);
        }
      }
      if (errors.length) {
        throw new AggregateError(errors, errors.map((error) => String(error?.message ?? error)).join('\n'));
      }
    },
  };
}
