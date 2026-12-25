import { accessSync, constants, existsSync, lstatSync, readFileSync, realpathSync, readdirSync, statSync } from 'fs';
import { spawnSync } from 'child_process';
import { createHash } from 'crypto';
import { dirname, join, isAbsolute, relative, resolve, sep } from 'path';
import { generatedFileHash, generatedTextMatches, writeGeneratedText } from './generated-text.mjs';
import { writeFileAtomic } from './atomic-write.mjs';
import { chmodSync, cpSync, createMigrationWriteJournal, listMigrationRecoveryDirectories, migrationRecoveryListingError, mkdirSync, reportMigrationOriginals, syncMigrationDirectory, unlinkSync, writeFileSync } from './migration-writes.mjs';
import {
  buildPlanningCliHelperEntries,
  getDelegateContent,
  renderAgentsBoundedBlock,
  renderAgentsFileContent,
  renderOpenCodeCommandContent,
  renderSkillContent,
  upsertBoundedBlock,
} from './rendering.mjs';
import {
  applyHistoricalAdapterPruning,
  applyAdapterRecovery,
  bridgeHistoricalAdapterOwnership,
  buildAdapterOwnership,
  buildManifest,
  fileHash,
  planAdapterGeneration,
  planFileRecovery,
  readManifest,
  writeManifest,
} from './manifest.mjs';
import { parseFlagValue, parseToolsFlag, parseAutoFlag } from './cli-utils.mjs';
import { buildDefaultConfig, COST_PROFILES, RIGOR_PROFILES, resolveRigor } from './config.mjs';
import { isSameFile } from './file-ops.mjs';
import { withGitignoreEntry } from './gitignore.mjs';
import { applyTemplateRefresh, explicitTemplateOwnership, installProjectTemplates, planTemplateRefresh, validateTemplateOwnership, validateTemplateSources } from './templates.mjs';
import {
  detectPlatforms,
  validateCommandShape,
  getPostInitRoutingLines,
  getLocalAdapterTargets,
  getLocalAdapterInventory,
  resolveAdapters,
  resolveInteractiveInitSession,
} from './init-runtime.mjs';
import { createInitPromptApi } from './init-prompts.mjs';
import { createAdapterRegistry } from '../adapters/index.mjs';
import {
  clearStaleMigrationRecord,
  decideMigrationRecovery,
  inspectMigrationRecovery,
  migrateLegacyState,
  MIGRATION_RECOVERY_REFUSAL,
  recordHistoricalMigrationCompletion,
  restoreInterruptedMigration,
} from './state-migration.mjs';
import { resolveStateDir, stateAuthorityGate, MIGRATION_COMMAND } from './state-dir.mjs';
import { resolveWorkspaceContext } from './workspace-root.mjs';
import { ensureWorkStructure, getWorkPaths, WORK_STRUCTURE_DIRECTORIES, WORK_STRUCTURE_FILES } from './work-context.mjs';
import { workflowId } from './workflows.mjs';
import {
  collectGlobalInstallSpecs,
  getGlobalReconciliationTargets,
  resolveGlobalInstallRoots,
} from './global-install.mjs';
import { evaluateGlobalRuntimeFreshness } from './runtime-freshness.mjs';

export const MISSING_CONFIG_REPAIR = 'Restore config.json from backup or run `npx -y workspine init` to recreate it with new settings.';

function describeKeptConfigDiff(planningDir, stateDirName) {
  const configFile = join(planningDir, 'config.json');
  if (!existsSync(configFile)) return null;
  let existing;
  try {
    existing = JSON.parse(readFileSync(configFile, 'utf-8'));
  } catch {
    return null;
  }
  const defaults = buildDefaultConfig();
  const diffs = [];
  const effectiveRigor = existing.rigorProfile ?? 'medium';
  if (effectiveRigor !== defaults.rigorProfile) {
    diffs.push(`rigorProfile ${effectiveRigor} vs ${defaults.rigorProfile}`);
  }
  if (existing.researchDepth && existing.researchDepth !== defaults.researchDepth) {
    diffs.push(`researchDepth ${existing.researchDepth} vs ${defaults.researchDepth}`);
  }
  if (existing.modelProfile && existing.modelProfile !== defaults.modelProfile) {
    diffs.push(`modelProfile ${existing.modelProfile} vs ${defaults.modelProfile}`);
  }
  if (typeof existing.commitDocs === 'boolean' && existing.commitDocs !== defaults.commitDocs) {
    diffs.push(`commitDocs ${existing.commitDocs} vs ${defaults.commitDocs}`);
  }
  const workflowDefaults = defaults.workflow || {};
  const existingWorkflow = existing.workflow || {};
  for (const key of ['research', 'discuss', 'planCheck', 'verifier']) {
    if (typeof existingWorkflow[key] === 'boolean' && existingWorkflow[key] !== workflowDefaults[key]) {
      diffs.push(`workflow.${key} ${existingWorkflow[key]} vs ${workflowDefaults[key]}`);
    }
  }
  if (diffs.length === 0) return null;
  return `Kept existing ${stateDirName}/config.json (new-install defaults differ: ${diffs.join(', ')}).`;
}

function printRepoUpdateBoundary(ctx, { failed = false } = {}) {
  if (failed) {
    console.log('Repository update stopped. Global agent surfaces were not changed.');
  }

  let globalNext = null;
  try {
    const roots = resolveGlobalInstallRoots(ctx.globalInstallRootOptions);
    const targets = getGlobalReconciliationTargets({ roots, ctx });
    if (targets.length > 0) {
      const specs = targets.flatMap((target) => collectGlobalInstallSpecs({ target, roots, ctx }));
      const freshness = evaluateGlobalRuntimeFreshness({ specs });
      if (freshness.issueCount > 0) {
        globalNext = freshness.selectedSetBlocked
          ? 'Global agent surfaces also need manual attention. Run `npx -y workspine@latest health --global`, resolve the reported blocker(s), then retry global repair.'
          : 'Global agent surfaces also need attention. Run `npx -y workspine@latest update --global`.';
      }
    }
  } catch {
    // Global inspection is advisory and read-only. It must never hide or
    // change the repository update result.
  }

  if (failed) {
    if (globalNext) console.log(globalNext);
    return;
  }

  console.log('Repository update complete. Global agent surfaces were not changed.');
  console.log('Restart: restart your coding agent to pick up updated skills and commands.');
  console.log(globalNext || 'Next: run `npx -y workspine@latest health` to verify.');
}

function contextAtWorkspaceRoot(ctx, workspaceRoot) {
  const state = resolveStateDir(workspaceRoot);
  if (resolve(ctx.cwd) === resolve(workspaceRoot)) {
    return { ...ctx, cwd: workspaceRoot, planningDir: state.dir, stateDirName: state.name };
  }
  const adapterContext = {
    cwd: workspaceRoot,
    workflows: ctx.workflows,
    stateDirName: state.name,
    renderAgentsBoundedBlock,
    renderAgentsFileContent,
    renderOpenCodeCommandContent,
    renderSkillContent,
    upsertBoundedBlock,
    getDelegateContent,
    loadProjectModelConfig: ctx.loadProjectModelConfig,
    getRuntimeModelOverride: ctx.getRuntimeModelOverride,
    resolveRuntimeAgentModel: ctx.resolveRuntimeAgentModel,
  };
  return {
    ...ctx,
    cwd: workspaceRoot,
    planningDir: state.dir,
    stateDirName: state.name,
    adapters: createAdapterRegistry(adapterContext),
  };
}

function validateKindContract(adapter, cwd) {
  if (!adapter.subagentFiles) return;
  if (adapter.kind === 'native_capable') {
    const missing = adapter.subagentFiles
      .map(f => join(cwd, f))
      .filter(p => !existsSync(p));
    if (missing.length > 0) {
      console.warn(
        `[WARN] ${adapter.name} adapter (kind=native_capable) missing expected subagent files:\n` +
        missing.map(p => `  - ${p}`).join('\n')
      );
    }
  } else if (adapter.kind === 'governance_only') {
    const unexpected = adapter.subagentFiles
      .map(f => join(cwd, f))
      .filter(p => existsSync(p));
    if (unexpected.length > 0) {
      console.warn(
        `[WARN] ${adapter.name} adapter (kind=governance_only) unexpectedly generated subagent files:\n` +
        unexpected.map(p => `  - ${p}`).join('\n')
      );
    }
  }
}

function preflightInitState(ctx, { isAuto, preselectedConfig = null }) {
  const { planningDir, stateDirName } = ctx;
  assertSafeGitignoreTarget(ctx.cwd);
  validateTemplateSources(ctx);
  const hasGeneratedTemplateState = existsSync(join(planningDir, 'templates'))
    || existsSync(join(planningDir, 'generation-manifest.json'));
  const templatePlan = existsSync(planningDir) && hasGeneratedTemplateState
    ? planTemplateRefresh(ctx)
    : null;
  const selectedConfig = readSelectedConfig({ planningDir, isAuto, preselectedConfig });
  preflightCommitDocsOwnership(ctx.cwd, stateDirName, selectedConfig);
  return templatePlan;
}

