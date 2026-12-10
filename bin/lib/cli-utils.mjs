// cli-utils.mjs — Pure CLI utility functions (no external deps)

export function parseFlagValue(flagArgs, flagName) {
  const idx = flagArgs.indexOf(flagName);
  if (idx === -1) return { present: false, value: null, invalid: false };

  const value = flagArgs[idx + 1];
  if (!value || value.startsWith('--')) {
    return { present: true, value: null, invalid: true };
  }

  return { present: true, value, invalid: false };
}

export function parseToolsFlag(flagArgs) {
  const { value } = parseFlagValue(flagArgs, '--tools');
  if (!value) return [];
  if (value === 'all') return ['claude', 'opencode', 'codex', 'agents', 'cursor', 'copilot', 'gemini'];
  return value.split(',').map((v) => v.trim()).filter(Boolean);
}

export function parseAutoFlag(flagArgs) {
  return flagArgs.includes('--auto');
}

export function output(data) {
  console.log(JSON.stringify(data, null, 2));
}

// The scaffold phase number and name become one directory name under phases/, so neither may carry
// a path segment. The pre-write guard and cmdScaffold share this one definition, so a refused
// scaffold is refused before the update-awareness check can fetch from the registry or write its cache.
const SCAFFOLD_PHASE_NUMBER_RE = /^\d+(?:\.\d+)*[a-z]?$/i;
const UNSAFE_PHASE_NAME_RE = /[<>:"/\\|?*\u0000-\u001f]/;

export function scaffoldArgumentError(phaseNumber, phaseName = 'phase') {
  if (!SCAFFOLD_PHASE_NUMBER_RE.test(phaseNumber)) {
    return `Invalid phase number: ${phaseNumber}. Use digits with optional .N segments and an optional letter suffix, for example 3, 3.1 or 9a.`;
  }
  if (UNSAFE_PHASE_NAME_RE.test(phaseName)) {
    return `Invalid phase name: ${phaseName}. A phase name cannot contain / \\ < > : " | ? * or control characters.`;
  }
  return null;
}
