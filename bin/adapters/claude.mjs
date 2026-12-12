import { existsSync } from 'fs';
import { mkdirSync } from '../lib/migration-writes.mjs';
import { writeGeneratedText } from '../lib/generated-text.mjs';
import { join } from 'path';
import {
  PLAN_CHECK_DIMENSIONS,
  MAX_CHECKER_CYCLES,
  CHECKER_STATUSES,
} from '../lib/plan-constants.mjs';
import { localizeStateDirReferences } from '../lib/rendering.mjs';
import { SUBAGENT_IDS, WORKFLOWS } from '../lib/workflows.mjs';

const SOURCE_FILE = 'bin/adapters/claude.mjs';

const CLAUDE_MODEL_PROFILES = {
  quality: 'opus',
  balanced: 'sonnet',
  budget: 'haiku',
};

function renderClaudeApproachExplorer(delegateContent, modelAlias = 'opus') {
  return `---
name: ${SUBAGENT_IDS.approachExplorer}
description: Explores implementation approaches for a phase and aligns with the user through structured questioning before planning begins.
model: ${modelAlias}
tools: Read, Grep, Glob, WebSearch, WebFetch, Write, AskUserQuestion
---

${delegateContent.trim()}
`;
}

function renderClaudePlanChecker(delegateContent, modelAlias = 'sonnet') {
  return `---
name: ${SUBAGENT_IDS.planChecker}
description: Fresh-context plan checker for GSDD plan drafts. Review-only; never edits plans directly.
model: ${modelAlias}
tools: Read, Grep, Glob
---

${delegateContent.trim()}
`;
}