function planBriefImport({ cwd, planningDir, stateDirName }, source, isMigration) {
  const relativePath = `${stateDirName}/PROJECT_BRIEF.md`;
  const destination = join(planningDir, 'PROJECT_BRIEF.md');
  const stat = lstatSync(destination, { throwIfNoEntry: false });
  if (!stat) return { destination };
  // cpSync preserves a source symlink. Allow a repeat only as a no-op when
  // it still resolves to the same file. Never write through a linked brief.
  if (existsSync(destination) && isSameFile(source, destination)) return { skip: 'same file' };
  if (!stat.isFile()) throw new Error(`Refusing --brief: ${relativePath} must be a regular file.`);
  const currentHash = fileHash(destination);
  const sourceHash = fileHash(source);
  if (currentHash === sourceHash) return { skip: 'identical contents' };
  if (!isMigration) {
    throw new Error(`Refusing to overwrite ${relativePath}. Omit --brief to keep your edits or move the file aside before importing.`);
  }

  // A legacy import can replace the moved brief. Its rollback journal is
  // temporary, so retain a verified original even when migration succeeds.
  const backup = planFileRecovery({
    workspaceRoot: cwd, planningDir, stateDirName, relativePath, absolutePath: destination, currentHash, sourceHash,
  });
  return { destination, backup, currentHash };
}

function validateMigrationDestinations({ cwd, planningDir, briefSource }) {
  const directories = new Set(['phases', 'research', 'templates', 'templates/roles', 'bin', ...WORK_STRUCTURE_DIRECTORIES]);
  const files = ['config.json', 'generation-manifest.json', 'migration-receipt.json', ...WORK_STRUCTURE_FILES];
  if (briefSource) files.push('PROJECT_BRIEF.md');
  // The brief is copied after the rename, so a source inside the moved tree would be gone by then.
  if (briefSource && pathIsStrictlyInside(realpathSync(planningDir), realpathSync(briefSource))) {
    const displayBrief = relative(cwd, briefSource).split(sep).join('/');
    const displayPlanning = relative(cwd, planningDir).split(sep).join('/');
    throw new Error(`Refusing migration: --brief ${displayBrief} is inside ${displayPlanning}/, which the migration moves. Move the brief outside ${displayPlanning}/ and retry; nothing was moved.`);
  }

  const targets = [
    ...Array.from(directories, (path) => ({ path: join(planningDir, path), directory: true })),
    ...files.map((path) => ({ path: join(planningDir, path), directory: false })),
    { path: getWorkPaths(cwd).rootGoal, directory: false },
  ];
  for (const target of targets) {
    const parts = relative(cwd, target.path).split(sep);
    let currentPath = cwd;
    for (const [index, part] of parts.entries()) {
      currentPath = join(currentPath, part);
      const stat = lstatSync(currentPath, { throwIfNoEntry: false });
      if (!stat) break;

      const directory = index < parts.length - 1 || target.directory;
      if (directory ? stat.isDirectory() : stat.isFile()) continue;

      const displayPath = parts.slice(0, index + 1).join('/');
      const required = directory ? 'a directory' : 'a regular file';
      throw new Error(`Refusing migration: ${displayPath} must be ${required}. Move it aside and retry; nothing was moved.`);
    }
  }
}

/**
 * Read-only parity check for the repair command health would advertise for a
 * missing native runtime target. This deliberately follows the same init
 * ownership/template/config preflight without applying recovery or writing
 * generated bytes.
 */
export function preflightLocalInitRepair(ctx, runtime) {
  try {
    const state = resolveStateDir(ctx.cwd);
    const gate = stateAuthorityGate(state);
    if (!gate.allowed) throw new Error(gate.message);
    const initCtx = contextAtWorkspaceRoot(ctx, ctx.cwd);
    preflightInitState(initCtx, { isAuto: false });
    const targets = getLocalAdapterTargets(initCtx.adapters, initCtx.workflows, [runtime]);
    planAdapterGeneration({
      cwd: initCtx.cwd,
      planningDir: initCtx.planningDir,
      targets,
      manifest: readManifest(initCtx.planningDir),
      stateDirName: initCtx.stateDirName,
    });
    preflightPlanningCliHelpersReadOnly(initCtx);
    return { ok: true, reason: null };
  } catch (error) {
    return { ok: false, reason: String(error?.message || error) };
  }
}

function resolveUpdatePlatforms(manifest, adapters) {
  if (Array.isArray(manifest?.adapterSelection)) {
    return manifest.adapterSelection.filter((name) => typeof name === 'string');
  }
  const manifestPlatforms = [...new Set(Object.values(manifest?.adapterFiles ?? {})
    .map((entry) => entry && typeof entry === 'object' ? entry.adapter : null)
    .filter((name) => typeof name === 'string'))];
  return manifestPlatforms.length > 0 ? manifestPlatforms : detectPlatforms(adapters);
}

/**
 * Read-only structural preflight for repository update repair guidance. Missing
 * native targets are allowed here because health orders their init repair
 * before plain update; every other ownership/provenance/template blocker is
 * checked against the same update planner used by the mutator.
 */
export function preflightLocalUpdateRepair(ctx) {
  try {
    const state = resolveStateDir(ctx.cwd);
    const gate = stateAuthorityGate(state);
    if (!gate.allowed) throw new Error(gate.message);
    const updateCtx = contextAtWorkspaceRoot(ctx, ctx.cwd);
    const { planningDir, stateDirName } = updateCtx;
    const existingManifest = readManifest(planningDir);
    let effectiveManifest = existingManifest;
    let replacementHashes = null;
    const historicalBridge = bridgeHistoricalAdapterOwnership({
      cwd: updateCtx.cwd,
      manifest: existingManifest,
      stateDirName,
    });
    if (historicalBridge) {
      effectiveManifest = historicalBridge.manifest;
      replacementHashes = historicalBridge.replacementHashes;
    }
    const platforms = resolveUpdatePlatforms(effectiveManifest, updateCtx.adapters);
    const adaptersToUpdate = resolveAdapters(updateCtx.adapters, platforms);
    const writerPlatforms = [...new Set([...platforms, ...adaptersToUpdate.map((adapter) => adapter.name)])];
    const targets = getLocalAdapterTargets(updateCtx.adapters, updateCtx.workflows, writerPlatforms);

    if (existsSync(planningDir)) {
      validateTemplateOwnership(planningDir);
      planTemplateRefresh({ ...updateCtx, isDry: true });
    }
    planAdapterGeneration({
      cwd: updateCtx.cwd,
      planningDir,
      targets,
      manifest: effectiveManifest,
      stateDirName,
      requireManifest: existsSync(planningDir),
      // A preceding init repair may be the step that restores these. Keep the
      // structural/provenance checks exact without rejecting that valid chain.
      requireExistingNativeTargets: false,
      replacementHashes,
    });
    preflightPlanningCliHelpersReadOnly(updateCtx);
    return { ok: true, reason: null };
  } catch (error) {
    return { ok: false, reason: String(error?.message || error) };
  }
}

function checkMigrationRecovery(state, recovery, { wantsMigration = false, init = false } = {}) {
  const directories = listMigrationRecoveryDirectories(state.root);
  if (directories === null) return { error: `${migrationRecoveryListingError(state.root)} No files were written.` };
  const repairHistoricalMove = init && recovery.historicalRepair;
  if (wantsMigration && !repairHistoricalMove) {
    const { action } = decideMigrationRecovery(state, recovery, directories);
    if (action === 'refuse') return { error: MIGRATION_RECOVERY_REFUSAL };
    if (action !== 'proceed') return { action };
  } else if (recovery.pending && !repairHistoricalMove) {
    return { error: MIGRATION_RECOVERY_REFUSAL };
  }
  if (directories.length > 0) {
    console.error(`WARNING: Retained migration recovery directories: ${directories.join(', ')}. Run \`npx -y workspine health\` for details.`);
  }
  return { action: 'proceed' };
}

const setupPaths = (stateDirName) => ['.agents', '.claude', '.codex', '.opencode', '.github', 'AGENTS.md', stateDirName, '.gitignore', 'goal.md'];

// Only paths this setup created go into the commit line: a folder that was
// there before can hold private files such as .claude/settings.local.json.
function printSetupCommit({ cwd, stateDirName }, existedBefore, { commitDocs }) {
  const present = setupPaths(stateDirName).filter((path) => existsSync(join(cwd, path)));
  const created = present.filter((path) => !existedBefore.has(path) && !(path === stateDirName && commitDocs === false));
  const older = present.filter((path) => existedBefore.has(path));
  if (created.length > 0) console.log(`New paths, commit with: git add ${created.join(' ')} && git commit -m "Set up Workspine"`);
  if (older.length > 0) console.log(`Already there before setup, check with git status: ${older.join(' ')}`);
}

