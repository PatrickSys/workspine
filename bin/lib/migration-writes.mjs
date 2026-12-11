import { AsyncLocalStorage } from 'node:async_hooks';
import * as fs from 'node:fs';
import { dirname, isAbsolute, relative, resolve, sep } from 'node:path';

const activeJournal = new AsyncLocalStorage();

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

  const journal = {
    write(path, operation, atomic) {
      missingDirectories(dirname(path));
      const previous = entries.get(path);
      const stat = inspect(path, false);
      const entry = previous ?? (stat ? { bytes: fs.readFileSync(path), mode: stat.mode } : {});
      // In-place writes may have changed bytes even if they throw. An atomic
      // replacement or unlink only changes the destination on success.
      if (!atomic) entries.set(path, entry);
      const result = operation();
      entry.replaced ||= atomic;
      entries.set(path, entry);
      return result;
    },
    mkdir(path, options) {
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
    run: (initialize) => activeJournal.run(journal, initialize),
    restore() {
      const errors = [];
      for (const [path, entry] of [...entries].reverse()) {
        try {
          missingDirectories(dirname(path));
          const stat = inspect(path, entry.directory);
          if (entry.bytes) {
            if (!stat || !fs.readFileSync(path).equals(entry.bytes)) {
              if (!stat || entry.replaced) {
                replaceFile(path, entry.bytes);
              } else {
                if (stat.mode !== entry.mode) fs.chmodSync(path, entry.mode);
                fs.writeFileSync(path, entry.bytes);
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
        throw new AggregateError(errors, errors.map((error) => error.message).join('\n'));
      }
    },
  };
}
