/**
 * GSDD CLI Test Helpers
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { pathToFileURL } = require('url');
const { spawnSync } = require('child_process');
const assert = require('node:assert/strict');

const BIN_DIR = path.join(__dirname, '..', 'bin');
const CLI_PATH = path.join(BIN_DIR, 'gsdd.mjs');

async function loadGsdd(cwd) {
  const previousCwd = process.cwd();
  process.chdir(cwd);

  try {
    return await import(`${pathToFileURL(CLI_PATH).href}?t=${Date.now()}-${Math.random()}`);
  } finally {
    process.chdir(previousCwd);
  }
}

async function runCliAsMain(cwd, args, entryPath = CLI_PATH) {
  const previousCwd = process.cwd();
  const previousArgv = process.argv.slice();
  const previousExitCode = process.exitCode;
  const previousExit = process.exit;
  const previousLog = console.log;
  const previousError = console.error;
  const lines = [];
  const stdout = [];
  const stderr = [];
  const exitSignal = Symbol('cli-exit');

  process.chdir(cwd);
  process.argv = [process.execPath, entryPath, ...args];
  process.exitCode = undefined;
  console.log = (...parts) => {
    const line = parts.join(' ');
    lines.push(line);
    stdout.push(line);
  };
  console.error = (...parts) => {
    const line = parts.join(' ');
    lines.push(line);
    stderr.push(line);
  };
  process.exit = (code) => {
    process.exitCode = code ?? 0;
    const error = new Error(`CLI exited with code ${process.exitCode}`);
    error[exitSignal] = true;
    throw error;
  };

  try {
    try {
      await import(`${pathToFileURL(CLI_PATH).href}?t=${Date.now()}-${Math.random()}`);
    } catch (error) {
      if (!error || !error[exitSignal]) throw error;
    }
    return {
      exitCode: process.exitCode ?? 0,
      output: lines.join('\n'),
      stdout: stdout.join('\n'),
      stderr: stderr.join('\n'),
    };
  } finally {
    process.exit = previousExit;
    console.log = previousLog;
    console.error = previousError;
    process.argv = previousArgv;
    process.exitCode = previousExitCode;
    process.chdir(previousCwd);
  }
}

async function runCliViaJunction(cwd, args) {
  const aliasDir = path.join(cwd, 'bin-alias');
  fs.symlinkSync(BIN_DIR, aliasDir, 'junction');
  return runCliAsMain(cwd, args, path.join(aliasDir, 'gsdd.mjs'));
}

function createTempProject() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'gsdd-test-'));
}

function readJson(filePath) {
  return JSON.parse(fs.readFileSync(filePath, 'utf-8'));
}

function cleanup(tmpDir) {
  fs.rmSync(tmpDir, { recursive: true, force: true });
}

function git(cwd, args) {
  const result = spawnSync('git', args, { cwd, encoding: 'utf8' });
  assert.equal(result.status, 0, `git ${args.join(' ')} failed: ${result.stderr}`);
  return result.stdout;
}

async function initTrackedWorkspace(root) {
  const init = await runCliAsMain(root, ['init', '--auto', '--tools', 'agents']);
  assert.equal(init.exitCode, 0, init.output);
  const work = path.join(root, '.work');
  fs.writeFileSync(path.join(work, 'ROADMAP.md'), '# Roadmap\n\n- [ ] **Phase 1: First**\n');
  fs.writeFileSync(path.join(work, 'state.json'), '{"current_state":"plan"}\n');
  git(root, ['init', '-b', 'main']);
  git(root, ['add', '-A']);
  git(root, ['add', '-f', '.work/ROADMAP.md', '.work/state.json']);
  git(root, ['-c', 'user.name=Fixture', '-c', 'user.email=fixture', 'commit', '-m', 'initial']);
  return work;
}

function advanceUpstream(root, remoteFile, { fetch = true } = {}) {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'gsdd-upstream-'));
  const remote = path.join(scratch, 'remote.git');
  const clone = path.join(scratch, 'clone');
  try {
    git(scratch, ['init', '--bare', '-b', 'main', remote]);
    git(root, ['remote', 'add', 'origin', remote]);
    git(root, ['push', '-u', 'origin', 'main']);
    git(scratch, ['clone', remote, clone]);
    fs.writeFileSync(path.join(clone, remoteFile), 'v2\n');
    git(clone, ['add', remoteFile]);
    git(clone, ['-c', 'user.name=Fixture', '-c', 'user.email=fixture', 'commit', '-m', 'remote change']);
    git(clone, ['push']);
    if (fetch) git(root, ['fetch', 'origin']);
  } finally {
    cleanup(scratch);
  }
}

function setNonInteractiveStdin() {
  const descriptor = Object.getOwnPropertyDescriptor(process.stdin, 'isTTY');
  Object.defineProperty(process.stdin, 'isTTY', {
    configurable: true,
    value: false,
  });

  return () => {
    if (descriptor) {
      Object.defineProperty(process.stdin, 'isTTY', descriptor);
    } else {
      delete process.stdin.isTTY;
    }
  };
}

async function withEnv(overrides, fn) {
  const previous = new Map();
  for (const [key, value] of Object.entries(overrides)) {
    previous.set(key, Object.prototype.hasOwnProperty.call(process.env, key) ? process.env[key] : undefined);
    if (value === undefined || value === null) {
      delete process.env[key];
    } else {
      process.env[key] = value;
    }
  }

  const restore = () => {
    for (const [key, value] of previous.entries()) {
      if (value === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = value;
      }
    }
  };

  try {
    return await fn();
  } finally {
    restore();
  }
}

module.exports = {
  advanceUpstream,
  cleanup,
  createTempProject,
  git,
  initTrackedWorkspace,
  loadGsdd,
  readJson,
  runCliAsMain,
  runCliViaJunction,
  setNonInteractiveStdin,
  withEnv,
};
