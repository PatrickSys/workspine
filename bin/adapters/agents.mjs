import { existsSync, readFileSync } from 'fs';
import { writeGeneratedText } from '../lib/generated-text.mjs';
import { join } from 'path';

const SOURCE_FILE = 'bin/adapters/agents.mjs';

function createRootAgentsAdapter({ cwd, stateDirName = '.work', renderAgentsBoundedBlock, renderAgentsFileContent, upsertBoundedBlock }, name = 'agents') {
  return {
    id: 'agents',
    name,
    sourceFile: SOURCE_FILE,
    kind: 'governance_only',
    subagentFiles: [],
    generatedFiles() {
      return ['AGENTS.md'];
    },
    detect() {
      return false;
    },
    isInstalled() {
      return existsSync(join(cwd, 'AGENTS.md'));
    },
    generate() {
      const agentsPath = join(cwd, 'AGENTS.md');
      const block = renderAgentsBoundedBlock({ stateDirName });

      if (!existsSync(agentsPath)) {
        writeGeneratedText(agentsPath, renderAgentsFileContent({ stateDirName }));
        return true;
      }

      const existing = readFileSync(agentsPath, 'utf-8');
      const next = upsertBoundedBlock(existing, block);
      if (next === existing) return false;
      writeGeneratedText(agentsPath, next);
      return true;
    },
    summary(action) {
      return `${action} root AGENTS.md (bounded GSDD block)`;
    },
  };
}

export { createRootAgentsAdapter };
