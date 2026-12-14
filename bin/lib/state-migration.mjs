import { createHash, randomUUID } from 'crypto';
import { lstatSync, readFileSync, readdirSync, readlinkSync, realpathSync } from 'fs';
import { hostname } from 'os';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'path';
import { isDeepStrictEqual } from 'util';
import { writeFileAtomic } from './atomic-write.mjs';
import { parseFlagValue } from './cli-utils.mjs';
import { withGitignoreEntry } from './gitignore.mjs';
import { readManifest } from './manifest.mjs';
import { createMigrationWriteJournal, listMigrationRecoveryDirectories, migrationRecoveryDirectory, mkdirSync, renameSync, rmdirSync, syncMigrationDirectory, unlinkSync, writeFileSync } from './migration-writes.mjs';
import { collectExpectedRuntimeSurfaceGroups } from './runtime-freshness.mjs';
import { WORKFLOWS } from './workflows.mjs';
import { LEGACY_SIGNATURE, resolveStateDir } from './state-dir.mjs';

const RECEIPT_NAME = 'migration-receipt.json';
export const PENDING_RECORD_NAME = '.workspine-migration-pending.json';
const PENDING_RECORD_FILE = 'record.json';
const UUID = '[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}';
const OWNER_TOKEN = /^owner-([a-f0-9]{64})-([1-9]\d*)-[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const PENDING_TEMP = new RegExp(`^\\.record\\.json\\.[1-9]\\d*\\.${UUID}\\.tmp$`);
const RECEIPT_TEMP = new RegExp(`^\\.migration-receipt\\.json\\.[1-9]\\d*\\.${UUID}\\.tmp$`);
const PROBE_DIRECTORY = /^probe-[a-zA-Z0-9]{6}$/;
const OLD_PROBE_DIRECTORY = /^\.workspine-recovery-[a-zA-Z0-9]{6}$/;
const MIGRATION_CLI_NAMES = new Set(['gsdd.mjs', 'workspine', 'gsdd', 'gsdd-cli']);
const HISTORICAL_WORK_LAUNCHER_HASHES = new Set([
  '593d878eb2808dd318abccc67d0efef5b90addfc29a7a03f8114d1a1101a9fcf', // Published v0.36.0
  'a05350f46b25837a6f41d0e3874c045fe0bd468c0ca34cc95ba47848be97fa48', // In-tree launcher from #172 and #173
]);
export const MIGRATION_RECOVERY_FIX = 'Stop any running migration, preserve this workspace, and restore a pre-migration backup in a clean workspace. Then run `npx -y workspine setup --migrate --yes` there.';
export const MIGRATION_RECOVERY_REFUSAL = `A previous migration to .work/ did not finish or has retained recovery files. No files were written. Run \`npx -y workspine health\` to inspect the state. ${MIGRATION_RECOVERY_FIX}`;
export const LEGACY_LAUNCHER_WARNING = 'Incomplete legacy migration: .work/ still contains the .planning launcher.';
export const HISTORICAL_RECEIPT_WARNING = 'Incomplete legacy migration: the receipt was written before generated files were refreshed.';
export const LEGACY_LAUNCHER_REPAIR = 'From the workspace root, run `npx -y workspine init` to repair the generated files.';

function normalizedRelative(root, filePath) {
  return relative(root, filePath).replace(/\\/g, '/');
}

function formatReceipt(receipt) {
  return `${JSON.stringify(receipt, null, 2)}\n`;
}

function collectEntries(root, directory, entries, originalsByParent) {
  const originals = originalsByParent.get(directory);
  const children = new Set([...readdirSync(directory), ...(originals?.keys() ?? [])]);
  for (const name of [...children].sort((left, right) => left.localeCompare(right, 'en'))) {
    const filePath = join(directory, name);
    const entryPath = normalizedRelative(root, filePath);
    if (originals?.has(name)) {
      const original = originals.get(name);
      if (original) entries.push({ path: entryPath, type: 'file', size: original.size, sha256: original.sha256 });
      continue;
    }
    const stat = lstatSync(filePath);
    if (stat.isSymbolicLink()) throw new Error(`Refusing linked legacy entry: ${normalizedRelative(root, filePath)}`);
    if (stat.isDirectory()) {
      entries.push({ path: `${entryPath}/`, type: 'directory' });
      collectEntries(root, filePath, entries, originalsByParent);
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

export function digestLegacyTree(legacyDir, originals = new Map()) {
  const originalsByParent = new Map();
  for (const [path, original] of originals) {
    const parent = dirname(path);
    if (!originalsByParent.has(parent)) originalsByParent.set(parent, new Map());
    originalsByParent.get(parent).set(basename(path), original);
  }
  const entries = [];
  collectEntries(legacyDir, legacyDir, entries, originalsByParent);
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

function readLinkedManifest(workDir, manifestPath) {
  const target = realpathSync.native(manifestPath);
  const delta = relative(realpathSync.native(workDir), target);
  if (!delta || delta === '..' || delta.startsWith(`..${sep}`) || isAbsolute(delta)) return null;
  if (!lstatSync(target).isFile()) return null;
  return JSON.parse(readFileSync(target, 'utf8'));
}

function hasHistoricalGeneration(workDir, receipt, stateDirName = '.work') {
  // The manifest-owned launcher's state root identifies the generation pass.
  const helper = 'bin/gsdd.mjs';
  const manifestPath = join(workDir, 'generation-manifest.json');
  const stat = lstatSync(manifestPath, { throwIfNoEntry: false });
  const linked = stat?.isSymbolicLink();
  if (!linked && !stat?.isFile()) return false;
  const manifest = linked ? readLinkedManifest(workDir, manifestPath) : readManifest(workDir);
  const expectedHash = manifest?.runtimeHelpers?.[helper];
  if (typeof expectedHash !== 'string') return false;
  // Workspaces share launcher bytes. Linked manifests must also pass v0.36.0's date check.
  if (linked && (typeof manifest.generatedAt !== 'string' || typeof receipt.migrated_at !== 'string')) return false;
  const generated = Date.parse(manifest.generatedAt);
  const migrated = Date.parse(receipt.migrated_at);
  if (!Number.isFinite(generated) || !Number.isFinite(migrated)) return false;
  if (linked && generated < migrated) return false;
  const bin = lstatSync(join(workDir, 'bin'), { throwIfNoEntry: false });
  if (bin && !bin.isDirectory()) return false;
  const helperPath = join(workDir, helper);
  const launcher = lstatSync(helperPath, { throwIfNoEntry: false });
  if (!launcher) {
    // A dated final manifest can stand in for the missing bytes only for
    // launchers known to have shipped or been generated before promotion.
    return !linked && stateDirName === '.work' && generated >= migrated && HISTORICAL_WORK_LAUNCHER_HASHES.has(expectedHash);
  }
  if (!launcher.isFile()) return false;
  // Matching launcher bytes can verify generation across clock corrections.
  const bytes = readFileSync(helperPath);
  if (!bytes.includes(`Usage: node ${stateDirName}/bin/gsdd.mjs `)) return false;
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
  const finished = state.status === 'current' && (receipt === 'complete' || receipt === 'historical');
  const path = join(state.root, PENDING_RECORD_NAME);
  const pending = receipt === 'pending' || receipt === 'unverified' ? `${state.name}/${RECEIPT_NAME}` : PENDING_RECORD_NAME;
  try {
    const stat = lstatSync(path, { throwIfNoEntry: false });
    if (!stat) {
      if (state.status === 'current') {
        if (receipt === 'unverified' && canRepairHistoricalMove(state, receiptData)) {
          return { receipt, pending, historicalRepair: true };
        }
        if (receipt === 'absent' && hasLegacyLauncher(state.dir)) return { receipt, legacyLauncher: true };
      }
      return receipt === 'pending' || receipt === 'unverified' ? { receipt, pending } : { receipt };
    }
    if (finished) {
      const marker = readPendingRecord(path, stat);
      if (markerMatchesReceipt(marker, receiptData)) return { receipt, staleMarker: marker };
    }
    if (state.status === 'legacy_migratable') {
      const marker = readRetryMarker(state, path, stat);
      if (marker && pendingOwnerStopped(state, marker)) return { receipt, pending, retryMarker: marker };
    }
    if (state.status === 'current' && (receipt === 'absent' || receipt === 'pending')) {
      const marker = readPendingRecord(path, stat);
      if (marker.stat.isDirectory() && pendingOwnerStopped(state, marker) && isPendingReceipt(marker.data)
        && (!receiptData || isDeepStrictEqual(marker.data, receiptData))) {
        return { receipt, pending, resumeMarker: marker };
      }
    }
  } catch {
    // Preserve unreadable or unexpected contents at the reserved path.
  }
  if (finished) return { receipt, preservedMarker: true };
  return { receipt, pending };
}

function canRepairHistoricalMove(state, receipt) {
  if (!receipt || receipt.status !== undefined) return false;
  const pending = { ...receipt, status: 'pending' };
  if (!isPendingReceipt(pending)) return false;
  // A published migration may have refreshed templates before replacing the
  // legacy launcher. Its original manifest still owns that launcher.
  if (hasHistoricalGeneration(state.dir, receipt, '.planning')) return true;
  const originals = new Map([[join(state.dir, RECEIPT_NAME), null]]);
  const digest = digestLegacyTree(state.dir, originals);
  return matchesLegacyTree({ ...state, detectedInitVersion: 'v1.1' }, pending, digest);
}

function hasLegacyLauncher(workDir) {
  try {
    const bin = join(workDir, 'bin');
    if (!lstatSync(bin, { throwIfNoEntry: false })?.isDirectory()) return false;
    const launcher = join(bin, 'gsdd.mjs');
    return lstatSync(launcher, { throwIfNoEntry: false })?.isFile()
      && readFileSync(launcher).includes('Usage: node .planning/bin/gsdd.mjs ');
  } catch {
    return false;
  }
}

function ownerScope() {
  try {
    // The PID is meaningful only on the originating host and PID namespace.
    const namespace = process.platform === 'linux' ? readlinkSync('/proc/self/ns/pid') : '';
    return createHash('sha256').update(hostname()).update('\0').update(namespace).digest('hex');
  } catch {
    return null;
  }
}

function newOwnerToken() {
  const scope = ownerScope();
  return scope && `owner-${scope}-${process.pid}-${randomUUID()}`;
}

function stoppedOwner(owner) {
  const [, scope, pidText] = OWNER_TOKEN.exec(owner);
  const pid = Number(pidText);
  if (scope !== ownerScope() || pid > 0x7fffffff) return false;
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    return error.code === 'ESRCH';
  }
}

function pendingOwnerStopped(state, marker) {
  if (marker.owner) return stoppedOwner(marker.owner);
  if (process.platform !== 'linux' || marker.stat.uid !== process.geteuid()) return false;
  if (readlinkSync('/proc/self') !== String(process.pid)) return false;

  // An ownerless claim cannot establish process identity. Refuse if a
  // same-user CLI can target this workspace, or its process context cannot
  // be read to rule that out.
  const root = realpathSync(state.root);
  for (const pid of readdirSync('/proc')) {
    if (!/^[1-9]\d*$/.test(pid) || Number(pid) === process.pid) continue;
    const processDir = join('/proc', pid);
    if (lstatSync(processDir, { throwIfNoEntry: false })?.uid !== marker.stat.uid) continue;
    try {
      const argv = readFileSync(join(processDir, 'cmdline'), 'utf8').split('\0');
      const command = argv.findIndex((arg, index) => index > 1
        && (arg === 'setup' || arg === 'init') && MIGRATION_CLI_NAMES.has(basename(argv[index - 1])));
      if (command === -1) continue;
      if (legacyMigrationTargetsWorkspace(root, processDir, argv.slice(command + 1))) return false;
    } catch (error) {
      if (error?.code !== 'ENOENT' && error?.code !== 'ESRCH') return false;
    }
  }
  return true;
}

function findStoppedLegacyProbes(state, directories) {
  const probes = [];
  // Older releases probed recovery storage at the workspace root before
  // acquiring a claim. Only a stopped publisher's empty probe can be removed.
  try {
    for (const name of directories) {
      if (!OLD_PROBE_DIRECTORY.test(name)) continue;
      const path = join(state.root, name);
      const stat = lstatSync(path, { throwIfNoEntry: false });
      if (stat?.isDirectory() && stat.uid === process.geteuid()
        && (stat.mode & 0o777) === 0o700 && readdirSync(path).length === 0) {
        probes.push({ name, path, stat });
      }
    }
    return probes.length > 0 && pendingOwnerStopped(state, probes[0]) ? probes : [];
  } catch {
    // Unreadable probe or process evidence cannot establish a stopped publisher.
    return [];
  }
}

function legacyMigrationTargetsWorkspace(root, processDir, args) {
  const { value: explicitRoot } = parseFlagValue(args, '--workspace-root');
  if (explicitRoot && isAbsolute(explicitRoot)) return realpathSync(explicitRoot) === root;
  const cwd = readlinkSync(join(processDir, 'cwd'));
  if (explicitRoot) return realpathSync(resolve(cwd, explicitRoot)) === root;
  const fromRoot = relative(root, cwd);
  if (fromRoot !== '..' && !fromRoot.startsWith(`..${sep}`)) return true;
  // Init and Git discovery can override an implicit workspace root.
  const environment = readFileSync(join(processDir, 'environ'), 'utf8');
  return /(?:^|\0)(?:GSDD_WORKSPACE_ROOT|GIT_DIR|GIT_WORK_TREE)=[^\0]/.test(environment);
}

function readPendingRecord(path, stat) {
  let recordPath = path;
  let recordStat = stat;
  let owner;
  if (stat.isDirectory()) {
    const entries = readdirSync(path);
    owner = entries.find((entry) => OWNER_TOKEN.test(entry));
    const ownerStat = owner && lstatSync(join(path, owner));
    if (owner && entries.length === 1) {
      recordPath = join(path, owner);
      recordStat = ownerStat;
    } else if (!entries.includes(PENDING_RECORD_FILE) || entries.length !== (owner ? 2 : 1)
      || (ownerStat && (!ownerStat.isFile() || ownerStat.size !== 0))) {
      throw new Error('Pending migration record directory contains unexpected entries.');
    } else {
      recordPath = join(path, PENDING_RECORD_FILE);
      recordStat = lstatSync(recordPath);
    }
  }
  if (!recordStat.isFile()) throw new Error('Pending migration record must be a regular file.');
  return { stat, recordStat, recordPath, owner, data: JSON.parse(readFileSync(recordPath, 'utf8')) };
}

function readRetryMarker(state, path, stat) {
  const digest = digestLegacyTree(state.legacyDir);
  try {
    const marker = readPendingRecord(path, stat);
    if (!matchesLegacyTree(state, marker.data, digest)) return null;
    return stat.isDirectory() ? marker : { ...marker, partial: true };
  } catch {
    // Older publishers can stop before the atomic replacement of record.json.
    // Only the paths and byte prefixes produced by a publisher may be claimed.
  }
  if (stat.isFile()) {
    const data = partialReceipt(state, digest, readFileSync(path, 'utf8'));
    return data && { stat, recordStat: stat, recordPath: path, data, partial: true };
  }
  if (!stat.isDirectory()) return null;
  const children = readdirSync(path);
  let owner;
  const records = [];
  const extras = [];
  for (const name of children) {
    const child = join(path, name);
    const childStat = lstatSync(child);
    if (PROBE_DIRECTORY.test(name) && childStat.isDirectory() && readdirSync(child).length === 0) {
      extras.push({ path: child, directory: true });
    } else if (OWNER_TOKEN.test(name) && childStat.isFile() && !owner) {
      owner = name;
      if (childStat.size) records.push({ path: child, stat: childStat });
    } else if ((name === PENDING_RECORD_FILE || PENDING_TEMP.test(name)) && childStat.isFile()) {
      records.push({ path: child, stat: childStat });
      if (name !== PENDING_RECORD_FILE) extras.push({ path: child });
    } else {
      return null;
    }
  }
  let data;
  for (const record of records) {
    const bytes = readFileSync(record.path, 'utf8');
    const candidate = partialReceipt(state, digest, bytes);
    if (!candidate) return null;
    if (!data || bytes === formatReceipt(candidate)) data = candidate;
  }
  data ??= pendingReceipt(state, digest, new Date().toISOString());
  return { stat, owner, data, partial: true, extras, records };
}

function partialReceipt(state, digest, bytes) {
  const date = /"migrated_at": "([^"]*)"/.exec(bytes)?.[1];
  if (date && !Number.isFinite(Date.parse(date))) return null;
  const data = pendingReceipt(state, digest, date ?? new Date().toISOString());
  if (date) return formatReceipt(data).startsWith(bytes) ? data : null;
  const prefix = formatReceipt(data).split(data.migrated_at)[0];
  if (prefix.startsWith(bytes)) return data;
  if (!bytes.startsWith(prefix)) return null;
  return /^\d{0,4}(?:[-:.TZ\d]*)$/.test(bytes.slice(prefix.length)) ? data : null;
}

function markerMatchesReceipt(marker, receipt) {
  return isDeepStrictEqual(marker.data, { ...receipt, status: 'pending' });
}

function sameFileIdentity(left, right, renamed = false) {
  return right && left.dev === right.dev && left.ino === right.ino
    && left.size === right.size && left.mtimeMs === right.mtimeMs && (renamed || left.ctimeMs === right.ctimeMs);
}

function claimPendingRecord(state, path, original) {
  const owner = newOwnerToken();
  if (!owner || !pendingOwnerStopped(state, original)
    || !sameFileIdentity(original.stat, lstatSync(path, { throwIfNoEntry: false }))
    || !sameFileIdentity(original.recordStat, lstatSync(original.recordPath, { throwIfNoEntry: false }))) {
    throw new Error(`Pending migration record or owner changed. ${MIGRATION_RECOVERY_REFUSAL}`);
  }
  // Each source can be renamed once. For an ownerless marker the receipt
  // itself becomes the owner file, so a stop during the claim leaves both.
  const source = original.owner ? join(path, original.owner) : original.recordPath;
  renameSync(source, join(path, owner));
  const current = readPendingRecord(path, lstatSync(path));
  if (current.owner !== owner || current.stat.dev !== original.stat.dev || current.stat.ino !== original.stat.ino
    || !sameFileIdentity(original.recordStat, current.recordStat, source === original.recordPath)
    || !isDeepStrictEqual(original.data, current.data)) {
    throw new Error('Pending migration record changed during retry.');
  }
  return current;
}

function claimRetryMarker(state, path, marker) {
  if (!marker.partial) return claimPendingRecord(state, path, marker);
  const owner = newOwnerToken();
  if (!owner || !pendingOwnerStopped(state, marker)
    || !sameFileIdentity(marker.stat, lstatSync(path, { throwIfNoEntry: false }))
    || marker.records?.some((record) => !sameFileIdentity(record.stat, lstatSync(record.path, { throwIfNoEntry: false })))) {
    throw new Error(`Pending migration claim changed. ${MIGRATION_RECOVERY_REFUSAL}`);
  }
  if (!marker.stat.isDirectory()) {
    unlinkSync(path);
    return publishPendingRecord(path, marker.data);
  }
  const claimPath = join(path, owner);
  if (marker.owner) {
    renameSync(join(path, marker.owner), claimPath);
  } else {
    // The ownerless process scan excludes any other CLI targeting this root.
    writeFileSync(claimPath, '', { flag: 'wx', mode: 0o600 });
  }
  writeFileAtomic(join(path, PENDING_RECORD_FILE), formatReceipt(marker.data));
  for (const extra of marker.extras) {
    if (extra.directory) rmdirSync(extra.path);
    else unlinkSync(extra.path);
  }
  if (lstatSync(claimPath).size) writeFileSync(claimPath, '');
  return readPendingRecord(path, lstatSync(path));
}

function removeMatchingPendingRecord(path, receipt, original) {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (!stat) return false;
  if (!sameFileIdentity(original.stat, stat)) throw new Error('Pending migration record changed.');
  const current = readPendingRecord(path, stat);
  if (current.owner !== original.owner || !markerMatchesReceipt(current, receipt)
    || !sameFileIdentity(original.stat, lstatSync(path, { throwIfNoEntry: false }))
    || !sameFileIdentity(original.recordStat, lstatSync(current.recordPath, { throwIfNoEntry: false }))) {
    throw new Error('Pending migration record changed or does not match the receipt.');
  }
  if (current.recordPath === path) {
    unlinkSync(path);
  } else {
    // Drop the exclusive claim in one operation. An interruption during
    // scratch cleanup cannot leave an ambiguous empty pending directory.
    const retired = join(dirname(path), `.workspine-migration-retired-${randomUUID()}`);
    renameSync(path, retired);
    syncMigrationDirectory(dirname(path));
    unlinkSync(join(retired, basename(current.recordPath)));
    if (current.owner && current.owner !== basename(current.recordPath)) unlinkSync(join(retired, current.owner));
    rmdirSync(retired);
  }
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
    const path = join(state.root, PENDING_RECORD_NAME);
    const marker = staleMarker.owner ? claimPendingRecord(state, path, staleMarker) : staleMarker;
    if (!removeMatchingPendingRecord(path, receipt, marker)) return false;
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
  const owner = newOwnerToken();
  try {
    if (owner) writeFileSync(join(path, owner), '', { flag: 'wx', mode: 0o600 });
    writeFileAtomic(join(path, PENDING_RECORD_FILE), formatReceipt(receipt));
  } catch (error) {
    try {
      const current = lstatSync(path, { throwIfNoEntry: false });
      if (current?.dev === original.dev && current.ino === original.ino) {
        if (owner && lstatSync(join(path, owner), { throwIfNoEntry: false })) unlinkSync(join(path, owner));
        rmdirSync(path);
      }
    } catch (cleanupError) {
      if (cleanupError?.code !== 'ENOENT') {
        throw new AggregateError([error, cleanupError], `${String(error?.message ?? error)}\nCould not remove the unpublished pending migration record: ${String(cleanupError?.message ?? cleanupError)}`);
      }
    }
    throw error;
  }
  return readPendingRecord(path, lstatSync(path));
}

function pendingReceipt(state, digest, migratedAt) {
  return {
    schema_version: 1,
    status: 'pending',
    signature: LEGACY_SIGNATURE,
    source: '.planning',
    destination: '.work',
    detected_init_version: state.detectedInitVersion,
    pre_migration_entry_count: digest.entryCount,
    pre_migration_tree_sha256: digest.sha256,
    migrated_at: migratedAt,
    method: 'same-parent-rename',
  };
}

function isPendingReceipt(receipt) {
  return typeof receipt?.migrated_at === 'string' && Number.isFinite(Date.parse(receipt.migrated_at))
    && Number.isSafeInteger(receipt.pre_migration_entry_count)
    && /^[a-f0-9]{64}$/.test(receipt.pre_migration_tree_sha256)
    && isDeepStrictEqual(receipt, pendingReceipt({ detectedInitVersion: 'v1.1' }, {
      entryCount: receipt.pre_migration_entry_count,
      sha256: receipt.pre_migration_tree_sha256,
    }, receipt.migrated_at));
}

function matchesLegacyTree(state, receipt, digest = digestLegacyTree(state.legacyDir)) {
  return isPendingReceipt(receipt) && isDeepStrictEqual(receipt, pendingReceipt(state, digest, receipt.migrated_at));
}

function canResumeMigration(state, recovery, directories) {
  if (!recovery.resumeMarker) return false;
  const storage = migrationRecoveryDirectory(state.root, recovery.resumeMarker.data);
  return directories.every((directory) => directory === basename(storage))
    && !lstatSync(join(storage, 'recovery.json'), { throwIfNoEntry: false });
}

export function decideMigrationRecovery(state, recovery, directories, {
  platform = process.platform,
  findStoppedLegacyProbes: readStoppedProbes = findStoppedLegacyProbes,
} = {}) {
  if (directories === null) return { action: 'refuse', staleProbes: [] };
  if (canResumeMigration(state, recovery, directories)) return { action: 'resume', staleProbes: [] };

  const staleProbes = state.status === 'legacy_migratable' && platform === 'linux'
    ? readStoppedProbes(state, directories) : [];
  const hasRetained = directories.some((name) => !staleProbes.some((probe) => probe.name === name));
  const completed = state.status === 'current' && ['complete', 'historical'].includes(recovery.receipt);
  if ((recovery.pending && !recovery.retryMarker) || (hasRetained && !completed)) {
    return { action: 'refuse', staleProbes: [] };
  }
  return { action: recovery.retryMarker || staleProbes.length ? 'retry' : 'proceed', staleProbes };
}

export function restoreInterruptedMigration(state, recovery) {
  const directories = listMigrationRecoveryDirectories(state.root);
  if (decideMigrationRecovery(state, recovery, directories).action !== 'resume') {
    throw new Error(MIGRATION_RECOVERY_REFUSAL);
  }
  const path = join(state.root, PENDING_RECORD_NAME);
  const marker = recovery.resumeMarker;
  const originalRoot = lstatSync(state.dir);
  const receiptPath = join(state.dir, RECEIPT_NAME);
  const receipt = readMigrationReceipt(state.dir);
  if (resolveStateDir(state.root).status !== 'current' || (receipt && !isDeepStrictEqual(receipt, marker.data))) {
    throw new Error(MIGRATION_RECOVERY_REFUSAL);
  }
  const journal = createMigrationWriteJournal(state.root, writeFileAtomic);
  journal.attach(marker.data);
  const entries = journal.loadInterrupted((local, original) => {
    if (local === '.gitignore') {
      const current = original?.toString('utf8') ?? '';
      const ignoreState = `${state.name}/`;
      const ignoreLocal = `${ignoreState}.local/`;
      const untracked = withGitignoreEntry(current, ignoreState);
      return [
        withGitignoreEntry(current, ignoreLocal),
        untracked,
        withGitignoreEntry(untracked, ignoreLocal),
      ];
    }
    return collectExpectedRuntimeSurfaceGroups({ cwd: state.root, workflows: WORKFLOWS })
      .flatMap((group) => group.entries)
      .filter((entry) => entry.relativePath === local)
      .map((entry) => entry.expectedContent);
  });
  const originals = new Map([[receiptPath, null]]);
  for (const [target, entry] of entries) {
    if (target.startsWith(`${state.dir}${sep}`)) originals.set(target, entry.backup ? entry : null);
  }
  const temps = readdirSync(state.dir).filter((name) => RECEIPT_TEMP.test(name)).map((name) => join(state.dir, name));
  for (const temp of temps) {
    if (!lstatSync(temp).isFile()) throw new Error(MIGRATION_RECOVERY_REFUSAL);
    originals.set(temp, null);
  }
  const digest = digestLegacyTree(state.dir, originals);
  if (!matchesLegacyTree({ ...state, detectedInitVersion: 'v1.1' }, marker.data, digest)) {
    throw new Error(`The original .planning tree could not be verified. ${MIGRATION_RECOVERY_REFUSAL}`);
  }
  const claimed = claimPendingRecord(state, path, marker);
  const activeRoot = lstatSync(state.dir, { throwIfNoEntry: false });
  if (activeRoot?.dev !== originalRoot.dev || activeRoot.ino !== originalRoot.ino
    || resolveStateDir(state.root).status !== 'current') {
    throw new Error('Migration roots changed during recovery.');
  }
  journal.restore();
  journal.syncWrittenFiles();
  journal.retireInterrupted();
  for (const temp of temps) unlinkSync(temp);
  if (receipt) unlinkSync(receiptPath);
  syncMigrationDirectory(state.dir);
  renameSync(state.dir, state.legacyDir);
  syncMigrationDirectory(state.root);
  removeMatchingPendingRecord(path, claimed.data, claimed);
}

export function migrateLegacyState(root, {
  now = new Date(),
  rename = renameSync,
  writeReceipt = writeFileAtomic,
  retryMarker,
  prepare,
} = {}) {
  const state = resolveStateDir(root);
  if (state.status !== 'legacy_migratable' || state.signature !== LEGACY_SIGNATURE) {
    throw new Error(`Legacy state is not migratable (${state.status}${state.reason ? `: ${state.reason}` : ''}).`);
  }

  const originalRoot = lstatSync(state.legacyDir);
  const receipt = retryMarker?.data ?? pendingReceipt(state, digestLegacyTree(state.legacyDir), now.toISOString());
  const receiptPath = join(state.dir, RECEIPT_NAME);
  const pendingPath = join(state.root, PENDING_RECORD_NAME);
  const { action, staleProbes } = decideMigrationRecovery(state, { retryMarker }, listMigrationRecoveryDirectories(state.root));
  if (action === 'refuse') throw new Error(MIGRATION_RECOVERY_REFUSAL);
  // Keep the exclusive record outside both roots through the move and rollback.
  let marker = retryMarker ? claimRetryMarker(state, pendingPath, retryMarker) : publishPendingRecord(pendingPath, receipt);
  if (retryMarker) {
    const directories = listMigrationRecoveryDirectories(state.root);
    if (!directories || directories.some((name) => !staleProbes.some((probe) => probe.name === name))
      || !matchesLegacyTree(state, receipt) || !originalRootsStillPresent()) {
      throw new Error(MIGRATION_RECOVERY_REFUSAL);
    }
  }

  function originalRootsStillPresent() {
    const activeLegacy = lstatSync(state.legacyDir, { throwIfNoEntry: false });
    return activeLegacy?.isDirectory() && activeLegacy.dev === originalRoot.dev && activeLegacy.ino === originalRoot.ino
      && !lstatSync(state.dir, { throwIfNoEntry: false });
  }

  let moved = false;
  function releasePendingRecord() {
    if (moved && !isDeepStrictEqual(readMigrationReceipt(state.dir), { ...receipt, status: 'complete' })) {
      throw new Error('The completed migration receipt changed before pending record cleanup.');
    }
    return removeMatchingPendingRecord(pendingPath, receipt, marker);
  }

  try {
    if (staleProbes.length && (!originalRootsStillPresent() || !matchesLegacyTree(state, receipt))) {
      throw new Error(MIGRATION_RECOVERY_REFUSAL);
    }
    for (const probe of staleProbes) {
      if (!sameFileIdentity(probe.stat, lstatSync(probe.path, { throwIfNoEntry: false }))) {
        throw new Error('Legacy migration storage probe changed during retry.');
      }
      rmdirSync(probe.path);
    }
    if (prepare) {
      prepare(pendingPath, receipt);
      marker = readPendingRecord(pendingPath, lstatSync(pendingPath));
    }
    if (!retryMarker && !originalRootsStillPresent()) {
      throw new Error('Migration refused because the planning roots changed before the move.');
    }
    syncMigrationDirectory(pendingPath);
    syncMigrationDirectory(state.root);
    rename(state.legacyDir, state.dir);
    moved = true;
    syncMigrationDirectory(state.root);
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
