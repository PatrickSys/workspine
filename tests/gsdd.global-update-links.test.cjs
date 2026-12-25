const { test, describe } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const {
  cleanup,
  createTempProject,
  runCliAsMain,
  withEnv,
} = require('./gsdd.helpers.cjs');

function linkDir(target, linkPath) {
  fs.symlinkSync(target, linkPath, process.platform === 'win32' ? 'junction' : 'dir');
}

function snapshotTree(rootDir) {
  if (!fs.existsSync(rootDir)) return [];
  const entries = [];
  const visit = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const fullPath = path.join(dir, entry.name);
      const rel = path.relative(rootDir, fullPath).replace(/\\/g, '/');
      if (entry.isSymbolicLink()) {
        entries.push([rel, `link:${fs.readlinkSync(fullPath)}`]);
      } else if (entry.isDirectory()) {
        entries.push([`${rel}/`, null]);
        visit(fullPath);
      } else {
        entries.push([rel, fs.readFileSync(fullPath)]);
      }
    }
  };
  visit(rootDir);
  return entries.sort(([a], [b]) => a.localeCompare(b));
}

describe('global update with shared-folder links, hints, help, and CLI polish', () => {
  test('global update succeeds when .claude/skills/work-* link into Workspine-managed .agents/skills', async () => {
    const homeDir = createTempProject();
    const repoDir = createTempProject();
    const userSkillDir = path.join(homeDir, '.claude', 'skills', 'my-personal-skill');
    const userSkillFile = path.join(userSkillDir, 'SKILL.md');
    try {
      await withEnv({ GSDD_TEST_HOME: homeDir, XDG_CONFIG_HOME: path.join(homeDir, '.config') }, async () => {
        const install = await runCliAsMain(repoDir, ['install', '--global', '--tools', 'claude,codex']);
        assert.strictEqual(install.exitCode, 0, install.output);

        fs.mkdirSync(userSkillDir, { recursive: true });
        fs.writeFileSync(userSkillFile, 'personal skill bytes\n');
        const userSkillBefore = fs.readFileSync(userSkillFile);

        const claudeSkills = path.join(homeDir, '.claude', 'skills');
        const agentSkills = path.join(homeDir, '.agents', 'skills');
        for (const entry of fs.readdirSync(claudeSkills, { withFileTypes: true })) {
          if (!entry.name.startsWith('work-')) continue;
          const linkPath = path.join(claudeSkills, entry.name);
          const targetPath = path.join(agentSkills, entry.name);
          fs.rmSync(linkPath, { recursive: true, force: true });
          linkDir(targetPath, linkPath);
        }

        const update = await runCliAsMain(repoDir, ['update', '--global']);
        assert.strictEqual(update.exitCode, 0, update.output);
        assert.doesNotMatch(update.output, /Global update blocked/i);
        assert.match(update.output, /Restart:/i);
        assert.match(update.output, /Next:/i);
        assert.deepStrictEqual(fs.readFileSync(userSkillFile), userSkillBefore, 'non-Workspine user skill must stay byte-identical');

        // Links must remain intact pointing to .agents/skills
        assert.ok(fs.lstatSync(path.join(claudeSkills, 'work-plan')).isSymbolicLink());

        const health = await runCliAsMain(repoDir, ['health', '--global', '--json']);
        assert.strictEqual(health.exitCode, 0, health.output);
        const report = JSON.parse(health.stdout);
        assert.strictEqual(report.status, 'healthy', health.output);
      });
    } finally {
      cleanup(homeDir);
      cleanup(repoDir);
    }
  });

  test('global update succeeds when .claude/skills itself is a link to Workspine-managed .agents/skills', async () => {
    const homeDir = createTempProject();
    const repoDir = createTempProject();
    try {
      await withEnv({ GSDD_TEST_HOME: homeDir, XDG_CONFIG_HOME: path.join(homeDir, '.config') }, async () => {
        const install = await runCliAsMain(repoDir, ['install', '--global', '--tools', 'claude,codex']);
        assert.strictEqual(install.exitCode, 0, install.output);

        const claudeSkills = path.join(homeDir, '.claude', 'skills');
        const agentSkills = path.join(homeDir, '.agents', 'skills');
        fs.rmSync(claudeSkills, { recursive: true, force: true });
        linkDir(agentSkills, claudeSkills);

        const update = await runCliAsMain(repoDir, ['update', '--global']);
        assert.strictEqual(update.exitCode, 0, update.output);
        assert.doesNotMatch(update.output, /Global update blocked/i);

        const health = await runCliAsMain(repoDir, ['health', '--global', '--json']);
        assert.strictEqual(health.exitCode, 0, health.output);
        assert.strictEqual(JSON.parse(health.stdout).status, 'healthy', health.output);
      });
    } finally {
      cleanup(homeDir);
      cleanup(repoDir);
    }
  });

  test('global update refuses a link leading outside .agents/skills with zero writes, naming the link and one fix command', async () => {
    const homeDir = createTempProject();
    const repoDir = createTempProject();
    const externalDir = createTempProject();
    try {
      fs.writeFileSync(path.join(externalDir, 'SKILL.md'), 'external bytes\n');
      await withEnv({ GSDD_TEST_HOME: homeDir, XDG_CONFIG_HOME: path.join(homeDir, '.config') }, async () => {
        const install = await runCliAsMain(repoDir, ['install', '--global', '--tools', 'claude,codex']);
        assert.strictEqual(install.exitCode, 0, install.output);

        const brokenLink = path.join(homeDir, '.claude', 'skills', 'work-plan');
        fs.rmSync(brokenLink, { recursive: true, force: true });
        linkDir(externalDir, brokenLink);

        const homeBefore = snapshotTree(homeDir);
        const externalBefore = snapshotTree(externalDir);

        const update = await runCliAsMain(repoDir, ['update', '--global']);
        assert.strictEqual(update.exitCode, 1, update.output);
        assert.match(update.output, /work-plan/);
        assert.match(update.output, /update --global/);
        assert.deepStrictEqual(snapshotTree(homeDir), homeBefore, 'blocked update must not modify home');
        assert.deepStrictEqual(snapshotTree(externalDir), externalBefore, 'blocked update must not modify external target');
      });
    } finally {
      cleanup(externalDir);
      cleanup(homeDir);
      cleanup(repoDir);
    }
  });

  test('update without --global in a normal folder detects a global install and names the one command', async () => {
    const homeDir = createTempProject();
    const repoDir = createTempProject();
    try {
      await withEnv({ GSDD_TEST_HOME: homeDir, XDG_CONFIG_HOME: path.join(homeDir, '.config') }, async () => {
        const install = await runCliAsMain(repoDir, ['install', '--global', '--tools', 'claude']);
        assert.strictEqual(install.exitCode, 0, install.output);

        const update = await runCliAsMain(repoDir, ['update']);
        assert.strictEqual(update.exitCode, 0, update.output);
        assert.match(update.output, /global/i);
        assert.match(update.output, /npx -y workspine@latest update --global/);
      });
    } finally {
      cleanup(homeDir);
      cleanup(repoDir);
    }
  });

  test('update --help, health --help, install --help, and setup --help each print command-specific help with options and working doc URLs', async () => {
    const repoDir = createTempProject();
    try {
      const cases = [
        { cmd: 'update', expected: ['--dry-run', '--global', '--workspace-root', 'Example:', 'https://github.com/PatrickSys/workspine/blob/main/docs/USER-GUIDE.md'] },
        { cmd: 'health', expected: ['--json', '--global', '--workspace-root', 'Example:', 'https://github.com/PatrickSys/workspine/blob/main/docs/USER-GUIDE.md'] },
        { cmd: 'install', expected: ['--global', '--tools', '--auto', '--dry-run', 'Example:', 'https://github.com/PatrickSys/workspine/blob/main/docs/USER-GUIDE.md'] },
        { cmd: 'setup', expected: ['--global', '--agent', '--all', '--yes', '--dry-run', '--workspace-root', '--migrate', 'Example:', 'https://github.com/PatrickSys/workspine/blob/main/docs/USER-GUIDE.md'] },
      ];
      const outputs = new Map();
      for (const { cmd, expected } of cases) {
        const res = await runCliAsMain(repoDir, [cmd, '--help']);
        assert.strictEqual(res.exitCode, 0, res.output);
        outputs.set(cmd, res.stdout);
        for (const token of expected) {
          assert.ok(res.stdout.includes(token), `${cmd} --help missing "${token}":\n${res.stdout}`);
        }
      }
      assert.notStrictEqual(outputs.get('update'), outputs.get('health'));
      assert.notStrictEqual(outputs.get('update'), outputs.get('install'));
      assert.notStrictEqual(outputs.get('health'), outputs.get('install'));
    } finally {
      cleanup(repoDir);
    }
  });

  test('non-interactive setup without --yes prints exact retry command', async () => {
    const repoDir = createTempProject();
    try {
      const res = await runCliAsMain(repoDir, ['setup']);
      assert.strictEqual(res.exitCode, 1, res.output);
      assert.match(res.output, /Non-interactive setup requires -y\/--yes/);
      assert.match(res.output, /npx -y workspine@latest setup --yes/);
    } finally {
      cleanup(repoDir);
    }
  });

  test('setup prints new paths and git commit command; update notes kept config defaults when older', async () => {
    const repoDir = createTempProject();
    const homeDir = createTempProject();
    try {
      await withEnv({ GSDD_TEST_HOME: homeDir, XDG_CONFIG_HOME: path.join(homeDir, '.config') }, async () => {
        const setup = await runCliAsMain(repoDir, ['setup', '--yes']);
        assert.strictEqual(setup.exitCode, 0, setup.output);
        assert.match(setup.output, /\.agents \.work \.gitignore goal\.md/);
        assert.match(setup.output, /git add \.agents \.work \.gitignore goal\.md/);

        // Simulate older 0.35 config defaults
        const configPath = path.join(repoDir, '.work', 'config.json');
        const config = JSON.parse(fs.readFileSync(configPath, 'utf8'));
        config.rigorProfile = 'medium';
        config.researchDepth = 'balanced';
        config.workflow = { ...config.workflow, discuss: false };
        fs.writeFileSync(configPath, JSON.stringify(config, null, 2));

        const update = await runCliAsMain(repoDir, ['update']);
        assert.strictEqual(update.exitCode, 0, update.output);
        assert.match(update.output, /kept existing \.work\/config\.json/i);
        assert.match(update.output, /rigorProfile|discuss/i);
        assert.match(update.output, /Restart:/i);
        assert.match(update.output, /Next:/i);
      });
    } finally {
      cleanup(homeDir);
      cleanup(repoDir);
    }
  });

  test('the setup commit line adds every path setup created and nothing that was there before', async () => {
    const { spawnSync } = require('child_process');
    const git = (cwd, ...args) => spawnSync('git', args, { cwd, encoding: 'utf8' });
    const fresh = createTempProject();
    const older = createTempProject();
    try {
      for (const dir of [fresh, older]) git(dir, 'init', '-q');
      const first = await runCliAsMain(fresh, ['init', '--auto', '--tools', 'claude,codex,agents']);
      assert.strictEqual(first.exitCode, 0, first.output);
      const paths = first.output.match(/New paths, commit with: git add (.+?) && git commit/)[1].split(' ');
      assert.strictEqual(git(fresh, 'add', ...paths).status, 0);
      assert.strictEqual(git(fresh, 'status', '--porcelain', '--untracked-files=all').stdout.match(/^\?\?/m), null, 'nothing setup made is left out');

      fs.mkdirSync(path.join(older, '.claude'));
      fs.writeFileSync(path.join(older, '.claude', 'settings.local.json'), '{}');
      const second = await runCliAsMain(older, ['init', '--auto', '--tools', 'claude']);
      assert.strictEqual(second.exitCode, 0, second.output);
      assert.doesNotMatch(second.output.match(/git add .+/)[0], /\.claude/);
      assert.match(second.output, /Already there before setup, check with git status: \.claude/);
    } finally {
      cleanup(fresh);
      cleanup(older);
    }
  });
});
