const { test } = require('node:test');
const assert = require('node:assert/strict');
const childProcess = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const REPO_ROOT = path.join(__dirname, '..');
const PUBLIC_COMMAND = 'workspine';
const INTERNAL_HELPER = '.work/bin/gsdd.mjs';
const BARE_GSDD_COMMAND = /\bgsdd\s+(?:setup|init|install|update|models|rigor|health|next|file-op|lifecycle-preflight|lifecycle-transition|remember|decisions|journey|git-identity|find-phase|phase-status|verify|scaffold|help)\b/;
const DYNAMIC_BARE_GSDD_COMMAND = /command\s*:\s*\[\s*['"]gsdd['"]\s*,/;

function run(command, args, cwd, env = process.env) {
  const result = childProcess.spawnSync(command, args, {
    cwd,
    env,
    encoding: 'utf8',
    windowsHide: true,
    maxBuffer: 16 * 1024 * 1024,
  });
  return {
    command,
    args,
    exitCode: result.status === null ? -1 : result.status,
    stdout: result.stdout || '',
    stderr: result.stderr || '',
    error: result.error,
  };
}

function findOnPath(name, pathValue = process.env.PATH || '') {
  const extensions = process.platform === 'win32' ? ['', '.exe', '.cmd', '.bat', '.ps1'] : [''];
  for (const directory of pathValue.split(path.delimiter).filter(Boolean)) {
    for (const extension of extensions) {
      const candidate = path.join(directory, `${name}${extension}`);
      if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) return candidate;
    }
  }
  return null;
}

function setPath(env, pathValue) {
  const result = { ...env };
  for (const key of Object.keys(result)) {
    if (key.toLowerCase() === 'path') delete result[key];
  }
  result.PATH = pathValue;
  return result;
}

function assertNoGsddExecutable(directory) {
  const names = new Set(['gsdd', 'gsdd.exe', 'gsdd.cmd', 'gsdd.bat', 'gsdd.ps1']);
  if (!fs.existsSync(directory)) return;
  const found = fs.readdirSync(directory).filter((name) => names.has(name.toLowerCase()));
  assert.deepStrictEqual(found, [], `Unexpected gsdd executable in isolated PATH directory ${directory}`);
}

function npmInvocation(args, cwd) {
  const npmCli = path.join(path.dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js');
  const command = process.platform === 'win32' ? process.execPath : 'npm';
  const prefix = process.platform === 'win32' ? [npmCli] : [];
  return run(command, [...prefix, ...args], cwd);
}

function assertSuccess(result) {
  assert.ifError(result.error);
  assert.strictEqual(result.exitCode, 0, `${result.stdout}${result.stderr}`);
}

function invokePublicCli(fixture, args, cwd, env) {
  const manifest = JSON.parse(fs.readFileSync(path.join(fixture.installedPackage, 'package.json'), 'utf8'));
  const entryPoint = path.resolve(fixture.installedPackage, manifest.bin[PUBLIC_COMMAND]);
  assert.ok(entryPoint.startsWith(`${fixture.installedPackage}${path.sep}`), 'workspine bin entry must stay inside its installed package');
  return run(process.execPath, [entryPoint, ...args], cwd, env);
}

function installAliasFreeFixture(packageDirectory, consumerRoot) {
  fs.mkdirSync(consumerRoot, { recursive: true });
  const install = npmInvocation([
    'install', '--prefix', consumerRoot, packageDirectory,
    '--ignore-scripts', '--no-package-lock', '--no-audit', '--no-fund',
  ], REPO_ROOT);
  assertSuccess(install);

  const installedPackage = path.join(consumerRoot, 'node_modules', 'workspine');
  const manifest = JSON.parse(fs.readFileSync(path.join(installedPackage, 'package.json'), 'utf8'));
  assert.deepStrictEqual(manifest.bin, { workspine: 'bin/gsdd.mjs' });

  const binDirectory = path.join(consumerRoot, 'node_modules', '.bin');
  const binFiles = fs.readdirSync(binDirectory);
  assert.ok(binFiles.some((name) => /^workspine(?:\.|$)/i.test(name)), 'workspine public command must be installed');
  assert.deepStrictEqual(
    binFiles.filter((name) => /^gsdd(?:\.|$)/i.test(name)),
    [],
    'the simulated 0.36 package must not install the public gsdd alias',
  );
  return { installedPackage, binDirectory };
}

function collectFiles(directory, accepts) {
  if (!fs.existsSync(directory)) return [];
  return fs.readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const entryPath = path.join(directory, entry.name);
    if (entry.isDirectory()) return collectFiles(entryPath, accepts);
    return accepts(entryPath) ? [entryPath] : [];
  });
}

