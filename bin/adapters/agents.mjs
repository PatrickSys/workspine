import { existsSync, readFileSync } from 'fs';
import { writeFileSync } from '../lib/migration-writes.mjs';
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
        writeFileSync(agentsPath, renderAgentsFileContent({ stateDirName }));
        return true;
      }

      const existing = readFileSync(agentsPath, 'utf-8');
      const next = upsertBoundedBlock(existing, block);
      if (next === existing) return false;
      writeFileSync(agentsPath, next);
      return true;
    },
    summary(action) {
      return `${action} root AGENTS.md (bounded GSDD block)`;
    },
  };
}

export { createRootAgentsAdapter };