function renderClaudePlanSkill({ portableContractPath = '.agents/skills/work-plan/SKILL.md', stateDirName = '.work' } = {}) {
  const contractSection = portableContractPath
    ? `Portable contract:
- Read \`${portableContractPath}\` first. That file remains the canonical vendor-agnostic plan contract.
- Keep the portable contract honest: it defines the workflow, but it does not by itself prove fresh-context checker orchestration across runtimes.
- If the portable skill says plan is still a stub, treat that as a portability-status warning for the generic surface, not as a stop signal for this Claude-native adapter path.`
    : `Workflow contract:
- This globally installed skill is the canonical Claude-native \`work-plan\` workflow contract.
- Keep the workflow portable: use repo-local \`.work/\` artifacts for project state and do not require repo-local \`.agents/skills/\` files to exist.
- Do not claim that other runtimes have the same behavior unless their own adapters explicitly implement and prove it.`;
  const planningContract = portableContractPath
    ? `\`${portableContractPath}\``
    : 'this skill';

  const content = `---
name: work-plan
description: ${WORKFLOWS.find(({ name }) => name === 'work-plan').description}
argument-hint: [phase-number]
---

You are the Claude-native \`/work-plan\` skill for GSDD phase planning.

${contractSection}

Native Claude adapter rule:
- This skill is the canonical Claude-native entry surface for \`/work-plan\`.
- Stay in the primary Claude context for orchestration. Do NOT fork this skill into a subagent, because the checker must run as its own fresh-context subagent.
- Use the native \`${SUBAGENT_IDS.planChecker}\` subagent to regain the fresh-context checker pass that portable markdown alone cannot guarantee.
- Do NOT claim that other runtimes have the same behavior unless their own adapters explicitly implement and prove it.

Execution flow:
1. Read \`.work/SPEC.md\` and \`.work/ROADMAP.md\` when present, \`.work/config.json\`, relevant phase research, and any existing phase plan files.
2. Classify the target through the portable planning contract: a bounded multi-step change without a roadmap selects brownfield-change; a tiny self-contained change selects work-quick; an existing roadmap keeps phase selection unless an active bounded change owns the request or the owner selects a standalone change. For brownfield use CHANGE.md as identity and plan body, HANDOFF.md as context-only, and the portable brownfield lifecycle commands in place of phase paths throughout this flow. Read SPEC/ROADMAP only when present.
3. **Approach exploration** (before planning): for brownfield, use owner-confirmed decisions in CHANGE.md, stop for unresolved material choices, and skip the phase APPROACH procedure a-f below. Do not create or require a phase APPROACH.md for brownfield.
   a. Check \`.work/config.json\` for \`workflow.discuss\`. If \`false\` or missing, skip to step 4 and report \`reduced_alignment\` in the summary.
   b. Check if \`{phase_dir}/{padded_phase}-APPROACH.md\` exists. If it does, offer the user: "Use existing" / "Update it" / "View it". If "Use existing", load decisions, then validate the alignment proof before step 4; proofless or invalid existing APPROACH.md must be updated, not silently trusted.
   c. If no APPROACH.md exists (or user chose "Update"): invoke the native \`${SUBAGENT_IDS.approachExplorer}\` subagent with the phase goal, requirement IDs, project config from \`.work/config.json\` (especially \`workflow.discuss\`), SPEC locked decisions, phase research, and relevant codebase files.
   d. The explorer runs a GSD-style interactive conversation with the user (gray areas, research, deep-dive questions, assumptions) and writes APPROACH.md.
   e. Before planning, confirm APPROACH.md records all canonical proof fields: \`alignment_status\`, \`alignment_method\`, \`user_confirmed_at\`, \`explicit_skip_approved\`, \`skip_scope\`, \`skip_rationale\`, and \`confirmed_decisions\`. For \`alignment_status: user_confirmed\`, \`confirmed_decisions\` must name the locked decisions and skip fields may be \`false\`/\`N/A\`; for \`alignment_status: approved_skip\`, \`explicit_skip_approved: true\`, \`skip_scope\`, and \`skip_rationale\` must be substantive. Agent-only "No questions needed" is not valid proof under \`workflow.discuss: true\`.
   f. Load APPROACH.md decisions as locked constraints alongside SPEC.md decisions.
4. Produce the selected plan according to ${planningContract}: brownfield writes CHANGE.md#Implementation Plan with its owner-confirmed decisions; phases write PLAN.md with APPROACH.md decisions (if any) as locked constraints.
5. If \`.work/config.json\` has \`workflow.planCheck: false\`, stop after planner self-check and explicitly report reduced assurance. This only skips the independent checker; it does not skip the phase alignment-proof gate when \`workflow.discuss: true\`. Brownfield still requires owner-confirmed CHANGE.md decisions.
6. If \`workflow.planCheck: true\`, invoke the native \`${SUBAGENT_IDS.planChecker}\` subagent with fresh context.
7. Pass only explicit inputs to the checker:
   - target phase goal and requirement IDs
   - relevant locked decisions / deferred items from \`.work/SPEC.md\`
   - project config from \`.work/config.json\`, especially \`workflow.discuss\` and \`workflow.planCheck\`; discuss controls phase APPROACH exploration
   - for phases: approach decisions from \`.work/phases/*-APPROACH.md\` (if exists) and relevant phase research
   - for brownfield: owner-confirmed decisions in CHANGE.md; HANDOFF.md is judgment-only context
   - produced \`.work/brownfield-change/CHANGE.md\` for brownfield (Goal, scope, Done When, and Implementation Plan replace phase inputs), or \`.work/phases/*-PLAN.md\` file(s) for roadmap phases
   - the exact persisted \`lastDecisionsDigest\` snapshot from the successful plan preflight, if present, including an explicitly persisted empty snapshot
8. Require the checker to return a single JSON object with this shape:
   {
     "status": "issues_found",
     "summary": "One sentence overall assessment",
     "issues": [
       {
         "dimension": "${PLAN_CHECK_DIMENSIONS.join(' | ')}",
         "severity": "blocker | warning",
         "description": "What is wrong",
         "plan": "01-PLAN",
         "task": "1-02",
         "fix_hint": "Specific revision instruction"
       }
     ]
   }
   The \`decision_compliance\` dimension is warnings-only this phase: compare every PLAN \`decision_dispositions\` body hash and \`authority_fingerprint\` directly to that snapshot, inspect required notes and challenged-item surfacing, report \`skipped\` when the digest is absent, and require an explicitly persisted empty snapshot to remain empty rather than substituting a recomputed digest.
   Status must be either "${CHECKER_STATUSES[0]}" or "${CHECKER_STATUSES[1]}". Use "passed" only when "issues": []; any blocker or warning must use "issues_found".
9. If the checker returns \`passed\`, finish and summarize.
10. If the checker returns \`issues_found\`, revise the existing plan files only where needed, then run the checker again.
11. Maximum ${MAX_CHECKER_CYCLES} checker cycles total. If any blockers or warnings remain after cycle ${MAX_CHECKER_CYCLES}, stop and escalate to the user instead of pretending the plan is ready.

Return a concise orchestration summary:
- target phase
- whether approach exploration ran (and alignment level: full | reduced_alignment | skipped)
- whether native plan checking ran
- checker cycle count
- final result: passed | reduced_assurance | escalated

Never return raw checker JSON without summarizing it.
`;
  return localizeStateDirReferences(content, { stateDirName });
}

