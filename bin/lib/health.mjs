// health.mjs — Workspace integrity diagnostics
//
// IMPORTANT: No module-scope process.cwd() — ESM caching means sub-modules
// evaluate once, so CWD must be computed inside function bodies.

import { createHash } from 'crypto';
import { existsSync, lstatSync, readFileSync, readdirSync, realpathSync } from 'fs';
import { isAbsolute, join, relative, resolve, sep } from 'path';
import { readManifest, detectModifications } from './manifest.mjs';
import { output } from './cli-utils.mjs';
import { runTruthChecks, TRUTH_CHECK_IDS } from './health-truth.mjs';
import { activeRoadmapLines, evaluateLifecycleState } from './lifecycle-state.mjs';
import {
  evaluateGlobalRuntimeFreshness,
  evaluateRuntimeFreshness,
  getGlobalRuntimeRepairGuidance,
  getRuntimeFreshnessRepairGuidance,
} from './runtime-freshness.mjs';
import {
  buildSharedAgentSkillsSpec,
  collectGlobalInstallSpecs,
  getGlobalReconciliationTargets,
  resolveGlobalInstallRoots,
} from './global-install.mjs';
import {
  MISSING_CONFIG_REPAIR,
  documentTrackingConflict,
  preflightLocalInitRepair,
  preflightLocalUpdateRepair,
} from './init-flow.mjs';
import { resolveWorkspaceContext } from './workspace-root.mjs';
import { stateAuthorityGate } from './state-dir.mjs';
import {
  decideMigrationRecovery, HISTORICAL_RECEIPT_WARNING, inspectMigrationRecovery, LEGACY_LAUNCHER_REPAIR, LEGACY_LAUNCHER_WARNING, MIGRATION_RECOVERY_FIX,
  PENDING_RECORD_NAME,
} from './state-migration.mjs';
import { listMigrationRecoveryDirectories, migrationRecoveryListingError } from './migration-writes.mjs';
import { WORKFLOW_ID_PREFIX } from './workflows.mjs';

function statePath(stateDirName, relativePath = '') {
  return relativePath ? `${stateDirName}/${relativePath}` : stateDirName;
}

function isStrictlyInside(directory, target) {
  const delta = relative(directory, target);
  return delta !== '' && delta !== '..' && !delta.startsWith(`..${sep}`) && !isAbsolute(delta);
}

function recoveryBackupStatus(recoveryPath, { backup, size, sha256 }) {
  const backupPath = resolve(recoveryPath, backup);
  if (isAbsolute(backup) || !isStrictlyInside(recoveryPath, backupPath)) return 'does not match';
  try {
    const stat = lstatSync(backupPath);
    if (!stat.isFile()) return 'does not match';
    const validSize = Number.isSafeInteger(size) && size >= 0;
    if (validSize && stat.size !== size) return 'does not match';
    const realBackup = realpathSync(backupPath);
    if (!isStrictlyInside(realpathSync(recoveryPath), realBackup)) return 'does not match';
    if (!validSize || typeof sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(sha256)) return 'unverified';
    const bytes = readFileSync(realBackup);
    if (bytes.length !== size || createHash('sha256').update(bytes).digest('hex') !== sha256) return 'does not match';
    return 'kept';
  } catch (error) {
    return error?.code === 'ENOENT' ? 'missing' : 'unverified';
  }
}

function describeRecoveryDirectory(root, directory) {
  const recoveryPath = join(root, directory);
  try {
    const notePath = join(recoveryPath, 'recovery.json');
    if (!lstatSync(notePath).isFile()) throw new Error('Invalid recovery note');
    const { firstError, files } = JSON.parse(readFileSync(notePath, 'utf8'));
    if (typeof firstError !== 'string' || !Array.isArray(files)
      || !files.every((entry) => typeof entry?.original === 'string' && entry.original.length > 0
        && typeof entry.backup === 'string' && entry.backup.length > 0)) {
      throw new Error('Invalid recovery note');
    }
    const backups = files.map((entry) => `${entry.original} in ${directory}/${entry.backup} (${recoveryBackupStatus(recoveryPath, entry)})`);
    return `Migration recovery directory ${directory}/. First error: ${firstError}. Backup files: ${backups.join(', ') || 'none listed'}.`;
  } catch {
    const filesPath = join(recoveryPath, 'files');
    let found = 'unknown';
    try {
      if (lstatSync(filesPath, { throwIfNoEntry: false })?.isDirectory()) {
        const files = readdirSync(filesPath, { recursive: true, withFileTypes: true });
        found = files.filter((entry) => entry.isFile())
          .map((entry) => relative(root, join(entry.parentPath, entry.name)).replace(/\\/g, '/'))
          .sort().join(', ') || 'none found';
      }
    } catch {
      // The directory is still evidence even if the backup inventory is unreadable.
    }
    return `Migration recovery directory ${directory}/. recovery.json unavailable. Backup files found (unverified): ${found}.`;
  }
}

