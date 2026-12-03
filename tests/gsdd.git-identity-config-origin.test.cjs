const test = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const { cleanup, createTempProject } = require('./gsdd.helpers.cjs');

test('git-identity check accepts an identity from a Git config path with spaces', (t) => {
  const cwd = createTempProject();
  t.after(() => cleanup(cwd));
  const configPath = path.join(cwd, 'global config', 'gitconfig');
  fs.mkdirSync(path.dirname(configPath));
  fs.writeFileSync(configPath, '[user]\n\tname = Reliable User\n\temail = reliable@company.test\n');

  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key)));
  env.GIT_CONFIG_NOSYSTEM = '1';
  env.GIT_CONFIG_GLOBAL = configPath;
  execFileSync('git', ['-c', 'init.templateDir=', 'init', '--quiet'], { cwd, env });

  const result = spawnSync(process.execPath, [path.join(__dirname, '../bin/gsdd.mjs'), 'git-identity', 'check', '--no-update-notice'], {
    cwd, env, encoding: 'utf8',
  });

  assert.ifError(result.error);
  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
  const report = JSON.parse(result.stdout);
  assert.equal(report.identity.classification, 'valid');
  assert.equal(report.config.name.value, 'Reliable User');
  assert.equal(report.config.name.scope, 'global');
  assert.match(report.config.name.origin, /global config/);
});
