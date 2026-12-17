const { test, describe, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { execFileSync, spawnSync } = require('child_process');
const { pathToFileURL } = require('url');
const { cleanup, createTempProject, runCliAsMain, withEnv } = require('./gsdd.helpers.cjs');

const ROOT = path.join(__dirname, '..');
const NPM = process.platform === 'win32' ? (process.env.ComSpec || 'cmd.exe') : 'npm';
const NPM_PREFIX = process.platform === 'win32' ? ['/d', '/s', '/c', 'npm.cmd'] : [];
const EMPTY_MANIFEST = JSON.stringify({
  templates: { delegates: {}, research: {}, codebase: {}, brownfieldChange: {}, root: {} },
  roles: {},
});

function writeFile(filePath, content) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content);
}

function snapshotTree(root, prefix = '') {
  return fs.readdirSync(root, { withFileTypes: true }).flatMap((entry) => {
    const relative = path.join(prefix, entry.name).replace(/\\/g, '/');
    const absolute = path.join(root, entry.name);
    if (entry.isDirectory()) return [{ path: `${relative}/`, directory: true }, ...snapshotTree(absolute, relative)];
    if (entry.isSymbolicLink()) return [{ path: relative, link: fs.readlinkSync(absolute) }];
    return [{ path: relative, bytes: fs.readFileSync(absolute).toString('base64') }];
  }).sort((left, right) => left.path.localeCompare(right.path));
}

function runInstalled(entryPath, cwd, args, env = {}) {
  return spawnSync(process.execPath, [entryPath, ...args], {
    cwd,
    encoding: 'utf8',
    env: { ...process.env, WORKSPINE_UPDATE_AWARENESS: '0', GSDD_UPDATE_AWARENESS: '0', ...env },
  });
}

function installPackedEntry() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gsdd-setup-packed-'));
  const pack = path.join(root, 'pack');
  const install = path.join(root, 'install');
  fs.mkdirSync(pack, { recursive: true });
  fs.mkdirSync(install, { recursive: true });
  const packed = JSON.parse(execFileSync(NPM, [...NPM_PREFIX, 'pack', '--ignore-scripts', '--offline', '--json', '--pack-destination', pack], { cwd: ROOT, encoding: 'utf8' }));
  assert.strictEqual(packed.length, 1);
  const tarball = path.join(pack, packed[0].filename);
  writeFile(path.join(install, 'package.json'), '{"name":"packed-setup-consumer","private":true}\n');
  execFileSync(NPM, [...NPM_PREFIX, 'install', '--ignore-scripts', '--offline', '--no-audit', '--no-fund', tarball], { cwd: install, stdio: 'pipe' });
  const packageName = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).name;
  const packageRoot = path.join(install, 'node_modules', packageName);
  return { root, install, entry: fs.realpathSync(path.join(packageRoot, 'bin', 'gsdd.mjs')) };
}

async function runPromptedSetup(root, args, setupPromptApi) {
  const [{ createCliContext }, { createCmdSetup }] = await Promise.all([
    import(`${pathToFileURL(path.join(ROOT, 'bin', 'lib', 'cli-context.mjs')).href}?t=${Date.now()}-${Math.random()}`),
    import(`${pathToFileURL(path.join(ROOT, 'bin', 'lib', 'setup.mjs')).href}?t=${Date.now()}-${Math.random()}`),
  ]);
  const previousCwd = process.cwd();
  const previousExitCode = process.exitCode;
  const descriptor = Object.getOwnPropertyDescriptor(process.stdin, 'isTTY');
  const lines = [];
  const previousLog = console.log;
  const previousError = console.error;
  Object.defineProperty(process.stdin, 'isTTY', { configurable: true, value: true });
  process.chdir(root);
  console.log = (...parts) => lines.push(parts.join(' '));
  console.error = (...parts) => lines.push(parts.join(' '));
  try {
    process.exitCode = 0;
    await createCmdSetup({ ...createCliContext(root), setupPromptApi })(...args);
    return { exitCode: process.exitCode ?? 0, output: lines.join('\n') };
  } finally {
    console.log = previousLog;
    console.error = previousError;
    process.chdir(previousCwd);
    process.exitCode = previousExitCode;
    if (descriptor) Object.defineProperty(process.stdin, 'isTTY', descriptor);
    else delete process.stdin.isTTY;
  }
}

