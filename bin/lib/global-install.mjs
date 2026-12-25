import os from 'os';
import { spawnSync } from 'child_process';
import { existsSync, lstatSync } from 'fs';
import { isAbsolute, join, parse, relative, resolve, sep } from 'path';
import { promptMultiSelect } from './init-prompts.mjs';
import {
  buildPortableSkillEntries,
  getDelegateContent,
  renderOpenCodeCommandContent,
  renderSkillContent,
} from './rendering.mjs';
import {
  renderClaudeApproachExplorer,
  renderClaudePlanChecker,
  renderClaudePlanCommand,
  renderClaudePlanSkill,
  CLAUDE_MODEL_PROFILES,
} from '../adapters/claude.mjs';
import {
  renderOpenCodeApproachExplorer,
  renderOpenCodePlanChecker,
  renderOpenCodePlanCommand,
} from '../adapters/opencode.mjs';
import {
  renderCodexApproachExplorer,
  renderCodexPlanChecker,
} from '../adapters/codex.mjs';
import {
  GLOBAL_MANIFEST_FILENAME,
  inspectGlobalManifest,
  pruneStaleManifestTrackedFiles,
  readGlobalManifest,
  writeGlobalManifest,
  writeManifestTrackedFile,
} from './global-manifest.mjs';
import { parseFlagValue } from './cli-utils.mjs';
import { GLOBAL_AGENT_OPTIONS, validateCommandShape } from './init-runtime.mjs';
import { SUBAGENT_IDS } from './workflows.mjs';

export { GLOBAL_AGENT_OPTIONS } from './init-runtime.mjs';

const GLOBAL_AGENT_IDS = GLOBAL_AGENT_OPTIONS.map((option) => option.id);

function supportedGlobalTargets() {
  return GLOBAL_AGENT_IDS.join(',');
}

function explicitGlobalInstallCommands() {
  return GLOBAL_AGENT_IDS.map((target) => `npx -y workspine install --global --tools ${target}`);
}

function getHomeDir() {
  return process.env.GSDD_TEST_HOME || os.homedir();
}

function getConfigHome(homeDir, env = process.env) {
  return env.XDG_CONFIG_HOME || join(homeDir, '.config');
}