export function createCmdInit(ctx) {
  return async function cmdInit(...initArgs) {
    // A15-44: fail before any write when a flag is unknown, duplicated, or missing its value.
    const flagError = validateCommandShape('init', initArgs);
    if (flagError) {
      console.error(`ERROR: ${flagError}`);
      process.exitCode = 1;
      return;
    }
    const workspace = resolveWorkspaceContext(initArgs, { cwd: ctx.cwd });
    if (workspace.invalid) {
      console.error(`ERROR: ${workspace.error}`);
      process.exitCode = 1;
      return;
    }
    const normalizedArgs = workspace.args;
    let initCtx = contextAtWorkspaceRoot(ctx, workspace.workspaceRoot);
    const existedBefore = new Set(setupPaths(initCtx.stateDirName ?? '.work').filter((path) => existsSync(join(initCtx.cwd, path))));

    const invokedAsFlag = parseFlagValue(normalizedArgs, '--invoked-as');
    const invokedAs = invokedAsFlag.invalid || !invokedAsFlag.value ? 'init' : invokedAsFlag.value;
    console.log(`workspine ${invokedAs} - setting up your workspace\n`);

    const isAuto = parseAutoFlag(normalizedArgs);
    const wantsMigration = normalizedArgs.includes('--migrate');
    const toolsFlag = parseFlagValue(normalizedArgs, '--tools');
    const briefFlag = parseFlagValue(normalizedArgs, '--brief');
    let briefSource = null;

    if (toolsFlag.invalid) {
      console.error('ERROR: --tools requires a value. Example: npx -y workspine init --tools claude');
      process.exitCode = 1;
      return;
    }

    if (briefFlag.invalid) {
      console.error('ERROR: --brief requires a file path. Example: npx -y workspine init --brief project-idea.md');
      process.exitCode = 1;
      return;
    }

    if (briefFlag.value) {
      briefSource = isAbsolute(briefFlag.value) ? briefFlag.value : join(initCtx.cwd, briefFlag.value);
      const briefStat = statSync(briefSource, { throwIfNoEntry: false });
      if (!briefStat) {
        console.error(`ERROR: Brief file not found: ${briefFlag.value}`);
        process.exitCode = 1;
        return;
      }
      if (!briefStat.isFile()) {
        const directoryDetail = briefStat.isDirectory() ? ', not a directory' : '';
        console.error(`ERROR: Refusing --brief ${briefFlag.value}: it must be a regular file${directoryDetail}. Nothing was moved or written.`);
        process.exitCode = 1;
        return;
      }
    }

    const parsedTools = parseToolsFlag(normalizedArgs);
    if (isAuto && parsedTools.length === 0) {
      console.error('ERROR: --auto requires --tools <platform>. Example: npx -y workspine init --auto --tools claude');
      process.exitCode = 1;
      return;
    }

    let state = resolveStateDir(initCtx.cwd);
    let recovery = inspectMigrationRecovery(state);
    const { action, error: recoveryError } = checkMigrationRecovery(state, recovery, { wantsMigration, init: true });
    if (recoveryError) {
      console.error(`ERROR: ${recoveryError}`);
      process.exitCode = 1;
      return;
    }
    if (action === 'resume') {
      try {
        restoreInterruptedMigration(state, recovery);
        state = resolveStateDir(initCtx.cwd);
        recovery = inspectMigrationRecovery(state);
      } catch (error) {
        console.error(`ERROR: Could not restore the interrupted migration: ${String(error?.message ?? error)}`);
        process.exitCode = 1;
        return;
      }
    }
    const promptApi = ctx.initPromptApi || createInitPromptApi();
    const resolveSession = async (planningDir) => {
      const session = await resolveInteractiveInitSession({ ctx: initCtx, promptApi, parsedTools, isAuto });
      if (session.config || isAuto || !process.stdin.isTTY || existsSync(join(planningDir, 'config.json'))) {
        return session;
      }

      // Explicit --tools skips the wizard. Get the tracking choice before
      // preflight or a legacy move can act on the defaults.
      const config = typeof promptApi.promptForConfig === 'function'
        ? await promptApi.promptForConfig(initCtx.cwd)
        : buildDefaultConfig({ autoAdvance: false });
      if (!config) throw new Error('Initialization cancelled');
      return { ...session, config };
    };
    let interactiveSession;
    let migrationWrites;
    let migration;

    if (state.status === 'legacy_migratable') {
      let approved = wantsMigration;
      if (!approved && !isAuto && process.stdin.isTTY) {
        approved = await promptApi.confirmLegacyMigration({ command: MIGRATION_COMMAND });
      }
      if (!approved) {
        console.error(`ERROR: ${stateAuthorityGate(state).message}`);
        process.exitCode = 1;
        return;
      }
      interactiveSession = await resolveSession(state.legacyDir);
      try {
        // Validate the existing bytes before moving them. Keep stateDirName at
        // .work so generated content and tracking policy use the destination.
        // Init revalidates after the rename before applying the refresh plan.
        const legacyCtx = { ...initCtx, planningDir: state.legacyDir };
        preflightInitState(
          legacyCtx,
          { isAuto, preselectedConfig: interactiveSession.config },
        );
        const migrationAdapterTargets = getLocalAdapterTargets(
          initCtx.adapters,
          initCtx.workflows,
          interactiveSession.adapterTargets,
        );
        planAdapterGeneration({
          cwd: initCtx.cwd,
          planningDir: state.legacyDir,
          targets: migrationAdapterTargets,
          manifest: readManifest(state.legacyDir),
          stateDirName: initCtx.stateDirName,
        });
        preflightPlanningCliHelpersReadOnly(legacyCtx);
        validateMigrationDestinations({ ...legacyCtx, briefSource });
        migrationWrites = createMigrationWriteJournal(initCtx.cwd, writeFileAtomic);
        migration = migrateLegacyState(initCtx.cwd, {
          retryMarker: recovery.retryMarker,
          prepare(path, receipt) {
            migrationWrites.preflight(path);
            migrationWrites.attach(receipt);
          },
        });
      } catch (error) {
        console.error(`ERROR: Legacy state migration failed: ${String(error?.message ?? error)}`);
        process.exitCode = 1;
        return;
      }
    } else {
      const gate = stateAuthorityGate(state);
      if (!gate.allowed) {
        console.error(`ERROR: ${gate.message}`);
        process.exitCode = 1;
        return;
      }
    }

    let initializedConfig;
    try {
      if (migration) {
        initCtx = contextAtWorkspaceRoot(initCtx, initCtx.cwd);
        state = resolveStateDir(initCtx.cwd);
        const gate = stateAuthorityGate(state);
        if (!gate.allowed || state.status !== 'current') {
          throw new Error(`Migration did not establish an active .work/ root${gate.message ? `: ${gate.message}` : '.'}`);
        }
      }
      interactiveSession ??= await resolveSession(initCtx.planningDir);
      const initialize = () => initializeWorkspace(initCtx, {
        interactiveSession, isAuto, briefSource, isMigration: Boolean(migration), state, recovery,
      });
      const selectedConfig = await (migration ? migrationWrites.run(initialize) : initialize());
      migrationWrites?.syncWrittenFiles();
      migration?.complete();
      initializedConfig = selectedConfig;
    } catch (error) {
      if (!migration) throw error;
      console.error(`ERROR: Legacy state migration failed: ${String(error?.message ?? error)}`);
      process.exitCode = 1;
      try {
        migration.rollback(migrationWrites.restore);
      } catch (rollbackError) {
        console.error(`ERROR: Migration rollback failed: ${String(rollbackError?.message ?? rollbackError)}`);
        try {
          migrationWrites.retain(error, rollbackError);
        } catch (noteError) {
          console.error(`ERROR: Could not write the migration recovery note: ${String(noteError?.message ?? noteError)}`);
        }
        if (migrationWrites.recoveryDirectory) {
          console.error(`Migration recovery files are in ${migrationWrites.recoveryDirectory}`);
        }
        return;
      }
      console.error('Restored .planning/. Resolve the error and retry migration.');
    }

    if (migration) {
      try {
        if (initializedConfig) {
          syncMigrationDirectory(state.dir);
          migrationWrites.finish();
        } else {
          migrationWrites.discard();
        }
      } catch (error) {
        console.error(`WARNING: Could not finalize migration recovery files in ${migrationWrites.recoveryDirectory}: ${String(error?.message ?? error)}`);
      }
      try {
        migration.releasePendingRecord();
      } catch (error) {
        console.error(`ERROR: Could not remove the pending migration record: ${String(error?.message ?? error)}. Run \`npx -y workspine health\` for details.`);
        process.exitCode = 1;
        return;
      }
    }

    if (initializedConfig) {
      if (migration) reportMigrationOriginals(initCtx.cwd);
      printInitializationSuccess(initializedConfig, interactiveSession, () => printSetupCommit(initCtx, existedBefore, initializedConfig));
    }
  };

  function initializeWorkspace(initCtx, { interactiveSession, isAuto, briefSource, isMigration, state, recovery }) {
    const { planningDir, stateDirName } = initCtx;

    const existed = existsSync(planningDir);
    // Existing state is consumer data. Validate template ownership and tracking
    // policy before mkdir/config/generated-surface writes can change anything.
    let templatePlan;
    try {
      templatePlan = preflightInitState(initCtx, {
        isAuto,
        preselectedConfig: interactiveSession.config,
      });
    } catch (error) {
      if (isMigration) throw error;
      console.error(`ERROR: ${error.message}`);
      process.exitCode = 1;
      return false;
    }
    const initAdapterTargets = getLocalAdapterTargets(
      initCtx.adapters,
      initCtx.workflows,
      interactiveSession.adapterTargets,
    );
    let adapterPlan;
    let helperPlan;
    let briefPlan;
    try {
      adapterPlan = planAdapterGeneration({
        cwd: initCtx.cwd,
        planningDir,
        targets: initAdapterTargets,
        manifest: readManifest(planningDir),
        stateDirName,
      });
      if (!existed) preflightFreshWrites(initCtx, initAdapterTargets, interactiveSession.config);
      else if (initAdapterTargets.length) {
        requireWriteAccess(planningDir, `${stateDirName}/generation-manifest.json`, constants.W_OK | constants.X_OK);
      }
      if (briefSource) {
        briefPlan = planBriefImport(initCtx, briefSource, isMigration);
        if (briefPlan.backup) adapterPlan.changes.push(briefPlan.backup);
      }
      helperPlan = preflightPlanningCliHelpersReadOnly(initCtx, { checkWriteAccess: true });
      adapterPlan.changes.push(...helperPlan.changes);
      if (briefPlan && !briefPlan.skip) {
        if (!readSelectedConfig({ planningDir, isAuto, preselectedConfig: interactiveSession.config }).commitDocs) {
          const briefPath = `${stateDirName}/PROJECT_BRIEF.md`;
          const isUnignored = () => spawnSync('git', ['check-ignore', '--quiet', '--no-index', '--', briefPath], {
            cwd: initCtx.cwd, windowsHide: true,
          }).status === 1;
          if (isUnignored()) {
            ensureGitignoreEntry(initCtx.cwd, `${stateDirName}/`, `  - ensured ${stateDirName}/ is gitignored`, { append: true });
          }
          if (isUnignored()) {
            throw new Error(`Refusing --brief: Git does not ignore ${briefPath}. Repair the ignore rules before importing a local brief.`);
          }
        }
      }
      recordHistoricalMigrationCompletion(planningDir, recovery);
      clearStaleMigrationRecord(state, recovery);
      applyAdapterRecovery(adapterPlan);
    } catch (error) {
      if (isMigration || String(error?.message || error).startsWith('Refusing to write generated runtime helper')) {
        throw error;
      }
      console.error(`ERROR: ${error.message}`);
      process.exitCode = 1;
      return false;
    }
    mkdirSync(join(planningDir, 'phases'), { recursive: true });
    mkdirSync(join(planningDir, 'research'), { recursive: true });
    console.log(existed
      ? `  - ${stateDirName}/ already exists (ensured subdirectories)`
      : `  - created ${stateDirName}/ directory structure`);

    installProjectTemplates(initCtx);
    if (templatePlan) applyTemplateRefresh(templatePlan);
    ensureConfig({
      cwd: initCtx.cwd,
      planningDir,
      isAuto,
      preselectedConfig: interactiveSession.config,
      stateDirName,
    });
    // Apply the same defaults to persisted partial configs as preflight does.
    const selectedConfig = readSelectedConfig({ planningDir, isAuto, preselectedConfig: null });
    if (!selectedConfig.commitDocs) {
      ensureGitignoreEntry(initCtx.cwd, `${stateDirName}/`, `  - ensured ${stateDirName}/ is gitignored`);
    }
    ensureGitignoreEntry(initCtx.cwd, `${stateDirName}/.local/`, `  - ensured ${stateDirName}/.local/ is gitignored`);
    if (!existed) {
      // Keep shebangs runnable even when Git checks out other text as CRLF.
      const attributes = ['gsdd', 'gsdd.mjs', 'gsdd.ps1'].map((name) => `/bin/${name} text eol=lf\n`);
      writeFileSync(join(planningDir, '.gitattributes'), attributes.join(''), { flag: 'wx' });
    }

    if (briefPlan?.skip) {
      console.log(`  - project brief is already ${stateDirName}/PROJECT_BRIEF.md (${briefPlan.skip}; not copied)`);
    } else if (briefPlan) {
      if (briefPlan.backup) {
        if (fileHash(briefPlan.destination) !== briefPlan.currentHash) throw new Error('Project brief changed since preflight.');
        console.log(`  - saved previous brief to ${briefPlan.backup.recovery.relativeBytes}`);
      }
      cpSync(briefSource, briefPlan.destination, { force: Boolean(briefPlan.backup), errorOnExist: true });
      console.log(`  - copied project brief to ${stateDirName}/PROJECT_BRIEF.md`);
    }

    generateOpenStandardSkills(initCtx.cwd, initCtx.workflows, { stateDirName });
    console.log('  - generated open-standard skills (.agents/skills/work-*)');

    const continuity = ensureWorkStructure(initCtx.cwd, {
      rebuildIndex: !existed,
    });
    if (continuity.created.length > 0) {
      console.log(`  - ensured ${stateDirName} continuity structure`);
    }

    for (const adapter of resolveAdapters(initCtx.adapters, interactiveSession.adapterTargets)) {
      adapter.generate();
      validateKindContract(adapter, initCtx.cwd);
      console.log(`  - ${adapter.summary('generated')}`);
    }

    publishPlanningCliHelpers(initCtx, helperPlan, (runtimeHelperPaths) => buildManifest({
      planningDir,
      frameworkVersion: ctx.frameworkVersion,
      runtimeHelperPaths,
      templateOwnership: templatePlan?.ownership ?? explicitTemplateOwnership(initCtx),
      adapterOwnership: buildAdapterOwnership({
        cwd: initCtx.cwd,
        planningDir,
        targets: initAdapterTargets,
        existingManifest: readManifest(planningDir),
        selectedPlatforms: interactiveSession.adapterTargets,
      }),
      adapterInventory: getLocalAdapterInventory(initCtx.adapters, initCtx.workflows),
    }));
    if (recovery.historicalRepair) recordHistoricalMigrationCompletion(planningDir, { receipt: 'historical' });
    console.log(`  - generated local workflow helpers (${stateDirName}/bin/gsdd*)`);
    console.log('  - wrote generation manifest');
    return selectedConfig;
  }

  function printInitializationSuccess(selectedConfig, interactiveSession, printCommit) {
    console.log('\n\x1B[1m\x1B[32m✓ Workspine initialized.\x1B[0m');
    printInitSummary(selectedConfig);
    console.log('Start with one small planned change:\n');
    console.log('Lane: brownfield-change via work-plan for bounded multi-step work without a roadmap; work-quick for tiny changes; existing roadmaps keep phase planning.');
    printPostInitRouting(interactiveSession.selectedRuntimes);
    console.log(`After owner approval: ${workflowId('execute')} -> ${workflowId('verify')}.`);
    console.log(`${workflowId('quick')} is the lighter shortcut; ${workflowId('new-project')} is for fuzzy or broader scope.`);
    printCommit();
    console.log('\nSetup complete — this session will now exit.');
  }
}