describe('gsdd setup facade', () => {
  let tmpDir;

  beforeEach(() => { tmpDir = createTempProject(); });
  afterEach(() => cleanup(tmpDir));

  test('S8 portable setup hints Claude only when its home exists and no agent was selected', async () => {
    const home = path.join(tmpDir, 'isolated-home');
    fs.mkdirSync(path.join(home, '.claude'), { recursive: true });
    await withEnv({ GSDD_TEST_HOME: home }, async () => {
      const result = await runCliAsMain(tmpDir, ['setup', '--yes']);
      assert.strictEqual(result.exitCode, 0, result.output);
      assert.match(result.output, /npx -y workspine setup --agent claude --yes/);
      assert.ok(fs.existsSync(path.join(tmpDir, '.agents/skills/work-plan/SKILL.md')));
      assert.ok(!fs.existsSync(path.join(tmpDir, '.claude')), 'portable remains the default');
      const claudeRepo = path.join(tmpDir, 'claude-repo');
      fs.mkdirSync(claudeRepo);
      const explicit = await runCliAsMain(claudeRepo, ['setup', '--agent', 'claude', '--yes']);
      assert.strictEqual(explicit.exitCode, 0, explicit.output);
      assert.doesNotMatch(explicit.output, /Claude home detected/);
      assert.ok(fs.existsSync(path.join(claudeRepo, '.claude/skills/work-plan/SKILL.md')));
      assert.ok(fs.existsSync(path.join(claudeRepo, '.claude/agents/work-plan-checker.md')));
    });
    const absentHome = path.join(tmpDir, 'absent-home');
    await withEnv({ GSDD_TEST_HOME: absentHome }, async () => {
      const result = await runCliAsMain(tmpDir, ['setup', '--yes', '--dry-run']);
      assert.doesNotMatch(result.output, /Claude home detected/);
    });
  });

  test('defaults to project scope, creates portable skills, and reruns without writes', async () => {
    const first = await runCliAsMain(tmpDir, ['setup', '-y']);
    assert.strictEqual(first.exitCode, 0, first.output);
    assert.match(first.output, /workspine setup - setting up your workspace/);
    assert.doesNotMatch(first.output, /workspine init - setting up your workspace/);
    assert.ok(fs.existsSync(path.join(tmpDir, '.work', 'config.json')));
    assert.ok(fs.existsSync(path.join(tmpDir, '.agents', 'skills', 'work-quick', 'SKILL.md')));
    assert.doesNotMatch(fs.readFileSync(path.join(tmpDir, '.gitignore'), 'utf8'), /\.work\/bin\//);
    assert.ok(!fs.existsSync(path.join(tmpDir, 'AGENTS.md')), 'generic governance is opt-in');
    const before = fs.readFileSync(path.join(tmpDir, '.work', 'generation-manifest.json'));
    const second = await runCliAsMain(tmpDir, ['setup', '-y']);
    assert.strictEqual(second.exitCode, 0, second.output);
    assert.match(second.output, /state already exists/);
    assert.deepStrictEqual(fs.readFileSync(path.join(tmpDir, '.work', 'generation-manifest.json')), before);
  });

  test('tracked setup helper survives an exported consumer checkout', async () => {
    execFileSync('git', ['init'], { cwd: tmpDir, stdio: 'pipe' });
    const setup = await runCliAsMain(tmpDir, ['setup', '-y']);
    assert.strictEqual(setup.exitCode, 0, setup.output);

    execFileSync('git', ['add', '--all'], { cwd: tmpDir, stdio: 'pipe' });
    assert.strictEqual(
      execFileSync('git', ['ls-files', '--error-unmatch', '.work/bin/gsdd.mjs'], { cwd: tmpDir, encoding: 'utf8' }).trim(),
      '.work/bin/gsdd.mjs',
    );
    execFileSync('git', [
      '-c', 'user.name=Workspine Fixture',
      '-c', 'user.email=fixture@example.invalid',
      'commit', '-m', 'setup consumer fixture',
    ], { cwd: tmpDir, stdio: 'pipe' });

    const archive = path.join(tmpDir, 'consumer.tar');
    fs.writeFileSync(archive, execFileSync('git', ['archive', '--format=tar', 'HEAD'], { cwd: tmpDir, maxBuffer: 32 * 1024 * 1024 }));
    const consumer = fs.mkdtempSync(path.join(os.tmpdir(), 'gsdd-setup-consumer-'));
    try {
      const tar = process.platform === 'win32'
        ? path.join(process.env.SystemRoot || process.env.SYSTEMROOT || 'C:\\Windows', 'System32', 'tar.exe')
        : 'tar';
      const unpacked = spawnSync(tar, ['-xf', archive, '-C', consumer], { encoding: 'utf8' });
      assert.strictEqual(unpacked.status, 0, unpacked.stderr || unpacked.stdout);
      const next = runInstalled(path.join(consumer, '.work/bin/gsdd.mjs'), consumer, ['next', '--json']);
      assert.strictEqual(next.status, 0, next.stderr || next.stdout);
      assert.doesNotThrow(() => JSON.parse(next.stdout));
    } finally {
      cleanup(consumer);
    }
  });
  test('tracked setup respects effective Git exclusions and later negations', async () => {
    execFileSync('git', ['init', '-q'], { cwd: tmpDir });
    const ignore = path.join(tmpDir, '.gitignore');
    for (const rule of ['/.work/', '.work', '.*', '.work/', '/.work/ROADMAP.md']) {
      writeFile(ignore, `${rule}\n`);
      const before = snapshotTree(tmpDir);
      const setup = await runCliAsMain(tmpDir, ['setup', '--yes']);
      assert.strictEqual(setup.exitCode, 1, setup.output);
      assert.match(setup.stderr, /ignored.*commitDocs/);
      assert.deepStrictEqual(snapshotTree(tmpDir), before);
      const health = await runCliAsMain(tmpDir, ['health', '--json']);
      assert.strictEqual(JSON.parse(health.stdout).status, 'broken');
      const ignored = execFileSync('git', ['check-ignore', '-v', '.work/goal.md', '.work/config.json', '.work/ROADMAP.md'], { cwd: tmpDir, encoding: 'utf8' });
      assert.match(ignored, /\.work\/ROADMAP\.md/);
    }
    writeFile(ignore, '.work/\n!.work/\n');
    const allowed = await runCliAsMain(tmpDir, ['setup', '--yes']);
    assert.strictEqual(allowed.exitCode, 0, allowed.output);
    writeFile(ignore, '/.work/\n');
    const health = JSON.parse((await runCliAsMain(tmpDir, ['health', '--json'])).stdout);
    assert.ok(health.warnings.some(({ message }) => /ignored.*commitDocs/.test(message)));
  });

  test('fresh setup accounts for the planned goal.md Git exception', async () => {
    execFileSync('git', ['init', '-q'], { cwd: tmpDir });
    writeFile(path.join(tmpDir, '.gitignore'), '/.work/goal.md\n');
    const setup = await runCliAsMain(tmpDir, ['setup', '--yes']);
    assert.strictEqual(setup.exitCode, 0, setup.output);
    const docs = ['.work/goal.md', '.work/config.json', '.work/ROADMAP.md'];
    const ignored = spawnSync('git', ['check-ignore', '--', ...docs], { cwd: tmpDir, encoding: 'utf8' });
    assert.strictEqual(ignored.status, 1, ignored.stdout + ignored.stderr);
    const health = async () => JSON.parse((await runCliAsMain(tmpDir, ['health', '--json'])).stdout);
    assert.strictEqual((await health()).status, 'healthy');

    // Health must use the rules on disk, even when the local exception is gone.
    const local = path.join(tmpDir, '.work/.gitignore');
    fs.unlinkSync(local);
    assert.ok((await health()).warnings.some(({ id, message }) => id === 'W15' && message.includes('goal.md')));
    writeFile(local, '# keep existing rules\n');
    const before = snapshotTree(tmpDir);
    const init = await runCliAsMain(tmpDir, ['init', '--auto', '--tools', 'claude']);
    assert.strictEqual(init.exitCode, 1, init.output);
    assert.match(init.stderr, /ignored.*goal\.md/);
    assert.deepStrictEqual(snapshotTree(tmpDir), before);
  });

  test('tracked setup probes the future workspace as a Git directory', async () => {
    execFileSync('git', ['init', '-q'], { cwd: tmpDir });
    writeFile(path.join(tmpDir, '.gitignore'), '.work\n!.work/\n');
    const setup = await runCliAsMain(tmpDir, ['setup', '--yes']);
    assert.strictEqual(setup.exitCode, 0, setup.output);
    const docs = ['.work/goal.md', '.work/config.json', '.work/ROADMAP.md'];
    const ignored = spawnSync('git', ['check-ignore', '--', ...docs], { cwd: tmpDir, encoding: 'utf8' });
    assert.strictEqual(ignored.status, 1, ignored.stdout + ignored.stderr);
  });

  test('setup outside Git honors the last literal workspace ignore rule', async () => {
    await withEnv({ GIT_CEILING_DIRECTORIES: path.dirname(tmpDir) }, async () => {
      const ignore = path.join(tmpDir, '.gitignore');
      writeFile(ignore, '!/.work/\n/.work/\n');
      const before = snapshotTree(tmpDir);
      const refused = await runCliAsMain(tmpDir, ['setup', '--yes']);
      assert.strictEqual(refused.exitCode, 1, refused.output);
      assert.match(refused.stderr, /ignored.*commitDocs/);
      assert.deepStrictEqual(snapshotTree(tmpDir), before);

      writeFile(ignore, '/.work/\n!/.work/\n');
      const setup = await runCliAsMain(tmpDir, ['setup', '--yes']);
      assert.strictEqual(setup.exitCode, 0, setup.output);
      const config = JSON.parse(fs.readFileSync(path.join(tmpDir, '.work/config.json')));
      assert.strictEqual(config.commitDocs, true);
    });
  });

  test('fresh setup stops before writes on permission errors and can retry', async (t) => {
    if (process.platform === 'win32' || process.getuid?.() === 0) return t.skip('requires non-root POSIX permissions');
    for (const target of ['.gitignore', '.agents']) {
      const root = path.join(tmpDir, target.slice(1));
      const blocked = path.join(root, target);
      const directory = target === '.agents';
      if (directory) fs.mkdirSync(blocked, { recursive: true });
      else writeFile(blocked, 'foo/\n');
      fs.chmodSync(blocked, directory ? 0o555 : 0o444);
      try {
        const before = snapshotTree(root);
        const result = runInstalled(path.join(ROOT, 'bin/gsdd.mjs'), root, ['setup', '--yes']);
        assert.strictEqual(result.status, 1, result.stdout + result.stderr);
        assert.ok(result.stderr.includes(target), result.stderr);
        assert.doesNotMatch(result.stderr, /at .*Sync \(/);
        assert.deepStrictEqual(snapshotTree(root), before);
      } finally {
        fs.chmodSync(blocked, directory ? 0o755 : 0o644);
      }
      for (const args of [['setup', '--yes'], ['update'], ['init', '--auto', '--tools', 'claude']]) {
        const result = await runCliAsMain(root, args);
        assert.strictEqual(result.exitCode, 0, result.output);
      }
      assert.ok(fs.existsSync(path.join(root, '.work/generation-manifest.json')));
    }
  });

  test('init retries after a missing launcher could not be restored', (t) => {
    if (process.platform === 'win32' || process.getuid?.() === 0) return t.skip('requires non-root POSIX permissions');
    const cli = (args) => runInstalled(path.join(ROOT, 'bin/gsdd.mjs'), tmpDir, args);
    const setup = cli(['setup', '--yes']);
    assert.strictEqual(setup.status, 0, setup.stdout + setup.stderr);
    const bin = path.join(tmpDir, '.work/bin');
    const launcher = path.join(bin, 'gsdd');
    const governance = path.join(tmpDir, 'AGENTS.md');
    const initArgs = ['init', '--auto', '--tools', 'agents'];
    fs.unlinkSync(launcher);
    fs.chmodSync(bin, 0o555);
    try {
      const failed = cli(initArgs);
      assert.strictEqual(failed.status, 1, failed.stdout + failed.stderr);
      assert.match(failed.stderr, /EACCES.*\.work\/bin\/gsdd/);
    } finally {
      fs.chmodSync(bin, 0o755);
    }
    const governanceWrittenOnFailure = fs.existsSync(governance);
    const retry = cli(initArgs);
    assert.strictEqual(retry.status, 0, retry.stdout + retry.stderr);
    assert.ok(!governanceWrittenOnFailure, 'the failed init should leave governance untouched');
    assert.ok(fs.existsSync(launcher));
    assert.ok(fs.existsSync(governance));
    const manifest = JSON.parse(fs.readFileSync(path.join(tmpDir, '.work/generation-manifest.json')));
    assert.ok(Object.hasOwn(manifest.adapterFiles, 'AGENTS.md'));
  });

  test('shared init leaves the mode of another user’s unchanged helper alone', (t) => {
    if (process.platform === 'win32') return t.skip('requires POSIX modes');
    fs.chmodSync(tmpDir, 0o2775);
    const cli = (args, env) => runInstalled(path.join(ROOT, 'bin/gsdd.mjs'), tmpDir, args, env);
    const initArgs = ['init', '--auto', '--tools', 'agents'];
    const originalUmask = process.umask(0o002);
    try {
      const setup = cli(['setup', '--yes']);
      assert.strictEqual(setup.status, 0, setup.stdout + setup.stderr);
      const helper = path.join(tmpDir, '.work/bin/gsdd.mjs');
      assert.strictEqual(fs.statSync(helper).mode & 0o777, 0o755);

      // Model Linux refusing chmod to a non-owner, without requiring a second
      // OS account on the test runner. Filesystem reads and writes stay real.
      const denyNonOwnerChmod = `
        import fs from 'node:fs';
        import { syncBuiltinESMExports } from 'node:module';
        import { resolve } from 'node:path';
        const { chmodSync } = fs;
        fs.chmodSync = (filename, mode) => {
          if (filename === resolve('.work/bin/gsdd.mjs')) {
            throw Object.assign(new Error('EPERM: chmod .work/bin/gsdd.mjs'), { code: 'EPERM' });
          }
          return chmodSync(filename, mode);
        };
        syncBuiltinESMExports();
      `;
      const shared = cli(initArgs, {
        NODE_OPTIONS: `--import=data:text/javascript,${encodeURIComponent(denyNonOwnerChmod)}`,
      });
      const retry = cli(initArgs);
      assert.strictEqual(shared.status, 0, shared.stdout + shared.stderr);
      assert.strictEqual(retry.status, 0, retry.stdout + retry.stderr);
      const manifest = JSON.parse(fs.readFileSync(path.join(tmpDir, '.work/generation-manifest.json')));
      assert.ok(Object.hasOwn(manifest.adapterFiles, 'AGENTS.md'));
    } finally {
      process.umask(originalUmask);
    }
  });

  test('nested setup preview and consent name both root files', async () => {
    execFileSync('git', ['init', '-q'], { cwd: tmpDir });
    const sub = path.join(tmpDir, 'sub');
    fs.mkdirSync(sub);
    const before = snapshotTree(tmpDir);
    const dry = await runCliAsMain(sub, ['setup', '--dry-run']);
    assert.strictEqual(dry.exitCode, 0, dry.output);
    assert.match(dry.stdout, /goal\.md/);
    assert.match(dry.stdout, /\.gitignore/);
    assert.deepStrictEqual(snapshotTree(tmpDir), before);
    const result = await runPromptedSetup(sub, [], {
      confirmSetup: async ({ details }) => {
        assert.match(details.join(' '), /goal\.md/);
        assert.match(details.join(' '), /\.gitignore/);
        return true;
      },
    });
    assert.strictEqual(result.exitCode, 0, result.output);
    for (const file of ['goal.md', '.gitignore']) assert.ok(fs.existsSync(path.join(tmpDir, file)));
    assert.deepStrictEqual(fs.readdirSync(sub), []);
  });

  test('dry run is zero-write and hidden --dry remains compatible', async () => {
    const before = fs.readdirSync(tmpDir);
    const result = await runCliAsMain(tmpDir, ['setup', '--dry-run']);
    assert.strictEqual(result.exitCode, 0, result.output);
    assert.match(result.output, /dry run/);
    assert.deepStrictEqual(fs.readdirSync(tmpDir), before);
    const hidden = await runCliAsMain(tmpDir, ['setup', '--dry']);
    assert.strictEqual(hidden.exitCode, 0, hidden.output);
  });

  test('migration dry run refuses split-root state without writing', async () => {
    writeFile(path.join(tmpDir, '.planning', 'config.json'), '{"initVersion":"v1.1"}\n');
    writeFile(path.join(tmpDir, '.work', 'config.json'), '{"initVersion":"v1.1"}\n');
    const before = snapshotTree(tmpDir);

    const result = runInstalled(path.join(ROOT, 'bin', 'gsdd.mjs'), tmpDir, ['setup', '--migrate', '--dry-run']);

    assert.strictEqual(result.status, 1, result.stdout + result.stderr);
    assert.match(result.stderr, /Refusing split-root state/);
    assert.deepStrictEqual(snapshotTree(tmpDir), before);
  });

  test('headless setup without consent fails closed', async () => {
    const result = await runCliAsMain(tmpDir, ['setup']);
    assert.strictEqual(result.exitCode, 1);
    assert.match(result.output, /Non-interactive setup requires/);
    assert.ok(!fs.existsSync(path.join(tmpDir, '.work')));
  });

  test('strict setup grammar rejects U/D/M/P errors without writing', async () => {
    for (const args of [
      ['setup', '--auto'],
      ['setup', '-y', '-y'],
      ['setup', '--agent'],
      ['setup', 'unexpected'],
    ]) {
      const before = snapshotTree(tmpDir);
      const result = await runCliAsMain(tmpDir, args);
      assert.strictEqual(result.exitCode, 1, `${args.join(' ')}\n${result.output}`);
      assert.deepStrictEqual(snapshotTree(tmpDir), before, `${args.join(' ')} wrote bytes`);
    }
  });

  test('update before setup cannot orphan files beside an agent marker', async () => {
    for (const marker of ['CLAUDE.md', '.codex/config.toml']) {
      const root = path.join(tmpDir, path.basename(marker));
      writeFile(path.join(root, marker), '');
      execFileSync('git', ['init', '-q'], { cwd: root });
      const before = snapshotTree(root);
      for (const args of [['update'], ['update', '--dry-run']]) {
        const result = await runCliAsMain(root, args);
        assert.strictEqual(result.exitCode, 1, result.output);
        assert.match(result.stderr, /workspine setup/);
        assert.deepStrictEqual(snapshotTree(root), before);
      }
      const health = await runCliAsMain(root, ['health', '--json']);
      assert.match(JSON.parse(health.stdout).errors[0].fix, /workspine setup/);
      for (const args of [['setup', '--yes'], ['init', '--auto', '--tools', 'all']]) {
        const result = await runCliAsMain(root, args);
        assert.strictEqual(result.exitCode, 0, result.output);
      }
      assert.strictEqual(fs.readFileSync(path.join(root, marker), 'utf8'), '');
    }
  });

  test('missing config in an existing workspace routes to a working init repair', async () => {
    const setup = await runCliAsMain(tmpDir, ['setup', '--yes']);
    assert.strictEqual(setup.exitCode, 0, setup.output);
    fs.unlinkSync(path.join(tmpDir, '.work/config.json'));
    const before = snapshotTree(tmpDir);
    for (const args of [['health', '--json'], ['setup', '--yes'], ['update'], ['health', '--json']]) {
      const result = await runCliAsMain(tmpDir, args);
      if (args[0] === 'health') {
        const issue = JSON.parse(result.stdout).errors[0];
        assert.strictEqual(issue.id, 'E1');
        assert.match(issue.fix, /npx -y workspine init/);
        assert.doesNotMatch(issue.fix, /workspine setup/);
      } else {
        assert.match(result.output, /workspine init/);
        if (args[0] === 'update') assert.strictEqual(result.exitCode, 1, result.output);
      }
      assert.deepStrictEqual(snapshotTree(tmpDir), before);
    }
    const repaired = runInstalled(path.join(ROOT, 'bin/gsdd.mjs'), tmpDir, ['init']);
    assert.strictEqual(repaired.status, 0, repaired.stderr);
    assert.strictEqual(JSON.parse((await runCliAsMain(tmpDir, ['health', '--json'])).stdout).status, 'healthy');
  });

  test('partial current state is zero-write and routes to update/health', async () => {
    writeFile(path.join(tmpDir, '.work', 'config.json'), '{"initVersion":"v1.1"}\n');
    const before = snapshotTree(tmpDir);
    const result = await runCliAsMain(tmpDir, ['setup', '-y']);
    assert.strictEqual(result.exitCode, 0, result.output);
    assert.match(result.output, /update/);
    assert.match(result.output, /health/);
    assert.deepStrictEqual(snapshotTree(tmpDir), before);
  });

  test('migration is explicit in headless mode and accepted migration continues setup', async () => {
    writeFile(path.join(tmpDir, '.planning', 'config.json'), JSON.stringify({ initVersion: 'v1.1' }));
    const before = snapshotTree(tmpDir);
    const refused = await runCliAsMain(tmpDir, ['setup', '-y']);
    assert.strictEqual(refused.exitCode, 1);
    assert.match(refused.output, /setup --migrate/);
    assert.deepStrictEqual(snapshotTree(tmpDir), before);
    const accepted = await runCliAsMain(tmpDir, ['setup', '--migrate', '-y']);
    assert.strictEqual(accepted.exitCode, 0, accepted.output);
    assert.ok(fs.existsSync(path.join(tmpDir, '.work', 'migration-receipt.json')));
    assert.ok(!fs.existsSync(path.join(tmpDir, '.planning')));
  });

  test('migration leaves a read-only gitignore workspace intact and succeeds after permissions are restored', () => {
    const legacy = path.join(tmpDir, '.planning');
    const work = path.join(tmpDir, '.work');
    const gitignore = path.join(tmpDir, '.gitignore');
    const roadmap = '# Legacy roadmap\r\n';
    const plan = Buffer.from([0, 1, 13, 10, 255]);
    const args = ['setup', '--migrate', '--yes'];
    const entry = path.join(ROOT, 'bin', 'gsdd.mjs');
    writeFile(path.join(legacy, 'config.json'), JSON.stringify({ initVersion: 'v1.1' }));
    writeFile(path.join(legacy, 'ROADMAP.md'), roadmap);
    writeFile(path.join(legacy, 'phases', '01-pilot', 'PLAN.md'), plan);
    writeFile(gitignore, 'node_modules/\n');
    const before = snapshotTree(tmpDir);

    // On Windows chmod sets the file's read-only attribute.
    const mode = fs.statSync(gitignore).mode;
    fs.chmodSync(gitignore, 0o444);
    try {
      const refused = runInstalled(entry, tmpDir, args);
      const output = refused.stdout + refused.stderr;
      assert.strictEqual(refused.status, 1, output);
      assert.ok(fs.existsSync(legacy), output);
      assert.deepStrictEqual(snapshotTree(tmpDir), before, 'refusal must preserve every path and byte');
      assert.match(output, /\.gitignore/);
      assert.match(output, /Restored \.planning\//);
    } finally {
      fs.chmodSync(gitignore, mode);
    }

    // Fail the last write, after templates, skills and continuity files have been generated.
    writeFile(path.join(legacy, 'graph', 'events.jsonl'), '\n');
    const beforeInterruption = snapshotTree(tmpDir);
    const denyManifest = `
      import fs from 'node:fs';
      import { syncBuiltinESMExports } from 'node:module';
      import { resolve } from 'node:path';
      const rename = fs.renameSync;
      fs.renameSync = (source, destination) => {
        if (destination === resolve('.work', 'generation-manifest.json')) {
          throw Object.assign(new Error('Injected EPERM writing the generation manifest'), { code: 'EPERM' });
        }
        return rename(source, destination);
      };
      syncBuiltinESMExports();
    `;
    const interrupted = runInstalled(entry, tmpDir, args, {
      NODE_OPTIONS: `--import=data:text/javascript,${encodeURIComponent(denyManifest)}`,
    });
    const interruption = interrupted.stdout + interrupted.stderr;
    assert.strictEqual(interrupted.status, 1, interruption);
    assert.match(interruption, /Injected EPERM writing the generation manifest/);
    assert.match(interruption, /Restored \.planning\//);
    assert.deepStrictEqual(snapshotTree(tmpDir), beforeInterruption, 'failed post-rename writes must roll back');

    if (process.platform !== 'win32') fs.chmodSync(gitignore, 0o600);
    const writableMode = fs.statSync(gitignore).mode;
    const migrated = runInstalled(entry, tmpDir, args);
    assert.strictEqual(migrated.status, 0, migrated.stdout + migrated.stderr);
    assert.strictEqual(fs.statSync(gitignore).mode, writableMode);
    assert.ok(!fs.existsSync(legacy));
    assert.strictEqual(fs.readFileSync(path.join(work, 'ROADMAP.md'), 'utf8'), roadmap);
    assert.deepStrictEqual(fs.readFileSync(path.join(work, 'phases', '01-pilot', 'PLAN.md')), plan);
    assert.ok(fs.existsSync(path.join(work, 'migration-receipt.json')));
    assert.ok(fs.existsSync(path.join(work, 'generation-manifest.json')));
    assert.ok(!fs.existsSync(path.join(work, '.local')), 'migration must not create .work/.local when legacy state has none');
    assert.ok(!fs.readdirSync(tmpDir).some((name) => name.startsWith('.workspine-recovery-')));
    assert.match(fs.readFileSync(gitignore, 'utf8'), /^\.work\/\.local\/$/m);
  });

  for (const localKind of ['file', 'read-only directory']) {
    test(`migration preserves legacy .local as a ${localKind}`, () => {
      const legacy = path.join(tmpDir, '.planning');
      const work = path.join(tmpDir, '.work');
      const legacyLocal = path.join(legacy, '.local');
      const workLocal = path.join(work, '.local');
      const directory = localKind === 'read-only directory';
      const bytes = Buffer.from([0, 1, 13, 10, 255]);
      writeFile(path.join(legacy, 'config.json'), '{"initVersion":"v1.1"}');
      writeFile(path.join(legacy, 'generation-manifest.json'), EMPTY_MANIFEST);
      writeFile(directory ? path.join(legacyLocal, 'notes') : legacyLocal, bytes);
      if (directory) fs.chmodSync(legacyLocal, 0o555);
      const originalMode = fs.statSync(legacyLocal).mode;

      try {
        const migrated = runInstalled(path.join(ROOT, 'bin', 'gsdd.mjs'), tmpDir,
          ['init', '--migrate', '--auto', '--tools', 'agents']);
        assert.strictEqual(migrated.status, 0, migrated.stdout + migrated.stderr);
        assert.ok(!fs.existsSync(legacy));
        assert.deepStrictEqual(fs.readFileSync(directory ? path.join(workLocal, 'notes') : workLocal), bytes);
        assert.strictEqual(fs.statSync(workLocal).mode, originalMode);
        assert.ok(JSON.parse(fs.readFileSync(path.join(work, 'generation-manifest.json'), 'utf8')).generatedAt);
        assert.ok(!fs.readdirSync(tmpDir).some((name) => name.startsWith('.workspine-recovery-')));
      } finally {
        if (directory) fs.chmodSync(fs.existsSync(legacyLocal) ? legacyLocal : workLocal, 0o755);
      }
    });
  }

  test('migration refuses to move legacy state when recovery storage is unavailable', () => {
    const legacy = path.join(tmpDir, '.planning');
    writeFile(path.join(legacy, 'config.json'), '{"initVersion":"v1.1"}');
    writeFile(path.join(legacy, 'generation-manifest.json'), EMPTY_MANIFEST);
    const before = snapshotTree(tmpDir);
    const denyRecovery = `
      import fs from 'node:fs';
      import { syncBuiltinESMExports } from 'node:module';
      import { resolve } from 'node:path';
      const { mkdtempSync, renameSync } = fs;
      fs.mkdtempSync = (prefix, ...args) => {
        if (prefix === resolve('.workspine-migration-pending.json', 'probe-')) throw new Error('Injected recovery storage denial');
        return mkdtempSync(prefix, ...args);
      };
      fs.renameSync = (source, destination) => {
        if (source === resolve('.planning')) throw new Error('Unexpected legacy rename');
        return renameSync(source, destination);
      };
      syncBuiltinESMExports();
    `;
    const refused = runInstalled(path.join(ROOT, 'bin', 'gsdd.mjs'), tmpDir,
      ['init', '--migrate', '--auto', '--tools', 'agents'], {
        NODE_OPTIONS: `--import=data:text/javascript,${encodeURIComponent(denyRecovery)}`,
      });
    assert.strictEqual(refused.status, 1, refused.stdout + refused.stderr);
    assert.match(refused.stderr, /Could not prepare migration recovery storage.*Injected recovery storage denial/);
    assert.doesNotMatch(refused.stderr, /Unexpected legacy rename/);
    assert.deepStrictEqual(snapshotTree(tmpDir), before);
  });

  test('repeating a brief import refuses to discard later project edits', async () => {
    const args = ['init', '--auto', '--tools', 'claude', '--brief', 'project.md'];
    const brief = path.join(tmpDir, '.work/PROJECT_BRIEF.md');
    writeFile(path.join(tmpDir, 'project.md'), 'draft\n');
    for (let attempt = 0; attempt < 2; attempt++) {
      const result = await runCliAsMain(tmpDir, args);
      assert.strictEqual(result.exitCode, 0, result.output);
      assert.strictEqual(fs.readFileSync(brief, 'utf8'), 'draft\n');
    }
    writeFile(brief, 'approved changes from owner\n');
    const before = snapshotTree(tmpDir);
    const result = await runCliAsMain(tmpDir, args);
    assert.strictEqual(result.exitCode, 1, result.output);
    assert.match(result.stderr, /PROJECT_BRIEF\.md.*--brief/);
    assert.deepStrictEqual(snapshotTree(tmpDir), before);
  });

  test('repeating a symlink brief import skips the same file only', async (t) => {
    if (process.platform === 'win32') return t.skip('requires POSIX symlinks');
    const args = ['init', '--auto', '--tools', 'claude', '--brief', 'project.md'];
    const source = path.join(tmpDir, 'project.md');
    const destination = path.join(tmpDir, '.work/PROJECT_BRIEF.md');
    writeFile(path.join(tmpDir, 'draft.md'), 'draft');
    fs.symlinkSync('draft.md', source);
    const first = await runCliAsMain(tmpDir, args);
    assert.strictEqual(first.exitCode, 0, first.output);
    const target = fs.readlinkSync(destination);
    const repeat = await runCliAsMain(tmpDir, args);
    assert.strictEqual(repeat.exitCode, 0, repeat.output);
    assert.match(repeat.output, /same file; not copied/);
    assert.strictEqual(fs.readlinkSync(destination), target);
    assert.strictEqual(fs.readFileSync(destination, 'utf8'), 'draft');

    fs.unlinkSync(source);
    writeFile(source, 'other draft');
    for (const dangling of [false, true]) {
      if (dangling) fs.unlinkSync(path.join(tmpDir, 'draft.md'));
      const before = snapshotTree(tmpDir);
      const refused = await runCliAsMain(tmpDir, args);
      assert.strictEqual(refused.exitCode, 1, refused.output);
      assert.match(refused.stderr, /PROJECT_BRIEF\.md must be a regular file/);
      assert.deepStrictEqual(snapshotTree(tmpDir), before);
    }
  });

  test('a successful migration keeps a recoverable copy of a replaced brief', async () => {
    const original = Buffer.from([0, 13, 10, 255]);
    writeFile(path.join(tmpDir, '.planning/config.json'), '{"initVersion":"v1.1"}');
    writeFile(path.join(tmpDir, '.planning/PROJECT_BRIEF.md'), original);
    writeFile(path.join(tmpDir, 'replacement.md'), 'new brief\n');
    const result = await runCliAsMain(tmpDir, ['init', '--migrate', '--auto', '--tools', 'agents', '--brief', 'replacement.md']);
    assert.strictEqual(result.exitCode, 0, result.output);
    assert.strictEqual(fs.readFileSync(path.join(tmpDir, '.work/PROJECT_BRIEF.md'), 'utf8'), 'new brief\n');
    const backup = result.stdout.match(/\.work\/\.local\/template-recovery\/[a-f0-9]+\.original/);
    assert.ok(backup, result.output);
    assert.deepStrictEqual(fs.readFileSync(path.join(tmpDir, backup[0])), original);
  });

  test('migration retains the original brief on disk when rollback cannot restore it', async () => {
    const legacy = path.join(tmpDir, '.planning');
    const work = path.join(tmpDir, '.work');
    const original = Buffer.from([0, 1, 13, 10, 255]);
    const replacement = '# Replacement brief\n';
    const manifest = EMPTY_MANIFEST;
    writeFile(path.join(legacy, 'config.json'), '{"initVersion":"v1.1"}');
    writeFile(path.join(legacy, 'generation-manifest.json'), manifest);
    writeFile(path.join(legacy, 'PROJECT_BRIEF.md'), original);
    writeFile(path.join(tmpDir, 'replacement.md'), replacement);

    const failManifestAndRestore = `
      import fs from 'node:fs';
      import { syncBuiltinESMExports } from 'node:module';
      import { resolve } from 'node:path';
      const { renameSync } = fs;
      let briefCopied = false;
      let manifestFailed = false;
      fs.renameSync = (source, destination) => {
        if (destination === resolve('.planning')) {
          throw new Error('Unexpected reverse rename after failed restoration');
        }
        if (destination === resolve('.work', 'generation-manifest.json')) {
          if (!briefCopied) throw new Error('The project brief was not replaced by rename');
          manifestFailed = true;
          throw new Error('Injected EPERM writing the generation manifest');
        }
        if (destination === resolve('.work', 'PROJECT_BRIEF.md')) {
          if (manifestFailed) throw new Error('Injected EPERM restoring the project brief');
          briefCopied = true;
        }
        return renameSync(source, destination);
      };
      syncBuiltinESMExports();
    `;
    const interrupted = runInstalled(path.join(ROOT, 'bin', 'gsdd.mjs'), tmpDir,
      ['init', '--migrate', '--auto', '--tools', 'agents', '--brief', 'replacement.md'], {
        NODE_OPTIONS: `--import=data:text/javascript,${encodeURIComponent(failManifestAndRestore)}`,
      });
    const { stderr } = interrupted;
    const firstError = 'Injected EPERM writing the generation manifest';
    const restoreError = 'Injected EPERM restoring the project brief';
    assert.strictEqual(interrupted.status, 1, interrupted.stdout + stderr);
    assert.match(stderr, /Legacy state migration failed: Injected EPERM writing the generation manifest/);
    assert.match(stderr, /Migration rollback failed: Injected EPERM restoring the project brief/);
    assert.ok(stderr.indexOf(firstError) < stderr.indexOf(restoreError), stderr);
    assert.doesNotMatch(stderr, /Unexpected reverse rename/);
    assert.ok(!fs.existsSync(legacy));
    assert.ok(fs.existsSync(path.join(work, 'migration-receipt.json')));
    assert.strictEqual(fs.readFileSync(path.join(work, 'generation-manifest.json'), 'utf8'), manifest);
    assert.strictEqual(fs.readFileSync(path.join(work, 'PROJECT_BRIEF.md'), 'utf8'), replacement);

    const recovery = stderr.match(/^Migration recovery files are in (.+)$/m);
    assert.ok(recovery, stderr);
    assert.strictEqual(path.dirname(recovery[1]), tmpDir);
    assert.match(path.basename(recovery[1]), /^\.workspine-recovery-/);
    const note = JSON.parse(fs.readFileSync(path.join(recovery[1], 'recovery.json'), 'utf8'));
    assert.strictEqual(note.firstError, firstError);
    assert.strictEqual(note.rollbackError, restoreError);
    const brief = note.files.find((file) => file.original === '.work/PROJECT_BRIEF.md');
    assert.ok(brief);
    assert.strictEqual(brief.size, original.length);
    const backupPath = path.join(recovery[1], brief.backup);
    assert.deepStrictEqual(fs.readFileSync(backupPath), original);

    const location = `${path.basename(recovery[1])}/${brief.backup}`;
    const incorrectReports = [];
    async function checkBackupStatus(status) {
      const human = await runCliAsMain(tmpDir, ['health']);
      const json = await runCliAsMain(tmpDir, ['health', '--json']);
      const messages = JSON.parse(json.stdout).warnings.map(({ message }) => message).join('\n');
      const expected = `${brief.original} in ${location} (${status})`;
      for (const output of [human.stdout, messages]) {
        if (!output.includes(expected)) incorrectReports.push({ expected, output });
      }
    }
    await checkBackupStatus('kept');
    const damaged = Buffer.from(original);
    damaged[0] ^= 1;
    fs.writeFileSync(backupPath, damaged);
    await checkBackupStatus('does not match');
    fs.renameSync(backupPath, path.join(recovery[1], 'moved-brief.md'));
    await checkBackupStatus('missing');
    assert.deepStrictEqual(incorrectReports, []);
  });

  test('migration retries protecting recovery files and reports failures thrown as strings', () => {
    const legacy = path.join(tmpDir, '.planning');
    writeFile(path.join(legacy, 'config.json'), '{"initVersion":"v1.1"}');
    writeFile(path.join(legacy, 'generation-manifest.json'), EMPTY_MANIFEST);
    const failRecoverySetupAndRename = `
      import fs from 'node:fs';
      import { syncBuiltinESMExports } from 'node:module';
      import { basename, dirname, resolve } from 'node:path';
      const { renameSync } = fs;
      let failedIgnore = false;
      fs.renameSync = (source, destination) => {
        if (!failedIgnore && basename(destination) === '.gitignore'
          && basename(dirname(destination)).startsWith('.workspine-recovery-')) {
          failedIgnore = true;
          throw 'Injected recovery ignore failure';
        }
        if (destination === resolve('.planning')) throw 'Injected reverse rename failure';
        return renameSync(source, destination);
      };
      syncBuiltinESMExports();
    `;
    const interrupted = runInstalled(path.join(ROOT, 'bin', 'gsdd.mjs'), tmpDir,
      ['init', '--migrate', '--auto', '--tools', 'agents'], {
        NODE_OPTIONS: `--import=data:text/javascript,${encodeURIComponent(failRecoverySetupAndRename)}`,
      });
    const { stderr } = interrupted;
    assert.strictEqual(interrupted.status, 1, interrupted.stdout + stderr);
    assert.match(stderr, /Legacy state migration failed: Injected recovery ignore failure/);
    assert.match(stderr, /Migration rollback failed: Injected reverse rename failure/);
    const recovery = stderr.match(/^Migration recovery files are in (.+)$/m);
    assert.ok(recovery, stderr);
    assert.strictEqual(fs.readFileSync(path.join(recovery[1], '.gitignore'), 'utf8'), '*\n');
    assert.deepStrictEqual(JSON.parse(fs.readFileSync(path.join(recovery[1], 'recovery.json'), 'utf8')), {
      firstError: 'Injected recovery ignore failure',
      rollbackError: 'Injected reverse rename failure',
      files: [],
    });
    assert.strictEqual(fs.readFileSync(path.join(tmpDir, '.work', 'generation-manifest.json'), 'utf8'), EMPTY_MANIFEST);
  });

  test('migration atomically replaces a read-only generation manifest', (t) => {
    const legacy = path.join(tmpDir, '.planning');
    const work = path.join(tmpDir, '.work');
    const phase = path.join('phases', '01-pilot');
    const manifestName = 'generation-manifest.json';
    const manifestPath = path.join(legacy, manifestName);
    const manifest = JSON.stringify({
      templates: { delegates: {}, research: {}, codebase: {}, brownfieldChange: {}, root: {} },
      roles: {},
    });
    const roadmap = '# Legacy roadmap\n';
    const plan = '# Pilot plan\n';
    writeFile(path.join(legacy, 'config.json'), '{"initVersion":"v1.1"}');
    writeFile(path.join(legacy, 'ROADMAP.md'), roadmap);
    writeFile(path.join(legacy, phase, 'PLAN.md'), plan);
    writeFile(path.join(tmpDir, '.gitignore'), 'node_modules/\n');
    writeFile(manifestPath, manifest);
    for (const directory of [tmpDir, legacy, path.join(legacy, 'phases'), path.join(legacy, phase)]) {
      fs.chmodSync(directory, 0o755);
    }
    fs.chmodSync(manifestPath, 0o444);

    try {
      if (process.platform === 'win32') {
        const probe = path.join(legacy, 'manifest-replacement-probe');
        writeFile(probe, manifest);
        try {
          fs.renameSync(probe, manifestPath);
        } catch (error) {
          if (!['EPERM', 'EACCES'].includes(error.code)) throw error;
          t.skip(`This filesystem cannot rename over a read-only file (${error.code})`);
          return;
        } finally {
          fs.rmSync(probe, { force: true });
        }
        fs.chmodSync(manifestPath, 0o444);
      }

      const migrated = runInstalled(path.join(ROOT, 'bin', 'gsdd.mjs'), tmpDir, ['setup', '--migrate', '--yes']);
      assert.strictEqual(migrated.status, 0, migrated.stdout + migrated.stderr);
      assert.ok(!fs.existsSync(legacy));
      assert.strictEqual(fs.readFileSync(path.join(work, 'ROADMAP.md'), 'utf8'), roadmap);
      assert.strictEqual(fs.readFileSync(path.join(work, phase, 'PLAN.md'), 'utf8'), plan);
      const refreshedManifest = JSON.parse(fs.readFileSync(path.join(work, manifestName), 'utf8'));
      assert.ok(refreshedManifest.generatedAt);
      assert.ok(Object.keys(refreshedManifest.templates.root).length > 0);
    } finally {
      if (process.platform === 'win32' && fs.existsSync(manifestPath)) fs.chmodSync(manifestPath, 0o644);
    }
  });

  test('migration leaves an identical read-only AGENTS.md untouched', async () => {
    const { renderAgentsFileContent } = await import('../bin/lib/rendering.mjs');
    const legacy = path.join(tmpDir, '.planning');
    const work = path.join(tmpDir, '.work');
    const phase = path.join('phases', '01-pilot');
    const agentsPath = path.join(tmpDir, 'AGENTS.md');
    const agents = renderAgentsFileContent({ stateDirName: '.work' });
    const roadmap = '# Legacy roadmap\n';
    const plan = '# Pilot plan\n';
    writeFile(path.join(legacy, 'config.json'), '{"initVersion":"v1.1"}');
    writeFile(path.join(legacy, 'ROADMAP.md'), roadmap);
    writeFile(path.join(legacy, phase, 'PLAN.md'), plan);
    writeFile(path.join(tmpDir, '.gitignore'), 'node_modules/\n');
    writeFile(agentsPath, agents);
    for (const directory of [tmpDir, legacy, path.join(legacy, 'phases'), path.join(legacy, phase)]) {
      fs.chmodSync(directory, 0o755);
    }
    const originalMode = fs.statSync(agentsPath).mode;
    fs.chmodSync(agentsPath, 0o444);
    const readOnlyMode = fs.statSync(agentsPath).mode;

    try {
      const migrated = runInstalled(path.join(ROOT, 'bin', 'gsdd.mjs'), tmpDir, ['init', '--migrate', '--auto', '--tools', 'agents']);
      assert.strictEqual(migrated.status, 0, migrated.stdout + migrated.stderr);
      assert.ok(!fs.existsSync(legacy));
      assert.strictEqual(fs.readFileSync(path.join(work, 'ROADMAP.md'), 'utf8'), roadmap);
      assert.strictEqual(fs.readFileSync(path.join(work, phase, 'PLAN.md'), 'utf8'), plan);
      assert.strictEqual(fs.readFileSync(agentsPath, 'utf8'), agents);
      assert.strictEqual(fs.statSync(agentsPath).mode, readOnlyMode);
      assert.ok(fs.existsSync(path.join(work, 'generation-manifest.json')));
    } finally {
      fs.chmodSync(agentsPath, originalMode);
    }
  });

  test('migration preflight preserves unowned legacy template bytes across retries', async () => {
    const legacy = path.join(tmpDir, '.planning');
    writeFile(path.join(legacy, 'config.json'), JSON.stringify({ initVersion: 'v1.1' }));
    writeFile(path.join(legacy, 'templates', 'spec.md'), '# Keep the existing template\n');
    writeFile(path.join(legacy, 'consumer.bin'), Buffer.from([0, 1, 13, 10, 255]));
    writeFile(path.join(legacy, 'generation-manifest.json'), JSON.stringify({
      templates: { delegates: {}, research: {}, codebase: {}, brownfieldChange: {}, root: {} },
      roles: {},
    }));
    const before = snapshotTree(tmpDir);

    for (let attempt = 0; attempt < 2; attempt += 1) {
      const result = await runCliAsMain(tmpDir, ['setup', '--migrate', '--yes']);
      assert.strictEqual(result.exitCode, 1, result.output);
      assert.match(result.output, /generation manifest ownership is missing or corrupt|not manifest-owned/);
      assert.ok(fs.existsSync(legacy), 'failed preflight must leave .planning in place');
      assert.strictEqual(fs.existsSync(path.join(tmpDir, '.work')), false);
      assert.deepStrictEqual(snapshotTree(tmpDir), before, 'refusal and retry must preserve every path and byte');
    }
  });

  test('migration refuses a non-file legacy helper target before moving state', async () => {
    for (const args of [
      ['setup', '--migrate', '--yes'],
      ['init', '--migrate', '--auto', '--tools', 'agents'],
    ]) {
      const root = path.join(tmpDir, args[0]);
      const legacy = path.join(root, '.planning');
      writeFile(path.join(legacy, 'config.json'), JSON.stringify({ initVersion: 'v1.1' }));
      fs.mkdirSync(path.join(legacy, 'bin', 'gsdd.mjs'), { recursive: true });
      const before = snapshotTree(root);

      for (let attempt = 0; attempt < 2; attempt += 1) {
        const result = await runCliAsMain(root, args);
        assert.strictEqual(result.exitCode, 1, result.output);
        assert.match(result.output, /target must be a regular file inside bin\//);
        assert.ok(fs.existsSync(legacy), 'failed preflight must leave .planning in place');
        assert.strictEqual(fs.existsSync(path.join(root, '.work')), false);
        assert.deepStrictEqual(snapshotTree(root), before, 'refusal and retry must preserve every path and byte');
      }
    }
  });

  test('migration refuses destination type conflicts before moving state', async () => {
    const setup = ['setup', '--migrate', '--yes'];
    const init = ['init', '--migrate', '--auto', '--tools', 'agents'];
    const regularFileMessage = /Refusing --brief .*must be a regular file/;
    const cases = [
      { target: '.planning/phases', type: 'file' },
      { target: '.planning/research', type: 'file' },
      { target: '.planning/graph', type: 'file' },
      { target: '.planning/state.json', type: 'directory' },
      { target: 'goal.md', type: 'junction' },
      { target: '.planning/PROJECT_BRIEF.md', type: 'directory', brief: 'brief.md' },
      { target: '.planning/idea.md', type: 'brief-source', brief: '.planning/idea.md' },
      { target: '.planning', type: 'brief-tree', brief: '.planning', message: regularFileMessage },
      { target: 'docs', type: 'brief-directory', brief: 'docs', message: regularFileMessage },
    ];

    for (const { target, type, brief, message = /Legacy state migration failed: Refusing migration:/ } of cases) {
      const commands = brief ? [[...init, '--brief', brief]] : [setup, init];
      for (const args of commands) {
        const root = path.join(tmpDir, `${path.basename(target)}-${args[0]}`);
        const legacy = path.join(root, '.planning');
        const conflict = path.join(root, target);
        const outside = `${root}-outside`;
        writeFile(path.join(legacy, 'config.json'), JSON.stringify({ initVersion: 'v1.1' }));
        writeFile(path.join(legacy, 'consumer.bin'), Buffer.from([0, 1, 13, 10, 255]));
        if (type === 'file') writeFile(conflict, 'Keep these bytes.\n');
        if (type === 'directory') fs.mkdirSync(conflict);
        if (type === 'junction') {
          fs.mkdirSync(outside);
          fs.symlinkSync(outside, conflict, 'junction');
        }
        if (type === 'brief-directory') writeFile(path.join(conflict, 'brief.md'), '# Project brief\n');
        else if (brief && type !== 'brief-tree') writeFile(path.join(root, brief), '# Project brief\n');
        const before = snapshotTree(root);

        for (let attempt = 0; attempt < 2; attempt += 1) {
          const result = await runCliAsMain(root, args);
          assert.strictEqual(result.exitCode, 1, result.output);
          assert.match(result.output, message);
          assert.ok(result.output.includes(target), result.output);
          assert.ok(fs.existsSync(legacy), 'failed preflight must leave .planning in place');
          assert.strictEqual(fs.existsSync(path.join(root, '.work')), false);
          assert.deepStrictEqual(snapshotTree(root), before, 'refusal and retry must preserve every path and byte');
          if (type === 'junction') assert.deepStrictEqual(fs.readdirSync(outside), []);
        }
      }
    }
  });

  test('migration keeps a brief that is already the destination file', async (t) => {
    const briefContent = '# Original brief\n';
    const init = ['init', '--auto', '--tools', 'agents'];

    for (const scenario of ['relative', 'absolute', 'plain-init']) {
      const root = path.join(tmpDir, scenario);
      const legacy = path.join(root, '.planning');
      const work = path.join(root, '.work');
      const migrate = scenario !== 'plain-init';
      const brief = path.join(root, 'brief.md');
      const destination = path.join(migrate ? legacy : work, 'PROJECT_BRIEF.md');
      writeFile(brief, briefContent);

      if (migrate) {
        writeFile(path.join(legacy, 'config.json'), JSON.stringify({ initVersion: 'v1.1' }));
        writeFile(path.join(legacy, 'consumer.bin'), Buffer.from([0, 1, 13, 10, 255]));
      } else {
        const initialized = await runCliAsMain(root, init);
        assert.strictEqual(initialized.exitCode, 0, initialized.output);
        fs.rmSync(destination, { force: true });
      }

      try {
        fs.linkSync(brief, destination);
      } catch (error) {
        if (!['EPERM', 'ENOTSUP', 'EXDEV'].includes(error.code)) throw error;
        t.skip(`Test filesystem cannot create hard links (${error.code})`);
        return;
      }

      const args = migrate ? ['init', '--migrate', '--auto', '--tools', 'agents'] : init;
      const result = await runCliAsMain(root, [...args, '--brief', scenario === 'absolute' ? brief : 'brief.md']);
      assert.strictEqual(result.exitCode, 0, result.output);
      assert.match(result.output, /same file; not copied/);
      assert.strictEqual(fs.readFileSync(brief, 'utf8'), briefContent);
      assert.strictEqual(fs.readFileSync(path.join(work, 'PROJECT_BRIEF.md'), 'utf8'), briefContent);

      if (migrate) {
        assert.ok(!fs.existsSync(legacy));
        assert.ok(fs.existsSync(path.join(work, 'migration-receipt.json')));
        assert.ok(fs.existsSync(path.join(work, 'generation-manifest.json')));
        const setup = await runCliAsMain(root, ['setup', '--yes']);
        assert.strictEqual(setup.exitCode, 0, setup.output);
        assert.match(setup.output, /state already exists/);
      }
    }
  });

  test('setup refuses to report success after an unfinished migration', async () => {
    const receipt = {
      schema_version: 1,
      signature: 'S2-config-v1',
      source: '.planning',
      destination: '.work',
      detected_init_version: 'v1.1',
      pre_migration_entry_count: 1,
      pre_migration_tree_sha256: '0'.repeat(64),
      migrated_at: '2026-01-02T00:00:00.000Z',
      method: 'same-parent-rename',
    };
    for (const [label, manifest] of [
      ['no-manifest', null],
      ['stale-manifest', { generatedAt: '2026-01-01T00:00:00.000Z' }],
    ]) {
      const root = path.join(tmpDir, label);
      const work = path.join(root, '.work');
      writeFile(path.join(work, 'config.json'), JSON.stringify({ initVersion: 'v1.1' }));
      writeFile(path.join(work, 'migration-receipt.json'), JSON.stringify(receipt));
      if (manifest) writeFile(path.join(work, 'generation-manifest.json'), JSON.stringify(manifest));
      const before = snapshotTree(root);

      const result = await runCliAsMain(root, ['setup', '--yes']);
      assert.strictEqual(result.exitCode, 1, result.output);
      assert.match(result.output, /did not finish/);
      assert.doesNotMatch(result.output, /state already exists/);
      assert.deepStrictEqual(snapshotTree(root), before);
    }

    const root = path.join(tmpDir, 'completed-migration');
    writeFile(path.join(root, '.planning', 'config.json'), JSON.stringify({ initVersion: 'v1.1' }));
    const migrated = await runCliAsMain(root, ['setup', '--migrate', '--yes']);
    assert.strictEqual(migrated.exitCode, 0, migrated.output);
    const repeat = await runCliAsMain(root, ['setup', '--yes']);
    assert.strictEqual(repeat.exitCode, 0, repeat.output);
    assert.match(repeat.output, /state already exists/);
  });

  test('setup refuses an unfinished receipt even with a newer generation manifest', async () => {
    writeFile(path.join(tmpDir, '.planning', 'config.json'), '{"initVersion":"v1.1"}');
    const migrated = await runCliAsMain(tmpDir, ['setup', '--migrate', '--yes']);
    assert.strictEqual(migrated.exitCode, 0, migrated.output);
    const receiptPath = path.join(tmpDir, '.work', 'migration-receipt.json');
    const manifestPath = path.join(tmpDir, '.work', 'generation-manifest.json');
    const receipt = JSON.parse(fs.readFileSync(receiptPath, 'utf8'));
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    assert.strictEqual(receipt.status, 'complete');
    receipt.status = 'pending';
    writeFile(receiptPath, JSON.stringify(receipt));
    for (const offset of [0, 10 * 60 * 1000]) {
      manifest.generatedAt = new Date(Date.parse(receipt.migrated_at) + offset).toISOString();
      writeFile(manifestPath, JSON.stringify(manifest));
      const before = snapshotTree(tmpDir);
      const retry = await runCliAsMain(tmpDir, ['setup', '--yes']);
      assert.strictEqual(retry.exitCode, 1, retry.output);
      assert.match(retry.output, /did not finish/);
      assert.doesNotMatch(retry.output, /state already exists|Setup complete/);
      assert.deepStrictEqual(snapshotTree(tmpDir), before);
    }
  });

  test('setup accepts a previously completed receipt without an explicit status', async () => {
    writeFile(path.join(tmpDir, '.planning', 'config.json'), '{"initVersion":"v1.1"}');
    const migrated = await runCliAsMain(tmpDir, ['setup', '--migrate', '--yes']);
    assert.strictEqual(migrated.exitCode, 0, migrated.output);
    const receiptPath = path.join(tmpDir, '.work', 'migration-receipt.json');
    const receipt = JSON.parse(fs.readFileSync(receiptPath, 'utf8'));
    delete receipt.status;
    receipt.migrated_at = '2099-01-01T00:00:00.000Z';
    writeFile(receiptPath, JSON.stringify(receipt));

    const retry = await runCliAsMain(tmpDir, ['setup', '--yes']);
    assert.strictEqual(retry.exitCode, 0, retry.output);
    assert.match(retry.output, /state already exists/);
  });

  test('setup refuses an unverified historical migration with retained recovery files', async () => {
    writeFile(path.join(tmpDir, '.planning', 'config.json'), '{"initVersion":"v1.1"}');
    const migrated = await runCliAsMain(tmpDir, ['setup', '--migrate', '--yes']);
    assert.strictEqual(migrated.exitCode, 0, migrated.output);
    const receiptPath = path.join(tmpDir, '.work', 'migration-receipt.json');
    const manifestPath = path.join(tmpDir, '.work', 'generation-manifest.json');
    const receipt = JSON.parse(fs.readFileSync(receiptPath, 'utf8'));
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    delete receipt.status;
    manifest.runtimeHelpers['bin/gsdd.mjs'] = '0'.repeat(64);
    writeFile(receiptPath, JSON.stringify(receipt));
    writeFile(manifestPath, JSON.stringify(manifest));
    writeFile(path.join(tmpDir, '.workspine-recovery-kept', 'files', 'config.json'), 'original');
    const before = snapshotTree(tmpDir);

    const retry = await runCliAsMain(tmpDir, ['setup', '--yes']);
    assert.strictEqual(retry.exitCode, 1, retry.output);
    assert.match(retry.output, /did not finish/);
    assert.doesNotMatch(retry.output, /state already exists|Setup complete/);
    assert.deepStrictEqual(snapshotTree(tmpDir), before);
  });

  for (const [phase, destination] of [
    ['the state rename', ['.work']],
    ['pending receipt publication', ['.work', 'migration-receipt.json']],
  ]) {
    for (const args of [['setup', '--migrate', '--yes'], ['init', '--migrate'], ['update']]) {
      const resumes = args.includes('--migrate');
      test(`${args[0]} ${resumes ? 'resumes' : 'refuses'} a migration interrupted immediately after ${phase}`, async () => {
        const bytes = Buffer.from([0, 1, 13, 10, 255]);
        const initialized = await runCliAsMain(tmpDir, ['setup', '--yes']);
        assert.strictEqual(initialized.exitCode, 0, initialized.output);
        const work = path.join(tmpDir, '.work');
        const legacy = path.join(tmpDir, '.planning');
        fs.renameSync(work, legacy);
        const configPath = path.join(legacy, 'config.json');
        const config = JSON.parse(fs.readFileSync(configPath, 'utf8'));
        writeFile(configPath, JSON.stringify({ ...config, initVersion: 'v1.1' }));
        const manifest = fs.readFileSync(path.join(legacy, 'generation-manifest.json'));
        fs.unlinkSync(path.join(legacy, 'bin', 'gsdd.mjs'));
        writeFile(path.join(legacy, 'consumer.bin'), bytes);
        const interruptMigration = `
          import fs from 'node:fs';
          import { syncBuiltinESMExports } from 'node:module';
          import { resolve } from 'node:path';
          const rename = fs.renameSync;
          fs.renameSync = (source, destination) => {
            rename(source, destination);
            if (destination === resolve(...${JSON.stringify(destination)})) process.exit(73);
          };
          syncBuiltinESMExports();
        `;
        const interrupted = runInstalled(path.join(ROOT, 'bin', 'gsdd.mjs'), tmpDir,
          ['setup', '--migrate', '--yes'], {
            NODE_OPTIONS: `--import=data:text/javascript,${encodeURIComponent(interruptMigration)}`,
          });
        assert.strictEqual(interrupted.status, 73, interrupted.stdout + interrupted.stderr);
        assert.ok(!fs.existsSync(legacy));
        assert.deepStrictEqual(fs.readFileSync(path.join(work, 'generation-manifest.json')), manifest);
        assert.ok(!fs.existsSync(path.join(work, 'bin', 'gsdd.mjs')));
        assert.deepStrictEqual(fs.readFileSync(path.join(work, 'consumer.bin')), bytes);

        const before = snapshotTree(tmpDir);
        const retry = await runCliAsMain(tmpDir, args);
        if (resumes) {
          assert.strictEqual(retry.exitCode, 0, retry.output);
          assert.match(retry.output, /Setup complete/);
          assert.ok(!fs.existsSync(legacy));
          assert.deepStrictEqual(fs.readFileSync(path.join(work, 'consumer.bin')), bytes);
          assert.strictEqual(JSON.parse(fs.readFileSync(path.join(work, 'migration-receipt.json'), 'utf8')).status, 'complete');
          return;
        }
        assert.strictEqual(retry.exitCode, 1, retry.output);
        assert.match(retry.stderr, /A previous migration to \.work\/ did not finish.*workspine health/);
        assert.doesNotMatch(retry.stdout, /state already exists|Setup complete|Repository update complete/);
        assert.deepStrictEqual(snapshotTree(tmpDir), before);
      });
    }
  }

  for (const args of [['init', '--migrate'], ['update']]) {
    test(`${args[0]} refuses an older interruption with only a pending receipt`, async () => {
      writeFile(path.join(tmpDir, '.planning', 'config.json'), '{"initVersion":"v1.1"}');
      const migrated = await runCliAsMain(tmpDir, ['setup', '--migrate', '--yes']);
      assert.strictEqual(migrated.exitCode, 0, migrated.output);
      const receiptPath = path.join(tmpDir, '.work', 'migration-receipt.json');
      const receipt = JSON.parse(fs.readFileSync(receiptPath, 'utf8'));
      writeFile(receiptPath, JSON.stringify({ ...receipt, status: 'pending' }));

      const before = snapshotTree(tmpDir);
      const retry = await runCliAsMain(tmpDir, args);
      assert.strictEqual(retry.exitCode, 1, retry.output);
      assert.match(retry.stderr, /A previous migration to \.work\/ did not finish.*workspine health/);
      assert.deepStrictEqual(snapshotTree(tmpDir), before);
    });
  }

  const pendingMarker = '.workspine-migration-pending.json';
  for (const [phase, expectedExit, interruption] of [
    ['the complete receipt rename', 73, `
      const { renameSync } = fs;
      fs.renameSync = (source, destination) => {
        renameSync(source, destination);
        if (destination === resolve('.work', 'migration-receipt.json')
          && JSON.parse(fs.readFileSync(destination, 'utf8')).status === 'complete') process.exit(73);
      };
    `],
    ['backup archive publication', 73, `
      const { renameSync } = fs;
      fs.renameSync = (source, destination) => {
        renameSync(source, destination);
        if (basename(destination).startsWith('.workspine-migration-originals-')) process.exit(73);
      };
    `],
    ['a failed marker retirement', 1, `
      const { renameSync } = fs;
      fs.renameSync = (source, destination) => {
        if (source === resolve(${JSON.stringify(pendingMarker)})) {
          throw Object.assign(new Error('Injected marker retirement denial'), { code: 'EACCES' });
        }
        return renameSync(source, destination);
      };
    `],
  ]) {
    for (const args of [['setup', '--yes'], ['init', '--auto', '--tools', 'agents'], ['update']]) {
      test(`${args[0]} clears a completed migration marker left by ${phase}`, async () => {
        const entry = path.join(ROOT, 'bin', 'gsdd.mjs');
        const marker = path.join(tmpDir, pendingMarker);
        const legacy = path.join(tmpDir, '.planning');
        const work = path.join(tmpDir, '.work');
        const bytes = Buffer.from([0, 1, 13, 10, 255]);
        writeFile(path.join(legacy, 'config.json'), '{"initVersion":"v1.1"}');
        writeFile(path.join(legacy, 'generation-manifest.json'), EMPTY_MANIFEST);
        writeFile(path.join(legacy, 'consumer.bin'), bytes);
        const hook = `
          import fs from 'node:fs';
          import { syncBuiltinESMExports } from 'node:module';
          import { basename, resolve } from 'node:path';
          ${interruption}
          syncBuiltinESMExports();
        `;
        const interrupted = runInstalled(entry, tmpDir, ['setup', '--migrate', '--yes'], {
          NODE_OPTIONS: `--import=data:text/javascript,${encodeURIComponent(hook)}`,
        });
        assert.strictEqual(interrupted.status, expectedExit, interrupted.stdout + interrupted.stderr);
        assert.ok(fs.existsSync(marker));
        assert.ok(!fs.existsSync(legacy));
        const receiptPath = path.join(work, 'migration-receipt.json');
        const receipt = fs.readFileSync(receiptPath, 'utf8');
        assert.strictEqual(JSON.parse(receipt).status, 'complete');
        const backups = fs.readdirSync(tmpDir).filter((name) => name.startsWith('.workspine-recovery-'));
        assert.strictEqual(backups.length, phase === 'the complete receipt rename' ? 1 : 0);
        const backupTrees = backups.map((name) => snapshotTree(path.join(tmpDir, name)));

        const before = snapshotTree(tmpDir);
        const health = await runCliAsMain(tmpDir, ['health', '--json']);
        const retry = await runCliAsMain(tmpDir, args);
        assert.strictEqual(retry.exitCode, 0, retry.output);
        assert.strictEqual(retry.output.split('\n').filter((line) => line.includes(`Removed stale migration record ${pendingMarker}`)).length, 1, retry.output);
        assert.ok(JSON.parse(health.stdout).warnings.some(({ id, message, fix }) =>
          id === 'W13' && message.includes(`Stale migration record ${pendingMarker}`) && fix.includes('workspine setup --yes')), health.stdout);
        assert.ok(!fs.existsSync(marker));
        assert.strictEqual(fs.readFileSync(receiptPath, 'utf8'), receipt);
        assert.deepStrictEqual(fs.readFileSync(path.join(work, 'consumer.bin')), bytes);
        assert.deepStrictEqual(backups.map((name) => snapshotTree(path.join(tmpDir, name))), backupTrees);
        if (args[0] === 'setup') {
          const expected = before.filter(({ path }) => path !== pendingMarker && !path.startsWith(`${pendingMarker}/`));
          assert.deepStrictEqual(snapshotTree(tmpDir), expected);
        }
      });
    }
  }

  for (const args of [
    ['update'], ['init'], ['init', '--migrate'], ['setup', '--yes'],
    ['setup', '--migrate', '--yes'], ['setup', '--migrate', '--dry-run'],
  ]) {
    for (const kind of ['zero-byte', 'empty directory', 'readable non-empty', 'unreadable non-empty']) {
      const unreadable = kind === 'unreadable non-empty';
      for (const retainedRecovery of [false, true]) {
        const recovery = retainedRecovery ? ' with retained recovery' : '';
        const retryable = process.platform === 'linux' && args.includes('--migrate') && !retainedRecovery
          && (kind === 'zero-byte' || kind === 'empty directory');
        const action = retryable && !args.includes('--dry-run') ? 'replaces' : 'preserves';
        test(`${args.join(' ')} ${action} the ${kind} pending marker beside untouched legacy state${recovery}`, {
          skip: unreadable && (process.platform !== 'linux' || process.getuid?.() === 0),
        }, async () => {
          writeFile(path.join(tmpDir, '.planning', 'config.json'), '{"initVersion":"v1.1"}');
          writeFile(path.join(tmpDir, '.planning', 'consumer.bin'), Buffer.from([0, 1, 13, 10, 255]));
          if (retainedRecovery) writeFile(path.join(tmpDir, '.workspine-recovery-retained', 'backup'), 'preserve');
          const marker = path.join(tmpDir, pendingMarker);
          if (kind === 'empty directory') fs.mkdirSync(marker);
          else writeFile(marker, kind === 'zero-byte' ? '' : '{"status":"pending"}');

          const before = snapshotTree(tmpDir);
          const original = fs.lstatSync(marker);
          if (unreadable) fs.chmodSync(marker, 0o000);
          try {
            if (unreadable) assert.throws(() => fs.readFileSync(marker), { code: 'EACCES' });
            const result = await runCliAsMain(tmpDir, args);
            if (retryable) {
              assert.strictEqual(result.exitCode, 0, result.output);
              if (args.includes('--dry-run')) {
                assert.match(result.output, /setup \(dry run\)/i);
                assert.deepStrictEqual(snapshotTree(tmpDir), before);
              } else {
                assert.ok(!fs.existsSync(marker));
                assert.deepStrictEqual(fs.readFileSync(path.join(tmpDir, '.work', 'consumer.bin')), Buffer.from([0, 1, 13, 10, 255]));
                assert.strictEqual(JSON.parse(fs.readFileSync(path.join(tmpDir, '.work', 'migration-receipt.json'), 'utf8')).status, 'complete');
              }
              return;
            }
            assert.strictEqual(result.exitCode, 1, result.output);
            assert.doesNotMatch(result.output, /Removed stale migration record/);
            assert.deepStrictEqual(fs.lstatSync(marker, { throwIfNoEntry: false })?.ino, original.ino);
            if (unreadable) assert.strictEqual(fs.lstatSync(marker).mode & 0o777, 0o000);
            assert.match(result.stderr, /A previous migration to \.work\/ did not finish.*No files were written/);
          } finally {
            if (unreadable && fs.existsSync(marker)) fs.chmodSync(marker, original.mode & 0o777);
          }
          assert.deepStrictEqual(snapshotTree(tmpDir), before);
        });
      }
    }
  }

  test('update repairs a launcher with a complete receipt and an older pending marker file', async () => {
    writeFile(path.join(tmpDir, '.planning', 'config.json'), '{"initVersion":"v1.1"}');
    const migrated = await runCliAsMain(tmpDir, ['setup', '--migrate', '--yes']);
    assert.strictEqual(migrated.exitCode, 0, migrated.output);
    const work = path.join(tmpDir, '.work');
    const receipt = JSON.parse(fs.readFileSync(path.join(work, 'migration-receipt.json'), 'utf8'));
    assert.strictEqual(receipt.status, 'complete');
    const marker = path.join(tmpDir, pendingMarker);
    writeFile(marker, JSON.stringify({ ...receipt, status: 'pending' }));
    const helper = path.join(work, 'bin', 'gsdd.mjs');
    fs.unlinkSync(helper);

    const before = snapshotTree(tmpDir);
    const dryRun = await runCliAsMain(tmpDir, ['update', '--dry-run']);
    assert.strictEqual(dryRun.exitCode, 0, dryRun.output);
    assert.deepStrictEqual(snapshotTree(tmpDir), before);
    const updated = await runCliAsMain(tmpDir, ['update']);
    assert.strictEqual(updated.exitCode, 0, updated.output);
    assert.match(updated.output, /Removed stale migration record/);
    assert.ok(!fs.existsSync(marker));
    assert.ok(fs.existsSync(helper));
  });

  test('migration rolls back when completion receipt publication fails', () => {
    writeFile(path.join(tmpDir, '.planning', 'config.json'), '{"initVersion":"v1.1"}');
    const before = snapshotTree(tmpDir);
    const failCompletionReceipt = `
      import fs from 'node:fs';
      import { syncBuiltinESMExports } from 'node:module';
      import { resolve } from 'node:path';
      const { renameSync } = fs;
      let receiptWrites = 0;
      fs.renameSync = (source, destination) => {
        if (destination === resolve('.work', 'migration-receipt.json') && ++receiptWrites === 2) {
          throw new Error('Injected completion receipt publication failure');
        }
        return renameSync(source, destination);
      };
      syncBuiltinESMExports();
    `;

    const result = runInstalled(path.join(ROOT, 'bin', 'gsdd.mjs'), tmpDir,
      ['setup', '--migrate', '--yes'], {
        NODE_OPTIONS: `--import=data:text/javascript,${encodeURIComponent(failCompletionReceipt)}`,
      });
    assert.strictEqual(result.status, 1, result.stdout + result.stderr);
    assert.match(result.stderr, /Injected completion receipt publication failure/);
    assert.match(result.stderr, /Restored \.planning\//);
    assert.doesNotMatch(result.stdout, /Setup complete/);
    assert.deepStrictEqual(snapshotTree(tmpDir), before);
  });

  test('init and update warn once about retained recovery directories and preserve their files', async () => {
    const initialized = await runCliAsMain(tmpDir, ['setup', '--yes']);
    assert.strictEqual(initialized.exitCode, 0, initialized.output);
    const recoveryDirs = ['.workspine-recovery-first', '.workspine-recovery-second'];
    const recoveryFiles = recoveryDirs.map((name) => path.join(tmpDir, name, 'files', 'config.json'));
    recoveryFiles.forEach((file) => writeFile(file, 'original \n'));

    for (const args of [['init', '--auto', '--tools', 'agents'], ['update']]) {
      const result = await runCliAsMain(tmpDir, args);
      assert.strictEqual(result.exitCode, 0, result.output);
      const warnings = result.stderr.split('\n').filter((line) => /WARNING:.*recovery/i.test(line));
      assert.strictEqual(warnings.length, 1, result.output);
      recoveryDirs.forEach((name) => assert.ok(warnings[0].includes(name), warnings[0]));
      recoveryFiles.forEach((file) => assert.strictEqual(fs.readFileSync(file, 'utf8'), 'original \n'));
    }
  });

  test('bare interactive setup defaults to this repo and recommended portable skills with one consent', async () => {
    let consentPrompts = 0;
    const result = await runPromptedSetup(tmpDir, [], {
      chooseSetupScope: async () => { throw new Error('bare setup must not ask for scope'); },
      chooseProjectMode: async () => { throw new Error('bare setup must not ask for a project mode'); },
      selectProjectTargets: async () => { throw new Error('bare setup must not ask for native targets'); },
      confirmSetup: async ({ details }) => {
        consentPrompts += 1;
        assert.match(details.join(' '), /Bounded write set: \.work\//);
        assert.match(details.join(' '), /portable selected project surfaces/);
        return true;
      },
    });

    assert.strictEqual(result.exitCode, 0, result.output);
    assert.strictEqual(consentPrompts, 1);
    assert.ok(fs.existsSync(path.join(tmpDir, '.agents', 'skills', 'work-plan', 'SKILL.md')));
    assert.ok(!fs.existsSync(path.join(tmpDir, '.codex')), 'native targets stay explicit');
    assert.ok(!fs.existsSync(path.join(tmpDir, 'AGENTS.md')), 'root governance stays explicit');
    const config = JSON.parse(fs.readFileSync(path.join(tmpDir, '.work', 'config.json'), 'utf8'));
    assert.strictEqual(config.rigorProfile, 'high');
    assert.strictEqual(config.researchDepth, 'deep');
    assert.strictEqual(config.workflow.discuss, true);
    assert.doesNotMatch(result.output, /Config summary:/);
    assert.match(result.output, /Configuration: high rigor, balanced models, tracked \.work\/ documents\./);
    assert.match(result.output, /Start with one small planned change/i);
    assert.match(result.output, /work-plan[\s\S]*owner approval[\s\S]*work-execute[\s\S]*work-verify/i);
    assert.ok(result.output.indexOf('work-plan') < result.output.indexOf('work-quick'), 'the trustworthy loop must appear before the shortcut');
  });

  test('interactive explicit target, consent, and migration decline are bounded', async () => {
    const customizedRoot = path.join(tmpDir, 'customized');
    fs.mkdirSync(customizedRoot);
    const declined = await runPromptedSetup(customizedRoot, ['--agent', 'codex'], {
      confirmSetup: async () => false,
    });
    assert.strictEqual(declined.exitCode, 1);
    assert.ok(!fs.existsSync(path.join(customizedRoot, '.work')));

    const accepted = await runPromptedSetup(customizedRoot, ['--agent', 'codex'], {
      confirmSetup: async () => true,
    });
    assert.strictEqual(accepted.exitCode, 0, accepted.output);
    assert.ok(fs.existsSync(path.join(customizedRoot, '.codex', 'agents')));

    const legacyRoot = path.join(tmpDir, 'legacy-interactive');
    writeFile(path.join(legacyRoot, '.planning', 'config.json'), JSON.stringify({ initVersion: 'v1.1' }));
    const legacyBefore = snapshotTree(legacyRoot);
    const migrationDeclined = await runPromptedSetup(legacyRoot, [], {
      confirmLegacyMigration: async () => false,
    });
    assert.strictEqual(migrationDeclined.exitCode, 1);
    assert.deepStrictEqual(snapshotTree(legacyRoot), legacyBefore);

    const migrationConsentRoot = path.join(tmpDir, 'legacy-consent');
    writeFile(path.join(migrationConsentRoot, '.planning', 'config.json'), JSON.stringify({ initVersion: 'v1.1' }));
    const migrationConsentBefore = snapshotTree(migrationConsentRoot);
    let migrationPrompts = 0;
    const migrationConsentDeclined = await runPromptedSetup(migrationConsentRoot, [], {
      confirmLegacyMigration: async () => {
        migrationPrompts += 1;
        return true;
      },
      confirmSetup: async ({ details }) => {
        migrationPrompts += 1;
        assert.match(details.join(' '), /Bounded write set: \.work\//);
        return false;
      },
    });
    assert.strictEqual(migrationConsentDeclined.exitCode, 1);
    assert.strictEqual(migrationPrompts, 2, 'migration approval and final write consent are separate prompts');
    assert.deepStrictEqual(snapshotTree(migrationConsentRoot), migrationConsentBefore);
  });

  test('taxonomy, collision refusal, Gitless containment, and global isolation hold', async () => {
    const invalidAgent = await runCliAsMain(tmpDir, ['setup', '--agent', 'copilot', '-y']);
    assert.strictEqual(invalidAgent.exitCode, 1);
    const collisionRoot = path.join(tmpDir, 'collision');
    fs.mkdirSync(collisionRoot, { recursive: true });
    writeFile(path.join(collisionRoot, '.agents', 'skills', 'work-quick', 'SKILL.md'), 'user-owned\n');
    const beforeCollision = snapshotTree(collisionRoot);
    const collision = await runCliAsMain(tmpDir, ['setup', '--workspace-root', collisionRoot, '-y']);
    assert.strictEqual(collision.exitCode, 1, collision.output);
    assert.deepStrictEqual(snapshotTree(collisionRoot), beforeCollision);

    const parent = path.join(tmpDir, 'parent');
    const child = path.join(parent, 'child');
    fs.mkdirSync(child, { recursive: true });
    writeFile(path.join(parent, '.work', 'config.json'), '{"user":"ancestor"}\n');
    const isolated = await runCliAsMain(child, ['setup', '-y']);
    assert.strictEqual(isolated.exitCode, 0, isolated.output);
    assert.ok(fs.existsSync(path.join(child, '.work')));
    assert.deepStrictEqual(fs.readFileSync(path.join(parent, '.work', 'config.json'), 'utf8'), '{"user":"ancestor"}\n');
    assert.ok(!fs.existsSync(path.join(child, '.git')), 'setup must not run git init');

    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'gsdd-setup-home-'));
    try {
      const globalResult = await withEnv({ GSDD_TEST_HOME: home }, () => runCliAsMain(tmpDir, ['setup', '--global', '--agent', 'codex', '-y']));
      assert.strictEqual(globalResult.exitCode, 0, globalResult.output);
      assert.ok(fs.existsSync(path.join(home, '.codex', 'agents')));
      assert.ok(!fs.existsSync(path.join(tmpDir, '.agents')));
    } finally {
      cleanup(home);
    }
  });

  test('project setup binds native adapters to the resolved workspace root, not the invocation cwd', async () => {
    for (const [label, selection, expectedPaths] of [
      ['claude', ['--agent', 'claude'], ['.claude']],
      ['codex', ['--agent', 'codex'], ['.codex']],
      ['all', ['--all'], ['.claude', '.opencode', '.codex', 'AGENTS.md']],
    ]) {
      const invocationRoot = path.join(tmpDir, `foreign-${label}`);
      const targetRoot = path.join(tmpDir, `target-${label}`);
      fs.mkdirSync(invocationRoot, { recursive: true });
      fs.mkdirSync(targetRoot, { recursive: true });
      writeFile(path.join(invocationRoot, 'canary.txt'), `${label}-foreign\n`);
      const invocationBefore = snapshotTree(invocationRoot);

      const result = await runCliAsMain(invocationRoot, [
        'setup',
        '--workspace-root', targetRoot,
        ...selection,
        '-y',
      ]);

      assert.strictEqual(result.exitCode, 0, `${label}\n${result.output}`);
      assert.deepStrictEqual(snapshotTree(invocationRoot), invocationBefore, `${label} wrote outside the selected workspace`);
      assert.ok(fs.existsSync(path.join(targetRoot, '.work', 'config.json')));
      assert.ok(fs.existsSync(path.join(targetRoot, '.agents', 'skills', 'work-plan', 'SKILL.md')));
      for (const relativePath of expectedPaths) {
        assert.ok(fs.existsSync(path.join(targetRoot, relativePath)), `${label} missing ${relativePath} in selected workspace`);
      }
    }

    const gitRoot = path.join(tmpDir, 'git-root');
    const nestedCwd = path.join(gitRoot, 'nested', 'deep');
    fs.mkdirSync(nestedCwd, { recursive: true });
    execFileSync('git', ['init', '-q'], { cwd: gitRoot });
    writeFile(path.join(nestedCwd, 'canary.txt'), 'nested-foreign\n');
    const nestedBefore = snapshotTree(nestedCwd);

    const nested = await runCliAsMain(nestedCwd, ['setup', '--agent', 'codex', '-y']);

    assert.strictEqual(nested.exitCode, 0, nested.output);
    assert.deepStrictEqual(snapshotTree(nestedCwd), nestedBefore, 'nested invocation cwd received setup writes');
    assert.ok(fs.existsSync(path.join(gitRoot, '.work', 'config.json')));
    assert.ok(fs.existsSync(path.join(gitRoot, '.codex', 'agents')));
  });

  test('global detection auto-selects one home and fails closed on zero or many with -y', async () => {
    const oneHome = fs.mkdtempSync(path.join(os.tmpdir(), 'gsdd-setup-one-home-'));
    try {
      fs.mkdirSync(path.join(oneHome, '.claude'));
      const one = await withEnv({ GSDD_TEST_HOME: oneHome }, () => runCliAsMain(tmpDir, ['setup', '--global', '-y']));
      assert.strictEqual(one.exitCode, 0, one.output);
      assert.ok(fs.existsSync(path.join(oneHome, '.claude', 'skills')));
    } finally {
      cleanup(oneHome);
    }
    const manyHome = fs.mkdtempSync(path.join(os.tmpdir(), 'gsdd-setup-many-home-'));
    try {
      fs.mkdirSync(path.join(manyHome, '.claude'));
      fs.mkdirSync(path.join(manyHome, '.codex'));
      const many = await withEnv({ GSDD_TEST_HOME: manyHome }, () => runCliAsMain(tmpDir, ['setup', '--global', '-y']));
      assert.strictEqual(many.exitCode, 1);
      assert.match(many.output, /Multiple agent homes detected/);
    } finally {
      cleanup(manyHome);
    }
  });

  test('offline packed installed entry covers the setup matrix in one install', () => {
    const packed = installPackedEntry();
    try {
      const repo = path.join(packed.root, 'repo');
      fs.mkdirSync(repo);
      const first = runInstalled(packed.entry, repo, ['setup', '-y']);
      assert.strictEqual(first.status, 0, first.stderr || first.stdout);
      assert.ok(fs.existsSync(path.join(repo, '.agents', 'skills', 'work-quick', 'SKILL.md')));
      const repoBeforeRerun = snapshotTree(repo);
      const second = runInstalled(packed.entry, repo, ['setup', '--yes']);
      assert.strictEqual(second.status, 0, second.stderr || second.stdout);
      assert.match(second.stdout, /state already exists/);
      assert.deepStrictEqual(snapshotTree(repo), repoBeforeRerun);

      const projectCodex = path.join(packed.root, 'project-codex');
      fs.mkdirSync(projectCodex);
      const codex = runInstalled(packed.entry, projectCodex, ['setup', '--agent', 'codex', '--yes']);
      assert.strictEqual(codex.status, 0, codex.stderr || codex.stdout);
      assert.ok(fs.existsSync(path.join(projectCodex, '.codex', 'agents')));

      const projectAll = path.join(packed.root, 'project-all');
      fs.mkdirSync(projectAll);
      const all = runInstalled(packed.entry, projectAll, ['setup', '--all', '-y']);
      assert.strictEqual(all.status, 0, all.stderr || all.stdout);
      assert.ok(fs.existsSync(path.join(projectAll, 'AGENTS.md')));
      assert.ok(fs.existsSync(path.join(projectAll, '.claude')));
      assert.ok(fs.existsSync(path.join(projectAll, '.opencode')));
      assert.ok(fs.existsSync(path.join(projectAll, '.codex')));

      for (const [index, args] of [
        ['--auto'],
        ['-y', '-y'],
        ['--agent'],
        ['unexpected'],
      ].entries()) {
        const grammarRoot = path.join(packed.root, `grammar-${index}`);
        fs.mkdirSync(grammarRoot);
        const before = snapshotTree(grammarRoot);
        const invalid = runInstalled(packed.entry, grammarRoot, ['setup', ...args]);
        assert.notStrictEqual(invalid.status, 0, args.join(' '));
        assert.deepStrictEqual(snapshotTree(grammarRoot), before, `${args.join(' ')} wrote bytes`);
      }

      const dryRunRoot = path.join(packed.root, 'dry-run');
      fs.mkdirSync(dryRunRoot);
      const dryBefore = snapshotTree(dryRunRoot);
      for (const flag of ['--dry-run', '--dry']) {
        const dry = runInstalled(packed.entry, dryRunRoot, ['setup', flag]);
        assert.strictEqual(dry.status, 0, dry.stderr || dry.stdout);
        assert.deepStrictEqual(snapshotTree(dryRunRoot), dryBefore, `${flag} wrote bytes`);
      }

      const consentRoot = path.join(packed.root, 'consent');
      fs.mkdirSync(consentRoot);
      const consentBefore = snapshotTree(consentRoot);
      const noConsent = runInstalled(packed.entry, consentRoot, ['setup']);
      assert.notStrictEqual(noConsent.status, 0);
      assert.match(noConsent.stdout + noConsent.stderr, /requires -y/);
      assert.deepStrictEqual(snapshotTree(consentRoot), consentBefore);

      const legacyRoot = path.join(packed.root, 'legacy');
      writeFile(path.join(legacyRoot, '.planning', 'config.json'), JSON.stringify({ initVersion: 'v1.1' }));
      const legacyBefore = snapshotTree(legacyRoot);
      const legacyRefused = runInstalled(packed.entry, legacyRoot, ['setup', '-y']);
      assert.notStrictEqual(legacyRefused.status, 0);
      assert.match(legacyRefused.stdout + legacyRefused.stderr, /setup --migrate/);
      assert.deepStrictEqual(snapshotTree(legacyRoot), legacyBefore);
      const migrateWithoutConsent = runInstalled(packed.entry, legacyRoot, ['setup', '--migrate']);
      assert.notStrictEqual(migrateWithoutConsent.status, 0);
      assert.deepStrictEqual(snapshotTree(legacyRoot), legacyBefore);
      const migrated = runInstalled(packed.entry, legacyRoot, ['setup', '--migrate', '-y']);
      assert.strictEqual(migrated.status, 0, migrated.stderr || migrated.stdout);
      assert.ok(fs.existsSync(path.join(legacyRoot, '.work', 'migration-receipt.json')));
      assert.ok(!fs.existsSync(path.join(legacyRoot, '.planning')));

      const partialRoot = path.join(packed.root, 'partial');
      writeFile(path.join(partialRoot, '.work', 'config.json'), '{"initVersion":"v1.1"}\n');
      const partialBefore = snapshotTree(partialRoot);
      const partial = runInstalled(packed.entry, partialRoot, ['setup', '-y']);
      assert.strictEqual(partial.status, 0, partial.stderr || partial.stdout);
      assert.match(partial.stdout, /update/);
      assert.match(partial.stdout, /health/);
      assert.deepStrictEqual(snapshotTree(partialRoot), partialBefore);

      const ancestor = path.join(packed.root, 'ancestor');
      const exactCwd = path.join(ancestor, 'exact-cwd');
      const explicitRoot = path.join(ancestor, 'explicit-root');
      fs.mkdirSync(exactCwd, { recursive: true });
      writeFile(path.join(ancestor, '.work', 'config.json'), '{"user":"ancestor"}\n');
      const exact = runInstalled(packed.entry, exactCwd, ['setup', '-y']);
      assert.strictEqual(exact.status, 0, exact.stderr || exact.stdout);
      assert.ok(fs.existsSync(path.join(exactCwd, '.work')));
      assert.ok(!fs.existsSync(path.join(exactCwd, '.git')));
      fs.mkdirSync(explicitRoot, { recursive: true });
      const launcherRoot = path.join(packed.root, 'launcher');
      fs.mkdirSync(launcherRoot);
      writeFile(path.join(launcherRoot, 'canary.txt'), 'packed-foreign\n');
      const launcherBefore = snapshotTree(launcherRoot);
      const explicit = runInstalled(packed.entry, launcherRoot, ['setup', '--workspace-root', explicitRoot, '--agent', 'codex', '--yes']);
      assert.strictEqual(explicit.status, 0, explicit.stderr || explicit.stdout);
      assert.ok(fs.existsSync(path.join(explicitRoot, '.work')));
      assert.ok(fs.existsSync(path.join(explicitRoot, '.codex', 'agents')));
      assert.ok(!fs.existsSync(path.join(explicitRoot, '.git')));
      assert.deepStrictEqual(snapshotTree(launcherRoot), launcherBefore, 'packed explicit-root setup wrote native surfaces into the launcher cwd');
      assert.strictEqual(fs.readFileSync(path.join(ancestor, '.work', 'config.json'), 'utf8'), '{"user":"ancestor"}\n');

      const collisionRoot = path.join(packed.root, 'collision');
      writeFile(path.join(collisionRoot, '.agents', 'skills', 'work-quick', 'SKILL.md'), 'user-owned\n');
      const collisionBefore = snapshotTree(collisionRoot);
      const collision = runInstalled(packed.entry, collisionRoot, ['setup', '-y']);
      assert.notStrictEqual(collision.status, 0);
      assert.deepStrictEqual(snapshotTree(collisionRoot), collisionBefore);

      const globalHome = path.join(packed.root, 'global-agent');
      fs.mkdirSync(globalHome);
      const globalBeforeRepo = snapshotTree(repo);
      const globalAgent = runInstalled(packed.entry, repo, ['setup', '-g', '--agent', 'codex', '--yes'], { GSDD_TEST_HOME: globalHome });
      assert.strictEqual(globalAgent.status, 0, globalAgent.stderr || globalAgent.stdout);
      assert.ok(fs.existsSync(path.join(globalHome, '.codex')));
      assert.ok(fs.existsSync(path.join(globalHome, '.agents', 'skills', 'work-plan', 'SKILL.md')));
      assert.deepStrictEqual(snapshotTree(repo), globalBeforeRepo);
      const globalBeforeAll = snapshotTree(globalHome);
      const globalAll = runInstalled(packed.entry, repo, ['setup', '--global', '--all', '-y'], { GSDD_TEST_HOME: path.join(packed.root, 'global-all') });
      assert.strictEqual(globalAll.status, 0, globalAll.stderr || globalAll.stdout);
      assert.ok(fs.existsSync(path.join(packed.root, 'global-all', '.claude')));
      assert.ok(fs.existsSync(path.join(packed.root, 'global-all', '.copilot')));
      assert.deepStrictEqual(snapshotTree(globalHome), globalBeforeAll);
    } finally {
      cleanup(packed.root);
    }
  });
});