function migrationRecoveryWarnings(state, recovery, directories, { action, staleProbes }) {
  const { root } = state;
  const warnings = directories === null
    ? [{
      id: 'W13', severity: 'WARN', message: migrationRecoveryListingError(root),
      fix: 'Ensure the workspace root can be listed before retrying setup.',
    }]
    : directories.filter((name) => !staleProbes.some((probe) => probe.name === name)).map((directory) => ({
      id: 'W13', severity: 'WARN', message: describeRecoveryDirectory(root, directory),
      fix: `Preserve ${directory}/ and review its backups before retrying setup.`,
    }));
  if (recovery.historicalRepair && directories !== null) {
    warnings.unshift({ id: 'W13', severity: 'WARN', message: HISTORICAL_RECEIPT_WARNING, fix: LEGACY_LAUNCHER_REPAIR });
  } else if (action === 'resume') {
    warnings.unshift({
      id: 'W13', severity: 'WARN', message: 'Migration stopped before generation was complete.',
      fix: 'Run `npx -y workspine setup --migrate --yes` to retry migration.',
    });
  } else if (action === 'retry') {
    warnings.unshift({
      id: 'W13', severity: 'WARN', message: recovery.retryMarker
        ? 'Migration stopped before moving .planning/ and the legacy tree still matches the pending record.'
        : `A stopped legacy migration left empty storage (${staleProbes.map(({ name }) => name).join(', ')}).`,
      fix: 'Run `npx -y workspine setup --migrate --yes` to retry migration.',
    });
  } else if (recovery.pending) {
    warnings.unshift({
      id: 'W13', severity: 'WARN', message: `${recovery.pending} is pending or could not be verified as complete.`,
      fix: MIGRATION_RECOVERY_FIX,
    });
  } else if (recovery.preservedMarker) {
    warnings.unshift({
      id: 'W13', severity: 'WARN', message: `${PENDING_RECORD_NAME} could not be verified against the migration receipt.`,
      fix: 'Preserve the record and review its contents before removing it.',
    });
  } else if (recovery.staleMarker) {
    const command = recovery.receipt === 'historical' ? 'npx -y workspine@latest update' : 'npx -y workspine setup --yes';
    warnings.unshift({
      id: 'W13', severity: 'WARN', message: `Stale migration record ${PENDING_RECORD_NAME}.`,
      fix: `Run \`${command}\` to remove it.`,
    });
  } else if (recovery.legacyLauncher && directories?.length === 0) {
    warnings.unshift({
      id: 'W13', severity: 'WARN', message: LEGACY_LAUNCHER_WARNING,
      fix: LEGACY_LAUNCHER_REPAIR,
    });
  }
  return warnings;
}

/**
 * Build the read-only global-agent health report from the same manifest/spec
 * seam used by global install/update. No repo state or personal-agent bytes
 * are written by this path.
 */
