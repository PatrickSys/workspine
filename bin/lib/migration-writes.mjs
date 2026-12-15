import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';

const activeJournal = new AsyncLocalStorage();
const RECOVERY_PREFIX = '.workspine-recovery-';
const ORIGINALS_PREFIX = '.workspine-migration-originals-';
const CHANGE_LOG = 'changes.jsonl';
const FILE_HASH = /^[a-f0-9]{64}$/;
const EMPTY_FILE_HASH = hash('');
let mutationObserver;

export function setMigrationMutationObserverForTest(observer) {
  mutationObserver = observer;
}

export function migrationMutation(operation, path, mutate) {
  const result = mutate();
  mutationObserver?.(operation, path);
  return result;
}

function mutate(operation, path, ...args) {
  return migrationMutation(operation, path, () => fs[operation](path, ...args));
}

export function renameSync(source, destination) {
  return migrationMutation('renameSync', destination, () => fs.renameSync(source, destination));
}

export function rmdirSync(path) {
  return mutate('rmdirSync', path);
}

function syncPath(path) {
  const fd = fs.openSync(path, 'r');
  try {
    migrationMutation('fsyncSync', path, () => fs.fsyncSync(fd));
  } finally {
    fs.closeSync(fd);
  }
}

export function syncMigrationDirectory(path) {
  // Node cannot open directories for fsync on Windows.
  if (process.platform !== 'win32') syncPath(path);
}

function listDirectories(root, prefix) {
  let entries;
  try {
    entries = fs.readdirSync(root, { withFileTypes: true });
  } catch (error) {
    if (error?.code === 'ENOENT') return [];
    if (error?.code === 'EACCES' || error?.code === 'EPERM') return null;
    throw error;
  }
  return entries
    .filter((entry) => entry.isDirectory() && entry.name.startsWith(prefix))
    .map((entry) => entry.name)
    .sort();
}

export function listMigrationRecoveryDirectories(root) {
  return listDirectories(root, RECOVERY_PREFIX);
}

export function reportMigrationOriginals(root) {
  for (const directory of listDirectories(root, ORIGINALS_PREFIX) ?? []) {
    console.error(`Original .planning files replaced by migration are in ${directory}/.`);
  }
}

export function migrationRecoveryDirectory(root, receipt) {
  const key = createHash('sha256').update(receipt.migrated_at)
    .update(receipt.pre_migration_tree_sha256).digest('hex').slice(0, 32);
  return join(root, RECOVERY_PREFIX + key);
}

export function migrationRecoveryListingError(root) {
  return `The workspace root could not be listed (${root}). Recovery folders could not be checked.`;
}

// Outside migration, these operations have their ordinary filesystem behavior.
export function withMigrationWrite(path, write, { atomic = false, expected } = {}) {
  const journal = activeJournal.getStore();
  return journal ? journal.write(path, write, atomic, expected) : write();
}

export function migrationTempPath(path) {
  return activeJournal.getStore()?.tempPath(path);
}