export function createCmdUpdate(ctx) {
  return function cmdUpdate(...updateArgs) {
    // A15-44: fail before any write when a flag is unknown, duplicated, or value-less.
    const flagError = validateCommandShape('update', updateArgs);
    if (flagError) {
      console.error(`ERROR: ${flagError}`);
      process.exitCode = 1;
      return;
    }
    const state = resolveStateDir(ctx.cwd);
    const isDry = updateArgs.includes('--dry-run') || updateArgs.includes('--dry');
    const recovery = inspectMigrationRecovery(state);
    const refusal = checkMigrationRecovery(state, recovery).error ?? stateAuthorityGate(state).message;
    if (refusal) {
      console.error(`ERROR: ${refusal}`);
      printRepoUpdateBoundary(ctx, { failed: true });
      process.exitCode = 1;
      return;
    }
    // Ordinary update is the one manifest-owned reconciliation route. Selectors were an unsafe
    // partial-update escape hatch: templates, helpers, skills, and every owned adapter move
    // together through the existing preflight/writer seams.
    const doTemplates = true;
    const { planningDir, stateDirName } = ctx;

    if (isDry) console.log('Workspine repository update (dry run)\n');

    const existingManifest = readManifest(planningDir);
    let effectiveManifest = existingManifest;
    let replacementHashes = null;
    let historicalPruningPlan = null;
    try {
      const historicalBridge = bridgeHistoricalAdapterOwnership({
        cwd: ctx.cwd,
        manifest: existingManifest,
        stateDirName,
      });
      if (historicalBridge) {
        effectiveManifest = historicalBridge.manifest;
        replacementHashes = historicalBridge.replacementHashes;
        historicalPruningPlan = historicalBridge.pruningPlan;
        console.log(`  - recognized ${historicalBridge.profileId} ownership; bridging generated surfaces safely`);
      }
    } catch (error) {
      console.error(`ERROR: ${error.message}`);
      if (!isDry) printRepoUpdateBoundary(ctx, { failed: true });
      process.exitCode = 1;
      return;
    }
    const platforms = resolveUpdatePlatforms(effectiveManifest, ctx.adapters);
    const adaptersToUpdate = resolveAdapters(ctx.adapters, platforms);
    const writerPlatforms = [...new Set([...platforms, ...adaptersToUpdate.map((adapter) => adapter.name)])];
    const localAdapterTargets = getLocalAdapterTargets(ctx.adapters, ctx.workflows, writerPlatforms);

    // Agent markers can belong to a project that has never used Workspine.
    // Never generate project files without a workspace to record ownership.
    if (state.status === 'fresh' && localAdapterTargets.length > 0) {
      if (platforms.length || hasGeneratedOpenStandardSkills(ctx.cwd)) {
        console.error('ERROR: Workspine is not initialized. Run `npx -y workspine setup` first.');
        process.exitCode = 1;
      } else {
        const globalTargets = getGlobalReconciliationTargets({
          roots: resolveGlobalInstallRoots(ctx.globalInstallRootOptions),
          ctx,
        });
        if (globalTargets.length > 0) {
          console.log(`No repo-local Workspine setup in this folder; found a global install (${globalTargets.join(', ')}).`);
          console.log(`Run: npx -y workspine@latest update --global${isDry ? ' --dry-run' : ''}`);
        } else {
          console.log('  - no adapters found to update. Run `npx -y workspine setup` first.');
        }
        if (isDry) console.log('Dry run complete. No files were written.');
      }
      return;
    }
    if (state.status === 'current' && existingManifest && !existsSync(join(planningDir, 'config.json'))) {
      console.error(`ERROR: ${stateDirName}/config.json missing. ${MISSING_CONFIG_REPAIR}`);
      process.exitCode = 1;
      return;
    }

    let updated = false;
    let helperPlan;

    let templateOwnership = null;
    try {
      if (doTemplates && existsSync(planningDir)) {
        // Validate ownership before any template refresh bytes are changed.
        validateTemplateOwnership(planningDir);
      } else if (!doTemplates && existsSync(planningDir)) {
        // Updating helpers/adapters may write a new manifest: require valid
        // prior template ownership before any unrelated generated surface.
        validateTemplateOwnership(planningDir);
      }
      const adapterPlan = planAdapterGeneration({
        cwd: ctx.cwd,
        planningDir,
        targets: localAdapterTargets,
        manifest: effectiveManifest,
        stateDirName,
        requireManifest: existsSync(planningDir),
        requireExistingNativeTargets: true,
        replacementHashes,
      });
      const templatePlan = doTemplates && existsSync(planningDir)
        ? planTemplateRefresh({ ...ctx, isDry })
        : null;
      helperPlan = preflightPlanningCliHelpersReadOnly(ctx, { checkWriteAccess: !isDry });
      adapterPlan.changes.push(...helperPlan.changes);
      if (!isDry) {
        recordHistoricalMigrationCompletion(planningDir, recovery);
        clearStaleMigrationRecord(state, recovery);
        applyAdapterRecovery(adapterPlan);
      }
      if (templatePlan) templateOwnership = applyTemplateRefresh(templatePlan, { isDry });
    } catch (error) {
      if (String(error?.message || error).startsWith('Refusing to write generated runtime helper')) {
        throw error;
      }
      console.error(`ERROR: ${error.message}`);
      if (!isDry) printRepoUpdateBoundary(ctx, { failed: true });
      process.exitCode = 1;
      return;
    }
    if (doTemplates && existsSync(planningDir)) {
      updated = true;
    }

    if (platforms.length > 0 || existsSync(planningDir) || hasGeneratedOpenStandardSkills(ctx.cwd)) {
      if (isDry) {
        console.log('  - would update open-standard skills (.agents/skills/work-*)');
      } else {
        generateOpenStandardSkills(ctx.cwd, ctx.workflows, { stateDirName });
      }
      updated = true;
    }

    const updateHelpers = existsSync(planningDir);
    if (updateHelpers && isDry) {
      console.log(`  - would update local workflow helpers (${stateDirName}/bin/gsdd*)`);
    }

    for (const adapter of adaptersToUpdate) {
      if (isDry) {
        console.log(`  - would update ${adapter.name} adapter`);
      } else {
        const changed = adapter.generate();
        validateKindContract(adapter, ctx.cwd);
        if (changed !== false) console.log(`  - ${adapter.summary('updated')}`);
      }
      updated = true;
    }

    if (!updated && !updateHelpers) {
      console.log('  - no adapters found to update (run `npx -y workspine init` first; globally installed users can run `workspine init`)');
      if (isDry) console.log('\nDry run complete. No files were written.\n');
      else printRepoUpdateBoundary(ctx);
    } else if (isDry) {
      const configDiff = describeKeptConfigDiff(planningDir, stateDirName);
      if (configDiff) console.log(`  - ${configDiff}`);
      console.log('\nDry run complete. No files were written.\n');
    } else {
      if (updateHelpers) {
        publishPlanningCliHelpers(ctx, helperPlan, (runtimeHelperPaths) => buildUpdateManifest({
          planningDir,
          frameworkVersion: ctx.frameworkVersion,
          updateTemplates: doTemplates,
          runtimeHelperPaths,
          templateOwnership,
          adapterOwnership: buildAdapterOwnership({
            cwd: ctx.cwd,
            planningDir,
            targets: localAdapterTargets,
            existingManifest,
            selectedPlatforms: platforms,
          }),
          adapterInventory: getLocalAdapterInventory(ctx.adapters, ctx.workflows),
        }), historicalPruningPlan);
      }
      const configDiff = describeKeptConfigDiff(planningDir, stateDirName);
      if (configDiff) console.log(`  - ${configDiff}`);
      printRepoUpdateBoundary(ctx);
    }
  };
}