export function buildGlobalHealthReport(ctx, healthArgs = []) {
  if (healthArgs.includes('--workspace-root')) {
    const message = 'Global health does not accept --workspace-root; it inspects personal agent homes.';
    return { status: 'broken', errors: [{ id: 'G1', severity: 'ERROR', message, fix: 'Remove --workspace-root from global health.' }], warnings: [], info: [], humanMessage: message };
  }
  const roots = resolveGlobalInstallRoots(ctx.globalInstallRootOptions);
  const targets = getGlobalReconciliationTargets({ roots, ctx });
  if (targets.length === 0) {
    const message = 'No manifest-owned global install targets found. Run `npx -y workspine install --global --tools <target>` first.';
    return { status: 'broken', errors: [{ id: 'G1', severity: 'ERROR', message, fix: message }], warnings: [], info: [], humanMessage: message };
  }

  const seenSpecs = new Set();
  const specs = targets.flatMap((target) => collectGlobalInstallSpecs({ target, roots, ctx }))
    .filter((spec) => {
      const key = `${spec.runtime}:${spec.rootDir}`;
      if (seenSpecs.has(key)) return false;
      seenSpecs.add(key);
      return true;
    });
  let freshness = evaluateGlobalRuntimeFreshness({ specs });
  const usesSharedLinks = freshness.groups.some((group) =>
    group.comparisons.some((entry) => entry.sharedLink === true));
  const sharedKey = `agent-skills:${roots.agentSkills}`;
  if (usesSharedLinks && !seenSpecs.has(sharedKey)) {
    specs.push(buildSharedAgentSkillsSpec({ roots, ctx }));
    freshness = evaluateGlobalRuntimeFreshness({ specs });
  }
  const severeStatuses = new Set(['missing', 'linked', 'collision', 'unreadable', 'unsafe', 'corrupt', 'foreign', 'manifest-missing', 'ownership-missing']);
  const errors = freshness.issues
    .filter((issue) => severeStatuses.has(issue.status))
    .map((issue, index) => ({
      id: `G${index + 2}`,
      severity: 'ERROR',
      message: `${issue.runtime}: ${issue.relativePath} is ${issue.status}`,
      fix: getGlobalRuntimeRepairGuidance(issue, freshness),
    }));
  const warnings = freshness.issues
    .filter((issue) => !severeStatuses.has(issue.status))
    .map((issue, index) => ({
      id: `GW${index + 1}`,
      severity: 'WARN',
      message: `${issue.runtime}: ${issue.relativePath} is ${issue.status}`,
      fix: getGlobalRuntimeRepairGuidance(issue, freshness),
    }));
  const info = targets.map((target) => ({
    id: 'GI1',
    severity: 'INFO',
    message: `${target}: manifest-owned global runtime surface checked read-only`,
  }));
  return {
    status: errors.length > 0 ? 'broken' : warnings.length > 0 ? 'degraded' : 'healthy',
    errors,
    warnings,
    info,
    targets,
  };
}

/**
 * Build the structured health report without printing or mutating workspace
 * state. ctx should provide: { frameworkVersion, workflows }.
 */
export function buildHealthReport(ctx, healthArgs = []) {
  const workspace = resolveWorkspaceContext(healthArgs, { cwd: ctx.cwd });
  try {
    return inspectWorkspaceHealth(ctx, workspace);
  } catch (error) {
    if (!['EACCES', 'EPERM'].includes(error?.code) || !error.path) throw error;
    const target = relative(workspace.workspaceRoot, error.path).split(sep).join('/');
    return {
      status: 'broken',
      errors: [{
        id: 'E11', severity: 'ERROR', message: `Cannot read ${target} (${error.code}).`,
        fix: 'Restore read access to the file and its parent directories, then rerun health.',
      }],
      warnings: [],
      info: [],
    };
  }
}

