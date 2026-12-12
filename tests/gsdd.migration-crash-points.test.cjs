const assert = require('node:assert/strict');
const { execFile } = require('node:child_process');
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { test } = require('node:test');

const REPO = path.resolve(__dirname, '..');
const CLI = path.join(REPO, 'bin', 'gsdd.mjs');
const SEAM = pathToFileURL(path.join(REPO, 'bin', 'lib', 'migration-writes.mjs')).href;
const MIGRATE = ['setup', '--migrate', '--yes'];
const CANARY = Buffer.from([0, 1, 13, 10, 128, 255]);
const POINT = 'migration-mutation ';

function run(command, args, cwd, preload) {
  const env = {
    ...process.env,
    GSDD_TEST_HOME: path.join(cwd, 'isolated-agent-home'),
    WORKSPINE_UPDATE_AWARENESS: '0',
    GSDD_UPDATE_AWARENESS: '0',
  };
  if (preload) env.NODE_OPTIONS = `--import=data:text/javascript,${encodeURIComponent(preload)}`;
  return new Promise((resolve, reject) => {
    execFile(command, args, { cwd, env, encoding: 'utf8', timeout: 45_000 }, (error, stdout, stderr) => {
      if (error && !Number.isInteger(error.code) && error.signal !== 'SIGKILL') return reject(error);
      resolve({ status: error?.code ?? (error ? null : 0), signal: error?.signal, output: stdout + stderr });
    });
  });
}

async function cli(args, cwd, stopAfter) {
  if (stopAfter === undefined) return run(process.execPath, [CLI, ...args], cwd);
  // Synchronous writes to a full stdout pipe can throw EAGAIN inside the
  // migration. Keep the trace outside the workspace and visible after SIGKILL.
  const trace = `${cwd}.mutations`;
  const preload = `
    import { openSync, writeFileSync } from 'node:fs';
    import { relative } from 'node:path';
    import { setMigrationMutationObserverForTest } from ${JSON.stringify(SEAM)};
    const fd = openSync(${JSON.stringify(trace)}, 'wx');
    let count = 0;
    setMigrationMutationObserverForTest((operation, target) => {
      writeFileSync(fd, ${JSON.stringify(POINT)} + (++count) + ' ' + operation + ' ' + relative(process.cwd(), target) + '\\n');
      if (count === ${stopAfter}) process.kill(process.pid, 'SIGKILL');
    });
  `;
  const result = await run(process.execPath, [CLI, ...args], cwd, preload);
  assert.ok(fs.existsSync(trace), result.output);
  const mutations = fs.readFileSync(trace, 'utf8').split('\n').filter((line) => line.startsWith(POINT));
  fs.unlinkSync(trace);
  return { ...result, mutations };
}