function hasGeneratedOpenStandardSkills(cwd) {
  const skillsDir = join(cwd, '.agents', 'skills');
  if (!existsSync(skillsDir)) return false;

  try {
    return readdirSync(skillsDir, { withFileTypes: true }).some((entry) =>
      entry.isDirectory() &&
      entry.name.startsWith('work-') &&
      existsSync(join(skillsDir, entry.name, 'SKILL.md'))
    );
  } catch {
    return false;
  }
}

function generateOpenStandardSkills(cwd, workflows, { stateDirName = '.work' } = {}) {
  for (const workflow of workflows) {
    const dir = join(cwd, '.agents', 'skills', workflow.name);
    mkdirSync(dir, { recursive: true });
    writeGeneratedText(join(dir, 'SKILL.md'), renderSkillContent(workflow, { stateDirName }));
  }
}

// Publish helpers last. Until the manifest is saved, a new helper would look
// like a consumer file on retry. Only undo our own unchanged exclusive creates.
function publishPlanningCliHelpers(ctx, helperPlan, makeManifest, historicalPruningPlan) {
  const created = [];
  try {
    const generation = generatePlanningCliHelpers(ctx, helperPlan, created);
    const manifest = makeManifest(generation.runtimeHelperPaths);
    if (!manifest) return;
    if (historicalPruningPlan) applyHistoricalAdapterPruning(historicalPruningPlan);
    removeUnchangedRuntimeHelpers(ctx.planningDir, generation.obsoleteRuntimeHelpers);
    writeManifest(ctx.planningDir, manifest);
  } catch (error) {
    removeUnchangedRuntimeHelpers(ctx.planningDir, created, 'unrecorded');
    throw error;
  }
}

function generatePlanningCliHelpers({ packageName, packageVersion, planningDir, stateDirName = '.work' }, helperPlan, created) {
  const entries = buildPlanningCliHelperEntries({
    packageName,
    packageVersion,
    stateDirName,
  });
  const runtimeContext = managedRuntimeContext(planningDir);
  const obsoleteRuntimeHelpers = planObsoleteRuntimeHelperCleanup(planningDir, entries, runtimeContext);
  const preflight = preflightGeneratedRuntimeHelperTargets(planningDir, entries, runtimeContext);

  for (const { entry, absolutePath } of preflight.targets) {
    const currentContext = managedRuntimeContext(planningDir);
    assertSameManagedRuntimeRoots(preflight.runtimeContext, currentContext);
    // Best effort only: portable Node cannot close a hostile replacement race after this check.
    assertSafeGeneratedRuntimeHelperTarget(currentContext, absolutePath, entry.relativePath, false);
    const previousHash = helperPlan.existing.get(entry.relativePath);
    if (previousHash && fileHash(absolutePath) !== previousHash) {
      refuseGeneratedRuntimeHelperWrite(entry.relativePath, 'file changed since preflight');
    }
    writeGeneratedText(absolutePath, entry.content, { flag: previousHash ? 'w' : 'wx' });
    try {
      // chmod requires ownership even when the requested mode is unchanged.
      if (!absolutePath.endsWith('.cmd') && (lstatSync(absolutePath).mode & 0o7777) !== 0o755) {
        chmodSync(absolutePath, 0o755);
      }
    } finally {
      // chmod changes ctime, which is part of the identity checked on cleanup.
      if (!previousHash) created.push({
        relativePath: entry.relativePath,
        absolutePath,
        expectedHash: createHash('sha256').update(entry.content).digest('hex'),
        realTarget: realpathSync(absolutePath),
        identity: fileIdentity(lstatSync(absolutePath)),
      });
    }
  }

  return {
    runtimeHelperPaths: entries.map((entry) => entry.relativePath),
    obsoleteRuntimeHelpers,
  };
}

