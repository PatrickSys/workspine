import { existsSync, lstatSync, statSync } from 'fs';
import { join, resolve } from 'path';
import { spawnSync } from 'child_process';
import { createCmdInit, MISSING_CONFIG_REPAIR } from './init-flow.mjs';
import { createCmdInstall, resolveGlobalInstallRoots } from './global-install.mjs';
import { promptConfirm, promptMultiSelect } from './init-prompts.mjs';
import { parseFlagValue } from './cli-utils.mjs';
import { GLOBAL_AGENT_OPTIONS, validateCommandShape } from './init-runtime.mjs';
import { resolveStateDir, stateAuthorityGate } from './state-dir.mjs';
import {
  clearStaleMigrationRecord, decideMigrationRecovery, HISTORICAL_RECEIPT_WARNING, inspectMigrationRecovery, LEGACY_LAUNCHER_REPAIR, LEGACY_LAUNCHER_WARNING,
  MIGRATION_RECOVERY_REFUSAL,
} from './state-migration.mjs';
import { listMigrationRecoveryDirectories, migrationRecoveryListingError, reportMigrationOriginals } from './migration-writes.mjs';
import { buildDefaultConfig } from './config.mjs';

const PROJECT_AGENTS = new Set(['claude', 'opencode', 'codex', 'generic']);
const GLOBAL_AGENTS = new Set(['claude', 'opencode', 'codex', 'copilot']);
const PROJECT_ALL = ['claude', 'opencode', 'codex', 'agents'];
const GLOBAL_ALL = ['claude', 'opencode', 'codex', 'copilot'];

function setupUsage() {
  return 'Usage: workspine setup [-g|--global] [--agent <claude|opencode|codex|generic|copilot>] [--all] [-y|--yes] [--dry-run] [--workspace-root <path>] [--migrate]';
}

function gitTopLevel(cwd) {
  const result = spawnSync('git', ['rev-parse', '--show-toplevel'], {
    cwd,
    encoding: 'utf8',
    windowsHide: true,
  });
  if (result.status !== 0 || !result.stdout?.trim()) return null;
  const candidate = resolve(result.stdout.trim());
  try {
    const stat = statSync(candidate);
    return stat.isDirectory() ? candidate : null;
  } catch {
    return null;
  }
}

function setupRoot(rawArgs, cwd) {
  const explicit = parseFlagValue(rawArgs, '--workspace-root');
  if (explicit.present && explicit.invalid) return { invalid: true, error: 'Flag --workspace-root requires a value' };
  if (explicit.value) {
    const root = resolve(cwd, explicit.value);
    try {
      const stat = lstatSync(root);
      if (!stat.isDirectory() || stat.isSymbolicLink()) return { invalid: true, error: `Workspace root is not a real directory: ${explicit.value}` };
    } catch {
      return { invalid: true, error: `Workspace root is not a real directory: ${explicit.value}` };
    }
    return { root };
  }
  return { root: gitTopLevel(cwd) ?? resolve(cwd) };
}

function selectedProjectTools(agent, all) {
  if (all) return [...PROJECT_ALL];
  if (agent === 'generic') return ['agents'];
  // `portable` is an intentionally internal init-flow selector: it satisfies the retained
  // init --auto grammar while leaving optional root AGENTS.md governance opt-in.
  return agent ? [agent] : ['portable'];
}

function detectGlobalTargets(roots) {
  return GLOBAL_ALL.filter((target) => existsSync(roots[target]));
}

async function chooseGlobalTargets({ detected, input = process.stdin, output = process.stdout }) {
  return promptMultiSelect({
    input,
    output,
    title: 'Select agent homes',
    hint: 'Space toggles, Enter confirms. Existing detected homes are recommended.',
    choices: GLOBAL_AGENT_OPTIONS.map((option) => ({
      ...option,
      selected: detected.includes(option.id),
      detected: detected.includes(option.id),
    })),
  });
}

async function confirmSetup({ promptApi, details, input = process.stdin, output = process.stdout }) {
  if (promptApi?.confirmSetup) return promptApi.confirmSetup({ details });
  return promptConfirm({
    input,
    output,
    title: 'Ready to set up Workspine',
    prompt: 'Create the bounded setup files now?',
    defaultValue: true,
    details,
  });
}

const PROJECT_ROOT_WRITES = 'Create root goal.md if missing and create or update root .gitignore as needed.';