function renderClaudePlanCommand({ skillPath = '.claude/skills/work-plan/SKILL.md' } = {}) {
  return `---
description: Compatibility alias - ${WORKFLOWS.find(({ name }) => name === 'work-plan').description}
argument-hint: [phase-number]
allowed-tools: Read
---

Read \`${skillPath}\` and execute that skill as the canonical Claude-native \`/work-plan\` entry.

Rules:
- Do NOT duplicate orchestration logic here.
- Do NOT fork into a separate planning subagent.
- Preserve the argument value and apply it when resolving the target phase.
`;
}

function createClaudeAdapter({ cwd, workflows, stateDirName = '.work', renderSkillContent, getDelegateContent, resolveRuntimeAgentModel }) {
  const skillsDir = join(cwd, '.claude', 'skills');
  const commandsDir = join(cwd, '.claude', 'commands');
  const agentsDir = join(cwd, '.claude', 'agents');

  return {
    id: 'claude',
    name: 'claude',
    sourceFile: SOURCE_FILE,
    kind: 'native_capable',
    subagentFiles: [
      `.claude/agents/${SUBAGENT_IDS.planChecker}.md`,
      `.claude/agents/${SUBAGENT_IDS.approachExplorer}.md`,
    ],
    generatedFiles() {
      return [
        ...workflows.map(({ name }) => `.claude/skills/${name}/SKILL.md`),
        '.claude/commands/work-plan.md',
        ...this.subagentFiles,
      ];
    },
    detect() {
      return existsSync(join(cwd, 'CLAUDE.md')) || existsSync(join(cwd, '.claude'));
    },
    isInstalled() {
      return existsSync(skillsDir) || existsSync(commandsDir) || existsSync(agentsDir);
    },
    generate() {
      const checkerModelAlias = resolveRuntimeAgentModel({
        cwd,
        runtime: 'claude',
        agentId: 'plan-checker',
        profileMap: CLAUDE_MODEL_PROFILES,
      });
      const explorerModelAlias = resolveRuntimeAgentModel({
        cwd,
        runtime: 'claude',
        agentId: 'approach-explorer',
        profileMap: CLAUDE_MODEL_PROFILES,
      });
      for (const workflow of workflows) {
        const dir = join(skillsDir, workflow.name);
        mkdirSync(dir, { recursive: true });
        const content = workflow.name === 'work-plan'
          ? renderClaudePlanSkill({ stateDirName })
          : renderSkillContent(workflow, { stateDirName });
        writeGeneratedText(join(dir, 'SKILL.md'), content);
      }

      mkdirSync(commandsDir, { recursive: true });
      writeGeneratedText(join(commandsDir, 'work-plan.md'), renderClaudePlanCommand());

      mkdirSync(agentsDir, { recursive: true });
      writeGeneratedText(
        join(agentsDir, `${SUBAGENT_IDS.planChecker}.md`),
        renderClaudePlanChecker(getDelegateContent('plan-checker.md'), checkerModelAlias)
      );
      writeGeneratedText(
        join(agentsDir, `${SUBAGENT_IDS.approachExplorer}.md`),
        renderClaudeApproachExplorer(getDelegateContent('approach-explorer.md'), explorerModelAlias)
      );
    },
    summary(action) {
      return `${action} Claude Code skills (.claude/skills/work-*), the native plan command (.claude/commands/work-plan.md), and native agents (.claude/agents/work-*.md)`;
    },
  };
}

export {
  createClaudeAdapter,
  CLAUDE_MODEL_PROFILES,
  renderClaudeApproachExplorer,
  renderClaudePlanChecker,
  renderClaudePlanCommand,
  renderClaudePlanSkill,
};