function scanActiveInstructionsForBareGsdd(consumerRoot) {
  const skillsRoot = path.join(consumerRoot, '.agents', 'skills');
  const activeFiles = [
    path.join(REPO_ROOT, 'README.md'),
    path.join(REPO_ROOT, 'distilled', 'README.md'),
    ...collectFiles(path.join(REPO_ROOT, 'distilled', 'workflows'), (file) => file.endsWith('.md')),
    ...collectFiles(path.join(REPO_ROOT, 'distilled', 'templates'), (file) => file.endsWith('.md')),
    ...collectFiles(path.join(REPO_ROOT, 'distilled', 'references'), (file) => file.endsWith('.md')),
    ...collectFiles(path.join(REPO_ROOT, 'bin', 'lib'), (file) => file.endsWith('.mjs')),
    ...collectFiles(path.join(REPO_ROOT, 'docs'), (file) => file.endsWith('.md')
      && path.basename(file) !== 'BROWNFIELD-PROOF.md'
      && !file.split(path.sep).includes('proof')),
    ...collectFiles(path.join(consumerRoot, '.work', 'templates'), (file) => file.endsWith('.md')),
    path.join(REPO_ROOT, 'distilled', 'templates', 'agents.block.md'),
    path.join(REPO_ROOT, 'agents', 'README.md'),
  ];
  const violations = [];
  for (const skillName of fs.readdirSync(skillsRoot).filter((name) => name.startsWith('work-'))) {
    const skillPath = path.join(skillsRoot, skillName, 'SKILL.md');
    if (fs.existsSync(skillPath)) activeFiles.push(skillPath);
  }
  // Dated design/evidence records, release history, and retained proof reports are historical, not active command guidance.
  for (const filePath of activeFiles) {
    const lines = fs.readFileSync(filePath, 'utf8').split(/\r?\n/);
    lines.forEach((line, index) => {
      const matcher = new RegExp(BARE_GSDD_COMMAND.source, 'g');
      for (const match of line.matchAll(matcher)) {
        violations.push(`${filePath}:${index + 1}: ${match[0].trim()}`);
      }
      if (DYNAMIC_BARE_GSDD_COMMAND.test(line)) {
        violations.push(`${filePath}:${index + 1}: dynamic bare gsdd command builder`);
      }
    });
  }
  return violations;
}

