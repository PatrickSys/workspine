/**
 * gsdd next must surface control-map blockers (dirty + behind upstream)
 * instead of reporting blocked_by: [] while preflight blocks. (SPEC 14.3)
 */
const { test, describe, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const { advanceUpstream, createTempProject, cleanup, git, initTrackedWorkspace, runCliAsMain, withEnv } = require('./gsdd.helpers.cjs');

describe('next --json consumes control-map blockers', () => {
  let tmp;
  beforeEach(() => { tmp = createTempProject(); });
  afterEach(() => { cleanup(tmp); });

  test('dirty tracked file while behind upstream -> blocked_by names the risk', async () => {
    const init = await runCliAsMain(tmp, ['init', '--auto', '--tools', 'agents']);
    assert.strictEqual(init.exitCode, 0, init.output);
    git(tmp, ['init', '-b', 'main']);
    git(tmp, ['config', 'user.email', 'test@example.com']);
    git(tmp, ['config', 'user.name', 'Test User']);
    fs.writeFileSync(path.join(tmp, 'tracked.txt'), 'v1\n');
    git(tmp, ['add', 'tracked.txt']);
    git(tmp, ['commit', '-m', 'initial']);
    advanceUpstream(tmp, 'tracked.txt');
    fs.writeFileSync(path.join(tmp, 'tracked.txt'), 'local dirty\n');

    const result = await runCliAsMain(tmp, ['next', '--json']);
    assert.strictEqual(result.exitCode, 0);
    const packet = JSON.parse(result.output);
    assert.ok(packet.blocked_by.includes('canonical_dirty_behind_upstream'),
      `blocked_by must carry the control-map block risk; got ${JSON.stringify(packet.blocked_by)}`);
    assert.ok(packet.repo_warnings.length > 0,
      'repo_warnings must not be empty when the checkout is dirty and behind upstream');
  });

  for (const bootstrapFile of ['.work/ROADMAP.md', 'AGENTS.md']) {
    test(`dirty tracked ${bootstrapFile} while behind upstream blocks planning`, async () => {
      const init = await runCliAsMain(tmp, ['init', '--auto', '--tools', 'agents']);
      assert.strictEqual(init.exitCode, 0, init.output);
      fs.writeFileSync(path.join(tmp, '.work', 'ROADMAP.md'), '# Roadmap\n\n- [ ] **Phase 1: First**\n');
      fs.writeFileSync(path.join(tmp, 'tracked.txt'), 'v1\n');
      git(tmp, ['init', '-b', 'main']);
      git(tmp, ['config', 'user.email', 'test@example.com']);
      git(tmp, ['config', 'user.name', 'Test User']);
      git(tmp, ['add', '-A']);
      git(tmp, ['commit', '-m', 'initial']);
      advanceUpstream(tmp, 'other.txt');
      fs.appendFileSync(path.join(tmp, bootstrapFile), '\nLocal edit\n');

      const next = await runCliAsMain(tmp, ['next', '--json']);
      assert.strictEqual(next.exitCode, 0, next.output);
      const packet = JSON.parse(next.output);
      const preflight = await runCliAsMain(tmp, ['lifecycle-preflight', 'plan', '1', '--json']);
      const { allowed, reason } = JSON.parse(preflight.output);
      const risk = 'canonical_dirty_behind_upstream';
      assert.deepStrictEqual(
        { blockedByRisk: packet.blocked_by.includes(risk), allowed, reason },
        { blockedByRisk: true, allowed: false, reason: risk },
      );
    });
  }

  test('stale checkout refuses scaffold and lifecycle-transition before writing', async () => {
    const work = await initTrackedWorkspace(tmp);
    advanceUpstream(tmp, 'other.txt');
    fs.appendFileSync(path.join(work, 'ROADMAP.md'), '\nLocal edit\n');

    const phasesDir = path.join(work, 'phases');
    if (fs.existsSync(phasesDir)) fs.rmdirSync(phasesDir);
    const scaffold = await runCliAsMain(tmp, ['scaffold', 'phase', '1', 'first']);
    const phaseDir = path.join(phasesDir, '01-first');
    const phasesCreated = fs.existsSync(phasesDir);
    const phaseCreated = fs.existsSync(phaseDir);

    fs.mkdirSync(phaseDir, { recursive: true });
    fs.writeFileSync(path.join(phaseDir, '01-PLAN.md'), '# Phase 1 Plan\n\n## Goal\n- \n\n## Tasks\n- [ ] \n');
    const statePath = path.join(work, 'state.json');
    const before = fs.readFileSync(statePath);
    const transition = await runCliAsMain(tmp, [
      'lifecycle-transition', 'plan', '--plan', '.work/phases/01-first/01-PLAN.md', '--authority', 'workflow', '--json',
    ]);
    const { status, error_code, changed, evidence } = JSON.parse(transition.output);
    const code = 'canonical_dirty_behind_upstream';
    assert.deepStrictEqual({
      scaffoldExitCode: scaffold.exitCode,
      scaffoldNamesRisk: scaffold.stderr.includes(code),
      phasesCreated,
      phaseCreated,
      transitionExitCode: transition.exitCode,
      status,
      error_code,
      changed,
      evidence,
      stateUnchanged: fs.readFileSync(statePath).equals(before),
    }, {
      scaffoldExitCode: 1,
      scaffoldNamesRisk: true,
      phasesCreated: false,
      phaseCreated: false,
      transitionExitCode: 1,
      status: 'error',
      error_code: code,
      changed: false,
      evidence: ['node .work/bin/gsdd.mjs control-map --json'],
      stateUnchanged: true,
    });
  });

  test('stale checkout refuses phase-status before writing ROADMAP', async () => {
    const work = await initTrackedWorkspace(tmp);
    advanceUpstream(tmp, 'other.txt');
    const roadmap = path.join(work, 'ROADMAP.md');
    fs.appendFileSync(roadmap, '\nLocal edit\n');
    const before = fs.readFileSync(roadmap);
    const args = ['phase-status', '1', 'in_progress'];
    const risk = /canonical_dirty_behind_upstream/;

    await withEnv({ GSDD_UPDATE_AWARENESS: '0' }, async () => {
      const publicCli = await runCliAsMain(tmp, args);
      const publicUnchanged = fs.readFileSync(roadmap).equals(before);
      if (!publicUnchanged) fs.writeFileSync(roadmap, before);
      const helper = spawnSync(process.execPath, [path.join(work, 'bin', 'gsdd.mjs'), ...args], {
        cwd: tmp, encoding: 'utf8',
      });
      assert.deepStrictEqual({
        publicCli: [publicCli.exitCode, risk.test(publicCli.output), publicUnchanged],
        helper: [helper.status, risk.test(helper.stdout + helper.stderr), fs.readFileSync(roadmap).equals(before)],
      }, {
        publicCli: [1, true, true],
        helper: [1, true, true],
      });
    });
  });

  for (const [reason, severity] of [
    ['detached_head', 'warn'],
    ['no_upstream', 'warn'],
    ['last_fetch_only', 'info'],
    ['upstream_gone', 'warn'],
  ]) {
    test(`unknown upstream freshness is reported, not blocked (${reason})`, async () => {
      const work = await initTrackedWorkspace(tmp);
      advanceUpstream(tmp, 'other.txt', { fetch: reason !== 'last_fetch_only' });
      const { pathToFileURL } = require('node:url');
      const { buildControlMap } = await import(pathToFileURL(path.join(__dirname, '..', 'bin', 'lib', 'control-map.mjs')).href);
      const code = 'canonical_upstream_unverified';
      if (reason === 'detached_head') git(tmp, ['checkout', '--detach']);
      if (reason === 'no_upstream') {
        git(tmp, ['branch', '--unset-upstream']);
        const clean = buildControlMap({ workspaceRoot: tmp, planningDir: work });
        assert.ok(!clean.risks.some((risk) => risk.code === code));
      }
      if (reason === 'upstream_gone') {
        git(tmp, ['update-ref', '-d', 'refs/remotes/origin/main']);
        assert.match(git(tmp, ['status', '--porcelain', '--branch']).split('\n')[0], /\[gone\]/);
      }
      fs.appendFileSync(path.join(work, 'ROADMAP.md'), '\nLocal edit\n');

      const map = buildControlMap({ workspaceRoot: tmp, planningDir: work });
      const freshnessRisks = map.risks.filter((risk) => risk.code === code);
      const preflight = await runCliAsMain(tmp, ['lifecycle-preflight', 'plan', '1', '--json']);
      const { allowed, warnings } = JSON.parse(preflight.output);
      assert.deepStrictEqual({
        risks: freshnessRisks.map((risk) => ({ reason: risk.reason, severity: risk.severity })),
        allowed,
        warnsAboutFreshness: warnings.some((warning) => warning.code === code),
      }, {
        risks: [{ reason, severity }],
        allowed: true,
        warnsAboutFreshness: true,
      });
      if (reason === 'upstream_gone') {
        assert.deepStrictEqual(map.canonical_worktree.ahead_behind, { ahead: null, behind: null });
        assert.match(freshnessRisks[0].message, /upstream ref is missing/);
        assert.match(freshnessRisks[0].fix_hint, /fetch|upstream/);
        assert.ok(warnings.some((warning) => warning.code === code && warning.risk?.reason === reason));
      }
    });
  }

  test('many worktrees and dense discovery preserve checkpoint readback and malformed resume refusal', async () => {
    git(tmp, ['init', '-b', 'main']);
    git(tmp, ['config', 'user.email', 'test@example.com']);
    git(tmp, ['config', 'user.name', 'Test User']);
    fs.writeFileSync(path.join(tmp, 'tracked.txt'), 'initial\n');
    git(tmp, ['add', 'tracked.txt']);
    git(tmp, ['commit', '-m', 'fixture']);
    for (let index = 0; index < 6; index += 1) {
      git(tmp, ['worktree', 'add', '-b', `fixture-${index}`, path.join(tmp, 'worktrees', `fixture-${index}`)]);
    }
    const work = path.join(tmp, '.work');
    const dense = path.join(work, 'phases', '16-continuity', 'arbitrary', 'nested');
    fs.mkdirSync(dense, { recursive: true });
    fs.writeFileSync(path.join(work, 'config.json'), '{}\n');
    fs.writeFileSync(path.join(work, 'ROADMAP.md'), '# Roadmap\n\n- [-] **Phase 16: Continuity**\n');
    fs.writeFileSync(path.join(dense, '16-PLAN.md'), '---\nstatus: pending\n---\n# Plan\n');
    for (let index = 0; index < 256; index += 1) fs.writeFileSync(path.join(dense, `payload-${index}.txt`), 'payload\n');
    const checkpoint = [
      '---', 'workflow: generic', 'phase: null', 'timestamp: 2026-10-03T00:00:00Z', 'runtime: claude-code', '---',
      '<current_state>Paused with multiple worktrees.</current_state>',
      '<completed_work>Preserved current task.</completed_work>',
      '<remaining_work>Resume the bounded task.</remaining_work>',
      '<decisions>Keep the owner approval and exact plan identity.</decisions>',
      '<blockers>Reconcile live Git before edits.</blockers>',
      '<next_action>Run /work-resume before continuing edits.</next_action>',
    ].join('\n');
    const checkpointPath = path.join(work, '.continue-here.md');
    fs.writeFileSync(checkpointPath, checkpoint);
    const before = fs.readFileSync(checkpointPath);
    const { pathToFileURL } = require('node:url');
    const { buildControlMap } = await import(pathToFileURL(path.join(__dirname, '..', 'bin', 'lib', 'control-map.mjs')).href);
    const map = buildControlMap({ workspaceRoot: tmp, planningDir: work });
    assert.strictEqual(map.worktrees.length, 7);
    const result = await runCliAsMain(tmp, ['next', '--json']);
    assert.strictEqual(result.exitCode, 0, result.output);
    const packet = JSON.parse(result.output);
    assert.strictEqual(packet.continuity.checkpoint.status, 'valid');
    assert.strictEqual(packet.continuity.checkpoint.sections.next_action, 'Run /work-resume before continuing edits.');
    assert.deepStrictEqual(fs.readFileSync(checkpointPath), before);

    fs.writeFileSync(checkpointPath, checkpoint.replace('</next_action>', '</decisions>'));
    const malformed = fs.readFileSync(checkpointPath);
    const refused = await runCliAsMain(tmp, ['lifecycle-preflight', 'resume']);
    const refusal = JSON.parse(refused.output);
    assert.strictEqual(refusal.allowed, false);
    assert.ok(refusal.blockers.some((blocker) => blocker.code === 'malformed_checkpoint'));
    assert.deepStrictEqual(fs.readFileSync(checkpointPath), malformed);
  });
});