function pathIsStrictlyInside(root, target) {
  const pathWithinRoot = relative(root, target);
  return pathWithinRoot !== ''
    && pathWithinRoot !== '..'
    && !pathWithinRoot.startsWith(`..${sep}`)
    && !isAbsolute(pathWithinRoot);
}

function managedRuntimeContext(planningDir) {
  const planningRoot = resolve(planningDir);
  const runtimeRoot = resolve(planningDir, 'bin');
  const realPlanningRoot = realpathSync(planningRoot);
  const planningRootIdentity = directoryIdentity(lstatSync(realPlanningRoot));

  let runtimeStat;
  try {
    runtimeStat = lstatSync(runtimeRoot);
  } catch (error) {
    if (error?.code === 'ENOENT') {
      return { runtimeRoot, realPlanningRoot, realRuntimeRoot: null, planningRootIdentity, runtimeRootIdentity: null };
    }
    throw error;
  }

  if (runtimeStat.isSymbolicLink() || !runtimeStat.isDirectory()) {
    throw new Error('Refusing to write generated runtime helpers: bin/ must be a real directory inside the planning root.');
  }

  const realRuntimeRoot = realpathSync(runtimeRoot);
  if (!pathIsStrictlyInside(realPlanningRoot, realRuntimeRoot)) {
    throw new Error('Refusing to write generated runtime helpers: bin/ resolves outside the planning root.');
  }

  return {
    runtimeRoot,
    realPlanningRoot,
    realRuntimeRoot,
    planningRootIdentity,
    runtimeRootIdentity: directoryIdentity(runtimeStat),
  };
}

function requireWriteAccess(path, displayPath, mode) {
  try {
    accessSync(path, mode);
  } catch (error) {
    throw new Error(`${error.code}: cannot write ${displayPath}. Restore write access and retry.`, { cause: error });
  }
}

function preflightPlanningCliHelpersReadOnly(
  { packageName, packageVersion, planningDir, stateDirName = '.work' },
  { checkWriteAccess = false } = {},
) {
  const plan = { existing: new Map(), changes: [] };
  if (!existsSync(planningDir)) return plan;
  const entries = buildPlanningCliHelperEntries({ packageName, packageVersion, stateDirName });
  const runtimeContext = managedRuntimeContext(planningDir);
  const directoryMode = constants.W_OK | constants.X_OK;
  if (!runtimeContext.realRuntimeRoot) {
    if (checkWriteAccess) requireWriteAccess(planningDir, `${stateDirName}/bin/`, directoryMode);
    return plan;
  }
  const owned = readManifest(planningDir)?.runtimeHelpers;
  let addsRuntimeHelperOwnership = false;

  for (const entry of entries) {
    const absolutePath = resolve(planningDir, entry.relativePath);
    const displayPath = `${stateDirName}/${entry.relativePath}`;
    if (!pathIsStrictlyInside(runtimeContext.runtimeRoot, absolutePath)) {
      refuseGeneratedRuntimeHelperWrite(entry.relativePath, 'target must remain inside bin/');
    }
    const parentRelative = relative(runtimeContext.runtimeRoot, dirname(absolutePath));
    const parentParts = parentRelative === '' ? [] : parentRelative.split(sep);
    let currentPath = runtimeContext.runtimeRoot;
    let missingParent = false;
    for (const part of parentParts) {
      currentPath = join(currentPath, part);
      let stat;
      try {
        stat = lstatSync(currentPath);
      } catch (error) {
        if (error?.code === 'ENOENT') {
          missingParent = true;
          break;
        }
        refuseGeneratedRuntimeHelperWrite(entry.relativePath, 'parent could not be inspected safely');
      }
      if (stat.isSymbolicLink() || !stat.isDirectory()) {
        refuseGeneratedRuntimeHelperWrite(entry.relativePath, 'parent must be a real directory inside bin/');
      }
      let realParent;
      try {
        realParent = realpathSync(currentPath);
      } catch {
        refuseGeneratedRuntimeHelperWrite(entry.relativePath, 'parent could not be resolved safely');
      }
      if (realParent !== runtimeContext.realRuntimeRoot
        && !pathIsStrictlyInside(runtimeContext.realRuntimeRoot, realParent)) {
        refuseGeneratedRuntimeHelperWrite(entry.relativePath, 'parent resolves outside bin/');
      }
    }
    if (!missingParent) assertSafeGeneratedRuntimeHelperTarget(runtimeContext, absolutePath, entry.relativePath, false);
    const stat = missingParent ? null : lstatSync(absolutePath, { throwIfNoEntry: false });
    if (!stat) {
      if (checkWriteAccess) {
        requireWriteAccess(dirname(missingParent ? currentPath : absolutePath), displayPath, directoryMode);
        addsRuntimeHelperOwnership ||= !Object.hasOwn(owned ?? {}, entry.relativePath);
      }
      continue;
    }
    const previous = owned?.[entry.relativePath];
    if (!/^[a-f0-9]{64}$/.test(previous ?? '')) {
      throw new Error(`Refusing to replace ${displayPath} without manifest ownership. Move the file aside and retry.`);
    }
    if (stat.nlink > 1) refuseGeneratedRuntimeHelperWrite(entry.relativePath, 'target has multiple hard links');
    if (checkWriteAccess && !generatedTextMatches(readFileSync(absolutePath), entry.content)) {
      requireWriteAccess(absolutePath, displayPath, constants.W_OK);
    }
    const currentHash = fileHash(absolutePath);
    plan.existing.set(entry.relativePath, currentHash);
    if (generatedFileHash(absolutePath, previous, currentHash) === previous) continue;
    const sourceHash = createHash('sha256').update(entry.content).digest('hex');
    if (generatedFileHash(absolutePath, sourceHash, currentHash) === sourceHash) continue;
    plan.changes.push(planFileRecovery({
      workspaceRoot: dirname(planningDir), planningDir, stateDirName, absolutePath,
      relativePath: displayPath, currentHash, sourceHash,
    }));
  }
  // Existing helpers may start importing a new module. Check that the manifest
  // can record it before publication, whose failure removes unrecorded modules.
  if (addsRuntimeHelperOwnership) {
    requireWriteAccess(planningDir, `${stateDirName}/generation-manifest.json`, directoryMode);
  }
  return plan;
}

function directoryIdentity(stat) {
  return { dev: stat.dev, ino: stat.ino };
}

function sameDirectoryIdentity(left, right) {
  if (!left || !right) return left === right;
  return left.dev === right.dev && left.ino === right.ino;
}

function sameManagedPlanningRoot(expected, current) {
  return expected.realPlanningRoot === current.realPlanningRoot
    && sameDirectoryIdentity(expected.planningRootIdentity, current.planningRootIdentity);
}

function assertSameManagedRuntimeRoots(expected, current) {
  const runtimeRootChanged = expected.realRuntimeRoot !== current.realRuntimeRoot
    || !sameDirectoryIdentity(expected.runtimeRootIdentity, current.runtimeRootIdentity);
  if (!sameManagedPlanningRoot(expected, current) || runtimeRootChanged) {
    throw new Error('Refusing to write generated runtime helpers: planning or runtime root changed during generation.');
  }
}

function refuseGeneratedRuntimeHelperWrite(relativePath, reason) {
  const displayPath = String(relativePath).replace(/[\r\n]+/g, '?');
  throw new Error(`Refusing to write generated runtime helper ${displayPath}: ${reason}.`);
}

function ensureManagedRuntimeRoot(planningDir, runtimeContext) {
  if (runtimeContext.realRuntimeRoot) return runtimeContext;

  try {
    mkdirSync(runtimeContext.runtimeRoot);
  } catch (error) {
    if (error?.code !== 'EEXIST') {
      throw new Error('Refusing to write generated runtime helpers: bin/ could not be created safely.');
    }
  }

  const createdContext = managedRuntimeContext(planningDir);
  if (!createdContext.realRuntimeRoot) {
    throw new Error('Refusing to write generated runtime helpers: bin/ could not be created safely.');
  }
  return createdContext;
}

