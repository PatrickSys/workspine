// init.mjs - thin public facade for init/update commands and prompt helpers

import { createCmdInit, createCmdUpdate } from './init-flow.mjs';
import { createInitPromptApi, promptChoiceList } from './init-prompts.mjs';
import { buildRuntimeChoices, detectPlatforms, getCommandHelpText, getHelpText, normalizeRequestedTools } from './init-runtime.mjs';

function cmdHelp(targetCommand) {
  const specific = typeof targetCommand === 'string' ? getCommandHelpText(targetCommand) : null;
  console.log((specific || getHelpText()).trimEnd());
}

export {
  buildRuntimeChoices,
  cmdHelp,
  createCmdInit,
  createCmdUpdate,
  createInitPromptApi,
  detectPlatforms,
  normalizeRequestedTools,
  promptChoiceList,
};