function hash(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

function matchesPrefix(bytes, output) {
  return Buffer.from(output).subarray(0, bytes.length).equals(bytes);
}

function isExclusiveCreate(flag) {
  const mask = fs.constants.O_CREAT | fs.constants.O_EXCL;
  return typeof flag === 'number'
    ? (flag & mask) === mask
    : typeof flag === 'string' && /^(?:[aw]x|x[aw])\+?$/.test(flag);
}

function isAppend(flag) {
  return typeof flag === 'number'
    ? (flag & fs.constants.O_APPEND) !== 0
    : typeof flag === 'string' && /^(?:as?|sa)\+?$/.test(flag);
}

export function writeFileSync(path, bytes, ...args) {
  const journal = activeJournal.getStore();
  if (journal) {
    const [options] = args;
    const encoding = typeof options === 'string' ? options : options?.encoding;
    const output = typeof bytes === 'string' ? Buffer.from(bytes, encoding) : bytes;
    if (isExclusiveCreate(options?.flag)) return journal.createExclusive(path, output, options);
    const flag = options?.flag;
    const append = isAppend(flag);
    const overwritePrefix = typeof flag === 'number'
      ? !append && !(flag & fs.constants.O_TRUNC)
      : /^(?:rs?|sr)\+$/.test(flag ?? '');
    const requiresExisting = overwritePrefix
      && (typeof flag === 'string' || !(flag & fs.constants.O_CREAT));
    return journal.replace(path, output, {
      append, overwritePrefix, requiresExisting, createMode: options?.mode,
    });
  }
  return mutate('writeFileSync', path, bytes, ...args);
}

export function cpSync(source, destination, ...args) {
  const journal = activeJournal.getStore();
  if (journal) {
    const [options] = args;
    if (options?.filter && !options.filter(source, destination)) return;
    const { mode } = fs.statSync(source);
    if (options?.force === false && fs.lstatSync(destination, { throwIfNoEntry: false })) {
      if (options.errorOnExist) {
        throw Object.assign(new Error(`Target already exists: ${destination}`), {
          code: 'ERR_FS_CP_EEXIST', path: destination, syscall: 'cp',
        });
      }
      return;
    }
    return journal.replace(destination, fs.readFileSync(source), { mode });
  }
  return migrationMutation('cpSync', destination, () => fs.cpSync(source, destination, ...args));
}

export function chmodSync(path, mode) {
  return withMigrationWrite(path, () => mutate('chmodSync', path, mode), {
    expected: () => hash(fs.readFileSync(path)),
  });
}

export function unlinkSync(path) {
  return withMigrationWrite(path, () => mutate('unlinkSync', path), { atomic: true, expected: () => null });
}

export function mkdirSync(path, options) {
  const journal = activeJournal.getStore();
  if (journal) return journal.mkdir(path, options);
  if (options?.recursive && fs.existsSync(path)) return fs.mkdirSync(path, options);
  return mutate('mkdirSync', path, options);
}

// Capture the original state of each destination when its writer runs. An
// unchanged generated file never enters the journal, regardless of its mode.
export function createMigrationWriteJournal(root, replaceFile) {
  const entries = new Map();
  const backups = new Map();
  let recoveryDirectory;
  let recoveryCreated = false;
  let recoveryIgnored = false;
  let logCreated = false;

  const workspacePath = (path) => relative(root, path).split(sep).join('/');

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
    if (!recoveryCreated) {
      mutate('mkdirSync', recoveryDirectory, { mode: 0o700 });
      recoveryCreated = true;
      syncMigrationDirectory(root);
    }
    if (!recoveryIgnored) {
      activeJournal.exit(() => replaceFile(join(recoveryDirectory, '.gitignore'), '*\n'));
      recoveryIgnored = true;
    }
    return recoveryDirectory;
  }

  function readBackup({ backup, size, sha256 }) {
    const path = join(recoveryDirectory, backup);
    missingDirectories(dirname(path));
    if (!inspect(path, false)) throw new Error(`Missing migration recovery copy: ${backup}`);
    const bytes = fs.readFileSync(path);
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
    activeJournal.exit(() => {
      for (const directory of missingDirectories(dirname(destination))) {
        mkdirSync(directory);
        syncMigrationDirectory(dirname(directory));
      }
      replaceFile(destination, bytes);
      syncMigrationDirectory(dirname(destination));
    });
    const entry = { backup, size: bytes.length, sha256: hash(bytes), mode };
    readBackup(entry);
    backups.set(path, entry);
    return entry;
  }

  function tempPath(path) {
    return join(dirname(path), `.${basename(path)}.${basename(recoveryDirectory).slice(RECOVERY_PREFIX.length)}.migration-tmp`);
  }

  function record(path, original, next, atomic) {
    const log = join(ensureRecoveryDirectory(), CHANGE_LOG);
    const line = JSON.stringify({ path: workspacePath(path), original, next, atomic });
    mutate('appendFileSync', log, `${line}\n`, { flush: true, mode: 0o600 });
    if (!logCreated) {
      syncMigrationDirectory(recoveryDirectory);
      logCreated = true;
    }
  }

  const journal = {
    tempPath,
    createExclusive(path, output, options) {
      return journal.write(path, (_stat, markChanged) => {
        const fd = migrationMutation('openSync', path, () => {
          const descriptor = fs.openSync(path, options.flag, options.mode);
          markChanged();
          return descriptor;
        });
        try {
          return migrationMutation('writeFileSync', path, () => fs.writeFileSync(fd, output, options));
        } finally {
          fs.closeSync(fd);
        }
      }, false, () => hash(output), { trackBeforeWrite: false });
    },
    replace(path, bytes, { mode, append, overwritePrefix, requiresExisting, createMode } = {}) {
      let output = bytes;
      return journal.write(path, (stat) => {
        // Rename only requires directory access. Keep the old writer's refusal
        // to overwrite a read-only destination.
        if (stat) fs.accessSync(path, fs.constants.W_OK);
        return activeJournal.exit(() => replaceFile(path, output, {
          tempPath: tempPath(path), mode: mode ?? stat?.mode, createMode,
        }));
      }, true, (stat) => {
        if (!stat && requiresExisting) fs.accessSync(path, fs.constants.F_OK);
        if (stat && (append || overwritePrefix)) {
          const original = fs.readFileSync(path);
          const incoming = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
          output = append
            ? Buffer.concat([original, incoming])
            : Buffer.concat([incoming, original.subarray(incoming.length)]);
        }
        return hash(output);
      });
    },
    write(path, operation, atomic, expected, { trackBeforeWrite = !atomic } = {}) {
      path = resolve(path);
      missingDirectories(dirname(path));
      const previous = entries.get(path);
      const stat = inspect(path, false);
      const entry = previous ?? (stat ? saveOriginal(path, stat.mode) : {});
      if (expected) record(path, entry, expected(stat), atomic);
      // In-place writes may have changed bytes even if they throw. An atomic
      // replacement or unlink only changes the destination on success.
      const markChanged = () => entries.set(path, entry);
      if (trackBeforeWrite) markChanged();
      const result = operation(stat, markChanged);
      markChanged();
      return result;
    },
    mkdir(path, options) {
      path = resolve(path);
      const missing = missingDirectories(path);
      if (!options?.recursive && missing.length === 0) return fs.mkdirSync(path, options);
      const directories = options?.recursive ? missing : [path];
      for (const directory of directories) {
        const entry = { directory: true };
        record(directory, entry, 'directory', false);
        mutate('mkdirSync', directory, { mode: options?.mode });
        entries.set(directory, entry);
      }
      return missing[0];
    },
  };

  function discard(directory) {
    if (fs.lstatSync(directory, { throwIfNoEntry: false })?.isDirectory()) {
      for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
        const path = join(directory, entry.name);
        if (entry.isDirectory()) discard(path);
        else mutate('unlinkSync', path);
      }
      rmdirSync(directory);
    }
  }

  function loadChanges() {
    const log = join(recoveryDirectory, CHANGE_LOG);
    const storage = inspect(recoveryDirectory, true);
    if (!storage) return;
    if (process.platform !== 'win32' && (storage.uid !== process.geteuid() || (storage.mode & 0o077) !== 0)) {
      throw new Error('Migration recovery storage must be private and owned by the current user.');
    }
    if (!inspect(log, false)) return;
    const lines = fs.readFileSync(log, 'utf8').split('\n');
    // A write torn before append+flush returned cannot have reached its target.
    lines.pop();
    let pendingWrite;
    for (const line of lines) {
      const { path: local, original, next, atomic } = JSON.parse(line);
      if (typeof local !== 'string' || !local || local.split('/').some((part) => !part || part === '.' || part === '..')
        || local.includes('\\') || (!([null, 'directory'].includes(next)) && !(typeof next === 'string' && FILE_HASH.test(next)))
        || typeof atomic !== 'boolean' || !original || typeof original !== 'object') {
        throw new Error('Invalid path or write in migration recovery log.');
      }
      const path = resolve(root, local);
      const stateFile = local.startsWith('.work/') && local !== '.work/migration-receipt.json';
      const adapter = /^(?:\.agents|\.claude|\.codex|\.opencode)(?:\/|$)/.test(local);
      if (workspacePath(path) !== local
        || !(stateFile || adapter || ['.gitignore', 'AGENTS.md', 'goal.md'].includes(local))) {
        throw new Error('Invalid destination in migration recovery log.');
      }
      missingDirectories(dirname(path));
      const entry = entries.get(path) ?? { ...original, allowed: new Set() };
      if (entry.temporaryFor) throw new Error('Migration destination conflicts with a temporary file.');
      if (entry.backup && (entry.backup !== `files/${local}` || !FILE_HASH.test(entry.sha256)
        || !Number.isSafeInteger(entry.size) || !Number.isInteger(entry.mode))) {
        throw new Error('Invalid original in migration recovery log.');
      }
      // Only the last logged operation could have stopped mid-write. A
      // following chmod records the same hash as the already finished write.
      pendingWrite = FILE_HASH.test(next) && (atomic || !entry.allowed.has(next)) ? { path, next, atomic } : null;
      entry.allowed.add(next);
      entries.set(path, entry);
      if ((atomic && next !== null) || entry.backup) {
        const temporary = tempPath(path);
        const tempEntry = entries.get(temporary) ?? { temporaryFor: path, allowed: new Set([EMPTY_FILE_HASH]) };
        if (tempEntry.temporaryFor !== path) {
          throw new Error('Migration temporary file conflicts with a destination.');
        }
        tempEntry.allowed.add(next);
        if (entry.sha256) tempEntry.allowed.add(entry.sha256);
        entries.set(temporary, tempEntry);
      }
    }
    return pendingWrite;
  }

  function verifyChanges(pendingWrite, expectedOutput) {
    for (const [path, entry] of entries) {
      const stat = inspect(path, entry.directory);
      if (entry.backup) readBackup(entry);
      if (!stat) continue;
      if (entry.directory) {
        if (fs.readdirSync(path).some((name) => !entries.has(join(path, name)))) {
          throw new Error(`Migration output directory gained other files: ${workspacePath(path)}.`);
        }
        continue;
      }
      const bytes = fs.readFileSync(path);
      const actual = hash(bytes);
      if (actual === entry.sha256 || entry.allowed.has(actual)) continue;

      const target = entry.temporaryFor ?? path;
      const destination = entries.get(target);
      const original = destination.backup ? readBackup(destination) : undefined;
      // An interrupted rollback can leave a prefix of the verified backup
      // in its temporary file while the destination still needs restoring.
      if (entry.temporaryFor && original && matchesPrefix(bytes, original)
        && (!inspect(target, false) || !fs.readFileSync(target).equals(original))) continue;

      // A torn forward write must match the last logged operation's output.
      // Legacy in-place writes leave the prefix at the destination itself.
      if (target === pendingWrite?.path && pendingWrite.atomic === Boolean(entry.temporaryFor)) {
        const outputs = expectedOutput?.(workspacePath(target), original);
        if (outputs?.some((output) => output != null && hash(output) === pendingWrite.next
          && matchesPrefix(bytes, output))) continue;
      }
      throw new Error(`Migration output changed after interruption: ${workspacePath(path)}.`);
    }
  }

  function syncWrittenFiles() {
    if (process.platform === 'win32') return;
    const directories = new Set([root]);
    for (const [path, entry] of entries) {
      if (entry.directory) directories.add(path);
      directories.add(dirname(path));
      if (!entry.directory && inspect(path, false)) syncPath(path);
    }
    for (const directory of directories) {
      if (inspect(directory, true)) syncMigrationDirectory(directory);
    }
  }

  return {
    attach(receipt) {
      recoveryDirectory = migrationRecoveryDirectory(root, receipt);
    },
    preflight(pendingPath) {
      // Check the parent before moving .planning; allocate backups only when needed.
      try {
        rmdirSync(mutate('mkdtempSync', join(pendingPath, 'probe-')));
      } catch (error) {
        throw new Error(`Could not prepare migration recovery storage in ${root}: ${String(error?.message ?? error)}. Nothing was moved.`, { cause: error });
      }
    },
    run: (initialize) => activeJournal.run(journal, initialize),
    syncWrittenFiles,
    get recoveryDirectory() { return recoveryCreated ? recoveryDirectory : null; },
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
      discard(recoveryDirectory);
    },
    finish() {
      const originals = join(recoveryDirectory, 'files', '.work');
      if (inspect(originals, true)) {
        const archive = join(root, ORIGINALS_PREFIX + basename(recoveryDirectory).slice(RECOVERY_PREFIX.length));
        if (fs.lstatSync(archive, { throwIfNoEntry: false })) throw new Error('Migration originals backup already exists.');
        renameSync(recoveryDirectory, archive);
        syncMigrationDirectory(root);
      } else {
        discard(recoveryDirectory);
      }
    },
    loadInterrupted(expectedOutput) {
      if (inspect(recoveryDirectory, true) && inspect(join(recoveryDirectory, 'recovery.json'), false)) {
        throw new Error('A previous rollback recorded a recovery error. Preserve its backups.');
      }
      verifyChanges(loadChanges(), expectedOutput);
      return entries;
    },
    tempPath,
    retireInterrupted() {
      if (!inspect(recoveryDirectory, true)) return;
      // Detach the log only after restoration. A further stop can then
      // validate the untouched moved tree even if scratch cleanup is partial.
      const retired = join(root, basename(recoveryDirectory).replace(RECOVERY_PREFIX, '.workspine-migration-discard-'));
      renameSync(recoveryDirectory, retired);
      syncMigrationDirectory(root);
      discard(retired);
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
              if (process.platform === 'win32' && stat && (stat.mode & 0o222) === 0) mutate('chmodSync', path, 0o644);
              replaceFile(path, original, { tempPath: tempPath(path), mode: entry.mode });
            }
            if (fs.lstatSync(path).mode !== entry.mode) mutate('chmodSync', path, entry.mode);
          } else if (stat) {
            if (entry.directory) {
              rmdirSync(path);
            } else {
              // A copied brief can inherit the source's read-only attribute.
              if (process.platform === 'win32' && (stat.mode & 0o222) === 0) mutate('chmodSync', path, 0o644);
              mutate('unlinkSync', path);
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