function assertSafeGeneratedRuntimeHelperTarget(runtimeContext, absolutePath, relativePath, createParents) {
  if (!runtimeContext.realRuntimeRoot || !pathIsStrictlyInside(runtimeContext.runtimeRoot, absolutePath)) {
    refuseGeneratedRuntimeHelperWrite(relativePath, 'target must remain inside bin/');
  }

  const parentRelative = relative(runtimeContext.runtimeRoot, dirname(absolutePath));
  const parentParts = parentRelative === '' ? [] : parentRelative.split(sep);
  let currentPath = runtimeContext.runtimeRoot;

  for (const part of parentParts) {
    currentPath = join(currentPath, part);
    let stat;
    try {
      stat = lstatSync(currentPath);
    } catch (error) {
      if (error?.code !== 'ENOENT' || !createParents) {
        refuseGeneratedRuntimeHelperWrite(relativePath, 'parent could not be inspected safely');
      }
      try {
        mkdirSync(currentPath);
      } catch (mkdirError) {
        if (mkdirError?.code !== 'EEXIST') {
          refuseGeneratedRuntimeHelperWrite(relativePath, 'parent could not be created safely');
        }
      }
      try {
        stat = lstatSync(currentPath);
      } catch {
        refuseGeneratedRuntimeHelperWrite(relativePath, 'parent could not be inspected safely');
      }
    }

    if (stat.isSymbolicLink() || !stat.isDirectory()) {
      refuseGeneratedRuntimeHelperWrite(relativePath, 'parent must be a real directory inside bin/');
    }

    let realParent;
    try {
      realParent = realpathSync(currentPath);
    } catch {
      refuseGeneratedRuntimeHelperWrite(relativePath, 'parent could not be resolved safely');
    }
    if (realParent !== runtimeContext.realRuntimeRoot
      && !pathIsStrictlyInside(runtimeContext.realRuntimeRoot, realParent)) {
      refuseGeneratedRuntimeHelperWrite(relativePath, 'parent resolves outside bin/');
    }
  }

  let targetStat;
  try {
    targetStat = lstatSync(absolutePath);
  } catch (error) {
    if (error?.code === 'ENOENT') return;
    refuseGeneratedRuntimeHelperWrite(relativePath, 'target could not be inspected safely');
  }

  if (targetStat.isSymbolicLink() || !targetStat.isFile()) {
    refuseGeneratedRuntimeHelperWrite(relativePath, 'target must be a regular file inside bin/');
  }

  let realTarget;
  try {
    realTarget = realpathSync(absolutePath);
  } catch {
    refuseGeneratedRuntimeHelperWrite(relativePath, 'target could not be resolved safely');
  }
  if (!pathIsStrictlyInside(runtimeContext.realRuntimeRoot, realTarget)) {
    refuseGeneratedRuntimeHelperWrite(relativePath, 'target resolves outside bin/');
  }
}

function preflightGeneratedRuntimeHelperTargets(planningDir, entries, runtimeContext) {
  const currentContext = managedRuntimeContext(planningDir);
  if (!sameManagedPlanningRoot(runtimeContext, currentContext)) {
    throw new Error('Refusing to write generated runtime helpers: planning root changed before preflight.');
  }
  const readyContext = ensureManagedRuntimeRoot(planningDir, currentContext);
  if (!sameManagedPlanningRoot(runtimeContext, readyContext)) {
    throw new Error('Refusing to write generated runtime helpers: planning root changed during preflight.');
  }

  const targets = entries.map((entry) => {
    const absolutePath = resolve(planningDir, entry.relativePath);
    const targetContext = managedRuntimeContext(planningDir);
    assertSameManagedRuntimeRoots(readyContext, targetContext);
    assertSafeGeneratedRuntimeHelperTarget(targetContext, absolutePath, entry.relativePath, true);
    return { entry, absolutePath };
  });
  return { runtimeContext: readyContext, targets };
}

function fileIdentity(stat) {
  return {
    dev: stat.dev,
    ino: stat.ino,
    size: stat.size,
    mtimeMs: stat.mtimeMs,
    ctimeMs: stat.ctimeMs,
  };
}

function sameFileIdentity(left, right) {
  return left.dev === right.dev
    && left.ino === right.ino
    && left.size === right.size
    && left.mtimeMs === right.mtimeMs
    && left.ctimeMs === right.ctimeMs;
}

function warnPreservedRuntimeHelper(relativePath, reason, kind = 'obsolete') {
  const displayPath = String(relativePath).replace(/[\r\n]+/g, '?');
  console.log(`  - WARN: ${kind} runtime helper ${displayPath} ${reason}; preserving it`);
}

function planObsoleteRuntimeHelperCleanup(planningDir, entries, runtimeContext) {
  const existingHashes = readManifest(planningDir)?.runtimeHelpers;
  if (!existingHashes || typeof existingHashes !== 'object' || Array.isArray(existingHashes)) return [];

  const currentPaths = new Set(entries.map((entry) => entry.relativePath));
  const candidates = [];

  for (const [relativePath, expectedHash] of Object.entries(existingHashes)) {
    if (currentPaths.has(relativePath)) continue;

    const absolutePath = resolve(planningDir, relativePath);
    if (!pathIsStrictlyInside(runtimeContext.runtimeRoot, absolutePath)) {
      warnPreservedRuntimeHelper(relativePath, 'resolves outside the managed runtime root');
      continue;
    }

    let stat;
    try {
      stat = lstatSync(absolutePath);
    } catch (error) {
      if (error?.code === 'ENOENT') continue;
      warnPreservedRuntimeHelper(relativePath, 'could not be inspected safely');
      continue;
    }

    if (stat.isSymbolicLink() || !stat.isFile()) {
      warnPreservedRuntimeHelper(relativePath, 'is not a regular file');
      continue;
    }

    let realTarget;
    try {
      const realRuntimeRoot = runtimeContext.realRuntimeRoot ?? realpathSync(runtimeContext.runtimeRoot);
      realTarget = realpathSync(absolutePath);
      if (!pathIsStrictlyInside(realRuntimeRoot, realTarget)) {
        warnPreservedRuntimeHelper(relativePath, 'resolves outside the managed runtime root');
        continue;
      }
    } catch {
      warnPreservedRuntimeHelper(relativePath, 'could not be resolved safely');
      continue;
    }

    let currentHash;
    try {
      currentHash = fileHash(absolutePath);
    } catch {
      warnPreservedRuntimeHelper(relativePath, 'could not be hashed safely');
      continue;
    }
    if (currentHash !== expectedHash) {
      warnPreservedRuntimeHelper(relativePath, 'was modified locally');
      continue;
    }

    candidates.push({
      relativePath,
      absolutePath,
      expectedHash,
      realTarget,
      identity: fileIdentity(stat),
    });
  }

  return candidates;
}

function removeUnchangedRuntimeHelpers(planningDir, candidates, kind = 'obsolete') {
  if (candidates.length === 0) return;

  let runtimeContext;
  try {
    runtimeContext = managedRuntimeContext(planningDir);
  } catch {
    for (const candidate of candidates) {
      warnPreservedRuntimeHelper(candidate.relativePath, 'runtime root changed before removal', kind);
    }
    return;
  }

  for (const candidate of candidates) {
    try {
      const stat = lstatSync(candidate.absolutePath);
      const realTarget = realpathSync(candidate.absolutePath);
      const realRuntimeRoot = runtimeContext.realRuntimeRoot ?? realpathSync(runtimeContext.runtimeRoot);
      const unchanged = !stat.isSymbolicLink()
        && stat.isFile()
        && pathIsStrictlyInside(realRuntimeRoot, realTarget)
        && realTarget === candidate.realTarget
        && sameFileIdentity(fileIdentity(stat), candidate.identity)
        && fileHash(candidate.absolutePath) === candidate.expectedHash;
      if (!unchanged) {
        warnPreservedRuntimeHelper(candidate.relativePath, 'changed before removal', kind);
        continue;
      }
      unlinkSync(candidate.absolutePath);
      console.log(`  - removed ${kind} runtime helper ${candidate.relativePath}`);
    } catch {
      warnPreservedRuntimeHelper(candidate.relativePath, 'changed or could not be removed safely', kind);
    }
  }
}

function buildUpdateManifest({ planningDir, frameworkVersion, updateTemplates, runtimeHelperPaths, templateOwnership = null, adapterOwnership = null, adapterInventory = null }) {
  const existingManifest = readManifest(planningDir);
  const preservedOwnership = !updateTemplates && existingManifest
    ? { templates: existingManifest.templates, roles: existingManifest.roles }
    : null;
  const nextManifest = buildManifest({
    planningDir,
    frameworkVersion,
    runtimeHelperPaths,
    templateOwnership: templateOwnership ?? preservedOwnership,
    adapterOwnership: adapterOwnership ?? (existingManifest
      ? {
        adapterSources: existingManifest.adapterSources,
        adapterFiles: existingManifest.adapterFiles,
        adapterSelection: existingManifest.adapterSelection,
      }
      : null),
    adapterInventory: adapterInventory ?? existingManifest?.adapterInventory ?? null,
  });

  if (existingManifest && !updateTemplates) {
    nextManifest.templates = existingManifest.templates ?? nextManifest.templates;
    nextManifest.roles = existingManifest.roles ?? nextManifest.roles;
  }

  if (existingManifest && manifestsEqualIgnoringTimestamp(existingManifest, nextManifest)) {
    return null;
  }

  return nextManifest;
}