function inspectWorkspaceHealth(ctx, { planningDir, workspaceRoot, invalid, error, stateDirName = '.work', state }) {
    if (invalid) {
      return {
        status: 'broken',
        errors: [{ id: 'E1', severity: 'ERROR', message: error, fix: 'Pass --workspace-root with a real path or remove the flag.' }],
        warnings: [],
        info: [],
        humanMessage: error,
      };
    }

    const recovery = inspectMigrationRecovery(state);
    const directories = listMigrationRecoveryDirectories(workspaceRoot);
    const recoveryDecision = decideMigrationRecovery(state, recovery, directories);
    const warnings = migrationRecoveryWarnings(state, recovery, directories, recoveryDecision);
    const authorityGate = stateAuthorityGate(state);
    if (!authorityGate.allowed) {
      const recoveryBlocked = state.status === 'legacy_migratable' && recoveryDecision.action === 'refuse';
      const message = recoveryBlocked ? 'Legacy .planning/ migration recovery could not be verified.' : authorityGate.message;
      const fix = recoveryBlocked ? MIGRATION_RECOVERY_FIX : authorityGate.message;
      return {
        status: 'broken',
        errors: [{ id: 'E1', severity: 'ERROR', message, fix }],
        warnings,
        info: [],
        humanMessage: recoveryBlocked ? `${message} ${fix}` : message,
      };
    }
    const cwd = workspaceRoot;
    const frameworkSourceMode = isFrameworkSourceRepo(cwd);
    const healthCheckIds = ['E1', 'E2', 'E3', 'E4', 'E5', 'E6', 'E7', 'E8', 'E9', 'E11', 'W1', 'W2', 'W3', 'W4', 'W5', 'W6', ...TRUTH_CHECK_IDS, 'W13', 'W14', 'W15', 'I1', 'I2', 'I3'];

    // Pre-init guard
    if (!existsSync(join(planningDir, 'config.json'))) {
      const existing = state.status === 'current';
      const fix = existing ? MISSING_CONFIG_REPAIR : 'Run `npx -y workspine setup`';
      const message = `${statePath(stateDirName, 'config.json')} missing`;
      return {
        status: 'broken',
        errors: [{ id: 'E1', severity: 'ERROR', message, fix }],
        warnings,
        info: [],
        humanMessage: existing ? `${message}. ${fix}` : `Not initialized. ${fix}.`,
      };
    }

    const errors = [];
    const info = [];

    // --- ERROR checks ---

    // E1: config.json missing (already handled by pre-init guard, but keep for completeness)
    // E2: config.json missing required fields
    let config = null;
    let configOk = false;
    try {
      config = JSON.parse(readFileSync(join(planningDir, 'config.json'), 'utf-8'));
      configOk = true;
      const requiredFields = ['researchDepth', 'modelProfile', 'initVersion'];
      const missing = requiredFields.filter((f) => !(f in config));
      if (missing.length > 0) {
        errors.push({
          id: 'E2',
          severity: 'ERROR',
          message: `config.json missing required fields: ${missing.join(', ')}`,
          fix: `Repair or restore ${statePath(stateDirName, 'config.json')} manually from a trusted config, then rerun health. Init preserves an existing config and will not regenerate these fields.`,
        });
      }
    } catch {
      errors.push({
        id: 'E1',
        severity: 'ERROR',
        message: `${statePath(stateDirName, 'config.json')} is unparseable`,
        fix: `Repair or restore ${statePath(stateDirName, 'config.json')} manually from a trusted copy, then rerun health. Init refuses an invalid existing config rather than replacing it.`,
      });
    }

    if (config?.commitDocs === true) {
      const conflict = documentTrackingConflict(cwd, stateDirName);
      if (conflict) warnings.push({
        id: 'W15', severity: 'WARN', message: conflict,
        fix: 'Review Git ignore rules for project documents or set commitDocs to false for local-only state.',
      });
    }

    // E3: templates/ missing
    const templatesDir = join(planningDir, 'templates');
    const runtimeHelpersDir = join(planningDir, 'bin');
    const hasTemplatesDir = existsSync(templatesDir);
    const hasRuntimeHelpersDir = existsSync(runtimeHelpersDir);
    const rolesDir = join(templatesDir, 'roles');
    const delegatesDir = join(templatesDir, 'delegates');
    const hasRolesDir = hasTemplatesDir && existsSync(rolesDir);
    const hasDelegatesDir = hasTemplatesDir && existsSync(delegatesDir);
    const skipInstalledTemplateChecks = !hasTemplatesDir && frameworkSourceMode;

    if (!hasTemplatesDir && !skipInstalledTemplateChecks) {
      errors.push({ id: 'E3', severity: 'ERROR', message: `${statePath(stateDirName, 'templates/')} missing`, fix: 'Run `npx -y workspine@latest update`' });
    } else if (hasTemplatesDir) {
      // E4: roles/ missing or empty
      if (!hasRolesDir) {
        errors.push({ id: 'E4', severity: 'ERROR', message: `${statePath(stateDirName, 'templates/roles/')} missing`, fix: 'Run `npx -y workspine@latest update`' });
      } else {
        const roleFiles = readdirSync(rolesDir).filter((f) => f.endsWith('.md'));
        if (roleFiles.length === 0) {
          errors.push({ id: 'E4', severity: 'ERROR', message: `${statePath(stateDirName, 'templates/roles/')} has 0 role files`, fix: 'Run `npx -y workspine@latest update`' });
        }
      }

      // E5: delegates/ missing or empty
      if (!hasDelegatesDir) {
        errors.push({ id: 'E5', severity: 'ERROR', message: `${statePath(stateDirName, 'templates/delegates/')} missing`, fix: 'Run `npx -y workspine@latest update`' });
      } else {
        const delegateFiles = readdirSync(delegatesDir).filter((f) => f.endsWith('.md'));
        if (delegateFiles.length === 0) {
          errors.push({ id: 'E5', severity: 'ERROR', message: `${statePath(stateDirName, 'templates/delegates/')} has 0 delegate files`, fix: 'Run `npx -y workspine@latest update`' });
        }
      }

      // E6: research/ missing or empty
      const researchDir = join(templatesDir, 'research');
      if (!existsSync(researchDir)) {
        errors.push({ id: 'E6', severity: 'ERROR', message: `${statePath(stateDirName, 'templates/research/')} missing`, fix: 'Run `npx -y workspine@latest update`' });
      } else {
        const researchFiles = readdirSync(researchDir).filter((f) => f.endsWith('.md'));
        if (researchFiles.length === 0) {
          errors.push({ id: 'E6', severity: 'ERROR', message: `${statePath(stateDirName, 'templates/research/')} has 0 template files`, fix: 'Run `npx -y workspine@latest update`' });
        }
      }

      // E7: codebase/ missing or empty
      const codebaseDir = join(templatesDir, 'codebase');
      if (!existsSync(codebaseDir)) {
        errors.push({ id: 'E7', severity: 'ERROR', message: `${statePath(stateDirName, 'templates/codebase/')} missing`, fix: 'Run `npx -y workspine@latest update`' });
      } else {
        const codebaseFiles = readdirSync(codebaseDir).filter((f) => f.endsWith('.md'));
        if (codebaseFiles.length === 0) {
          errors.push({ id: 'E7', severity: 'ERROR', message: `${statePath(stateDirName, 'templates/codebase/')} has 0 template files`, fix: 'Run `npx -y workspine@latest update`' });
        }
      }

      // E8: critical root template files missing
      const requiredRootFiles = ['spec.md', 'roadmap.md', 'auth-matrix.md', 'ui-proof.md'];
      const missingRoot = requiredRootFiles.filter((f) => !existsSync(join(templatesDir, f)));
      if (missingRoot.length > 0) {
        errors.push({ id: 'E8', severity: 'ERROR', message: `${statePath(stateDirName, 'templates/')} missing critical root files: ${missingRoot.join(', ')}`, fix: 'Run `npx -y workspine@latest update`' });
      }

      const brownfieldChangeDir = join(templatesDir, 'brownfield-change');
      if (!existsSync(brownfieldChangeDir)) {
        errors.push({ id: 'E9', severity: 'ERROR', message: `${statePath(stateDirName, 'templates/brownfield-change/')} missing`, fix: 'Run `npx -y workspine@latest update`' });
      } else {
        const missingBrownfield = ['CHANGE.md', 'HANDOFF.md', 'VERIFICATION.md'].filter((file) => !existsSync(join(brownfieldChangeDir, file)));
        if (missingBrownfield.length > 0) {
          errors.push({ id: 'E9', severity: 'ERROR', message: `${statePath(stateDirName, 'templates/brownfield-change/')} missing critical files: ${missingBrownfield.join(', ')}`, fix: 'Run `npx -y workspine@latest update`' });
        }
      }
    }

    // --- WARNING checks ---

    // W1: generation-manifest.json missing
    const manifest = skipInstalledTemplateChecks ? null : readManifest(planningDir);
    if (!manifest && !skipInstalledTemplateChecks) {
      warnings.push({
        id: 'W1',
        severity: 'WARN',
        message: 'generation-manifest.json missing',
        fix: `Restore ${statePath(stateDirName, 'generation-manifest.json')} from a trusted backup that matches the generated surfaces. If no valid ownership record exists, preserve the existing generated files and initialize a clean workspace; update cannot recreate ownership safely.`,
      });
    }

    // W2 + W3: template/role hash mismatches and missing files
    if (manifest && hasTemplatesDir) {
      const allCategories = [
        { name: 'delegates', dir: delegatesDir, hashes: hasDelegatesDir ? manifest.templates?.delegates : null, fixCommand: 'npx -y workspine@latest update' },
        { name: 'research', dir: join(templatesDir, 'research'), hashes: manifest.templates?.research, fixCommand: 'npx -y workspine@latest update' },
        { name: 'codebase', dir: join(templatesDir, 'codebase'), hashes: manifest.templates?.codebase, fixCommand: 'npx -y workspine@latest update' },
        { name: 'brownfield-change', dir: join(templatesDir, 'brownfield-change'), hashes: manifest.templates?.brownfieldChange, fixCommand: 'npx -y workspine@latest update' },
        { name: 'root templates', dir: templatesDir, hashes: manifest.templates?.root, fixCommand: 'npx -y workspine@latest update' },
        { name: 'roles', dir: rolesDir, hashes: hasRolesDir ? manifest.roles : null, fixCommand: 'npx -y workspine@latest update' },
        { name: 'runtime helpers', dir: planningDir, hashes: hasRuntimeHelpersDir ? manifest.runtimeHelpers : null, fixCommand: 'npx -y workspine@latest update' },
      ];

      for (const cat of allCategories) {
        if (!cat.hashes) continue;
        const result = detectModifications(cat.dir, cat.hashes);
        if (result.modified.length > 0) {
          warnings.push({ id: 'W2', severity: 'WARN', message: `${cat.name}: ${result.modified.length} manifest-tracked installed file(s) modified locally (${result.modified.join(', ')})`, fix: `Intentional? Run \`${cat.fixCommand}\` to reset` });
        }
        if (result.missing.length > 0) {
          warnings.push({ id: 'W3', severity: 'WARN', message: `${cat.name}: ${result.missing.length} manifest-tracked installed file(s) missing from disk (${result.missing.join(', ')})`, fix: `Run \`${cat.fixCommand}\` to restore` });
        }
      }
    }

    // W4: ROADMAP.md references an active phase with no current PLAN/SUMMARY authority.
    const roadmapPath = join(planningDir, 'ROADMAP.md');
    const phasesDir = join(planningDir, 'phases');
    const roadmap = existsSync(roadmapPath) ? readFileSync(roadmapPath, 'utf-8') : null;
    const lifecycle = evaluateLifecycleState({ planningDir });

    if (lifecycle.phases.length === 0 && [...activeRoadmapLines(roadmap)].some((line) =>
      /^\s*\|/.test(line) && /\|\s*phase\s*\|/i.test(line)
      || /^\s*(?:[-*]\s+\[[ x-]\]\s+(?:\*\*)?|#{3,}\s+)phase\s+\d/i.test(line))) {
      warnings.push({
        id: 'W14',
        severity: 'WARN',
        message: `${statePath(stateDirName, 'ROADMAP.md')} lists phases but contains no recognized active phase entries.`,
        fix: 'List active phases using checklist entries such as `- [ ] **Phase 1: Foundation**`.',
      });
    }

    if (roadmap && existsSync(phasesDir)) {
      for (const phase of lifecycle.phases.filter((entry) => entry.status !== 'not_started' && !entry.hasLifecycleArtifacts)) {
        warnings.push({
          id: 'W4',
          severity: 'WARN',
          message: `ROADMAP.md references active Phase ${phase.number} but no current PLAN or SUMMARY found in ${statePath(stateDirName, 'phases/')}`,
          fix: 'Create missing phase dirs or update ROADMAP',
        });
      }
    }

    // W5: A plan has no recorded execution summary; approval may still be pending.
    if (lifecycle.incompletePlans.length > 0) {
      for (const plan of lifecycle.incompletePlans) {
        const expectedSummary = statePath(stateDirName, `phases/${plan.dir}/${plan.baseId}-SUMMARY.md`);
        warnings.push({
          id: 'W5',
          severity: 'WARN',
          message: `${plan.displayPath} exists but no matching SUMMARY found; execution is not recorded.`,
          fix: `Run the ${WORKFLOW_ID_PREFIX}progress workflow to check plan approval and the next action. After approved execution, ${WORKFLOW_ID_PREFIX}execute records ${expectedSummary}.`,
        });
      }
    }

    let runtimeFreshnessReport = configOk && Array.isArray(ctx.workflows)
      ? evaluateRuntimeFreshness({ cwd, workflows: ctx.workflows })
      : null;
    const repairCtx = { ...ctx, cwd };
    if (runtimeFreshnessReport?.issueCount > 0) {
      runtimeFreshnessReport = preflightLocalRuntimeRepairGuidance(repairCtx, runtimeFreshnessReport);
    }

    // W6: No generated workflow adapter surfaces detected. When a manifest
    // still proves selected generated surfaces, use the same preflighted W11
    // repair sequence rather than contradicting it with a generic init hint.
    if (!hasAnyGeneratedWorkflowSurface(cwd)) {
      warnings.push({
        id: 'W6',
        severity: 'WARN',
        message: 'No generated workflow adapter surfaces detected',
        fix: runtimeFreshnessReport?.issueCount > 0
          ? getRuntimeFreshnessRepairGuidance(runtimeFreshnessReport)
          : 'Run `npx -y workspine init --tools <platform>`',
      });
    }

    warnings.push(...runTruthChecks(planningDir, cwd, healthCheckIds, { runtimeFreshnessReport, stateDirName }).map((warning) => {
      if (warning.id !== 'W10') return warning;
      return {
        ...warning,
        message: warning.message.replace(
          /^ROADMAP\/SPEC requirement status drift/,
          'ROADMAP lifecycle status drift (requirement checkbox and/or overview/detail phase status mismatch)'
        ),
        fix: `Reconcile ${statePath(stateDirName, 'ROADMAP.md')} overview/detail phase markers and ${statePath(stateDirName, 'SPEC.md')} requirement checkboxes`,
      };
    }));

    // --- INFO checks ---

    // I1: generation manifest was produced by a different framework version
    if (manifest && manifest.frameworkVersion && manifest.frameworkVersion !== ctx.frameworkVersion) {
      info.push({ id: 'I1', severity: 'INFO', message: `Generation manifest frameworkVersion (${manifest.frameworkVersion}) differs from current framework version (${ctx.frameworkVersion})`, fix: 'Run `npx -y workspine@latest update`' });
    }

    // I2: Phase completion count
    if (lifecycle.counts.total > 0) {
      info.push({
        id: 'I2',
        severity: 'INFO',
        message: `Phases: ${lifecycle.counts.completed}/${lifecycle.counts.total} completed`,
      });
    }

    // I3: Which runtime/governance surfaces are installed
    const installedSurfaces = [];
    if (hasGeneratedSkillSurface(cwd)) installedSurfaces.push('open-standard-skills');
    if (hasGeneratedClaudeSurface(cwd)) installedSurfaces.push('claude');
    if (hasGeneratedOpenCodeSurface(cwd)) installedSurfaces.push('opencode');
    if (hasGeneratedCodexSurface(cwd)) installedSurfaces.push('codex');
    if (existsSync(join(cwd, 'AGENTS.md'))) installedSurfaces.push('root AGENTS.md governance-only');
    if (installedSurfaces.length > 0) {
      info.push({ id: 'I3', severity: 'INFO', message: `Installed runtime/governance surfaces: ${installedSurfaces.join(', ')}` });
    }

    reconcileRepositoryUpdateGuidance({
      ctx: repairCtx,
      runtimeFreshnessReport,
      entries: [...errors, ...warnings, ...info],
    });

    // --- Verdict ---
    const hasErrors = errors.length > 0;
    const hasWarnings = warnings.length > 0;
    const status = hasErrors ? 'broken' : hasWarnings ? 'degraded' : 'healthy';

    return { status, errors, warnings, info };
}

function reconcileRepositoryUpdateGuidance({ ctx, runtimeFreshnessReport, entries }) {
  const updateEntries = entries.filter((entry) =>
    typeof entry.fix === 'string' && /npx -y workspine(?:@latest)? update/.test(entry.fix));
  if (updateEntries.length === 0) return;

  const preflight = preflightLocalUpdateRepair(ctx);
  if (!preflight.ok) {
    const manual = `Resolve repository generated-surface safety/ownership manually first. Automatic update preflight refused: ${preflight.reason}. Preserve existing bytes, rerun health, and retry update only after the blocker is cleared.`;
    for (const entry of updateEntries) entry.fix = manual;
    return;
  }

  if (runtimeFreshnessReport?.issueCount > 0) {
    const sequence = getRuntimeFreshnessRepairGuidance(runtimeFreshnessReport);
    for (const entry of updateEntries) entry.fix = sequence;
  }
}

function preflightLocalRuntimeRepairGuidance(ctx, report) {
  const commandResults = new Map();
  const commands = [...new Set(report.issues.map((issue) => issue.repairCommand).filter(Boolean))];
  for (const command of commands) {
    const initMatch = command.match(/\bworkspine init --tools ([a-z0-9_-]+)\b/);
    commandResults.set(command, initMatch
      ? preflightLocalInitRepair(ctx, initMatch[1])
      : (command === 'npx -y workspine@latest update' || command === 'npx -y workspine update')
        ? preflightLocalUpdateRepair(ctx)
        : { ok: true, reason: null });
  }

  const blockedInit = [...commandResults.entries()]
    .find(([command, result]) => /\bworkspine init --tools /.test(command) && !result.ok);
  const annotatedIssues = report.issues.map((issue) => {
    if (!issue.repairCommand) return issue;
    let result = commandResults.get(issue.repairCommand) ?? { ok: true, reason: null };
    // Plain update is downstream of init in mixed W11 repair chains. If init
    // itself cannot start, do not advertise a later update that cannot yet make
    // progress either.
    if ((issue.repairCommand === 'npx -y workspine@latest update' || issue.repairCommand === 'npx -y workspine update') && blockedInit) {
      result = {
        ok: false,
        reason: `prerequisite ${blockedInit[0]} refused: ${blockedInit[1].reason}`,
      };
    }
    return result.ok
      ? issue
      : {
          ...issue,
          repairCommand: null,
          retryCommand: null,
          manual: true,
          repairBlockReason: result.reason,
        };
  });
  return { ...report, issues: annotatedIssues };
}
/**
 * Factory function returning the health command.
 * ctx should provide: { frameworkVersion, workflows }
 */
export function createCmdHealth(ctx) {
  return async function cmdHealth(...healthArgs) {
    const jsonMode = healthArgs.includes('--json');
    const report = healthArgs.includes('--global') || healthArgs.includes('-g')
      ? buildGlobalHealthReport(ctx, healthArgs)
      : buildHealthReport(ctx, healthArgs);
    const printableReport = {
      status: report.status,
      errors: report.errors,
      warnings: report.warnings,
      info: report.info,
    };

    if (report.status === 'broken') process.exitCode = 1;

    if (jsonMode) {
      output(printableReport);
    } else {
      if (report.humanMessage) {
        console.log(report.humanMessage);
      } else {
        console.log(`\nWorkspine health - workspace integrity check\n`);
        for (const e of report.errors) console.log(`  ERROR: [${e.id}] ${e.message}\n    Fix: ${e.fix}`);
      }
      for (const w of report.warnings) console.log(`  WARN:  [${w.id}] ${w.message}\n    Fix: ${w.fix}`);
      if (!report.humanMessage) {
        for (const i of report.info) console.log(`  INFO:  [${i.id}] ${i.message}${i.fix ? `\n    Fix: ${i.fix}` : ''}`);
        console.log(`\n  Verdict: ${report.status.toUpperCase()}\n`);
      }
    }
  };
}

function hasAnyGeneratedWorkflowSurface(cwd) {
  return hasGeneratedSkillSurface(cwd)
    || hasGeneratedClaudeEntrySurface(cwd)
    || hasGeneratedOpenCodeEntrySurface(cwd);
}

function hasGeneratedSkillSurface(cwd) {
  return hasGeneratedSkillDirectory(join(cwd, '.agents', 'skills'));
}

function hasGeneratedClaudeSurface(cwd) {
  return hasGeneratedClaudeEntrySurface(cwd)
    || hasGeneratedMarkdownFile(join(cwd, '.claude', 'agents'));
}

function hasGeneratedClaudeEntrySurface(cwd) {
  return hasGeneratedSkillDirectory(join(cwd, '.claude', 'skills'))
    || hasGeneratedMarkdownFile(join(cwd, '.claude', 'commands'));
}

function hasGeneratedOpenCodeSurface(cwd) {
  return hasGeneratedOpenCodeEntrySurface(cwd)
    || hasGeneratedMarkdownFile(join(cwd, '.opencode', 'agents'));
}

function hasGeneratedOpenCodeEntrySurface(cwd) {
  return hasGeneratedMarkdownFile(join(cwd, '.opencode', 'commands'))
}

function hasGeneratedCodexSurface(cwd) {
  return hasGeneratedTomlFile(join(cwd, '.codex', 'agents'));
}

function hasGeneratedSkillDirectory(dir) {
  try {
    return readdirSync(dir, { withFileTypes: true }).some((entry) => {
      return entry.isDirectory()
        && entry.name.startsWith(WORKFLOW_ID_PREFIX)
        && existsSync(join(dir, entry.name, 'SKILL.md'));
    });
  } catch {
    return false;
  }
}

function hasGeneratedMarkdownFile(dir) {
  try {
    return readdirSync(dir, { withFileTypes: true }).some((entry) => {
      return entry.isFile() && entry.name.startsWith(WORKFLOW_ID_PREFIX) && entry.name.endsWith('.md');
    });
  } catch {
    return false;
  }
}

function hasGeneratedTomlFile(dir) {
  try {
    return readdirSync(dir, { withFileTypes: true }).some((entry) => {
      return entry.isFile() && entry.name.startsWith(WORKFLOW_ID_PREFIX) && entry.name.endsWith('.toml');
    });
  } catch {
    return false;
  }
}

function isFrameworkSourceRepo(cwd) {
  if (!existsSync(join(cwd, 'distilled', 'templates')) || !existsSync(join(cwd, 'distilled', 'workflows'))) return false;
  if (!existsSync(join(cwd, 'bin', 'gsdd.mjs')) || !existsSync(join(cwd, 'package.json'))) return false;
  try {
    const pkg = JSON.parse(readFileSync(join(cwd, 'package.json'), 'utf-8'));
    return pkg.name === 'workspine';
  } catch {
    return false;
  }
}