function pathIsInside(root, target) {
  const rel = relative(resolve(root), resolve(target));
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

function globalContainmentRoot(roots, rootDir) {
  if (pathIsInside(roots.home, rootDir)) return roots.home;
  if (pathIsInside(roots.configHome, rootDir) && pathIsInside(roots.home, roots.configHome)) return roots.home;
  // Explicit config/runtime homes outside the normal Workspine home are an
  // allowed destination, but a missing leaf must not hide a junction or file
  // collision in one of its existing ancestors. Anchor at that path's volume
  // root so the read-only containment walk sees every ancestor before mkdir.
  return parse(resolve(rootDir)).root;
}

function globalInstallSpec(roots, runtime, rootDir, entries) {
  return {
    runtime,
    rootDir,
    containmentRoot: globalContainmentRoot(roots, rootDir),
    sharedManagedRoot: roots.agentSkills,
    sharedContainmentRoot: globalContainmentRoot(roots, roots.agentSkills),
    entries,
  };
}

export function resolveGlobalInstallRoots({ homeDir = getHomeDir(), env = process.env } = {}) {
  const isolatedHome = env.GSDD_TEST_HOME || null;
  const effectiveHome = isolatedHome || homeDir;
  const configHome = isolatedHome ? join(effectiveHome, '.config') : getConfigHome(effectiveHome, env);
  const agentSkills = join(effectiveHome, '.agents');
  return {
    home: effectiveHome,
    configHome,
    claude: isolatedHome ? join(effectiveHome, '.claude') : (env.CLAUDE_CONFIG_DIR || join(effectiveHome, '.claude')),
    opencode: isolatedHome ? join(configHome, 'opencode') : (env.OPENCODE_CONFIG_DIR || join(configHome, 'opencode')),
    agentSkills,
    opencodeSkills: agentSkills,
    codex: isolatedHome ? join(effectiveHome, '.codex') : (env.CODEX_HOME || join(effectiveHome, '.codex')),
    codexSkills: agentSkills,
    copilot: isolatedHome
      ? join(effectiveHome, '.copilot')
      : (env.COPILOT_HOME || env.COPILOT_CONFIG_DIR || join(effectiveHome, '.copilot')),
    copilotSkills: agentSkills,
  };
}

function parseGlobalToolsFlag(args) {
  const toolsFlag = parseFlagValue(args, '--tools');
  if (!toolsFlag.value) return [];
  return toolsFlag.value.split(',').map((tool) => tool.trim()).filter(Boolean);
}

function normalizeGlobalTools(rawTools) {
  if (rawTools.length === 0) return [];
  const expanded = rawTools.flatMap((tool) => (tool === 'all' ? GLOBAL_AGENT_IDS : [tool]));
  return [...new Set(expanded)].filter(Boolean);
}

function validateGlobalTools(tools) {
  const invalid = tools.filter((tool) => !GLOBAL_AGENT_IDS.includes(tool));
  if (invalid.length === 0) return null;
  return `ERROR: unsupported global install target(s): ${invalid.join(', ')}. Use --tools ${supportedGlobalTargets()} or --tools all.`;
}

function detectGlobalInstallTargets(roots) {
  return GLOBAL_AGENT_IDS.filter((target) => existsSync(roots[target]));
}

function displayPath(filePath) {
  return filePath.replace(/\\/g, '/');
}

async function resolveGlobalInstallTargets({ args, promptApi, output, roots }) {
  const parsedTools = normalizeGlobalTools(parseGlobalToolsFlag(args));
  if (parsedTools.length > 0) return parsedTools;

  if (args.includes('--auto')) {
    return detectGlobalInstallTargets(roots);
  }

  if (!process.stdin.isTTY) {
    return [];
  }

  if (promptApi?.selectGlobalInstallTargets) {
    return promptApi.selectGlobalInstallTargets(GLOBAL_AGENT_OPTIONS.map((option) => ({ ...option, selected: false, detected: false })));
  }

  return promptMultiSelect({
    input: process.stdin,
    output,
    title: 'Select global agent installs',
    hint: 'Space toggles, Enter confirms.',
    choices: GLOBAL_AGENT_OPTIONS.map((option) => ({ ...option, selected: false, detected: false })),
  });
}

function buildClaudeGlobalEntries(ctx, rootDir) {
  const checkerModelAlias = CLAUDE_MODEL_PROFILES.balanced;
  const explorerModelAlias = CLAUDE_MODEL_PROFILES.quality;

  const entries = ctx.workflows.map((workflow) => ({
    relativePath: `skills/${workflow.name}/SKILL.md`,
    content: workflow.name === 'work-plan' ? renderClaudePlanSkill({ portableContractPath: null }) : renderSkillContent(workflow),
  }));

  entries.push(
    { relativePath: 'commands/work-plan.md', content: renderClaudePlanCommand({ skillPath: displayPath(join(rootDir, 'skills', 'work-plan', 'SKILL.md')) }) },
    { relativePath: `agents/${SUBAGENT_IDS.planChecker}.md`, content: renderClaudePlanChecker(getDelegateContent('plan-checker.md'), checkerModelAlias) },
    { relativePath: `agents/${SUBAGENT_IDS.approachExplorer}.md`, content: renderClaudeApproachExplorer(getDelegateContent('approach-explorer.md'), explorerModelAlias) }
  );

  return entries;
}

function buildOpenCodeGlobalCommandEntries(ctx, rootDir) {
  return ctx.workflows.map((workflow) => ({
    relativePath: `commands/${workflow.name}.md`,
    content: workflow.name === 'work-plan'
      ? renderOpenCodePlanCommand({ skillPath: displayPath(join(rootDir, 'skills', 'work-plan', 'SKILL.md')) })
      : renderOpenCodeCommandContent(workflow),
  }));
}

function buildOpenCodeGlobalAgentEntries() {
  return [
    { relativePath: `agents/${SUBAGENT_IDS.planChecker}.md`, content: renderOpenCodePlanChecker(getDelegateContent('plan-checker.md')) },
    { relativePath: `agents/${SUBAGENT_IDS.approachExplorer}.md`, content: renderOpenCodeApproachExplorer(getDelegateContent('approach-explorer.md')) },
  ];
}

function buildOpenCodeGlobalEntries(ctx, rootDir) {
  return [
    ...buildOpenCodeGlobalCommandEntries(ctx, rootDir),
    ...buildOpenCodeGlobalAgentEntries(ctx),
  ];
}

function buildAgentCompatibleGlobalSkillEntries(ctx) {
  return buildPortableSkillEntries(ctx.workflows).map((entry) => ({
    relativePath: entry.relativePath.replace(/^\.agents\/skills\//, 'skills/'),
    content: entry.content,
  }));
}

function buildCodexGlobalAgentEntries() {
  return [
    { relativePath: `agents/${SUBAGENT_IDS.planChecker}.toml`, content: renderCodexPlanChecker(getDelegateContent('plan-checker.md')) },
    { relativePath: `agents/${SUBAGENT_IDS.approachExplorer}.toml`, content: renderCodexApproachExplorer(getDelegateContent('approach-explorer.md')) },
  ];
}

function renderCopilotAgent({ name, description, tools, body, disableModelInvocation = true }) {
  const toolList = tools.map((tool) => `"${tool}"`).join(', ');
  return `---
name: ${name}
description: ${description}
target: github-copilot
tools: [${toolList}]
disable-model-invocation: ${disableModelInvocation ? 'true' : 'false'}
---

${body.trim()}
`;
}

function buildCopilotGlobalAgentEntries() {
  return [
    {
      relativePath: `agents/${SUBAGENT_IDS.planChecker}.agent.md`,
      content: renderCopilotAgent({
        name: SUBAGENT_IDS.planChecker,
        description: 'Fresh-context plan checker for GSDD plan drafts. Review-only; never edits plans directly.',
        tools: ['read', 'search'],
        body: getDelegateContent('plan-checker.md'),
      }),
    },
    {
      relativePath: `agents/${SUBAGENT_IDS.approachExplorer}.agent.md`,
      content: renderCopilotAgent({
        name: SUBAGENT_IDS.approachExplorer,
        description: 'Explores implementation approaches for a phase and aligns with the user before planning begins.',
        tools: ['read', 'search', 'edit', 'web', 'agent'],
        body: getDelegateContent('approach-explorer.md'),
      }),
    },
  ];
}

function buildGlobalEntries(target, ctx, rootDir) {
  if (target === 'claude') return buildClaudeGlobalEntries(ctx, rootDir);
  if (target === 'opencode') return buildOpenCodeGlobalEntries(ctx, rootDir);
  if (target === 'copilot') return buildCopilotGlobalAgentEntries();
  return [];
}

function buildGlobalInstallSpecs(target, roots, ctx) {
  if (target === 'codex') {
    return [
      globalInstallSpec(roots, 'agent-skills', roots.codexSkills, buildAgentCompatibleGlobalSkillEntries(ctx)),
      globalInstallSpec(roots, 'codex', roots.codex, buildCodexGlobalAgentEntries()),
    ];
  }

  if (target === 'opencode' && roots.opencode !== roots.opencodeSkills) {
    return [
      globalInstallSpec(roots, 'agent-skills', roots.opencodeSkills, buildAgentCompatibleGlobalSkillEntries(ctx)),
      globalInstallSpec(roots, 'opencode', roots.opencode, [
          ...buildOpenCodeGlobalCommandEntries(ctx, roots.opencodeSkills),
          ...buildOpenCodeGlobalAgentEntries(ctx),
        ]),
    ];
  }

  if (target === 'copilot' && roots.copilot !== roots.copilotSkills) {
    return [
      globalInstallSpec(roots, 'agent-skills', roots.copilotSkills, buildAgentCompatibleGlobalSkillEntries(ctx)),
      globalInstallSpec(roots, 'copilot', roots.copilot, buildCopilotGlobalAgentEntries()),
    ];
  }

  return [
    globalInstallSpec(roots, target, roots[target], buildGlobalEntries(target, ctx, roots[target])),
  ];
}

function preflightInstallSpec(spec, { strictOwnership = false } = {}) {
  const manifestState = inspectGlobalManifest(spec.rootDir, spec.containmentRoot);
  const previousManifest = manifestState.manifest;
  const manifestOwnershipMismatch = manifestState.status === 'valid'
    && (manifestState.manifest.product !== 'Workspine'
      || manifestState.manifest.runtime !== spec.runtime
      || !manifestState.manifest.files
      || typeof manifestState.manifest.files !== 'object'
      || Array.isArray(manifestState.manifest.files));
  if (['linked', 'collision', 'unreadable', 'unsafe', 'corrupt'].includes(manifestState.status) || manifestOwnershipMismatch) {
    const status = manifestOwnershipMismatch ? 'skipped_collision' : `skipped_${manifestState.status}`;
    return {
      ...spec,
      previousManifest,
      nextFiles: {},
      results: [{
        relativePath: GLOBAL_MANIFEST_FILENAME,
        status,
        message: manifestOwnershipMismatch ? 'global manifest is not owned by this Workspine runtime' : `global manifest is ${manifestState.status}`,
      }],
      blocked: [{
        relativePath: GLOBAL_MANIFEST_FILENAME,
        status,
        message: manifestOwnershipMismatch ? 'global manifest is not owned by this Workspine runtime' : `global manifest is ${manifestState.status}`,
      }],
    };
  }
  const nextFiles = {};
  const fileResults = spec.entries.map((entry) => writeManifestTrackedFile({
    rootDir: spec.rootDir,
    relativePath: entry.relativePath,
    content: entry.content,
    previousManifest,
    nextFiles,
    dryRun: true,
    strictOwnership,
    containmentRoot: spec.containmentRoot,
    sharedManagedRoot: spec.sharedManagedRoot,
    sharedContainmentRoot: spec.sharedContainmentRoot,
  }));
  const pruneResults = pruneStaleManifestTrackedFiles({
    rootDir: spec.rootDir,
    previousManifest,
    nextFiles,
    dryRun: true,
    containmentRoot: spec.containmentRoot,
    sharedManagedRoot: spec.sharedManagedRoot,
    sharedContainmentRoot: spec.sharedContainmentRoot,
  });
  const results = [...fileResults, ...pruneResults];

  return {
    ...spec,
    previousManifest,
    nextFiles,
    results,
    blocked: results.filter((result) => result.status.startsWith('skipped_')),
  };
}

function writeInstallSpec(plan, ctx) {
  const nextFiles = {};
  const results = plan.entries.map((entry) => writeManifestTrackedFile({
    rootDir: plan.rootDir,
    relativePath: entry.relativePath,
    content: entry.content,
    previousManifest: plan.previousManifest,
    nextFiles,
    dryRun: false,
    containmentRoot: plan.containmentRoot,
    sharedManagedRoot: plan.sharedManagedRoot,
    sharedContainmentRoot: plan.sharedContainmentRoot,
  }));
  results.push(...pruneStaleManifestTrackedFiles({
    rootDir: plan.rootDir,
    previousManifest: plan.previousManifest,
    nextFiles,
    dryRun: false,
    containmentRoot: plan.containmentRoot,
    sharedManagedRoot: plan.sharedManagedRoot,
    sharedContainmentRoot: plan.sharedContainmentRoot,
  }));

  writeGlobalManifest(plan.rootDir, {
    product: 'Workspine',
    packageName: ctx.packageName,
    packageVersion: ctx.packageVersion,
    frameworkVersion: ctx.frameworkVersion,
    runtime: plan.runtime,
    generatedAt: new Date().toISOString(),
    files: nextFiles,
  }, plan.containmentRoot);

  return results;
}

function planInstallTarget({ target, roots, ctx, strictOwnership = false }) {
  const plans = buildGlobalInstallSpecs(target, roots, ctx)
    .map((spec) => preflightInstallSpec(spec, { strictOwnership }));
  const blocked = plans.flatMap((plan) => plan.blocked);
  const rootDir = plans.map((plan) => plan.rootDir).join(', ');

  return {
    target,
    plans,
    rootDir,
    manifest: plans.map((plan) => `${plan.rootDir}/${GLOBAL_MANIFEST_FILENAME}`).join(', '),
    blocked,
  };
}

function completeInstallTarget(installPlan, { ctx, dryRun, selectedSetBlocked, writtenSpecs = new Map() }) {
  const { plans, ...report } = installPlan;
  const results = dryRun || selectedSetBlocked
    ? plans.flatMap((entry) => entry.results)
    : plans.flatMap((entry) => {
        const key = `${entry.runtime}:${resolve(entry.rootDir)}`;
        if (writtenSpecs.has(key)) return writtenSpecs.get(key);
        const written = writeInstallSpec(entry, ctx);
        writtenSpecs.set(key, written);
        return written;
      });

  return {
    ...report,
    results,
    selectedSetBlocked,
    writtenCount: results.filter((result) => result.status === 'written').length,
    unchangedCount: results.filter((result) => result.status === 'unchanged').length,
    wouldWriteCount: results.filter((result) => result.status === 'would_write').length,
    removedCount: results.filter((result) => result.status === 'removed_stale' || result.status === 'removed_missing').length,
    wouldRemoveCount: results.filter((result) => result.status === 'would_remove').length,
    sharedLinkCount: results.filter((result) => result.status === 'shared_link').length,
  };
}

function makeEnv(overrides = {}) {
  return Object.fromEntries(Object.entries({
    ...process.env,
    ...overrides,
  }).filter(([, value]) => value !== undefined && value !== null));
}

function quoteShellPart(value) {
  const text = String(value);
  if (/^[A-Za-z0-9_./:=@-]+$/.test(text)) return text;
  return `"${text.replace(/"/g, '\\"')}"`;
}

function runProbe(command, args, { cwd, env, timeoutMs = 30000, probeRunner } = {}) {
  if (probeRunner) return probeRunner(command, args, { cwd, env, timeoutMs });
  const commandLine = [command, ...args].map(quoteShellPart).join(' ');
  const result = process.platform === 'win32'
    ? spawnSync(commandLine, { cwd, env, encoding: 'utf-8', shell: true, timeout: timeoutMs })
    : spawnSync(command, args, { cwd, env, encoding: 'utf-8', shell: false, timeout: timeoutMs });
  return {
    status: result.status,
    signal: result.signal,
    stdout: result.stdout || '',
    stderr: result.stderr || '',
    error: result.error ? String(result.error.message || result.error) : null,
  };
}

function checkLayout({ target, roots, ctx }) {
  const issues = [];
  const specs = buildGlobalInstallSpecs(target, roots, ctx);

  for (const spec of specs) {
    const manifest = readGlobalManifest(spec.rootDir);
    if (!manifest) {
      issues.push(`${spec.runtime}: missing ${GLOBAL_MANIFEST_FILENAME} under ${spec.rootDir}`);
      continue;
    }
    if (manifest.runtime !== spec.runtime) {
      issues.push(`${spec.runtime}: manifest runtime is ${manifest.runtime}`);
    }
    for (const entry of spec.entries) {
      const absolutePath = join(spec.rootDir, entry.relativePath);
      if (!existsSync(absolutePath)) {
        issues.push(`${spec.runtime}: missing ${entry.relativePath}`);
      }
      if (!manifest.files?.[entry.relativePath]) {
        issues.push(`${spec.runtime}: manifest does not track ${entry.relativePath}`);
      }
    }
  }

  return issues.length === 0
    ? { target, check: 'layout', status: 'passed', message: 'documented files and manifests exist' }
    : { target, check: 'layout', status: 'failed', message: issues.join('; ') };
}

function checkOpenCodeRuntime({ roots, cwd, probeRunner }) {
  const result = runProbe('opencode', ['debug', 'skill'], {
    cwd,
    env: makeEnv({
      HOME: roots.home,
      USERPROFILE: roots.home,
      XDG_CONFIG_HOME: roots.configHome,
      OPENCODE_CONFIG_DIR: roots.opencode,
    }),
    probeRunner,
  });
  const output = `${result.stdout}\n${result.stderr}`;

  if (result.error) {
    return { target: 'opencode', check: 'runtime_discovery', status: 'skipped', message: `opencode probe could not start: ${result.error}` };
  }
  if (result.status !== 0) {
    return { target: 'opencode', check: 'runtime_discovery', status: 'failed', message: `opencode debug skill exited ${result.status}: ${output.trim()}` };
  }
  if (!/\bwork-plan\b/.test(output)) {
    return { target: 'opencode', check: 'runtime_discovery', status: 'failed', message: 'opencode debug skill did not list work-plan' };
  }
  return { target: 'opencode', check: 'runtime_discovery', status: 'passed', message: 'opencode debug skill listed work-plan' };
}

function liveProbeCommand(target, roots) {
  const prompt = 'Do not edit files or run tools. If a Workspine skill named work-plan is available in this session, answer exactly GSDD_SKILL_OK. Otherwise answer GSDD_SKILL_MISSING.';
  if (target === 'claude') {
    const claudePrompt = '/work-plan Verification mode only. Do not edit files, do not invoke subagents, and do not run shell commands. If this Workspine work-plan command resolved successfully, answer exactly GSDD_SKILL_OK. Otherwise answer exactly GSDD_SKILL_MISSING.';
    return {
      command: 'claude',
      args: ['-p', claudePrompt, '--no-session-persistence', '--max-budget-usd', '0.25', '--output-format', 'text', '--tools', 'Read'],
      env: makeEnv({ CLAUDE_CONFIG_DIR: roots.claude }),
    };
  }
  if (target === 'codex') {
    return {
      command: 'codex',
      args: ['exec', '-c', 'model_reasoning_effort="high"', '--ephemeral', '--sandbox', 'read-only', '--skip-git-repo-check', prompt],
      env: makeEnv({ HOME: roots.home, USERPROFILE: roots.home, CODEX_HOME: roots.codex }),
    };
  }
  if (target === 'copilot') {
    return {
      command: 'copilot',
      args: ['-p', prompt, '--effort', 'high', '--config-dir', roots.copilot, '--silent', '--no-custom-instructions'],
      env: makeEnv({ HOME: roots.home, USERPROFILE: roots.home, COPILOT_HOME: roots.copilot }),
    };
  }
  return null;
}

function checkLiveRuntime({ target, roots, cwd, probeRunner }) {
  const probe = liveProbeCommand(target, roots);
  if (!probe) {
    return { target, check: 'runtime_discovery', status: 'unproven', message: 'no live probe is defined for this target' };
  }
  const result = runProbe(probe.command, probe.args, {
    cwd,
    env: probe.env,
    timeoutMs: 120000,
    probeRunner,
  });
  const output = `${result.stdout}\n${result.stderr}`;

  if (result.error) {
    return { target, check: 'runtime_discovery', status: 'failed', message: `${target} live probe could not start: ${result.error}` };
  }
  if (result.status !== 0) {
    return { target, check: 'runtime_discovery', status: 'failed', message: `${target} live probe exited ${result.status}: ${output.trim()}` };
  }
  if (!/GSDD_SKILL_OK/.test(output)) {
    return { target, check: 'runtime_discovery', status: 'failed', message: `${target} live probe did not confirm work-plan: ${output.trim()}` };
  }
  return { target, check: 'runtime_discovery', status: 'passed', message: `${target} live probe confirmed work-plan` };
}

export function verifyGlobalRuntimeInstall({ targets, roots, ctx, liveRuntime = false, probeRunner } = {}) {
  const checks = [];

  for (const target of targets) {
    checks.push(checkLayout({ target, roots, ctx }));
    if (target === 'opencode') {
      checks.push(checkOpenCodeRuntime({ roots, cwd: ctx.cwd, probeRunner }));
      continue;
    }
    checks.push(liveRuntime
      ? checkLiveRuntime({ target, roots, cwd: ctx.cwd, probeRunner })
      : {
        target,
        check: 'runtime_discovery',
        status: 'unproven',
        message: 'no model-free runtime discovery probe is available; use the internal liveRuntime pressure harness for authenticated CLI sessions',
      });
  }

  return {
    checks,
    failed: checks.filter((check) => check.status === 'failed'),
    unproven: checks.filter((check) => check.status === 'unproven'),
    skipped: checks.filter((check) => check.status === 'skipped'),
  };
}

/**
 * Return only global targets that already have a Workspine-owned manifest.
 * A directory or an unrelated file is not ownership evidence; a malformed
 * manifest is retained as evidence so the normal preflight can refuse it
 * without touching the target.
 */
export function getManifestOwnedGlobalTargets({ roots = resolveGlobalInstallRoots() } = {}) {
  const manifestPathPresent = (rootDir) => {
    try {
      lstatSync(join(rootDir, GLOBAL_MANIFEST_FILENAME));
      return true;
    } catch (error) {
      return error?.code !== 'ENOENT';
    }
  };
  const expectedManifestRoots = {
    claude: [roots.claude],
    opencode: [roots.opencodeSkills, roots.opencode],
    codex: [roots.codexSkills, roots.codex],
    copilot: [roots.copilotSkills, roots.copilot],
  };
  return GLOBAL_AGENT_IDS.filter((target) => {
    const manifestRoots = [...new Set(expectedManifestRoots[target])];
    return manifestRoots.every(manifestPathPresent);
  });
}

/**
 * Health and update both inspect partially owned installations when native
 * Workspine files remain. Shared agent-skills ownership alone is not enough
 * to infer OpenCode/Codex/Copilot ownership.
 */
export function getGlobalReconciliationTargets({ roots = resolveGlobalInstallRoots(), ctx } = {}) {
  const pathPresentOrUnreadable = (filePath) => {
    try {
      lstatSync(filePath);
      return true;
    } catch (error) {
      return error?.code !== 'ENOENT';
    }
  };
  const fullyOwned = new Set(getManifestOwnedGlobalTargets({ roots }));
  return GLOBAL_AGENT_IDS.filter((target) => {
    if (fullyOwned.has(target)) return true;
    if (!ctx) return false;
    const nativeSpecs = buildGlobalInstallSpecs(target, roots, ctx)
      .filter((spec) => spec.runtime !== 'agent-skills');
    return nativeSpecs.some((spec) =>
      pathPresentOrUnreadable(join(spec.rootDir, GLOBAL_MANIFEST_FILENAME))
      || spec.entries.some((entry) => pathPresentOrUnreadable(join(spec.rootDir, entry.relativePath))));
  });
}

export function collectGlobalInstallSpecs({ target, roots, ctx }) {
  return buildGlobalInstallSpecs(target, roots, ctx);
}

export function buildSharedAgentSkillsSpec({ roots, ctx }) {
  return globalInstallSpec(roots, 'agent-skills', roots.agentSkills, buildAgentCompatibleGlobalSkillEntries(ctx));
}

function deduplicateBlockedWarnings(blockedList) {
  const seen = new Set();
  const deduped = [];
  for (const item of blockedList) {
    const key = item.status === 'skipped_linked' && item.linkPath
      ? `link:${item.linkPath.toLowerCase()}`
      : `file:${item.relativePath}:${item.status}`;
    if (seen.has(key)) continue;
    seen.add(key);
    deduped.push(item);
  }
  return deduped;
}

async function reconcileGlobalTargets({ ctx, targets, dryRun = false, heading = 'installing' }) {
  const roots = resolveGlobalInstallRoots(ctx.globalInstallRootOptions);
  if (!targets || targets.length === 0) {
    console.error('ERROR: no manifest-owned global install targets found. Run `npx -y workspine install --global --tools <target>` first.');
    process.exitCode = 1;
    return { targets: [], reports: [], blocked: true };
  }

  const invalidMessage = validateGlobalTools(targets);
  if (invalidMessage) {
    console.error(invalidMessage);
    process.exitCode = 1;
    return { targets, reports: [], blocked: true };
  }

  console.log(`Workspine global ${heading} - reconciling manifest-owned runtime surfaces${dryRun ? ' (dry run)' : ''}\n`);
  const installPlans = targets.map((target) => planInstallTarget({
    target,
    roots,
    ctx,
    strictOwnership: heading === 'update',
  }));
  const hasSharedLinks = installPlans.some((plan) =>
    plan.plans.some((spec) => spec.results.some((result) => result.status === 'shared_link')));
  const hasAgentSkillsSpec = installPlans.some((plan) =>
    plan.plans.some((spec) => spec.runtime === 'agent-skills'));
  let extraSharedPlan = null;
  if (hasSharedLinks && !hasAgentSkillsSpec) {
    extraSharedPlan = preflightInstallSpec(buildSharedAgentSkillsSpec({ roots, ctx }), {
      strictOwnership: heading === 'update',
    });
  }
  const selectedSetBlocked = installPlans.some((plan) => plan.blocked.length > 0)
    || Boolean(extraSharedPlan?.blocked?.length);
  const writtenSpecs = new Map();
  const reports = installPlans.map((plan) => completeInstallTarget(plan, {
    ctx,
    dryRun,
    selectedSetBlocked,
    writtenSpecs,
  }));
  let extraSharedResults = null;
  if (extraSharedPlan && !dryRun && !selectedSetBlocked) {
    const key = `${extraSharedPlan.runtime}:${resolve(extraSharedPlan.rootDir)}`;
    extraSharedResults = writtenSpecs.has(key) ? writtenSpecs.get(key) : writeInstallSpec(extraSharedPlan, ctx);
    writtenSpecs.set(key, extraSharedResults);
  }

  let hasBlocked = Boolean(extraSharedPlan?.blocked?.length);
  const linkedFixes = [];
  for (const report of reports) {
    const actionSummary = dryRun
      ? `${report.wouldWriteCount} file(s) would be written, ${report.wouldRemoveCount} stale file(s) would be removed`
      : selectedSetBlocked
        ? `${report.wouldWriteCount} file(s) not written; selected set blocked during preflight`
        : `${report.writtenCount} written, ${report.unchangedCount} unchanged, ${report.removedCount} stale removed`;
    console.log(`  - ${report.target}: ${actionSummary} (${report.rootDir})`);
    if (report.blocked.length > 0) {
      hasBlocked = true;
      const deduped = deduplicateBlockedWarnings(report.blocked);
      for (const blocked of deduped.slice(0, 5)) {
        if (blocked.status === 'skipped_linked' && blocked.linkPath) {
          const linkDisplay = displayPath(blocked.linkPath);
          const targetSuffix = blocked.linkTarget ? ` -> ${displayPath(blocked.linkTarget)}` : '';
          console.log(`    WARN ${blocked.relativePath}: linked ${linkDisplay}${targetSuffix} (outside managed shared skills)`);
          linkedFixes.push(`mv "${linkDisplay}" "${linkDisplay}.bak" && npx -y workspine@latest update --global`);
        } else {
          console.log(`    WARN ${blocked.relativePath}: ${blocked.message}`);
        }
      }
      if (deduped.length > 5) {
        console.log(`    WARN ${deduped.length - 5} more file(s) were skipped`);
      }
    }
  }
  if (extraSharedPlan?.blocked?.length) {
    for (const blocked of deduplicateBlockedWarnings(extraSharedPlan.blocked).slice(0, 5)) {
      console.log(`    WARN agent-skills ${blocked.relativePath}: ${blocked.message}`);
    }
  }

  if (hasBlocked) {
    const uniqueFixes = [...new Set(linkedFixes)];
    if (heading === 'update' && uniqueFixes.length > 0) {
      console.error(`\nGlobal update blocked. Manual resolution is required before retrying.\nFix: ${uniqueFixes[0]}`);
    } else {
      console.error(heading === 'update'
        ? '\nGlobal update blocked. Manual resolution is required before retrying; review the warnings and run `npx -y workspine@latest health --global` after resolving them.'
        : '\nGlobal reconciliation finished with skipped files. Review them before retrying.');
    }
    process.exitCode = 1;
    return { targets, reports, blocked: true };
  }
  if (heading === 'update' && !dryRun) {
    const allResults = [...writtenSpecs.values()].flat();
    const totalWritten = allResults.filter((result) => result.status === 'written').length;
    const totalUnchanged = allResults.filter((result) => result.status === 'unchanged').length;
    const totalRemoved = allResults.filter((result) => result.status === 'removed_stale' || result.status === 'removed_missing').length;
    const changed = totalWritten + totalRemoved;
    console.log('');
    console.log(changed > 0
      ? `Updated: ${totalWritten} written, ${totalUnchanged} unchanged, ${totalRemoved} removed.`
      : `Updated: no changes needed (${totalUnchanged} files already up to date).`);
    console.log(changed > 0
      ? 'Restart: restart your coding agent to pick up updated skills.'
      : 'Restart: not needed (no files changed).');
    console.log('Next: run `npx -y workspine@latest health --global` to verify.');
    return { targets, reports, blocked: false };
  }
  console.log(`\nGlobal ${heading === 'install' ? 'install' : 'reconciliation'} complete.`);
  return { targets, reports, blocked: false };
}

export function createCmdGlobalUpdate(ctx) {
  return async function cmdGlobalUpdate(...updateArgs) {
    const dryRun = updateArgs.includes('--dry-run') || updateArgs.includes('--dry');
    if (updateArgs.some((arg) => arg === '--workspace-root')) {
      console.error('ERROR: global update does not accept --workspace-root; it operates on personal agent homes.');
      process.exitCode = 1;
      return;
    }
    const roots = resolveGlobalInstallRoots(ctx.globalInstallRootOptions);
    const targets = getGlobalReconciliationTargets({ roots, ctx });
    return reconcileGlobalTargets({ ctx, targets, dryRun, heading: 'update' });
  };
}

export function createCmdInstall(ctx) {
  return async function cmdInstall(...installArgs) {
    // A15-44: fail before any write when a flag is unknown, duplicated, or missing its value.
    const flagError = validateCommandShape('install', installArgs);
    if (flagError) {
      console.error(`ERROR: ${flagError}`);
      process.exitCode = 1;
      return;
    }
    const globalFlag = installArgs.includes('--global') || installArgs.includes('-g');
    const localFlag = installArgs.includes('--local');
    const autoFlag = installArgs.includes('--auto');
    const dryRun = installArgs.includes('--dry-run') || installArgs.includes('--dry');
    const verifyRuntime = installArgs.includes('--verify-runtime');
    const liveRuntime = installArgs.includes('--live-runtime');
    const toolsFlag = parseFlagValue(installArgs, '--tools');

    if (toolsFlag.invalid) {
      console.error('ERROR: --tools requires a value. Example: npx -y workspine install --global --tools claude,opencode');
      process.exitCode = 1;
      return;
    }

    if (localFlag) {
      console.error('ERROR: local project installation is `npx -y workspine init`. Global installation is `npx -y workspine install --global`.');
      process.exitCode = 1;
      return;
    }

    if (!globalFlag) {
      console.error('ERROR: install currently requires --global. For repo-local setup, run `npx -y workspine init`.');
      process.exitCode = 1;
      return;
    }

    if (verifyRuntime || liveRuntime) {
      console.error('ERROR: runtime probing is not part of the public install command. Use `npx -y workspine health` for repo-local setup checks; runtime pressure probes live in tests.');
      process.exitCode = 1;
      return;
    }

    const roots = resolveGlobalInstallRoots(ctx.globalInstallRootOptions);
    const targets = await resolveGlobalInstallTargets({
      args: installArgs,
      promptApi: ctx.globalInstallPromptApi,
      output: process.stdout,
      roots,
    });

    if (targets.length === 0) {
      const autoHint = autoFlag
        ? `No supported agent homes were detected for --auto. Choose one explicitly:\n  ${explicitGlobalInstallCommands().join('\n  ')}`
        : `Use --tools ${supportedGlobalTargets()} or run interactively.`;
      console.error(`ERROR: no global install targets selected. ${autoHint}`);
      process.exitCode = 1;
      return;
    }

    const invalidMessage = validateGlobalTools(targets);
    if (invalidMessage) {
      console.error(invalidMessage);
      process.exitCode = 1;
      return;
    }

    return reconcileGlobalTargets({ ctx, targets, dryRun, heading: 'install' });
  };
}