function manifestsEqualIgnoringTimestamp(left, right) {
  return JSON.stringify(stripManifestTimestamp(left)) === JSON.stringify(stripManifestTimestamp(right));
}

function stripManifestTimestamp(manifest) {
  if (!manifest || typeof manifest !== 'object') return manifest;
  const { generatedAt, ...rest } = manifest;
  return rest;
}

function ensureConfig({ cwd, planningDir, stateDirName = '.work', isAuto, preselectedConfig = null }) {
  const configFile = join(planningDir, 'config.json');
  const ignoreEntry = `${stateDirName}/`;
  const ignoreMsg = `  - ensured ${stateDirName}/ is gitignored`;
  if (existsSync(configFile)) {
    console.log(`  - ${stateDirName}/config.json already exists`);
    return;
  }

  if (preselectedConfig) {
    writeFileSync(configFile, JSON.stringify(preselectedConfig, null, 2));
    console.log(`  - saved ${stateDirName}/config.json (guided wizard)\n`);
    if (!preselectedConfig.commitDocs) ensureGitignoreEntry(cwd, ignoreEntry, ignoreMsg);
    return;
  }

  if (isAuto) {
    const config = buildDefaultConfig({ autoAdvance: true });
    writeFileSync(configFile, JSON.stringify(config, null, 2));
    console.log(`  - wrote ${stateDirName}/config.json (auto defaults)\n`);
    if (!config.commitDocs) ensureGitignoreEntry(cwd, ignoreEntry, ignoreMsg);
    return;
  }

  const config = buildDefaultConfig({ autoAdvance: false });
  writeFileSync(configFile, JSON.stringify(config, null, 2));
  console.log(`  - wrote ${stateDirName}/config.json (non-interactive defaults)\n`);
  if (!config.commitDocs) ensureGitignoreEntry(cwd, ignoreEntry, ignoreMsg);
}

function readSelectedConfig({ planningDir, isAuto, preselectedConfig }) {
  const configFile = join(planningDir, 'config.json');
  if (existsSync(configFile)) {
    try {
      const existing = JSON.parse(readFileSync(configFile, 'utf-8'));
      const rigorProfile = existing.rigorProfile ?? 'medium';
      const defaults = {
        ...buildDefaultConfig({ autoAdvance: isAuto }),
        rigorProfile,
        ...resolveRigor(rigorProfile),
      };
      return {
        ...defaults,
        ...existing,
        workflow: { ...defaults.workflow, ...(existing.workflow ?? {}) },
      };
    } catch {
      throw new Error('Refusing init: existing config.json is invalid. Repair it before retrying.');
    }
  }
  if (preselectedConfig) {
    const rigorProfile = preselectedConfig.rigorProfile ?? 'medium';
    const defaults = {
      ...buildDefaultConfig({ autoAdvance: isAuto }),
      rigorProfile,
      ...resolveRigor(rigorProfile),
    };
    return {
      ...defaults,
      ...preselectedConfig,
      workflow: { ...defaults.workflow, ...(preselectedConfig.workflow ?? {}) },
    };
  }
  return buildDefaultConfig({ autoAdvance: isAuto });
}

export function documentTrackingConflict(cwd, stateDirName, { creatingWorkIgnore = false } = {}) {
  // The new workspace ignore file has !goal.md. It overrides exclusions of
  // that file, but Git cannot read it if the directory itself is excluded.
  // No such exception exists for config.json or ROADMAP.md.
  const paths = [
    creatingWorkIgnore ? `${stateDirName}/` : `${stateDirName}/goal.md`,
    `${stateDirName}/config.json`,
    `${stateDirName}/ROADMAP.md`,
  ];
  const result = spawnSync('git', ['check-ignore', '--', ...paths], { cwd, encoding: 'utf8', windowsHide: true });
  if (result.status === 1) return null;
  if (result.status === 0) {
    return `${stateDirName}/ is already ignored but commitDocs is true. Git excludes ${result.stdout.trim().split(/\r?\n/).join(', ')}.`;
  }

  // Gitless projects still need the existing literal-rule safeguard.
  const ignore = join(cwd, '.gitignore');
  if (lstatSync(ignore, { throwIfNoEntry: false })?.isFile()) {
    const rules = readFileSync(ignore, 'utf8').split(/\r?\n/);
    const literals = new Set([stateDirName, `${stateDirName}/`, `/${stateDirName}`, `/${stateDirName}/`]);
    const lastMatch = rules.findLast((line) => literals.has(line) || (line.startsWith('!') && literals.has(line.slice(1))));
    if (literals.has(lastMatch)) {
      return `${stateDirName}/ is already ignored but commitDocs is true.`;
    }
  }
  return null;
}

function preflightCommitDocsOwnership(cwd, stateDirName, config) {
  if (!config?.commitDocs) return;
  const conflict = documentTrackingConflict(cwd, stateDirName, {
    creatingWorkIgnore: !lstatSync(join(cwd, stateDirName, '.gitignore'), { throwIfNoEntry: false }),
  });
  if (conflict) throw new Error(`Refusing init: ${conflict} Remove the matching ignore rule manually, then retry.`);
}

function preflightFreshWrites({ cwd, stateDirName }, targets, config) {
  // Fresh setup has no manifest to recover a partial install. Check the
  // nearest existing directory for each new target before creating state.
  const directories = new Set([cwd]);
  for (const { relativePath } of targets) {
    let parent = dirname(join(cwd, relativePath));
    while (parent !== cwd && !existsSync(parent)) parent = dirname(parent);
    directories.add(parent);
  }
  const check = (target, mode) => {
    try {
      accessSync(target, mode);
    } catch (error) {
      throw new Error(`Cannot write ${relative(cwd, target) || 'workspace root'} (${error.code}). Restore write access and retry setup.`);
    }
  };
  for (const dir of directories) check(dir, constants.W_OK | constants.X_OK);
  const ignore = join(cwd, '.gitignore');
  if (existsSync(ignore)) {
    const rules = readFileSync(ignore, 'utf8').split(/\r?\n/);
    if (!rules.includes(`${stateDirName}/.local/`) || (config?.commitDocs === false && !rules.includes(`${stateDirName}/`))) {
      check(ignore, constants.W_OK);
    }
  }
}

function assertSafeGitignoreTarget(cwd) {
  const workspaceRoot = resolve(cwd);
  const gitignorePath = resolve(workspaceRoot, '.gitignore');
  let stat;
  try {
    stat = lstatSync(gitignorePath);
  } catch (error) {
    if (error?.code === 'ENOENT') return;
    throw new Error('Refusing init: .gitignore could not be inspected safely.');
  }
  if (stat.isSymbolicLink() || !stat.isFile()) {
    throw new Error('Refusing init: .gitignore must be a regular file inside the workspace root.');
  }
  let realRoot;
  let realTarget;
  try {
    realRoot = realpathSync(workspaceRoot);
    realTarget = realpathSync(gitignorePath);
  } catch {
    throw new Error('Refusing init: .gitignore could not be resolved safely.');
  }
  if (!pathIsStrictlyInside(realRoot, realTarget)) {
    throw new Error('Refusing init: .gitignore resolves outside the workspace root.');
  }
}

function ensureGitignoreEntry(cwd, entry, message, { append = false } = {}) {
  // Revalidate immediately before every write. The earlier init preflight is
  // intentionally not trusted across the mutation boundary.
  assertSafeGitignoreTarget(cwd);
  const gitignorePath = join(cwd, '.gitignore');
  const hasGitignore = existsSync(gitignorePath);
  const current = hasGitignore ? readFileSync(gitignorePath, 'utf-8') : '';
  const next = withGitignoreEntry(current, entry, { append });
  if (next !== current) {
    writeFileSync(gitignorePath, next);
    console.log(message);
  }
}

function printInitSummary(config) {
  const defaults = buildDefaultConfig();
  const rigorProfile = config.rigorProfile ?? defaults.rigorProfile;
  const modelProfile = config.modelProfile ?? defaults.modelProfile;
  const commitDocs = config.commitDocs ?? defaults.commitDocs;
  const tracking = commitDocs ? 'tracked .work/ documents' : 'local-only .work/ documents';
  console.log(`Configuration: ${rigorProfile} rigor, ${modelProfile} models, ${tracking}.`);
  console.log('');
}

function printPostInitRouting(selectedRuntimes = []) {
  for (const line of getPostInitRoutingLines(selectedRuntimes)) {
    console.log(line);
  }
  console.log('');
}