function legacyEntries(root, directory = root) {
  const children = fs.readdirSync(directory, { withFileTypes: true })
    .sort((left, right) => left.name.localeCompare(right.name, 'en'));
  return children.flatMap((child) => {
    const absolute = path.join(directory, child.name);
    const name = path.relative(root, absolute).split(path.sep).join('/');
    if (child.isDirectory()) return [{ path: `${name}/`, type: 'directory' }, ...legacyEntries(root, absolute)];
    assert.ok(child.isFile(), name);
    const bytes = fs.readFileSync(absolute);
    return [{ path: name, type: 'file', size: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') }];
  });
}

function assertComplete(workspace, result, original) {
  const work = path.join(workspace, '.work');
  const receiptPath = path.join(work, 'migration-receipt.json');
  assert.ok(fs.existsSync(receiptPath), result.output);
  const receipt = JSON.parse(fs.readFileSync(receiptPath, 'utf8'));
  assert.equal(receipt.status, 'complete', result.output);
  assert.equal(receipt.pre_migration_tree_sha256, original.sha256);
  assert.equal(receipt.pre_migration_entry_count, original.entryCount);
  assert.ok(!fs.existsSync(path.join(workspace, '.planning')));
  assert.ok(!fs.existsSync(path.join(workspace, '.workspine-migration-pending.json')));
  const launcher = fs.readFileSync(path.join(work, 'bin', 'gsdd.mjs'));
  const manifest = JSON.parse(fs.readFileSync(path.join(work, 'generation-manifest.json'), 'utf8'));
  assert.match(launcher.toString(), /Usage: node \.work\/bin\/gsdd\.mjs /);
  assert.equal(createHash('sha256').update(launcher).digest('hex'), manifest.runtimeHelpers['bin/gsdd.mjs']);
  assert.deepEqual(fs.readFileSync(path.join(work, 'consumer.bin')), CANARY);

  const reportedBackups = fs.readdirSync(workspace).filter((name) =>
    name.startsWith('.workspine-') && result.output.includes(name));
  for (const entry of original.entries) {
    const candidates = [
      path.join(work, entry.path),
      ...reportedBackups.flatMap((name) => [
        path.join(workspace, name, entry.path),
        path.join(workspace, name, 'files', '.work', entry.path),
      ]),
    ];
    assert.ok(candidates.some((candidate) => {
      const stat = fs.lstatSync(candidate, { throwIfNoEntry: false });
      if (entry.type === 'directory') return stat?.isDirectory();
      return stat?.isFile() && stat.size === entry.size
        && createHash('sha256').update(fs.readFileSync(candidate)).digest('hex') === entry.sha256;
    }), `Original .planning/${entry.path} was missing from .work and reported backups.\n${result.output}`);
  }
}

function mutationShape(line) {
  return line?.replace(/owner-[a-f0-9]{64}-\d+-[a-f0-9-]{36}/g, 'owner')
    .replace(/\.\d+\.[a-f0-9-]{36}\.tmp/g, '.atomic-tmp')
    .replace(/-[a-f0-9-]{36}(?=\/|$)/g, '-uuid')
    .replace(/[a-f0-9]{32}/g, 'transaction')
    .replace(/probe-[a-zA-Z0-9]{6}/g, 'probe');
}

test('every migration filesystem mutation can be followed by documented recovery', {
  concurrency: Math.min(8, os.availableParallelism()),
  skip: process.platform !== 'linux' && 'Ownerless claims use the Linux process table',
}, async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'workspine-migration-crash-points-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  const legacySource = path.join(root, 'v0.27.0');
  const clone = await run('git', ['clone', '--shared', '--quiet', '--branch', 'v0.27.0', REPO, legacySource], root);
  assert.equal(clone.status, 0, clone.output);
  const seed = path.join(root, 'legacy');
  fs.mkdirSync(seed);
  const init = await run(process.execPath, [
    path.join(legacySource, 'bin', 'gsdd.mjs'), 'init', '--auto', '--tools', 'agents',
  ], seed);
  assert.equal(init.status, 0, init.output);
  const planning = path.join(seed, '.planning');
  assert.equal(JSON.parse(fs.readFileSync(path.join(planning, 'config.json'), 'utf8')).initVersion, 'v1.1');
  fs.writeFileSync(path.join(planning, 'consumer.bin'), CANARY);
  const entries = legacyEntries(planning);
  const original = {
    entries,
    entryCount: entries.length,
    sha256: createHash('sha256').update(entries.map((entry) => JSON.stringify(entry)).join('\n')).digest('hex'),
  };

  const baseline = path.join(root, 'baseline');
  fs.cpSync(seed, baseline, { recursive: true });
  const full = await cli(MIGRATE, baseline, 0);
  assert.equal(full.status, 0, full.output);
  assertComplete(baseline, full, original);
  const { mutations } = full;
  for (const checkpoint of [
    'mkdirSync .workspine-migration-pending.json',
    'fsyncSync .workspine-migration-pending.json/.record.json.atomic-tmp',
    'renameSync .work',
    'renameSync .work/migration-receipt.json',
    'openSync .work/bin/.gsdd.mjs.transaction.migration-tmp',
    'writeFileSync .work/bin/.gsdd.mjs.transaction.migration-tmp',
    'fsyncSync .work/bin/.gsdd.mjs.transaction.migration-tmp',
    'renameSync .work/bin/gsdd.mjs',
    'renameSync .work/generation-manifest.json',
  ]) {
    assert.ok(mutations.some((line) => mutationShape(line).endsWith(` ${checkpoint}`)), `Missing mutation for ${checkpoint}`);
  }

  assert.ok(!mutations.some((line) => line.endsWith(' writeFileSync .work/bin/gsdd.mjs')));

  await Promise.all(mutations.map((mutation, index) => t.test(mutation, async () => {
    const n = index + 1;
    const workspace = path.join(root, `case-${n}`);
    fs.cpSync(seed, workspace, { recursive: true });
    try {
      const stopped = await cli(MIGRATE, workspace, n);
      assert.equal(stopped.signal, 'SIGKILL', stopped.output);
      const observed = stopped.mutations;
      assert.equal(observed.length, n);
      assert.equal(mutationShape(observed.at(-1)), mutationShape(mutation));
      assert.doesNotMatch(stopped.output, /Setup complete|Repository update complete|state already exists/);
      let repair = await cli(MIGRATE, workspace);
      if (repair.status !== 0) {
        assert.doesNotMatch(repair.output, /Setup complete|Repository update complete|state already exists/);
        const command = /Run `npx -y workspine (init|update)((?: [\w-]+)*)`/i.exec(repair.output);
        assert.ok(command, repair.output);
        repair = await cli(`${command[1]}${command[2]}`.split(' '), workspace);
      }
      assert.equal(repair.status, 0, repair.output);
      assertComplete(workspace, repair, original);
    } finally {
      fs.rmSync(workspace, { recursive: true, force: true });
    }
  })));
});
