import { existsSync } from 'fs';
import { mkdirSync } from '../lib/migration-writes.mjs';
import { writeGeneratedText } from '../lib/generated-text.mjs';
import { join } from 'path';
import { SUBAGENT_IDS } from '../lib/workflows.mjs';

const SOURCE_FILE = 'bin/adapters/codex.mjs';

function safeTomlString(value) {
  return value.replace(/[\\"]/g, '\\$&').replace(/\n/g, '\\n');
}

function renderCodexApproachExplorer(delegateContent, modelId = null) {
  const safe = delegateContent.trim().replaceAll('"""', '"" "');
  const modelLine = modelId ? `model = "${safeTomlString(modelId)}"\n` : '';
  return `name = "${SUBAGENT_IDS.approachExplorer}"
description = "Explores implementation approaches for a phase and aligns with the user through structured questioning before planning begins."
model_reasoning_effort = "high"
${modelLine}
developer_instructions = """
${safe}
"""
`;
}

function renderCodexPlanChecker(delegateContent, modelId = null) {
  const safe = delegateContent.trim().replaceAll('"""', '"" "');
  const modelLine = modelId ? `model = "${safeTomlString(modelId)}"\n` : '';
  return `name = "${SUBAGENT_IDS.planChecker}"
description = "Fresh-context plan checker for GSDD plan drafts. Review-only; never edits plans directly."
sandbox_mode = "read-only"
model_reasoning_effort = "high"
${modelLine}
developer_instructions = """
${safe}
"""
`;
}

function createCodexAdapter({
  cwd,
  getDelegateContent,
  getRuntimeModelOverride,
  loadProjectModelConfig,
}) {
  const agentsDir = join(cwd, '.codex', 'agents');

  return {
    id: 'codex',
    name: 'codex',
    sourceFile: SOURCE_FILE,
    kind: 'native_capable',
    subagentFiles: [
      `.codex/agents/${SUBAGENT_IDS.planChecker}.toml`,
      `.codex/agents/${SUBAGENT_IDS.approachExplorer}.toml`,
    ],
    generatedFiles() {
      return [...this.subagentFiles];
    },
    detect() {
      return existsSync(join(cwd, '.codex'));
    },
    isInstalled() {
      return existsSync(agentsDir);
    },
    generate() {
      const config = loadProjectModelConfig(cwd);
      const checkerModelId = getRuntimeModelOverride(config, 'codex', 'plan-checker');
      const explorerModelId = getRuntimeModelOverride(config, 'codex', 'approach-explorer');

      mkdirSync(agentsDir, { recursive: true });

      // Checker agent (read-only reviewer, spawned by the portable skill's orchestration loop)
      writeGeneratedText(
        join(agentsDir, `${SUBAGENT_IDS.planChecker}.toml`),
        renderCodexPlanChecker(getDelegateContent('plan-checker.md'), checkerModelId)
      );
      // Approach explorer agent (interactive, spawned by the portable skill's approach exploration step)
      writeGeneratedText(
        join(agentsDir, `${SUBAGENT_IDS.approachExplorer}.toml`),
        renderCodexApproachExplorer(getDelegateContent('approach-explorer.md'), explorerModelId)
      );
    },
    summary(action) {
      return `${action} Codex CLI native agents (.codex/agents/${SUBAGENT_IDS.planChecker}.toml, .codex/agents/${SUBAGENT_IDS.approachExplorer}.toml)`;
    },
  };
}

export {
  createCodexAdapter,
  renderCodexApproachExplorer,
  renderCodexPlanChecker,
};
