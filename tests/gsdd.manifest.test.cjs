/**
 * GSDD CLI Tests - Generation Manifest / Template Refresh
 */

const { test, describe, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert');
const { execFileSync } = require('node:child_process');
const { createHash } = require('node:crypto');
const fs = require('fs');
const path = require('path');
const { pathToFileURL } = require('node:url');
const {
  cleanup,
  createTempProject,
  loadGsdd,
  readJson,
  runCliAsMain,
  setNonInteractiveStdin,
  withEnv,
} = require('./gsdd.helpers.cjs');

describe('generation manifest', () => {
  let tmpDir;

  beforeEach(() => {
    tmpDir = createTempProject();
  });

  afterEach(() => {
    cleanup(tmpDir);
  });

  async function initProject() {
    const restoreStdin = setNonInteractiveStdin();
    try {
      const gsdd = await loadGsdd(tmpDir);
      await gsdd.cmdInit();
    } finally {
      restoreStdin();
    }
  }

  async function initProjectWithArgs(...args) {
    const restoreStdin = setNonInteractiveStdin();
    try {
      const gsdd = await loadGsdd(tmpDir);
      await gsdd.cmdInit(...args);
    } finally {
      restoreStdin();
    }
  }

  function sha256(content) {
    return createHash('sha256').update(content).digest('hex');
  }

  function writeRawManifest(manifestPath, manifest) {
    fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2));
  }

  function snapshotTree(directory, prefix = '') {
    return fs.readdirSync(directory, { withFileTypes: true })
      .flatMap((entry) => {
        const relative = path.join(prefix, entry.name);
        const full = path.join(directory, entry.name);
        return entry.isDirectory()
          ? [{ path: `${relative.replace(/\\/g, '/')}/`, directory: true }, ...snapshotTree(full, relative)]
          : [{ path: relative.replace(/\\/g, '/'), bytes: fs.readFileSync(full) }];
      })
      .sort((left, right) => left.path.localeCompare(right.path));
  }

  async function loadAtomicWrite() {
    return import(pathToFileURL(path.join(__dirname, '..', 'bin', 'lib', 'atomic-write.mjs')).href);
  }

  async function loadGenerationManifest() {
    return import(pathToFileURL(path.join(__dirname, '..', 'bin', 'lib', 'manifest.mjs')).href);
  }

  async function loadTemplates() {
    return import(pathToFileURL(path.join(__dirname, '..', 'bin', 'lib', 'templates.mjs')).href);
  }

  test('init writes generation-manifest.json with correct shape', async () => {
    await initProject();

    const manifestPath = path.join(tmpDir, '.work', 'generation-manifest.json');
    assert.ok(fs.existsSync(manifestPath), 'generation-manifest.json must exist after init');

    const manifest = readJson(manifestPath);
    assert.ok(manifest.frameworkVersion, 'manifest must have frameworkVersion');
    assert.ok(manifest.generatedAt, 'manifest must have generatedAt');
    assert.ok(manifest.templates, 'manifest must have templates');
    assert.ok(manifest.templates.delegates, 'manifest must have templates.delegates');
    assert.ok(manifest.templates.research, 'manifest must have templates.research');
    assert.ok(manifest.templates.codebase, 'manifest must have templates.codebase');
    assert.ok(manifest.templates.brownfieldChange, 'manifest must have templates.brownfieldChange');
    assert.ok(manifest.templates.root, 'manifest must have templates.root');
    assert.ok(manifest.roles, 'manifest must have roles');
    assert.ok(manifest.runtimeHelpers, 'manifest must have runtimeHelpers');
    assert.ok(Object.keys(manifest.templates.delegates).length >= 10);
    assert.ok(Object.keys(manifest.roles).length >= 9);
    assert.ok(Object.keys(manifest.runtimeHelpers).includes('bin/gsdd.mjs'));
    assert.ok(Object.keys(manifest.runtimeHelpers).includes('bin/lib/candidate-provenance.mjs'));
    assert.match(Object.values(manifest.templates.delegates)[0], /^[a-f0-9]{64}$/);
    assert.match(manifest.runtimeHelpers['bin/gsdd.mjs'], /^[a-f0-9]{64}$/);
    assert.match(manifest.runtimeHelpers['bin/gsdd'], /^[a-f0-9]{64}$/);
    assert.match(manifest.runtimeHelpers['bin/gsdd.cmd'], /^[a-f0-9]{64}$/);
  });

  test('manifest inventories every adapter source and emitted local target', async () => {
    await initProjectWithArgs('--auto', '--tools', 'all');

    const manifest = readJson(path.join(tmpDir, '.work', 'generation-manifest.json'));
    const expectedSources = [
      'bin/adapters/agents.mjs',
      'bin/adapters/claude.mjs',
      'bin/adapters/codex.mjs',
      'bin/adapters/index.mjs',
      'bin/adapters/opencode.mjs',
    ];
    assert.deepStrictEqual(Object.keys(manifest.adapterSources).sort(), expectedSources);
    for (const alias of ['agents', 'claude', 'codex', 'opencode', 'cursor', 'copilot', 'gemini']) {
      assert.ok(manifest.adapterInventory[alias], `${alias} must be inventoried through the adapter index`);
    }
    for (const source of expectedSources) {
      assert.strictEqual(
        manifest.adapterSources[source],
        sha256(fs.readFileSync(path.join(__dirname, '..', source))),
        `${source} must be source-derived`,
      );
    }

    const generated = Object.keys(manifest.adapterFiles);
    for (const required of [
      '.agents/skills/work-plan/SKILL.md',
      '.claude/skills/work-plan/SKILL.md',
      '.claude/commands/work-plan.md',
      '.claude/agents/work-plan-checker.md',
      '.opencode/commands/work-plan.md',
      '.opencode/agents/work-plan-checker.md',
      '.codex/agents/work-plan-checker.toml',
      'AGENTS.md',
    ]) {
      assert.ok(generated.includes(required), `${required} must be manifest-owned`);
    }
    for (const [relativePath, ownership] of Object.entries(manifest.adapterFiles)) {
      assert.match(ownership.source, /^bin\/(adapters|lib)\/.+\.mjs$/);
      assert.match(ownership.sourceHash, /^[a-f0-9]{64}$/);
      assert.strictEqual(ownership.hash, sha256(fs.readFileSync(path.join(tmpDir, ...relativePath.split('/')))));
    }
  });

  test('scoped adapter updates merge existing ownership and retain governance', async () => {
    await initProjectWithArgs('--auto', '--tools', 'all');

    const manifestPath = path.join(tmpDir, '.work', 'generation-manifest.json');
    const before = readJson(manifestPath);
    const claudePath = '.claude/skills/work-plan/SKILL.md';
    const codexPath = '.codex/agents/work-plan-checker.toml';
    const opencodePath = '.opencode/agents/work-plan-checker.md';
    const governancePath = 'AGENTS.md';
    for (const relativePath of [claudePath, codexPath, opencodePath, governancePath]) {
      assert.ok(before.adapterFiles[relativePath], `${relativePath} must be owned before scoped update`);
    }

    const claudeTarget = path.join(tmpDir, ...claudePath.split('/'));
    fs.writeFileSync(claudeTarget, 'consumer-modified Claude skill bytes\n');

    let result = await runCliAsMain(tmpDir, ['update']);
    assert.strictEqual(result.exitCode, 0, result.output);
    const afterClaude = readJson(manifestPath);
    assert.deepStrictEqual(afterClaude.adapterFiles[codexPath], before.adapterFiles[codexPath]);
    assert.deepStrictEqual(afterClaude.adapterFiles[opencodePath], before.adapterFiles[opencodePath]);
    assert.deepStrictEqual(afterClaude.adapterFiles[governancePath], before.adapterFiles[governancePath]);
    assert.strictEqual(
      Object.keys(afterClaude.adapterFiles).length,
      Object.keys(before.adapterFiles).length,
      'scoped reconciliation must preserve unselected ownership entries',
    );
    assert.strictEqual(
      afterClaude.adapterFiles[claudePath].hash,
      sha256(fs.readFileSync(claudeTarget)),
      'Claude scope must reconcile the selected target',
    );

    result = await runCliAsMain(tmpDir, ['update']);
    assert.strictEqual(result.exitCode, 0, result.output);
    const afterCodex = readJson(manifestPath);
    assert.deepStrictEqual(afterCodex.adapterFiles[opencodePath], before.adapterFiles[opencodePath]);
    assert.deepStrictEqual(afterCodex.adapterFiles[governancePath], before.adapterFiles[governancePath]);

    result = await runCliAsMain(tmpDir, ['update']);
    assert.strictEqual(result.exitCode, 0, result.output);
    const afterNoArg = readJson(manifestPath);
    assert.deepStrictEqual(afterNoArg.adapterFiles[governancePath], before.adapterFiles[governancePath]);
  });

  function runShellNext(cwd) {
    const output = execFileSync(path.join(cwd, '.work/bin/gsdd'), ['next'], {
      cwd, encoding: 'utf8', stdio: 'pipe', env: { ...process.env, WORKSPINE_UPDATE_AWARENESS: '0' },
    });
    assert.strictEqual(JSON.parse(output).operation, 'next');
  }

  test('Git CRLF checkout stays byte-stable through health and update', async (t) => {
    const out = createTempProject();
    t.after(() => cleanup(out));
    const git = (...args) => execFileSync('git', args, { cwd: tmpDir, encoding: 'utf8', stdio: 'pipe' });
    git('init', '-q');
    git('config', 'core.autocrlf', 'true');
    const ignore = path.join(tmpDir, '.gitignore');
    fs.writeFileSync(ignore, 'build/\r\nlogs/\r\n');
    const setup = await runCliAsMain(tmpDir, ['setup', '--all', '--yes']);
    assert.strictEqual(setup.exitCode, 0, setup.output);
    git('add', '.work', '.agents', '.claude', '.opencode', '.codex', 'AGENTS.md', '.gitignore');
    git('checkout-index', '--all', `--prefix=${out.replace(/\\/g, '/')}/`);
    const diff = () => git(`--work-tree=${out}`, 'diff', '--name-only');
    assert.strictEqual(diff(), '');
    const template = path.join(out, '.work/templates/spec.md');
    assert.match(fs.readFileSync(template, 'utf8'), /\r\n/);
    const before = snapshotTree(out);
    const health = async () => JSON.parse((await runCliAsMain(out, ['health', '--json'])).stdout);
    assert.strictEqual((await health()).status, 'healthy');
    const result = await runCliAsMain(out, ['update']);
    assert.strictEqual(result.exitCode, 0, result.output);
    assert.strictEqual(diff(), '');
    assert.ok(!fs.existsSync(path.join(out, '.work/.local/template-recovery')));
    assert.strictEqual(sha256(JSON.stringify(snapshotTree(out))), sha256(JSON.stringify(before)));
    assert.strictEqual((await health()).status, 'healthy');
    if (process.platform === 'linux') runShellNext(out);
    assert.strictEqual(fs.readFileSync(ignore, 'utf8'), 'build/\r\nlogs/\r\n.work/.local/\r\n');

    fs.appendFileSync(template, 'owner edit\r\n');
    const edited = fs.readFileSync(template);
    assert.ok((await health()).warnings.some(({ id, message }) => id === 'W2' && message.includes('spec.md')));
    const refresh = await runCliAsMain(out, ['update']);
    assert.strictEqual(refresh.exitCode, 0, refresh.output);
    const recovery = path.join(out, '.work/.local/template-recovery');
    const copies = fs.readdirSync(recovery).filter((file) => file.endsWith('.original'));
    assert.strictEqual(copies.length, 1);
    assert.deepStrictEqual(fs.readFileSync(path.join(recovery, copies[0])), edited);
  });

  test('update repairs a previously checked out CRLF shell launcher without backup churn', async (t) => {
    if (process.platform !== 'linux') return t.skip('requires Linux shebang handling');
    const setup = await runCliAsMain(tmpDir, ['setup', '--all', '--yes']);
    assert.strictEqual(setup.exitCode, 0, setup.output);
    const shim = path.join(tmpDir, '.work/bin/gsdd');
    const original = fs.readFileSync(shim, 'utf8');
    fs.writeFileSync(shim, original.replace(/\n/g, '\r\n'));
    const health = async () => JSON.parse((await runCliAsMain(tmpDir, ['health', '--json'])).stdout);
    const warning = (await health()).warnings.find(({ id }) => id === 'W11');
    assert.match(warning?.message ?? '', /\.work\/bin\/gsdd /);
    assert.match(warning.fix, /npx -y workspine@latest update/);
    const result = await runCliAsMain(tmpDir, ['update']);
    assert.strictEqual(result.exitCode, 0, result.output);
    runShellNext(tmpDir);
    assert.strictEqual(fs.readFileSync(shim, 'utf8'), original);
    assert.strictEqual((await health()).status, 'healthy');
    assert.ok(!fs.existsSync(path.join(tmpDir, '.work/.local/template-recovery')));
  });

  test('repeated dry updates are byte-for-byte read-only', async () => {
    await initProjectWithArgs('--auto', '--tools', 'all');
    const before = snapshotTree(tmpDir);
    const first = await runCliAsMain(tmpDir, ['update', '--dry-run']);
    const second = await runCliAsMain(tmpDir, ['update', '--dry-run']);
    assert.strictEqual(first.exitCode, 0, first.output);
    assert.strictEqual(second.exitCode, 0, second.output);
    assert.deepStrictEqual(snapshotTree(tmpDir), before);
  });

  test('update preserves byte-exact edits to an owned helper before refreshing it', async () => {
    await initProject();
    const target = '.work/bin/gsdd.ps1';
    const original = Buffer.from('# local script\r\n');
    fs.writeFileSync(path.join(tmpDir, target), original);
    const before = snapshotTree(tmpDir);
    const dry = await runCliAsMain(tmpDir, ['update', '--dry-run']);
    assert.strictEqual(dry.exitCode, 0, dry.output);
    assert.deepStrictEqual(snapshotTree(tmpDir), before);
    const result = await runCliAsMain(tmpDir, ['update']);
    assert.strictEqual(result.exitCode, 0, result.output);
    const dir = path.join(tmpDir, '.work/.local/template-recovery');
    const receipt = fs.readdirSync(dir).filter((file) => file.endsWith('.json'))
      .map((file) => readJson(path.join(dir, file))).find((entry) => entry.targetPath === target);
    assert.strictEqual(receipt.oldHash, sha256(original));
    assert.deepStrictEqual(fs.readFileSync(path.join(tmpDir, receipt.recoveryPath)), original);
    assert.strictEqual(receipt.newHash, sha256(fs.readFileSync(path.join(tmpDir, target))));
  });

  test('modified generated adapter gets byte-exact recovery before replacement', async () => {
    await initProjectWithArgs('--auto', '--tools', 'all');
    const targetPath = '.claude/skills/work-plan/SKILL.md';
    const target = path.join(tmpDir, ...targetPath.split('/'));
    const original = Buffer.from('consumer-owned adapter bytes\n');
    fs.writeFileSync(target, original);

    const result = await runCliAsMain(tmpDir, ['update']);
    assert.strictEqual(result.exitCode, 0, result.output);
    const recoveryDir = path.join(tmpDir, '.work', '.local', 'template-recovery');
    const receipts = fs.readdirSync(recoveryDir).filter((entry) => entry.endsWith('.json'));
    const receiptPath = receipts.find((entry) => readJson(path.join(recoveryDir, entry)).targetPath === targetPath);
    assert.ok(receiptPath, 'adapter replacement must leave a recovery receipt');
    const receipt = readJson(path.join(recoveryDir, receiptPath));
    assert.strictEqual(receipt.action, 'replace');
    assert.strictEqual(receipt.oldHash, sha256(original));
    assert.deepStrictEqual(fs.readFileSync(path.join(tmpDir, ...receipt.recoveryPath.split('/'))), original);
    assert.notDeepStrictEqual(fs.readFileSync(target), original);
  });

  test('plain update reconciles every manifest-owned adapter and records the current source hash', async () => {
    await initProjectWithArgs('--auto', '--tools', 'all');
    const manifestPath = path.join(tmpDir, '.work', 'generation-manifest.json');
    const manifestBefore = readJson(manifestPath);
    assert.ok(manifestBefore.adapterSelection.includes('agents'));

    const targetPath = 'AGENTS.md';
    const target = path.join(tmpDir, targetPath);
    const original = Buffer.from('consumer-owned governance bytes\n');
    fs.writeFileSync(target, original);

    const result = await runCliAsMain(tmpDir, ['update']);
    assert.strictEqual(result.exitCode, 0, result.output);
    const recoveryDir = path.join(tmpDir, '.work', '.local', 'template-recovery');
    const receiptName = fs.readdirSync(recoveryDir).find((entry) => {
      if (!entry.endsWith('.json')) return false;
      return readJson(path.join(recoveryDir, entry)).targetPath === targetPath;
    });
    assert.ok(receiptName, 'plain update must recover modified AGENTS.md');
    const receipt = readJson(path.join(recoveryDir, receiptName));
    assert.strictEqual(receipt.oldHash, sha256(original));
    assert.strictEqual(
      receipt.newHash,
      sha256(fs.readFileSync(path.join(__dirname, '..', 'bin', 'adapters', 'agents.mjs'))),
      'recovery must name the current adapter source hash',
    );
    assert.deepStrictEqual(fs.readFileSync(path.join(tmpDir, ...receipt.recoveryPath.split('/'))), original);
    assert.ok(!fs.readFileSync(target).equals(original));
    for (const [relativePath, ownership] of Object.entries(readJson(manifestPath).adapterFiles)) {
      if (ownership.adapter === 'agents' || ownership.adapter === 'shared-skills') {
        assert.ok(fs.existsSync(path.join(tmpDir, ...relativePath.split('/'))), `${relativePath} must remain present after all-owned update`);
      }
    }
  });

  test('plain update refuses an owned native target that disappeared before writing', async () => {
    await initProjectWithArgs('--auto', '--tools', 'all');
    const targetPath = '.codex/agents/work-plan-checker.toml';
    fs.rmSync(path.join(tmpDir, ...targetPath.split('/')));
    const before = snapshotTree(tmpDir);

    const result = await runCliAsMain(tmpDir, ['update']);
    assert.notStrictEqual(result.exitCode, 0, result.output);
    assert.match(result.output, /owned target .* is missing/);
    assert.deepStrictEqual(snapshotTree(tmpDir), before, 'missing owned target refusal must not write');
  });

  test('unknown local adapter files remain untouched and unowned', async () => {
    await initProjectWithArgs('--auto', '--tools', 'all');
    const unknownPath = path.join(tmpDir, '.claude', 'skills', 'team-custom.md');
    const unknownBytes = Buffer.from('team-owned adapter note\n');
    fs.writeFileSync(unknownPath, unknownBytes);

    const result = await runCliAsMain(tmpDir, ['update']);
    assert.strictEqual(result.exitCode, 0, result.output);
    assert.deepStrictEqual(fs.readFileSync(unknownPath), unknownBytes);
    assert.ok(!Object.hasOwn(readJson(path.join(tmpDir, '.work', 'generation-manifest.json')).adapterFiles, '.claude/skills/team-custom.md'));
  });

  test('missing or corrupt manifest refuses adapter update before writes', async () => {
    for (const state of ['missing', 'corrupt']) {
      await initProjectWithArgs('--auto', '--tools', 'all');
      const manifestPath = path.join(tmpDir, '.work', 'generation-manifest.json');
      if (state === 'missing') fs.rmSync(manifestPath);
      else fs.writeFileSync(manifestPath, '{not-json');
      const before = snapshotTree(tmpDir);
      const result = await runCliAsMain(tmpDir, ['update']);
      assert.notStrictEqual(result.exitCode, 0, `${state} manifest must refuse`);
      assert.deepStrictEqual(snapshotTree(tmpDir), before, `${state} manifest refusal must not write`);
      cleanup(tmpDir);
      tmpDir = createTempProject();
    }
  });

  test('plain update refuses a missing ownership entry and target before any write', async () => {
    await initProjectWithArgs('--auto', '--tools', 'all');
    const manifestPath = path.join(tmpDir, '.work', 'generation-manifest.json');
    const targetPath = '.codex/agents/work-plan-checker.toml';
    const manifest = readJson(manifestPath);
    delete manifest.adapterFiles[targetPath];
    fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2));
    fs.rmSync(path.join(tmpDir, ...targetPath.split('/')));
    const before = snapshotTree(tmpDir);

    const result = await runCliAsMain(tmpDir, ['update']);
    assert.notStrictEqual(result.exitCode, 0, result.output);
    assert.match(result.output, /ownership for selected target .* is missing/);
    assert.deepStrictEqual(snapshotTree(tmpDir), before);
  });

  test('structurally incomplete or mismatched adapter ownership refuses before writes', async () => {
    const cases = [
      ['bare hash', (manifest, targetPath) => {
        manifest.adapterFiles[targetPath] = sha256(fs.readFileSync(path.join(tmpDir, ...targetPath.split('/'))));
      }],
      ['missing sourceHash', (manifest, targetPath) => {
        const entry = manifest.adapterFiles[targetPath];
        delete entry.sourceHash;
      }],
      ['mismatched provenance', (manifest, targetPath) => {
        const entry = manifest.adapterFiles[targetPath];
        entry.source = 'bin/adapters/claude.mjs';
        entry.sourceHash = sha256(fs.readFileSync(path.join(__dirname, '..', 'bin', 'adapters', 'claude.mjs')));
      }],
    ];

    for (const [label, corrupt] of cases) {
      await initProjectWithArgs('--auto', '--tools', 'all');
      const manifestPath = path.join(tmpDir, '.work', 'generation-manifest.json');
      const targetPath = 'AGENTS.md';
      const manifest = readJson(manifestPath);
      corrupt(manifest, targetPath);
      fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2));
      const before = snapshotTree(tmpDir);
      const result = await runCliAsMain(tmpDir, ['update']);
      assert.notStrictEqual(result.exitCode, 0, `${label}: ${result.output}`);
      assert.match(result.output, /generation manifest ownership is missing or corrupt|inconsistent source provenance/);
      assert.deepStrictEqual(snapshotTree(tmpDir), before, `${label} refusal must not write`);
      cleanup(tmpDir);
      tmpDir = createTempProject();
    }
  });

  test('linked or colliding generated targets refuse before mutation', async (t) => {
    await initProjectWithArgs('--auto', '--tools', 'all');
    const collision = path.join(tmpDir, '.codex', 'agents', 'unmanaged.toml');
    fs.writeFileSync(collision, 'team-owned\n');
    const manifestPath = path.join(tmpDir, '.work', 'generation-manifest.json');
    const manifest = readJson(manifestPath);
    const collisionTarget = '.codex/agents/work-plan-checker.toml';
    delete manifest.adapterFiles[collisionTarget];
    fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2));
    const collisionTargetBytes = fs.readFileSync(path.join(tmpDir, ...collisionTarget.split('/')));
    const collisionResult = await runCliAsMain(tmpDir, ['update']);
    assert.notStrictEqual(collisionResult.exitCode, 0, collisionResult.output);
    assert.deepStrictEqual(fs.readFileSync(path.join(tmpDir, ...collisionTarget.split('/'))), collisionTargetBytes);
    assert.strictEqual(fs.readFileSync(collision, 'utf-8'), 'team-owned\n');

    const external = path.join(path.dirname(tmpDir), `${path.basename(tmpDir)}-outside`);
    fs.mkdirSync(external, { recursive: true });
    const linked = path.join(tmpDir, '.codex', 'agents', 'work-plan-checker.toml');
    const restoredManifest = readJson(manifestPath);
    restoredManifest.adapterFiles[collisionTarget] = {
      adapter: 'codex',
      source: 'bin/adapters/codex.mjs',
      sourceHash: sha256(fs.readFileSync(path.join(__dirname, '..', 'bin/adapters/codex.mjs'))),
      hash: sha256(collisionTargetBytes),
    };
    fs.writeFileSync(manifestPath, JSON.stringify(restoredManifest, null, 2));
    try {
      fs.rmSync(linked);
      fs.symlinkSync(path.join(external, 'target.toml'), linked, 'file');
    } catch (error) {
      t.skip(`symlink creation unavailable in this environment: ${error.code}`);
      return;
    }
    const manifestBefore = fs.readFileSync(manifestPath);
    const linkedResult = await runCliAsMain(tmpDir, ['update']);
    assert.notStrictEqual(linkedResult.exitCode, 0, linkedResult.output);
    assert.deepStrictEqual(fs.readFileSync(manifestPath), manifestBefore);
    assert.strictEqual(fs.readlinkSync(linked), path.join(external, 'target.toml'));
    fs.rmSync(external, { recursive: true, force: true });
  });

  test('writeManifest replaces an existing manifest with its exact JSON serialization', async () => {
    const planningDir = path.join(tmpDir, '.work');
    const manifestPath = path.join(planningDir, 'generation-manifest.json');
    const nextManifest = { frameworkVersion: '0.32.0', runtimeHelpers: { 'bin/gsdd.mjs': 'next' } };
    fs.mkdirSync(planningDir);
    fs.writeFileSync(manifestPath, '{"old":true}');

    const { writeManifest: writeGenerationManifest } = await loadGenerationManifest();
    writeGenerationManifest(planningDir, nextManifest);

    assert.deepStrictEqual(readJson(manifestPath), nextManifest);
    assert.strictEqual(fs.readFileSync(manifestPath, 'utf-8'), JSON.stringify(nextManifest, null, 2));
    assert.deepStrictEqual(
      fs.readdirSync(planningDir).filter((name) => name.startsWith('.generation-manifest.json.')),
      [],
    );
  });

  test('atomic writer preserves the destination and removes its temp after a pre-rename failure', async () => {
    const destinationPath = path.join(tmpDir, 'generation-manifest.json');
    const tempPath = path.join(tmpDir, '.generation-manifest.json.failure.tmp');
    const previousBytes = Buffer.from('{"old":true}');
    const calls = [];
    fs.writeFileSync(destinationPath, previousBytes);
    const { createAtomicFileWriter } = await loadAtomicWrite();
    const writer = createAtomicFileWriter({
      createTempPath: () => tempPath,
      operations: {
        openSync: (...args) => {
          calls.push('open');
          return fs.openSync(...args);
        },
        writeFileSync: (...args) => {
          calls.push('write');
          return fs.writeFileSync(...args);
        },
        fsyncSync: (...args) => {
          calls.push('sync');
          return fs.fsyncSync(...args);
        },
        closeSync: (...args) => {
          calls.push('close');
          return fs.closeSync(...args);
        },
        renameSync: () => {
          calls.push('rename');
          const error = new Error('injected rename failure');
          error.code = 'EIO';
          throw error;
        },
        unlinkSync: (...args) => {
          calls.push('unlink');
          return fs.unlinkSync(...args);
        },
      },
    });

    assert.throws(() => writer(destinationPath, '{"new":true}'), /injected rename failure/);
    assert.deepStrictEqual(calls, ['open', 'write', 'sync', 'close', 'rename', 'unlink']);
    assert.deepStrictEqual(fs.readFileSync(destinationPath), previousBytes);
    assert.ok(!fs.existsSync(tempPath));
  });

  test('atomic writer leaves an exclusive-create collision untouched', async () => {
    const destinationPath = path.join(tmpDir, 'generation-manifest.json');
    const tempPath = path.join(tmpDir, '.generation-manifest.json.collision.tmp');
    const previousBytes = Buffer.from('{"old":true}');
    const collisionBytes = Buffer.from('do not overwrite or remove');
    fs.writeFileSync(destinationPath, previousBytes);
    fs.writeFileSync(tempPath, collisionBytes);
    const { createAtomicFileWriter } = await loadAtomicWrite();
    const writer = createAtomicFileWriter({ createTempPath: () => tempPath });

    assert.throws(() => writer(destinationPath, '{"new":true}'), (error) => error.code === 'EEXIST');
    assert.deepStrictEqual(fs.readFileSync(destinationPath), previousBytes);
    assert.deepStrictEqual(fs.readFileSync(tempPath), collisionBytes);
  });

  test('init installs and hashes the atomic-write helper required by generated work-context', async () => {
    await initProject();

    const manifestPath = path.join(tmpDir, '.work', 'generation-manifest.json');
    const manifest = readJson(manifestPath);
    const helperPath = path.join(tmpDir, '.work', 'bin', 'lib', 'atomic-write.mjs');
    const workContextPath = path.join(tmpDir, '.work', 'bin', 'lib', 'work-context.mjs');

    assert.ok(fs.existsSync(helperPath));
    assert.strictEqual(manifest.runtimeHelpers['bin/lib/atomic-write.mjs'], sha256(fs.readFileSync(helperPath)));
    await import(pathToFileURL(workContextPath).href);
  });

  test('init installs and hashes the read-only git-identity helper', async () => {
    await initProject();

    const manifest = readJson(path.join(tmpDir, '.work', 'generation-manifest.json'));
    const helperPath = path.join(tmpDir, '.work', 'bin', 'lib', 'git-identity.mjs');
    const sourcePath = path.join(__dirname, '..', 'bin', 'lib', 'git-identity.mjs');

    assert.strictEqual(fs.readFileSync(helperPath, 'utf-8'), fs.readFileSync(sourcePath, 'utf-8'));
    assert.strictEqual(manifest.runtimeHelpers['bin/lib/git-identity.mjs'], sha256(fs.readFileSync(helperPath)));
  });

  test('init and update preserve the decision CLI helper source bytes and manifest hash', async () => {
    await initProject();

    const sourcePath = path.join(__dirname, '..', 'bin', 'lib', 'decision-cli.mjs');
    const helperPath = path.join(tmpDir, '.work', 'bin', 'lib', 'decision-cli.mjs');
    const manifestPath = path.join(tmpDir, '.work', 'generation-manifest.json');
    const sourceBytes = fs.readFileSync(sourcePath);
    const sourceHash = sha256(sourceBytes);

    assert.deepStrictEqual(fs.readFileSync(helperPath), sourceBytes);
    assert.strictEqual(readJson(manifestPath).runtimeHelpers['bin/lib/decision-cli.mjs'], sourceHash);
    await import(pathToFileURL(helperPath).href);

    fs.rmSync(helperPath);
    const update = await runCliAsMain(tmpDir, ['update']);
    assert.strictEqual(update.exitCode, 0, update.output);
    assert.deepStrictEqual(fs.readFileSync(helperPath), sourceBytes);
    assert.strictEqual(readJson(manifestPath).runtimeHelpers['bin/lib/decision-cli.mjs'], sourceHash);
  });

  test('init produces non-empty research, codebase, and root manifest groups', async () => {
    await initProject();
    const manifestPath = path.join(tmpDir, '.work', 'generation-manifest.json');
    const manifest = readJson(manifestPath);
    assert.ok(Object.keys(manifest.templates.research).length > 0,
      'templates.research must have at least one file hash after init (empty group = scaffold failure)');
    assert.ok(Object.keys(manifest.templates.codebase).length > 0,
      'templates.codebase must have at least one file hash after init (empty group = scaffold failure)');
    assert.ok(Object.keys(manifest.templates.brownfieldChange).length > 0,
      'templates.brownfieldChange must have at least one file hash after init (empty group = scaffold failure)');
    assert.ok(Object.keys(manifest.templates.root).length > 0,
      'templates.root must have at least one file hash after init (spec.md, roadmap.md, auth-matrix.md must be present)');
  });

  test('init creates research and codebase template subdirs with .md files', async () => {
    await initProject();
    const researchDir = path.join(tmpDir, '.work', 'templates', 'research');
    const codebaseDir = path.join(tmpDir, '.work', 'templates', 'codebase');
    assert.ok(fs.existsSync(researchDir), '.work/templates/research/ must exist after init');
    assert.ok(fs.existsSync(codebaseDir), '.work/templates/codebase/ must exist after init');
    const researchFiles = fs.readdirSync(researchDir).filter(f => f.endsWith('.md'));
    const codebaseFiles = fs.readdirSync(codebaseDir).filter(f => f.endsWith('.md'));
    assert.ok(researchFiles.length > 0, '.work/templates/research/ must have .md files after init');
    assert.ok(codebaseFiles.length > 0, '.work/templates/codebase/ must have .md files after init');
  });

  test('init copies critical root template files (spec.md, roadmap.md, auth-matrix.md)', async () => {
    await initProject();
    const templatesDir = path.join(tmpDir, '.work', 'templates');
    for (const file of ['spec.md', 'roadmap.md', 'auth-matrix.md']) {
      assert.ok(fs.existsSync(path.join(templatesDir, file)),
        `.work/templates/${file} must exist after init (SC7 template family)`);
    }
  });

  test('plain update refreshes corrupted delegate', async () => {
    await initProject();

    const delegatePath = path.join(tmpDir, '.work', 'templates', 'delegates', 'mapper-tech.md');
    fs.writeFileSync(delegatePath, 'stale content');

    const result = await runCliAsMain(tmpDir, ['update']);
    assert.strictEqual(result.exitCode, 0);
    assert.match(result.output, /refreshed delegates\/mapper-tech\.md/);

    const restored = fs.readFileSync(delegatePath, 'utf-8');
    assert.ok(restored.includes('role'));
    assert.notStrictEqual(restored, 'stale content');
  });

  test('plain update warns about user-modified files', async () => {
    await initProject();

    const delegatePath = path.join(tmpDir, '.work', 'templates', 'delegates', 'mapper-tech.md');
    fs.writeFileSync(delegatePath, 'user-modified content');

    const result = await runCliAsMain(tmpDir, ['update']);
    assert.match(result.output, /WARN.*mapper-tech\.md/);
  });

  test('update --dry-run does not write files', async () => {
    await initProject();

    const delegatePath = path.join(tmpDir, '.work', 'templates', 'delegates', 'mapper-tech.md');
    fs.writeFileSync(delegatePath, 'stale content');

    const result = await runCliAsMain(tmpDir, ['update', '--dry-run']);
    assert.match(result.output, /would refresh delegates\/mapper-tech\.md/);
    assert.match(result.output, /Dry run/);
    assert.strictEqual(fs.readFileSync(delegatePath, 'utf-8'), 'stale content');
  });

  test('plain update refreshes role contracts', async () => {
    await initProject();

    const rolePath = path.join(tmpDir, '.work', 'templates', 'roles', 'mapper.md');
    fs.writeFileSync(rolePath, 'stale role');

    const result = await runCliAsMain(tmpDir, ['update']);
    assert.match(result.output, /refreshed roles\/mapper\.md/);

    const restored = fs.readFileSync(rolePath, 'utf-8');
    assert.ok(restored.includes('Responsibility') || restored.includes('<role>'));
  });

  test('plain update skips unchanged files', async () => {
    await initProject();

    const homeDir = createTempProject();
    try {
      const result = await withEnv({ GSDD_TEST_HOME: homeDir }, () => runCliAsMain(tmpDir, ['update']));
      assert.ok(!result.output.includes('refreshed delegates/'));
      assert.ok(!result.output.includes('refreshed roles/'));
      assert.match(result.output, /Repository update complete\. Global agent surfaces were not changed\./);
      assert.doesNotMatch(result.output, /regenerating adapter files|updated open-standard skills|updated local workflow helpers|updated generation manifest/);
      assert.doesNotMatch(result.output, /update --global/);
    } finally {
      cleanup(homeDir);
    }
  });

  test('plain update does not claim unchanged root governance was updated', async () => {
    await runCliAsMain(tmpDir, ['init', '--auto', '--tools', 'agents']);

    const result = await runCliAsMain(tmpDir, ['update']);

    assert.strictEqual(result.exitCode, 0, result.output);
    assert.doesNotMatch(result.output, /updated root AGENTS\.md/, 'unchanged governance bytes must not be reported as updated');
  });

  test('repository update routes unsafe global modification to read-only global health and manual attention', async () => {
    await initProject();
    const homeDir = createTempProject();
    try {
      await withEnv({ GSDD_TEST_HOME: homeDir }, async () => {
        const install = await runCliAsMain(tmpDir, ['install', '--global', '--tools', 'codex']);
        assert.strictEqual(install.exitCode, 0, install.output);
        const globalSkill = path.join(homeDir, '.agents', 'skills', 'work-plan', 'SKILL.md');
        fs.appendFileSync(globalSkill, '\nconsumer modification\n');
        const beforeHome = snapshotTree(homeDir);

        const result = await runCliAsMain(tmpDir, ['update']);

        assert.strictEqual(result.exitCode, 0, result.output);
        assert.match(result.output, /Repository update complete\. Global agent surfaces were not changed\./);
        assert.match(result.output, /npx -y workspine@latest health --global/);
        assert.match(result.output, /manual attention/i);
        assert.doesNotMatch(result.output, /npx -y workspine(?:@latest)? update --global/);
        assert.deepStrictEqual(snapshotTree(homeDir), beforeHome, 'repository update must not write personal agent homes');
      });
    } finally {
      cleanup(homeDir);
    }
  });

  test('repository update advises update-global only for an auto-safe missing owned global file', async () => {
    await initProject();
    const homeDir = createTempProject();
    try {
      await withEnv({ GSDD_TEST_HOME: homeDir }, async () => {
        const install = await runCliAsMain(tmpDir, ['install', '--global', '--tools', 'claude']);
        assert.strictEqual(install.exitCode, 0, install.output);
        fs.unlinkSync(path.join(homeDir, '.claude', 'skills', 'work-plan', 'SKILL.md'));
        const beforeHome = snapshotTree(homeDir);

        const result = await runCliAsMain(tmpDir, ['update']);

        assert.strictEqual(result.exitCode, 0, result.output);
        assert.match(result.output, /npx -y workspine@latest update --global/);
        assert.doesNotMatch(result.output, /manual attention/i);
        assert.deepStrictEqual(snapshotTree(homeDir), beforeHome, 'repository update advisory must stay read-only for safe global drift');
      });
    } finally {
      cleanup(homeDir);
    }
  });

  test('plain update reconciles templates as owned outputs', async () => {
    await initProject();

    const delegatePath = path.join(tmpDir, '.work', 'templates', 'delegates', 'mapper-tech.md');
    fs.writeFileSync(delegatePath, 'stale content');

    const result = await runCliAsMain(tmpDir, ['update']);
    assert.match(result.output, /refreshed delegates\/mapper-tech\.md|WARN.*mapper-tech\.md/);
    assert.notStrictEqual(fs.readFileSync(delegatePath, 'utf-8'), 'stale content');
  });

  test('plain update keeps a valid manifest while reconciling templates', async () => {
    await initProject();

    const manifestPath = path.join(tmpDir, '.work', 'generation-manifest.json');
    fs.writeFileSync(path.join(tmpDir, '.work', 'templates', 'delegates', 'mapper-tech.md'), 'user-modified content');

    const result = await runCliAsMain(tmpDir, ['update']);
    assert.strictEqual(result.exitCode, 0);

    const after = readJson(manifestPath);
    assert.ok(after.templates.delegates['mapper-tech.md']);
    assert.match(result.output, /WARN.*mapper-tech\.md/);
  });

  test('plain update refuses corrupt template ownership before helper writes', async () => {
    await initProject();
    const manifestPath = path.join(tmpDir, '.work', 'generation-manifest.json');
    fs.writeFileSync(manifestPath, '{not-json');
    const before = snapshotTree(tmpDir);

    const result = await runCliAsMain(tmpDir, ['update']);

    assert.notStrictEqual(result.exitCode, 0, result.output);
    assert.match(result.output, /generation manifest ownership is missing or corrupt/);
    assert.deepStrictEqual(snapshotTree(tmpDir), before);
  });

  test('update refuses an existing planning root without a manifest before any workspace write', async () => {
    await initProject();
    fs.rmSync(path.join(tmpDir, '.work', 'generation-manifest.json'));
    fs.rmSync(path.join(tmpDir, '.work', 'templates'), { recursive: true, force: true });
    const before = snapshotTree(tmpDir);

    const result = await runCliAsMain(tmpDir, ['update']);

    assert.notStrictEqual(result.exitCode, 0, result.output);
    assert.match(result.output, /generation manifest ownership is missing or corrupt/);
    assert.deepStrictEqual(snapshotTree(tmpDir), before);
  });

  test('update does not generate GSDD skills for unrelated .agents/skills directories', async () => {
    const unrelatedSkillDir = path.join(tmpDir, '.agents', 'skills', 'custom-agent');
    fs.mkdirSync(unrelatedSkillDir, { recursive: true });
    fs.writeFileSync(path.join(unrelatedSkillDir, 'SKILL.md'), '# Custom Agent\n');

    const emptyHome = createTempProject();
    try {
      await withEnv({ GSDD_TEST_HOME: emptyHome, XDG_CONFIG_HOME: path.join(emptyHome, '.config') }, async () => {
        const result = await runCliAsMain(tmpDir, ['update']);
        assert.strictEqual(result.exitCode, 0, result.output);
        assert.match(result.output, /no adapters found to update/);
        assert.ok(!fs.existsSync(path.join(tmpDir, '.agents', 'skills', 'work-plan')),
          'unrelated .agents/skills must not trigger GSDD skill generation');
        assert.ok(!fs.existsSync(path.join(tmpDir, '.planning')),
          'update must not bootstrap planning state for an unrelated .agents/skills directory');
      });
    } finally {
      cleanup(emptyHome);
    }
  });

  test('update repairs open-standard skills when only the .work/bin helper remains', async () => {
    await initProject();

    const skillsDir = path.join(tmpDir, '.agents', 'skills');
    const launcherPath = path.join(tmpDir, '.work', 'bin', 'gsdd.mjs');
    fs.rmSync(skillsDir, { recursive: true, force: true });

    assert.ok(fs.existsSync(launcherPath), 'launcher must remain present for the partial-runtime repair case');
    assert.ok(!fs.existsSync(path.join(skillsDir, 'work-plan', 'SKILL.md')));

    const result = await runCliAsMain(tmpDir, ['update']);
    assert.strictEqual(result.exitCode, 0);
    assert.match(result.output, /Repository update complete/);
    assert.doesNotMatch(result.output, /updated open-standard skills/);
    assert.ok(fs.existsSync(path.join(skillsDir, 'work-plan', 'SKILL.md')));
    assert.ok(fs.existsSync(launcherPath));
  });

  test('update repairs .work/bin helper when planning exists and helpers are missing', async () => {
    await initProject();

    const helperDir = path.join(tmpDir, '.work', 'bin');
    const launcherPath = path.join(helperDir, 'gsdd.mjs');
    fs.rmSync(helperDir, { recursive: true, force: true });

    const result = await runCliAsMain(tmpDir, ['update']);
    assert.strictEqual(result.exitCode, 0);
    assert.match(result.output, /Repository update complete/);
    assert.doesNotMatch(result.output, /updated local workflow helpers/);
    assert.ok(fs.existsSync(launcherPath));
  });

  test('update repairs generated surfaces from a nested cwd by discovering the workspace root', async () => {
    await initProject();

    const nestedDir = path.join(tmpDir, 'src', 'feature', 'deep');
    fs.mkdirSync(nestedDir, { recursive: true });
    fs.rmSync(path.join(tmpDir, '.work', 'bin'), { recursive: true, force: true });
    fs.rmSync(path.join(tmpDir, '.agents', 'skills'), { recursive: true, force: true });

    const result = await runCliAsMain(nestedDir, ['update']);
    assert.strictEqual(result.exitCode, 0, result.output);

    assert.ok(fs.existsSync(path.join(tmpDir, '.work', 'bin', 'gsdd.mjs')));
    assert.ok(fs.existsSync(path.join(tmpDir, '.agents', 'skills', 'work-plan', 'SKILL.md')));
    assert.ok(!fs.existsSync(path.join(nestedDir, '.planning')), 'update must not initialize nested cwd as a separate workspace');
  });

  test('nested update prefers discovered cwd workspace over stale GSDD_WORKSPACE_ROOT env', async () => {
    await initProject();
    const otherDir = createTempProject();
    try {
      const restoreStdin = setNonInteractiveStdin();
      try {
        const gsdd = await loadGsdd(otherDir);
        await gsdd.cmdInit();
      } finally {
        restoreStdin();
      }

      const nestedDir = path.join(tmpDir, 'src', 'feature', 'deep');
      fs.mkdirSync(nestedDir, { recursive: true });
      fs.rmSync(path.join(tmpDir, '.work', 'bin'), { recursive: true, force: true });
      fs.rmSync(path.join(tmpDir, '.agents', 'skills'), { recursive: true, force: true });

      const result = await withEnv({ GSDD_WORKSPACE_ROOT: otherDir }, () => runCliAsMain(nestedDir, ['update']));
      assert.strictEqual(result.exitCode, 0, result.output);

      assert.ok(fs.existsSync(path.join(tmpDir, '.work', 'bin', 'gsdd.mjs')),
        'update must repair the cwd-discovered workspace, not the stale env workspace');
      assert.ok(fs.existsSync(path.join(tmpDir, '.agents', 'skills', 'work-plan', 'SKILL.md')),
        'update must repair skills in the cwd-discovered workspace');
    } finally {
      cleanup(otherDir);
    }
  });

  test('nested update --dry-run reports missing generated surfaces without repairing or writing', async () => {
    await initProject();

    const nestedDir = path.join(tmpDir, 'src', 'feature', 'deep');
    const helperDir = path.join(tmpDir, '.work', 'bin');
    const skillsDir = path.join(tmpDir, '.agents', 'skills');
    const manifestPath = path.join(tmpDir, '.work', 'generation-manifest.json');
    fs.mkdirSync(nestedDir, { recursive: true });
    fs.rmSync(helperDir, { recursive: true, force: true });
    fs.rmSync(skillsDir, { recursive: true, force: true });
    const manifestBefore = fs.readFileSync(manifestPath, 'utf-8');

    const result = await runCliAsMain(nestedDir, ['update', '--dry-run']);
    assert.strictEqual(result.exitCode, 0, result.output);
    assert.match(result.output, /would update open-standard skills/);
    assert.match(result.output, /would update local workflow helpers/);
    assert.match(result.output, /Dry run/);

    assert.ok(!fs.existsSync(path.join(helperDir, 'gsdd.mjs')), 'dry update must not repair .work/bin');
    assert.ok(!fs.existsSync(path.join(skillsDir, 'work-plan', 'SKILL.md')), 'dry update must not repair .agents/skills');
    assert.strictEqual(fs.readFileSync(manifestPath, 'utf-8'), manifestBefore, 'dry update must not rewrite the manifest');
    assert.ok(!fs.existsSync(path.join(nestedDir, '.planning')), 'dry update must not initialize nested cwd as a separate workspace');
  });

  test('dry-run creates no directories in fresh project', async () => {
    const planningDir = path.join(tmpDir, '.planning');
    assert.ok(!fs.existsSync(planningDir));

    const result = await runCliAsMain(tmpDir, ['update', '--dry-run']);
    assert.match(result.output, /Dry run/);
    assert.ok(!fs.existsSync(path.join(tmpDir, '.planning', 'templates', 'delegates')));
    assert.ok(!fs.existsSync(path.join(tmpDir, '.planning', 'templates', 'roles')));
  });

  test('plain update preserves unknown root templates and does not adopt them into the manifest', async () => {
    await initProject();

    const orphanPath = path.join(tmpDir, '.work', 'templates', 'obsolete-template.md');
    fs.writeFileSync(orphanPath, '# Obsolete');

    const result = await runCliAsMain(tmpDir, ['update']);
    assert.strictEqual(result.exitCode, 0);
    assert.doesNotMatch(result.output, /removed orphan templates\/obsolete-template\.md/);
    assert.strictEqual(fs.readFileSync(orphanPath, 'utf-8'), '# Obsolete');
    assert.ok(!Object.hasOwn(readJson(path.join(tmpDir, '.work', 'generation-manifest.json')).templates.root, 'obsolete-template.md'));
  });

  test('plain update writes a receipt-bound byte-exact recovery copy before replacing a modified managed template', async () => {
    await initProject();

    const relativeTarget = 'templates/delegates/mapper-tech.md';
    const delegatePath = path.join(tmpDir, '.work', ...relativeTarget.split('/'));
    const original = Buffer.from('consumer-owned bytes\n');
    fs.writeFileSync(delegatePath, original);

    const result = await runCliAsMain(tmpDir, ['update']);
    assert.strictEqual(result.exitCode, 0, result.output);

    const recoveryDir = path.join(tmpDir, '.work', '.local', 'template-recovery');
    const receiptPaths = fs.readdirSync(recoveryDir).filter((entry) => entry.endsWith('.json'));
    assert.strictEqual(receiptPaths.length, 1, 'one receipt must bind the preserved original bytes');
    const receipt = readJson(path.join(recoveryDir, receiptPaths[0]));
    assert.strictEqual(receipt.targetPath, relativeTarget);
    assert.strictEqual(receipt.action, 'replace');
    assert.strictEqual(receipt.oldHash, sha256(original));
    assert.ok(receipt.recoveryPath.startsWith('.work/.local/template-recovery/'));
    assert.deepStrictEqual(
      fs.readFileSync(path.join(tmpDir, ...receipt.recoveryPath.split('/'))),
      original,
      'recovery bytes must exactly match the consumer-modified managed content',
    );
    assert.notDeepStrictEqual(fs.readFileSync(delegatePath), original, 'managed target must be refreshed after recovery succeeds');
  });

  test('a later conflicting recovery artifact blocks every earlier template change before writes', async () => {
    await initProject();
    const first = path.join(tmpDir, '.work', 'templates', 'delegates', 'mapper-tech.md');
    const later = path.join(tmpDir, '.work', 'templates', 'delegates', 'plan-checker.md');
    fs.writeFileSync(first, 'first consumer modification\n');
    fs.writeFileSync(later, 'later consumer modification\n');
    const manifest = readJson(path.join(tmpDir, '.work', 'generation-manifest.json'));
    const firstHash = sha256(fs.readFileSync(first));
    const laterHash = sha256(fs.readFileSync(later));
    const sourceLater = fs.readFileSync(path.join(__dirname, '..', 'distilled', 'templates', 'delegates', 'plan-checker.md'));
    const identity = sha256(`templates/delegates/plan-checker.md\0${laterHash}\0${sha256(sourceLater)}\0replace`);
    const recovery = path.join(tmpDir, '.work', '.local', 'template-recovery');
    fs.mkdirSync(recovery, { recursive: true });
    fs.writeFileSync(path.join(recovery, `${identity}.original`), 'conflicting bytes');
    const before = snapshotTree(tmpDir);

    const result = await runCliAsMain(tmpDir, ['update']);

    assert.notStrictEqual(result.exitCode, 0, result.output);
    assert.match(result.output, /conflicting recovery bytes/);
    assert.deepStrictEqual(snapshotTree(tmpDir), before);
    assert.strictEqual(manifest.templates.delegates['mapper-tech.md'], sha256(fs.readFileSync(path.join(__dirname, '..', 'distilled', 'templates', 'delegates', 'mapper-tech.md'))));
    assert.strictEqual(firstHash, sha256(Buffer.from('first consumer modification\n')));
  });

  test('ordinary framework-owned upgrades replace changed source bytes without recovery or warning', async () => {
    await initProject();
    const target = path.join(tmpDir, '.work', 'templates', 'delegates', 'mapper-tech.md');
    const sourceRoot = path.join(tmpDir, 'upgrade-source');
    const agentsDir = path.join(tmpDir, 'upgrade-agents');
    fs.cpSync(path.join(__dirname, '..', 'distilled'), sourceRoot, { recursive: true });
    fs.cpSync(path.join(__dirname, '..', 'agents'), agentsDir, { recursive: true });
    const upgradedSource = path.join(sourceRoot, 'templates', 'delegates', 'mapper-tech.md');
    const oldHash = sha256(fs.readFileSync(target));
    fs.appendFileSync(upgradedSource, '\n<!-- framework upgrade -->\n');
    const { refreshTemplates } = await loadTemplates();
    let output = '';
    const originalLog = console.log;
    console.log = (...parts) => { output += `${parts.join(' ')}\n`; };
    let ownership;
    try {
      ownership = refreshTemplates({ planningDir: path.join(tmpDir, '.work'), distilledDir: sourceRoot, agentsDir });
    } finally {
      console.log = originalLog;
    }

    assert.doesNotMatch(output, /preserving a recovery copy/);
    assert.ok(!fs.existsSync(path.join(tmpDir, '.work', '.local', 'template-recovery')));
    assert.notStrictEqual(sha256(fs.readFileSync(target)), oldHash);
    assert.strictEqual(ownership.templates.delegates['mapper-tech.md'], sha256(fs.readFileSync(target)));
  });

  test('CLI retry converges from matching recovery bytes and receipt without replacing recovery', async () => {
    await initProject();
    const targetPath = 'templates/delegates/mapper-tech.md';
    const target = path.join(tmpDir, '.work', ...targetPath.split('/'));
    const original = Buffer.from('consumer retry bytes\n');
    fs.writeFileSync(target, original);
    const oldHash = sha256(original);
    const source = fs.readFileSync(path.join(__dirname, '..', 'distilled', 'templates', 'delegates', 'mapper-tech.md'));
    const newHash = sha256(source);
    const identity = sha256(`${targetPath}\0${oldHash}\0${newHash}\0replace`);
    const recoveryDir = path.join(tmpDir, '.work', '.local', 'template-recovery');
    fs.mkdirSync(recoveryDir, { recursive: true });
    const recoveryBytes = path.join(recoveryDir, `${identity}.original`);
    const receiptPath = path.join(recoveryDir, `${identity}.json`);
    const recoveryPath = `.work/.local/template-recovery/${identity}.original`;
    fs.writeFileSync(recoveryBytes, original);
    fs.writeFileSync(receiptPath, JSON.stringify({ targetPath, action: 'replace', oldHash, newHash, recoveryPath }, null, 2));

    const result = await runCliAsMain(tmpDir, ['update']);

    assert.strictEqual(result.exitCode, 0, result.output);
    assert.deepStrictEqual(fs.readFileSync(recoveryBytes), original);
    assert.strictEqual(fs.readFileSync(receiptPath, 'utf-8'), JSON.stringify({ targetPath, action: 'replace', oldHash, newHash, recoveryPath }, null, 2));
    assert.notDeepStrictEqual(fs.readFileSync(target), original);
  });

  test('fresh template install refuses a linked source tree before creating a destination', async (t) => {
    const sourceRoot = path.join(tmpDir, 'source');
    const planningDir = path.join(tmpDir, 'fresh-work');
    const agentsDir = path.join(tmpDir, 'agents');
    fs.mkdirSync(path.join(sourceRoot, 'templates'), { recursive: true });
    fs.mkdirSync(agentsDir, { recursive: true });
    fs.writeFileSync(path.join(tmpDir, 'outside.md'), '# outside\n');
    try {
      fs.symlinkSync(path.join(tmpDir, 'outside.md'), path.join(sourceRoot, 'templates', 'linked.md'));
    } catch (error) {
      if (['EPERM', 'EACCES', 'UNKNOWN'].includes(error.code)) {
        t.skip(`platform cannot create test symlink: ${error.code}`);
        return;
      }
      throw error;
    }
    const { installProjectTemplates } = await loadTemplates();

    assert.throws(
      () => installProjectTemplates({ planningDir, distilledDir: sourceRoot, agentsDir }),
      /framework templates\/linked\.md must be a regular file/,
    );
    assert.ok(!fs.existsSync(path.join(planningDir, 'templates')), 'unsafe source must be refused before destination creation');
  });

  test('root-level linked source template refuses refresh before an existing managed target is removed', async (t) => {
    await initProject();
    const sourceRoot = path.join(tmpDir, 'linked-root-source');
    const agentsDir = path.join(tmpDir, 'linked-root-agents');
    fs.cpSync(path.join(__dirname, '..', 'distilled'), sourceRoot, { recursive: true });
    fs.cpSync(path.join(__dirname, '..', 'agents'), agentsDir, { recursive: true });
    const sourceTemplate = path.join(sourceRoot, 'templates', 'spec.md');
    fs.rmSync(sourceTemplate);
    fs.writeFileSync(path.join(tmpDir, 'linked-root-outside.md'), '# outside\n');
    try {
      fs.symlinkSync(path.join(tmpDir, 'linked-root-outside.md'), sourceTemplate);
    } catch (error) {
      if (['EPERM', 'EACCES', 'UNKNOWN'].includes(error.code)) {
        t.skip(`platform cannot create root template link: ${error.code}`);
        return;
      }
      throw error;
    }
    const before = snapshotTree(tmpDir);
    const { refreshTemplates } = await loadTemplates();

    assert.throws(
      () => refreshTemplates({ planningDir: path.join(tmpDir, '.work'), distilledDir: sourceRoot, agentsDir }),
      /framework templates\/spec\.md must be a regular file/,
    );
    assert.deepStrictEqual(snapshotTree(tmpDir), before);
  });

  test('fresh template install refuses a linked source directory before creating a destination', async (t) => {
    const sourceRoot = path.join(tmpDir, 'directory-source');
    const planningDir = path.join(tmpDir, 'directory-fresh-work');
    const agentsDir = path.join(tmpDir, 'directory-agents');
    fs.mkdirSync(path.join(sourceRoot, 'templates'), { recursive: true });
    fs.mkdirSync(path.join(tmpDir, 'outside-directory'), { recursive: true });
    fs.mkdirSync(agentsDir, { recursive: true });
    try {
      fs.symlinkSync(path.join(tmpDir, 'outside-directory'), path.join(sourceRoot, 'templates', 'delegates'), 'junction');
    } catch (error) {
      if (['EPERM', 'EACCES', 'UNKNOWN'].includes(error.code)) {
        t.skip(`platform cannot create test directory link: ${error.code}`);
        return;
      }
      throw error;
    }
    const { installProjectTemplates } = await loadTemplates();

    assert.throws(
      () => installProjectTemplates({ planningDir, distilledDir: sourceRoot, agentsDir }),
      /framework delegates source root must be a real directory/,
    );
    assert.ok(!fs.existsSync(path.join(planningDir, 'templates')), 'linked source directory must be refused before destination creation');
  });

  test('update removes only hash-proven obsolete runtime helpers and unmanages preserved targets', async () => {
    await initProject();

    const manifestPath = path.join(tmpDir, '.work', 'generation-manifest.json');
    const manifest = readJson(manifestPath);
    const currentRuntimePaths = Object.keys(manifest.runtimeHelpers).sort();
    const helpersDir = path.join(tmpDir, '.work', 'bin', 'lib');
    const removablePath = path.join(helpersDir, 'obsolete-owned.mjs');
    const modifiedPath = path.join(helpersDir, 'obsolete-modified.mjs');
    const directoryPath = path.join(helpersDir, 'obsolete-directory');
    const outsidePath = path.join(tmpDir, 'obsolete-outside.mjs');
    const ownedContent = '// old generated helper\n';
    const modifiedContent = '// local customization\n';

    fs.writeFileSync(removablePath, ownedContent);
    fs.writeFileSync(modifiedPath, modifiedContent);
    fs.mkdirSync(directoryPath);
    fs.writeFileSync(outsidePath, ownedContent);
    manifest.runtimeHelpers['bin/lib/obsolete-owned.mjs'] = sha256(ownedContent);
    manifest.runtimeHelpers['bin/lib/obsolete-modified.mjs'] = sha256(ownedContent);
    manifest.runtimeHelpers['bin/lib/obsolete-directory'] = sha256('not a directory hash');
    manifest.runtimeHelpers['bin/../../obsolete-outside.mjs'] = sha256(ownedContent);
    writeRawManifest(manifestPath, manifest);

    const result = await runCliAsMain(tmpDir, ['update']);
    assert.strictEqual(result.exitCode, 0, result.output);
    assert.match(result.output, /removed obsolete runtime helper bin\/lib\/obsolete-owned\.mjs/);
    assert.match(result.output, /obsolete-modified\.mjs was modified locally; preserving it/);
    assert.match(result.output, /obsolete-directory is not a regular file; preserving it/);
    assert.match(result.output, /bin\/\.\.\/\.\.\/obsolete-outside\.mjs resolves outside the managed runtime root; preserving it/);
    assert.doesNotMatch(result.output, new RegExp(tmpDir.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
    assert.ok(!fs.existsSync(removablePath));
    assert.strictEqual(fs.readFileSync(modifiedPath, 'utf-8'), modifiedContent);
    assert.ok(fs.lstatSync(directoryPath).isDirectory());
    assert.strictEqual(fs.readFileSync(outsidePath, 'utf-8'), ownedContent);
    assert.deepStrictEqual(Object.keys(readJson(manifestPath).runtimeHelpers).sort(), currentRuntimePaths);
  });

  test('repeated init removes an unchanged obsolete runtime helper after replacing manifest ownership', async () => {
    await initProject();

    const manifestPath = path.join(tmpDir, '.work', 'generation-manifest.json');
    const manifest = readJson(manifestPath);
    const currentRuntimePaths = Object.keys(manifest.runtimeHelpers).sort();
    const obsoletePath = path.join(tmpDir, '.work', 'bin', 'lib', 'obsolete-reinit.mjs');
    const content = '// obsolete init helper\n';
    fs.writeFileSync(obsoletePath, content);
    manifest.runtimeHelpers['bin/lib/obsolete-reinit.mjs'] = sha256(content);
    writeRawManifest(manifestPath, manifest);

    await initProject();

    assert.ok(!fs.existsSync(obsoletePath));
    assert.deepStrictEqual(Object.keys(readJson(manifestPath).runtimeHelpers).sort(), currentRuntimePaths);
  });

  test('update --dry-run leaves obsolete runtime helper bytes and raw manifest unchanged', async () => {
    await initProject();

    const manifestPath = path.join(tmpDir, '.work', 'generation-manifest.json');
    const manifest = readJson(manifestPath);
    const obsoletePath = path.join(tmpDir, '.work', 'bin', 'lib', 'obsolete-dry-run.mjs');
    const content = '// obsolete dry-run helper\n';
    fs.writeFileSync(obsoletePath, content);
    manifest.runtimeHelpers['bin/lib/obsolete-dry-run.mjs'] = sha256(content);
    writeRawManifest(manifestPath, manifest);
    const manifestBefore = fs.readFileSync(manifestPath);

    const result = await runCliAsMain(tmpDir, ['update', '--dry-run']);
    assert.strictEqual(result.exitCode, 0, result.output);
    assert.deepStrictEqual(fs.readFileSync(manifestPath), manifestBefore);
    assert.strictEqual(fs.readFileSync(obsoletePath, 'utf-8'), content);
    assert.doesNotMatch(result.output, /removed obsolete runtime helper/);
  });

  test('update preserves obsolete runtime symlinks and realpath escapes', async (t) => {
    await initProject();

    const manifestPath = path.join(tmpDir, '.work', 'generation-manifest.json');
    const manifest = readJson(manifestPath);
    const currentRuntimePaths = Object.keys(manifest.runtimeHelpers).sort();
    const outsideFile = path.join(tmpDir, 'outside-link-target.mjs');
    const outsideDir = path.join(tmpDir, 'outside-link-directory');
    const parentTarget = path.join(outsideDir, 'obsolete-parent.mjs');
    const directLink = path.join(tmpDir, '.work', 'bin', 'lib', 'obsolete-link.mjs');
    const danglingLink = path.join(tmpDir, '.work', 'bin', 'lib', 'obsolete-dangling.mjs');
    const parentLink = path.join(tmpDir, '.work', 'bin', 'obsolete-link-dir');
    const content = '// external user file\n';
    fs.writeFileSync(outsideFile, content);
    fs.mkdirSync(outsideDir);
    fs.writeFileSync(parentTarget, content);
    try {
      fs.symlinkSync(outsideFile, directLink, 'file');
      fs.symlinkSync(path.join(tmpDir, 'missing-link-target.mjs'), danglingLink, 'file');
      fs.symlinkSync(outsideDir, parentLink, 'junction');
    } catch (error) {
      if (['EPERM', 'ENOTSUP', 'EACCES'].includes(error.code)) {
        t.skip(`symlink creation unavailable in this environment: ${error.code}`);
        return;
      }
      throw error;
    }
    manifest.runtimeHelpers['bin/lib/obsolete-link.mjs'] = sha256(content);
    manifest.runtimeHelpers['bin/lib/obsolete-dangling.mjs'] = sha256(content);
    manifest.runtimeHelpers['bin/obsolete-link-dir/obsolete-parent.mjs'] = sha256(content);
    writeRawManifest(manifestPath, manifest);

    const result = await runCliAsMain(tmpDir, ['update']);
    assert.strictEqual(result.exitCode, 0, result.output);
    assert.match(result.output, /obsolete-link\.mjs is not a regular file; preserving it/);
    assert.match(result.output, /obsolete-dangling\.mjs is not a regular file; preserving it/);
    assert.match(result.output, /obsolete-link-dir\/obsolete-parent\.mjs resolves outside the managed runtime root; preserving it/);
    assert.doesNotMatch(result.output, new RegExp(tmpDir.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
    assert.ok(fs.lstatSync(directLink).isSymbolicLink());
    assert.ok(fs.lstatSync(danglingLink).isSymbolicLink());
    assert.ok(fs.lstatSync(parentLink).isSymbolicLink());
    assert.strictEqual(fs.readFileSync(outsideFile, 'utf-8'), content);
    assert.strictEqual(fs.readFileSync(parentTarget, 'utf-8'), content);
    assert.deepStrictEqual(Object.keys(readJson(manifestPath).runtimeHelpers).sort(), currentRuntimePaths);
  });

  for (const command of ['init', 'update']) {
    test(`${command} preflights every current helper before refusing a later target symlink`, async (t) => {
      await initProject();

      const runtimeRoot = path.join(tmpDir, '.work', 'bin');
      const earlierHelper = path.join(runtimeRoot, 'gsdd.mjs');
      const laterHelper = path.join(runtimeRoot, 'gsdd.ps1');
      const outsidePath = path.join(tmpDir, `outside-current-${command}.ps1`);
      const manifestPath = path.join(tmpDir, '.work', 'generation-manifest.json');
      const manifestBefore = fs.readFileSync(manifestPath);
      const staleEarlierContent = '// deliberately stale earlier helper\n';
      const outsideContent = '# external current-helper sentinel\n';
      fs.writeFileSync(earlierHelper, staleEarlierContent);
      fs.rmSync(laterHelper);
      fs.writeFileSync(outsidePath, outsideContent);
      try {
        fs.symlinkSync(outsidePath, laterHelper, 'file');
      } catch (error) {
        if (['EPERM', 'ENOTSUP', 'EACCES'].includes(error.code)) {
          t.skip(`symlink creation unavailable in this environment: ${error.code}`);
          return;
        }
        throw error;
      }

      const run = command === 'init'
        ? () => initProject()
        : () => runCliAsMain(tmpDir, ['update']);
      await assert.rejects(run, (error) => {
        assert.match(error.message, /Refusing to write generated runtime helper bin\/gsdd\.ps1: target must be a regular file inside bin\//);
        assert.doesNotMatch(error.message, new RegExp(tmpDir.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
        return true;
      });
      assert.strictEqual(fs.readFileSync(earlierHelper, 'utf-8'), staleEarlierContent);
      assert.ok(fs.lstatSync(laterHelper).isSymbolicLink());
      assert.strictEqual(fs.readFileSync(outsidePath, 'utf-8'), outsideContent);
      assert.deepStrictEqual(fs.readFileSync(manifestPath), manifestBefore);
    });
  }

  test('update preflights all helpers before refusing a current-helper parent junction', async (t) => {
    await initProject();

    const runtimeRoot = path.join(tmpDir, '.work', 'bin');
    const earlierHelper = path.join(runtimeRoot, 'gsdd.mjs');
    const helperLib = path.join(runtimeRoot, 'lib');
    const outsideDir = path.join(tmpDir, 'outside-current-helper-parent');
    const sentinelPath = path.join(outsideDir, 'sentinel.txt');
    const manifestPath = path.join(tmpDir, '.work', 'generation-manifest.json');
    const manifestBefore = fs.readFileSync(manifestPath);
    const staleEarlierContent = '// stale before parent preflight\n';
    fs.writeFileSync(earlierHelper, staleEarlierContent);
    fs.rmSync(helperLib, { recursive: true, force: true });
    fs.mkdirSync(outsideDir);
    fs.writeFileSync(sentinelPath, 'leave current helper parent alone\n');
    try {
      fs.symlinkSync(outsideDir, helperLib, 'junction');
    } catch (error) {
      if (['EPERM', 'ENOTSUP', 'EACCES'].includes(error.code)) {
        t.skip(`junction creation unavailable in this environment: ${error.code}`);
        return;
      }
      throw error;
    }

    await assert.rejects(
      () => runCliAsMain(tmpDir, ['update']),
      /Refusing to write generated runtime helper bin\/lib\/.*: parent must be a real directory inside bin\//
    );
    assert.strictEqual(fs.readFileSync(earlierHelper, 'utf-8'), staleEarlierContent);
    assert.deepStrictEqual(fs.readdirSync(outsideDir), ['sentinel.txt']);
    assert.strictEqual(fs.readFileSync(sentinelPath, 'utf-8'), 'leave current helper parent alone\n');
    assert.deepStrictEqual(fs.readFileSync(manifestPath), manifestBefore);
  });

  test('update does not claim a planning root that appears after helper generation was skipped', async () => {
    const initModulePath = path.join(__dirname, '..', 'bin', 'lib', 'init.mjs');
    const { createCmdUpdate } = await import(`${pathToFileURL(initModulePath).href}?late-root=${Date.now()}`);
    const planningDir = path.join(tmpDir, '.work');
    const unmanagedPath = path.join(planningDir, 'bin', 'unmanaged.mjs');
    const adapter = {
      id: 'late-root',
      name: 'late-root',
      detect: () => true,
      isInstalled: () => true,
      generate: () => {
        fs.mkdirSync(path.dirname(unmanagedPath), { recursive: true });
        fs.writeFileSync(unmanagedPath, '// adapter-owned file\n');
      },
      summary: () => 'late-root adapter updated',
    };
    const lines = [];
    const originalLog = console.log;
    console.log = (...parts) => lines.push(parts.join(' '));
    try {
      createCmdUpdate({
        cwd: tmpDir,
        planningDir,
        stateDirName: '.work',
        adapters: { 'late-root': adapter },
        workflows: [],
        frameworkVersion: 'test',
      })();
    } finally {
      console.log = originalLog;
    }

    assert.strictEqual(fs.readFileSync(unmanagedPath, 'utf-8'), '// adapter-owned file\n');
    assert.ok(!fs.existsSync(path.join(planningDir, 'generation-manifest.json')));
    assert.ok(lines.some((line) => line.includes('late-root adapter updated')));
    assert.ok(lines.every((line) => !line.includes('generation manifest')));
  });

  test('update refuses a linked runtime root before writing helpers or manifest', async (t) => {
    await initProject();

    const runtimeRoot = path.join(tmpDir, '.work', 'bin');
    const externalRoot = path.join(tmpDir, 'external-runtime-root');
    const sentinelPath = path.join(externalRoot, 'sentinel.txt');
    const manifestPath = path.join(tmpDir, '.work', 'generation-manifest.json');
    const manifestBefore = fs.readFileSync(manifestPath);
    fs.rmSync(runtimeRoot, { recursive: true, force: true });
    fs.mkdirSync(externalRoot);
    fs.writeFileSync(sentinelPath, 'leave me alone\n');
    try {
      fs.symlinkSync(externalRoot, runtimeRoot, 'junction');
    } catch (error) {
      if (['EPERM', 'ENOTSUP', 'EACCES'].includes(error.code)) {
        t.skip(`junction creation unavailable in this environment: ${error.code}`);
        return;
      }
      throw error;
    }

    await assert.rejects(
      () => runCliAsMain(tmpDir, ['update']),
      /Refusing to write generated runtime helpers: bin\/ must be a real directory/
    );
    assert.deepStrictEqual(fs.readdirSync(externalRoot), ['sentinel.txt']);
    assert.strictEqual(fs.readFileSync(sentinelPath, 'utf-8'), 'leave me alone\n');
    assert.deepStrictEqual(fs.readFileSync(manifestPath), manifestBefore);
  });
});