function printProjectDryRun(root, tools) {
  console.log('Workspine setup (dry run)');
  console.log(`  scope: project (${root})`);
  console.log('  - would create .work/ and portable .agents/skills/work-*');
  console.log(`  - ${PROJECT_ROOT_WRITES}`);
  for (const tool of tools.filter((entry) => !['agents', 'portable'].includes(entry))) console.log(`  - would create ${tool} native surfaces`);
  if (tools.includes('agents')) console.log('  - would update root AGENTS.md governance');
  console.log('  No files were written.');
}

function fail(message) {
  console.error(`ERROR: ${message}`);
  process.exitCode = 1;
}

function setupMigrationMessage(message) {
  return message.replace(/npx -y workspine init --migrate/g, 'npx -y workspine setup --migrate');
}

export function createCmdSetup(ctx) {
  return async function cmdSetup(...setupArgs) {
    const shapeError = validateCommandShape('setup', setupArgs);
    if (shapeError) return fail(`${shapeError}\n${setupUsage()}`);

    const globalScope = setupArgs.includes('-g') || setupArgs.includes('--global');
    const all = setupArgs.includes('--all');
    const yes = setupArgs.includes('-y') || setupArgs.includes('--yes');
    const dryRun = setupArgs.includes('--dry-run') || setupArgs.includes('--dry');
    let migrate = setupArgs.includes('--migrate');
    const agentValue = parseFlagValue(setupArgs, '--agent');
    const agent = agentValue.value;

    if (agent && !(globalScope ? GLOBAL_AGENTS : PROJECT_AGENTS).has(agent)) {
      const allowed = globalScope ? [...GLOBAL_AGENTS] : [...PROJECT_AGENTS];
      return fail(`unsupported ${globalScope ? 'global' : 'project'} setup agent '${agent}'. Choose ${allowed.join(', ')}.`);
    }
    if (all && agent) return fail('--all and --agent cannot be combined. Choose one target selection.');
    if (migrate && globalScope) return fail('--migrate applies only to project setup.');

    const scope = globalScope ? 'global' : 'project';
    const interactive = Boolean(process.stdin.isTTY && !yes && !dryRun);
    if (!yes && !dryRun && !process.stdin.isTTY) {
      const retryCommand = ['npx -y workspine@latest setup', ...setupArgs, '--yes'].join(' ');
      return fail(`Non-interactive setup requires -y/--yes so setup can obtain consent.\nRe-run: ${retryCommand}\n${setupUsage()}`);
    }

    if (scope === 'global') {
      const roots = resolveGlobalInstallRoots(ctx.globalInstallRootOptions);
      let targets = all ? [...GLOBAL_ALL] : (agent ? [agent] : detectGlobalTargets(roots));
      if (targets.length !== 1 && !agent && !all && interactive) {
        targets = await (ctx.setupPromptApi?.selectGlobalTargets
          ? ctx.setupPromptApi.selectGlobalTargets(targets)
          : chooseGlobalTargets({ detected: targets, input: process.stdin, output: process.stdout }));
      }
      if (targets.length === 0) return fail('No agent home detected. Re-run with --agent <claude|opencode|codex|copilot> or --all.');
      if (!agent && !all && targets.length > 1 && yes) return fail('Multiple agent homes detected; choose --agent or --all explicitly.');
      const installArgs = ['--global', '--tools', targets.join(',')];
      if (dryRun) installArgs.push('--dry-run');
      if (dryRun) {
        console.log(`Workspine setup (dry run)\n  scope: global\n  targets: ${targets.join(', ')}`);
        return createCmdInstall(ctx)(...installArgs);
      }
      console.log(`Workspine setup\n  scope: My agent (for future repos)\n  targets: ${targets.join(', ')}`);
      if (!yes && !(await confirmSetup({ promptApi: ctx.setupPromptApi, details: [`Bounded write set: ${targets.join(', ')} agent-home surfaces.`] }))) return fail('Setup cancelled; no files were written.');
      return createCmdInstall(ctx)(...installArgs);
    }

    const rootInfo = setupRoot(setupArgs, ctx.cwd);
    if (rootInfo.invalid) return fail(rootInfo.error);
    const root = rootInfo.root;
    const state = resolveStateDir(root);
    const recovery = inspectMigrationRecovery(state);
    const recoveryDirectories = listMigrationRecoveryDirectories(root);
    if (recoveryDirectories === null) {
      return fail(`${migrationRecoveryListingError(root)} No files were written. Run \`npx -y workspine health\` to inspect the state before retrying.`);
    }
    if (recovery.historicalRepair) {
      return fail(`${HISTORICAL_RECEIPT_WARNING} ${LEGACY_LAUNCHER_REPAIR}`);
    }
    const { action } = decideMigrationRecovery(state, recovery, recoveryDirectories);
    if (action === 'refuse' || (!migrate && action !== 'proceed')) return fail(MIGRATION_RECOVERY_REFUSAL);
    if (action === 'proceed' && recoveryDirectories.length > 0) {
      console.error(`WARNING: Retained migration recovery directories: ${recoveryDirectories.join(', ')}. Run \`npx -y workspine health\` for details.`);
    }
    if (state.status === 'current' && action !== 'resume') {
      if (recovery.legacyLauncher) {
        return fail(`${LEGACY_LAUNCHER_WARNING} ${LEGACY_LAUNCHER_REPAIR}`);
      }
      if (!existsSync(join(state.dir, 'config.json'))) {
        console.log(`Workspine state already exists at ${root}. No files were written. ${MISSING_CONFIG_REPAIR}`);
        return;
      }
      const removedMarker = !dryRun && clearStaleMigrationRecord(state, recovery);
      reportMigrationOriginals(root);
      const noWrites = removedMarker ? '' : ' No files were written.';
      console.log(`Workspine state already exists at ${root}.${noWrites} Run \`npx -y workspine update\` to refresh generated surfaces or \`npx -y workspine health\` to inspect it.`);
      return;
    }
    const gate = stateAuthorityGate(state);
    if (!gate.allowed && !(state.status === 'legacy_migratable' && migrate)) {
      if (state.status === 'legacy_migratable' && interactive) {
        const accepted = await (ctx.setupPromptApi?.confirmLegacyMigration
          ? ctx.setupPromptApi.confirmLegacyMigration({ benefit: 'This keeps one supported Workspine state root.' })
          : promptConfirm({
            input: process.stdin,
            output: process.stdout,
            title: 'Legacy Workspine state detected',
            prompt: 'Migrate it before setup?',
            defaultValue: false,
            details: ['This keeps one supported Workspine state root.'],
          }));
        if (!accepted) return fail('Setup cancelled; legacy state was not changed. Run `npx -y workspine setup --migrate` when ready.');
        migrate = true;
      } else {
        return fail(setupMigrationMessage(gate.message));
      }
    }

    const tools = selectedProjectTools(agent, all);
    if (!agent && !all && detectGlobalTargets(resolveGlobalInstallRoots(ctx.globalInstallRootOptions)).includes('claude')) {
      console.log('Claude home detected. For Claude skills in a fresh repo: npx -y workspine setup --agent claude --yes. After portable setup, add them with: npx -y workspine init --tools claude');
    }
    if (dryRun) return printProjectDryRun(root, tools);
    const details = [
      `Bounded write set: .work/, .agents/skills/work-*, and ${tools.join(', ')} selected project surfaces.`,
      `Project root: ${root}`,
      PROJECT_ROOT_WRITES,
    ];
    if (tools.includes('agents')) details.push('Create or update root AGENTS.md governance.');
    if (!yes && !(await confirmSetup({ promptApi: ctx.setupPromptApi, details }))) {
      return fail('Setup cancelled; no files were written.');
    }

    const initPromptApi = ctx.initPromptApi || {
      promptForConfig: () => buildDefaultConfig({ autoAdvance: false }),
    };
    // Keep the invocation cwd here. createCmdInit resolves --workspace-root and
    // contextAtWorkspaceRoot then rebuilds cwd-bound native adapters when the
    // selected workspace differs. Pre-setting cwd=root would make that rebind
    // look unnecessary while retaining adapter closures for the invocation cwd.
    const initCtx = { ...ctx, initPromptApi };
    // Setup owns consent and explicit scope/target flags; init-flow owns the established filesystem
    // preflight and generation transaction. Supplying targets avoids reopening its runtime wizard.
    const initArgs = ['--tools', tools.join(','), '--workspace-root', root, '--invoked-as', 'setup'];
    if (migrate) initArgs.push('--migrate');
    return createCmdInit(initCtx)(...initArgs);
  };
}

export { detectGlobalTargets, setupUsage };