test('simulated 0.36 package works without a public gsdd command', { timeout: 120_000 }, () => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'workspine-no-gsdd-'));
  try {
    const packDirectory = path.join(tempRoot, 'pack');
    const stagingRoot = path.join(tempRoot, 'staging');
    const simulatedPackage = path.join(tempRoot, 'simulated-package');
    fs.mkdirSync(packDirectory, { recursive: true });
    fs.mkdirSync(stagingRoot, { recursive: true });

    const pack = npmInvocation([
      'pack', '--json', '--ignore-scripts', '--pack-destination', packDirectory,
    ], REPO_ROOT);
    assertSuccess(pack);
    const [record] = JSON.parse(pack.stdout);
    assert.ok(record?.filename, 'npm pack must produce one Workspine archive');
    const stagedInstall = npmInvocation([
      'install', '--prefix', stagingRoot, path.join(packDirectory, record.filename),
      '--ignore-scripts', '--no-package-lock', '--no-audit', '--no-fund',
    ], REPO_ROOT);
    assertSuccess(stagedInstall);

    fs.cpSync(path.join(stagingRoot, 'node_modules', 'workspine'), simulatedPackage, { recursive: true });
    const simulatedManifestPath = path.join(simulatedPackage, 'package.json');
    const simulatedManifest = JSON.parse(fs.readFileSync(simulatedManifestPath, 'utf8'));
    assert.strictEqual(simulatedManifest.bin.workspine, 'bin/gsdd.mjs');
    assert.strictEqual(simulatedManifest.bin.gsdd, undefined, 'the 0.36 package must not ship the gsdd public alias');
    delete simulatedManifest.bin.gsdd;
    fs.writeFileSync(simulatedManifestPath, `${JSON.stringify(simulatedManifest, null, 2)}\n`);

    const setupRoot = path.join(tempRoot, 'setup-consumer');
    const initRoot = path.join(tempRoot, 'init-consumer');
    const setupPackage = installAliasFreeFixture(simulatedPackage, setupRoot);
    const initPackage = installAliasFreeFixture(simulatedPackage, initRoot);
    const gitExecutable = findOnPath('git');
    assert.ok(gitExecutable, 'Git must be available for consumer lifecycle checks');
    const isolatedPath = [
      setupPackage.binDirectory,
      initPackage.binDirectory,
      path.dirname(gitExecutable),
      process.platform === 'win32' && process.env.SystemRoot
        ? path.join(process.env.SystemRoot, 'System32')
        : null,
    ].filter(Boolean).filter((value, index, all) => all.indexOf(value) === index).join(path.delimiter);
    for (const directory of isolatedPath.split(path.delimiter)) assertNoGsddExecutable(directory);
    assert.strictEqual(findOnPath('gsdd', isolatedPath), null, 'the consumer PATH must not resolve gsdd');
    const env = setPath(process.env, isolatedPath);

    for (const consumerRoot of [setupRoot, initRoot]) {
      assertSuccess(run('git', ['init', '--quiet'], consumerRoot, env));
    }

    const setupResult = invokePublicCli(setupPackage, ['setup', '--yes'], setupRoot, env);
    assertSuccess(setupResult);
    const setupUpdate = invokePublicCli(setupPackage, ['update'], setupRoot, env);
    assertSuccess(setupUpdate);
    const setupHealth = invokePublicCli(setupPackage, ['health', '--json'], setupRoot, env);
    assertSuccess(setupHealth);

    const initResult = invokePublicCli(initPackage, ['init', '--auto', '--tools', 'agents'], initRoot, env);
    assertSuccess(initResult);
    const initUpdate = invokePublicCli(initPackage, ['update'], initRoot, env);
    assertSuccess(initUpdate);
    const initHealth = invokePublicCli(initPackage, ['health', '--json'], initRoot, env);
    assertSuccess(initHealth);

    const phaseDirectory = path.join(initRoot, '.work', 'phases', '16-public-bin-contract');
    const planRelativePath = '.work/phases/16-public-bin-contract/16-10-01-PLAN.md';
    const planPath = path.join(initRoot, planRelativePath);
    fs.mkdirSync(phaseDirectory, { recursive: true });
    fs.writeFileSync(planPath, [
      '---',
      'phase: 16',
      'plan: 10-01',
      'status: approved',
      '---',
      '',
      '# Public command contract fixture',
      '',
      'A disposable consumer plan for the public bin contract regression.',
      '',
    ].join('\n'));

    const helperPath = path.join(initRoot, INTERNAL_HELPER);
    assert.ok(fs.existsSync(helperPath), 'init must retain the repo-local helper');
    const approve = run(process.execPath, [
      helperPath, 'lifecycle-transition', 'approve', '--plan', planRelativePath,
      '--authority', 'owner', '--approval-ref', 'fixture-approval', '--json', '--no-update-notice',
    ], initRoot, env);
    assertSuccess(approve);

    const execute = run(process.execPath, [
      helperPath, 'lifecycle-transition', 'execute', '--plan', planRelativePath,
      '--authority', 'workflow', '--json', '--no-update-notice',
    ], initRoot, env);
    assertSuccess(execute);

    const summaryPath = path.join(phaseDirectory, '16-10-01-SUMMARY.md');
    fs.writeFileSync(summaryPath, [
      '---',
      'status: complete',
      '---',
      '',
      '# Execution summary',
      '',
      'The disposable plan reached its execute transition.',
      '',
    ].join('\n'));
    const verify = run(process.execPath, [
      helperPath, 'lifecycle-transition', 'verify', '--plan', planRelativePath,
      '--artifact', '.work/phases/16-public-bin-contract/16-10-01-SUMMARY.md',
      '--authority', 'workflow', '--json', '--no-update-notice',
    ], initRoot, env);
    assertSuccess(verify);

    const generatedWorkflowViolations = scanActiveInstructionsForBareGsdd(initRoot);
    const activeCommandGuidance = [
      ['setup', setupResult], ['setup update', setupUpdate], ['setup health', setupHealth],
      ['init', initResult], ['init update', initUpdate], ['init health', initHealth],
      ['plan approval', approve], ['plan execute', execute], ['plan verify', verify],
    ].flatMap(([command, result]) => {
      const output = `${result.stdout}${result.stderr}`;
      return BARE_GSDD_COMMAND.test(output) ? [`${command}: ${output}`] : [];
    });
    assert.deepStrictEqual({ generatedWorkflowViolations, activeCommandGuidance }, {
      generatedWorkflowViolations: [],
      activeCommandGuidance: [],
    }, 'active generated workflows and update guidance must not depend on the removed bare gsdd alias');
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
});
