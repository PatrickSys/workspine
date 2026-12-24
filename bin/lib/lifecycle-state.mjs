import { existsSync, readFileSync, readdirSync, realpathSync } from 'fs';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'path';

const BROWNFIELD_CHANGE_DIR = 'brownfield-change';

const PHASE_LINE_RE = /^\s*[-*]\s*\[([ x-])\]\s*\*\*Phase\s+(\d+(?:\.\d+)*[a-z]?)(?:\s+\([^()\r\n]{1,80}\))?:\s*(.+?)\*\*(?:\s+—\s+\[([^\]]+)])?/i;
const PHASE_DETAIL_HEADING_RE = /^(#{3,})\s+Phase\s+(\d+(?:\.\d+)*[a-z]?)(?::|$)/i;
const PHASE_DETAIL_STATUS_RE = /^\s*\*\*Status\*\*:\s*\[([ x-])\]/i;
const ACTIVE_MILESTONE_HEADING_RE = /^#{2,3}\s+(v[^\s]+)\s+(.+)$/im;
const MILESTONE_LEDGER_HEADING_RE = /^##\s+(?:(✅)\s+)?(v[^\s]+)\s*(?:—|-)?\s*(.*)$/i;
const DETAILS_LINE_RE = /^(?:\[[ xX-]\][ \t]+)?<\/?details(?=\s|>|$)/i;
const DETAILS_TAG_RE = /<\/?details(?=\s|>|$)/gi;
const INERT_MARKUP_RE = /<!--.*?-->|(?<!`)(`+)(?!`).*?(?<!`)\1(?!`)/g;

export function evaluateLifecycleState({ planningDir, provenance = null } = {}) {
  if (!planningDir) {
    throw new Error('planningDir is required');
  }

  const specPath = join(planningDir, 'SPEC.md');
  const roadmapPath = join(planningDir, 'ROADMAP.md');
  const milestonesPath = join(planningDir, 'MILESTONES.md');
  const phasesDir = join(planningDir, 'phases');

  const spec = readTextIfExists(specPath);
  const roadmap = readTextIfExists(roadmapPath);
  const milestones = readTextIfExists(milestonesPath);
  const brownfieldChange = readBrownfieldChangeState(planningDir);
  const nonPhaseState = deriveNonPhaseState({
    planningDir,
    hasSpec: Boolean(spec.trim()),
    hasRoadmap: Boolean(roadmap.trim()),
    brownfieldChange,
  });

  const phases = parseActiveRoadmapPhases(roadmap);
  const phaseStatusAlignment = evaluateRoadmapPhaseStatusAlignment(roadmap);
  const structuralPhaseArtifacts = collectPhaseArtifacts(phasesDir);
  const malformedPlanFrontmatter = [];
  const { currentArtifacts: phaseArtifacts, historicalArtifacts: historicalPhaseArtifacts } = partitionPlanChains(
    structuralPhaseArtifacts,
    { companionKinds: ['summary', 'verification'], malformedPlanFrontmatter }
  );
  const enrichedPhases = phases.map((phase) => {
    const matchingArtifacts = phaseArtifacts.filter((artifact) => artifact.phaseToken === phase.number);
    const hasPlan = matchingArtifacts.some((artifact) => artifact.kind === 'plan');
    const hasSummary = matchingArtifacts.some((artifact) => artifact.kind === 'summary');
    return {
      ...phase,
      hasArtifacts: matchingArtifacts.length > 0,
      hasLifecycleArtifacts: hasPlan || hasSummary,
      hasPlan,
      hasSummary,
      artifacts: matchingArtifacts,
    };
  });

  const incompletePlans = findUnpairedPlanArtifacts(phaseArtifacts, { companionKind: 'summary' });

  const counts = {
    total: enrichedPhases.length,
    completed: enrichedPhases.filter((phase) => phase.status === 'done').length,
    inProgress: enrichedPhases.filter((phase) => phase.status === 'in_progress').length,
    notStarted: enrichedPhases.filter((phase) => phase.status === 'not_started').length,
  };

  const milestoneLedger = parseMilestoneLedger(milestones);
  const currentMilestone = deriveCurrentMilestone({
    roadmap,
    planningDir,
    milestoneLedger,
    counts,
  });

  return {
    paths: {
      specPath,
      roadmapPath,
      milestonesPath,
      phasesDir,
    },
    currentMilestone,
    phases: enrichedPhases,
    currentPhase: enrichedPhases.find((phase) => phase.status === 'in_progress') || null,
    nextPhase: enrichedPhases.find((phase) => phase.status === 'not_started') || null,
    counts,
    phaseArtifacts,
    historicalPhaseArtifacts,
    incompletePlans,
    malformedPlanFrontmatter,
    brownfieldChange,
    nonPhaseState,
    phaseStatusAlignment,
    requirementAlignment: evaluateRequirementAlignment(spec, enrichedPhases, phaseStatusAlignment),
    provenance: provenance
      ? {
          provided: true,
          ...provenance,
        }
      : { provided: false },
  };
}

function evaluateRoadmapPhaseStatusAlignment(roadmap) {
  if (!roadmap) return { mismatches: [] };

  const overview = new Map();
  const details = new Map();
  let currentDetailPhase = null;

  for (const { line, archived } of scanRoadmapLines(roadmap)) {
    if (archived) continue;

    const phaseMatch = line.match(PHASE_LINE_RE);
    if (phaseMatch) {
      const phaseToken = normalizePhaseToken(phaseMatch[2]);
      const status = normalizePhaseStatus(phaseMatch[1]);
      if (!overview.has(phaseToken)) overview.set(phaseToken, []);
      overview.get(phaseToken).push(status);
      continue;
    }

    const headingMatch = line.match(PHASE_DETAIL_HEADING_RE);
    if (headingMatch) {
      currentDetailPhase = normalizePhaseToken(headingMatch[2]);
      if (!details.has(currentDetailPhase)) details.set(currentDetailPhase, []);
      continue;
    }

    if (/^#+\s+/.test(line)) {
      currentDetailPhase = null;
      continue;
    }

    const statusMatch = line.match(PHASE_DETAIL_STATUS_RE);
    if (statusMatch && currentDetailPhase) {
      details.get(currentDetailPhase).push(normalizePhaseStatus(statusMatch[1]));
    }
  }

  const mismatches = [];
  const phaseTokens = new Set([...overview.keys(), ...details.keys()]);
  for (const phaseToken of [...phaseTokens].sort(comparePhaseTokens)) {
    const overviewStatuses = overview.get(phaseToken) || [];
    const detailStatuses = details.get(phaseToken) || [];
    if (overviewStatuses.length > 1) {
      mismatches.push(`Phase ${phaseToken} has multiple overview status entries`);
    }
    if (detailStatuses.length > 1) {
      mismatches.push(`Phase ${phaseToken} has multiple Phase Details status entries`);
    }
    if (overviewStatuses.length === 1 && details.has(phaseToken) && detailStatuses.length === 0) {
      mismatches.push(`Phase ${phaseToken} overview exists but Phase Details status is missing`);
    }
    if (detailStatuses.length > 0 && overviewStatuses.length === 0) {
      mismatches.push(`Phase ${phaseToken} Phase Details status exists but overview entry is missing`);
    }
    if (overviewStatuses.length === 1 && detailStatuses.length === 1 && overviewStatuses[0] !== detailStatuses[0]) {
      mismatches.push(`Phase ${phaseToken} overview status ${overviewStatuses[0]} disagrees with Phase Details status ${detailStatuses[0]}`);
    }
  }

  return { mismatches };
}

function comparePhaseTokens(a, b) {
  return String(a).localeCompare(String(b), undefined, { numeric: true, sensitivity: 'base' });
}

function readTextIfExists(filePath) {
  return existsSync(filePath) ? readFileSync(filePath, 'utf-8') : '';
}

function normalizeContent(content) {
  return String(content || '').replace(/\r\n/g, '\n');
}

function escapeRegExp(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function normalizePhaseToken(value) {
  const raw = String(value || '').trim().toLowerCase();
  const match = raw.match(/^(\d+(?:\.\d+)*)([a-z]?)$/i);
  if (!match) return raw;

  const numericSegments = match[1]
    .split('.')
    .map((segment) => String(parseInt(segment, 10)));
  return `${numericSegments.join('.')}${match[2] || ''}`;
}

function normalizePhaseStatus(marker) {
  const normalized = String(marker || '').trim().toLowerCase();
  if (normalized === 'x') return 'done';
  if (normalized === '-') return 'in_progress';
  return 'not_started';
}

function markdownColumn(whitespace, column = 0) {
  for (const char of whitespace) {
    column += char === '\t' ? 4 - (column % 4) : 1;
  }
  return column;
}

function readListBlock(text, indent, listIndents) {
  let block = text;
  let column = indent;
  if (block) {
    // Blank lines can separate blocks inside the same list item.
    while (indent < (listIndents.at(-1) ?? 0)) listIndents.pop();
    while (column - (listIndents.at(-1) ?? 0) <= 3) {
      const item = block.match(/^([-+*]|\d{1,9}[.)])([ \t]+)(?=\S)/);
      if (!item) break;
      const markerEnd = column + item[1].length;
      const contentColumn = markdownColumn(item[2], markerEnd);
      if (contentColumn - markerEnd > 4) break;
      listIndents.push(contentColumn);
      column = contentColumn;
      block = block.slice(item[0].length);
    }
  }
  const listIndent = listIndents.at(-1) ?? 0;
  return { block, blockIndent: column - listIndent, listIndent };
}

function* scanMarkdownLines(content) {
  const listIndents = [];
  let fence = null;
  for (const [index, line] of normalizeContent(content).split('\n').entries()) {
    const source = index === 0 ? line.replace(/^\uFEFF/, '') : line;
    const leading = source.match(/^[ \t]*/)[0];
    const indent = markdownColumn(leading);
    const text = source.slice(leading.length);
    // Rescan a dedented line in the outer list context after its fence ends.
    if (fence && text && indent < fence.indent) fence = null;
    const { block, blockIndent, listIndent } = fence
      ? { block: text, blockIndent: indent - fence.indent, listIndent: fence.indent }
      : readListBlock(text, indent, listIndents);
    const marker = blockIndent <= 3 ? block.match(/^(`{3,}|~{3,})(.*)$/) : null;
    const wasFenced = fence !== null;
    if (fence) {
      if (marker && marker[1][0] === fence.marker[0] && marker[1].length >= fence.marker.length && !marker[2].trim()) {
        fence = null;
      }
    } else if (marker && (marker[1][0] !== '`' || !marker[2].includes('`'))) {
      fence = { marker: marker[1], indent: listIndent };
    }
    yield { line, index, indent, block, blockIndent, listIndent, fenced: wasFenced || fence !== null };
  }
}

// Yield a placeholder for fenced lines so callers can retain source line numbers.
export function* markdownLinesOutsideFences(content) {
  for (const { line, fenced } of scanMarkdownLines(content)) {
    yield fenced ? null : line;
  }
}

export function* scanRoadmapLines(roadmap) {
  const archiveIndents = [];
  for (const { line, index, indent, block, blockIndent, listIndent, fenced } of scanMarkdownLines(roadmap)) {
    if (block) {
      while (indent < (archiveIndents.at(-1) || 0)) archiveIndents.pop();
    }
    if (fenced) continue;
    // Recognize an opening tag as soon as its name is visible, including
    // when an editor wraps the HTML attributes onto a continuation line.
    // Tags count anywhere on the line, except in a code span or comment.
    const tags = blockIndent <= 3 || archiveIndents.length > 0
      ? block.replace(INERT_MARKUP_RE, '').match(DETAILS_TAG_RE) ?? []
      : [];
    const archived = archiveIndents.length > 0 || (tags.length > 0 && DETAILS_LINE_RE.test(block));
    for (const tag of tags) {
      if (tag.startsWith('</')) archiveIndents.pop();
      else archiveIndents.push(listIndent || archiveIndents.at(-1) || 0);
    }
    yield { line, index, archived };
  }
}

export function* activeRoadmapLines(roadmap) {
  for (const { line, archived } of scanRoadmapLines(roadmap)) {
    if (!archived) yield line;
  }
}

export function parseActiveRoadmapPhases(roadmap) {
  const phases = [];
  for (const line of activeRoadmapLines(roadmap)) {
    const match = line.match(PHASE_LINE_RE);
    if (!match) continue;

    phases.push({
      number: normalizePhaseToken(match[2]),
      title: match[3].trim(),
      status: normalizePhaseStatus(match[1]),
      requirements: splitRequirementList(match[4]),
    });
  }

  return phases;
}

export function readBrownfieldChangeState(planningDir) {
  const dir = join(planningDir, BROWNFIELD_CHANGE_DIR);
  const changePath = join(dir, 'CHANGE.md');
  const handoffPath = join(dir, 'HANDOFF.md');
  const verificationPath = join(dir, 'VERIFICATION.md');

  // The bounded lane has one operational anchor.  Sibling folders are not
  // alternate roots: they are evidence of a second stream and must be
  // surfaced so callers can fail closed instead of guessing which one wins.
  const siblingStreams = existsSync(planningDir)
    ? readdirSync(planningDir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && /^brownfield-change(?:-|\d)/i.test(entry.name) && entry.name.toLowerCase() !== BROWNFIELD_CHANGE_DIR)
      .map((entry) => join(planningDir, entry.name, 'CHANGE.md'))
      .filter((candidate) => existsSync(candidate))
      .filter((candidate) => {
        const artifact = readMarkdownArtifact(candidate);
        const posture = extractBulletLabel(extractMarkdownSection(artifact.body, 'Current Status'), 'Current posture')
          || artifact.frontmatter.status;
        return String(posture || '').trim().replace(/^`([^`]+)`$/, '$1').toLowerCase() !== 'closed';
      })
    : [];

  if (!existsSync(changePath)) {
    return {
      exists: false,
      dir,
      changePath,
      handoffPath,
      verificationPath,
      title: null,
      changeId: null,
      currentStatus: null,
      currentIntegrationSurface: null,
      currentOwnerRuntime: null,
      nextAction: null,
      declaredOwnedPaths: [],
      doneWhen: [],
      hasDoneWhen: false,
      contractErrors: siblingStreams.length > 0 ? ['multiple_active_brownfield_streams'] : [],
      wideningRequested: false,
      streamCount: siblingStreams.length,
      verification: null,
      handoff: null,
    };
  }

  const changeArtifact = readMarkdownArtifact(changePath);
  const handoffArtifact = existsSync(handoffPath) ? readMarkdownArtifact(handoffPath) : null;
  const verificationArtifact = existsSync(verificationPath) ? readMarkdownArtifact(verificationPath) : null;
  const currentStatusSection = extractMarkdownSection(changeArtifact.body, 'Current Status');
  const nextActionSection = extractMarkdownSection(changeArtifact.body, 'Next Action');
  const sliceSection = extractMarkdownSection(changeArtifact.body, 'PR Slice Ownership');
  const doneWhenSection = extractMarkdownSection(changeArtifact.body, 'Done When');
  const doneWhen = markdownBullets(doneWhenSection).filter((line) => !/^observable outcomes?|^conditions that must be true/i.test(line));
  const currentStatus = extractBulletLabel(currentStatusSection, 'Current posture') || changeArtifact.frontmatter.status || null;
  const normalizedStatus = String(currentStatus || '').trim().replace(/^`([^`]+)`$/, '$1').toLowerCase().replace(/[ -]+/g, '_');
  const nextAction = collapseMarkdownSection(nextActionSection);
  const contractErrors = [];
  if (!extractMarkdownSection(changeArtifact.body, 'Goal').trim()) contractErrors.push('missing_goal');
  if (!extractMarkdownSection(changeArtifact.body, 'In Scope').trim()) contractErrors.push('missing_in_scope');
  if (!extractMarkdownSection(changeArtifact.body, 'Out of Scope').trim()) contractErrors.push('missing_out_of_scope');
  if (doneWhen.length === 0) contractErrors.push('missing_done_when');
  if (!nextAction.trim()) contractErrors.push('missing_next_action');
  if (!extractMarkdownSection(changeArtifact.body, 'Closeout Path').trim()) contractErrors.push('missing_closeout_path');
  if (!['active', 'blocked', 'ready_for_verification', 'closed'].includes(normalizedStatus)) contractErrors.push('invalid_posture');
  if (handoffArtifact && extractMarkdownSection(handoffArtifact.body, 'Current Status').trim()) contractErrors.push('handoff_operational_authority');
  if (siblingStreams.length > 0) contractErrors.push('multiple_active_brownfield_streams');
  const wideningRequested = ['widening', 'promote', 'new_project', 'new_milestone'].includes(normalizedStatus)
    || /(?:widen|promot|milestone planning|\/work-new-(?:project|milestone))/i.test(nextAction);

  return {
    exists: true,
    dir,
    changePath,
    handoffPath,
    verificationPath,
    title: extractMarkdownHeading(changeArtifact.body),
    changeId: changeArtifact.frontmatter.change || null,
    currentStatus: normalizedStatus,
    currentIntegrationSurface: extractBulletLabel(currentStatusSection, 'Current branch / integration surface'),
    currentOwnerRuntime: extractBulletLabel(currentStatusSection, 'Current owner / runtime'),
    nextAction,
    declaredOwnedPaths: parseOwnedPathHints(sliceSection),
    doneWhen,
    hasDoneWhen: doneWhen.length > 0,
    contractErrors,
    wideningRequested,
    streamCount: siblingStreams.length,
    verification: verificationArtifact
      ? {
          path: verificationPath,
          status: String(verificationArtifact.frontmatter.status || verificationArtifact.frontmatter.result || '').trim().toLowerCase().replace(/[ -]+/g, '_') || null,
          requiredEvidence: markdownBullets(extractMarkdownSection(verificationArtifact.body, 'Evidence')),
          rawStatus: verificationArtifact.frontmatter.status || verificationArtifact.frontmatter.result || null,
        }
      : null,
    handoff: handoffArtifact
      ? {
          updated: handoffArtifact.frontmatter.updated || null,
          activeConstraints: collapseMarkdownSection(extractMarkdownSection(handoffArtifact.body, 'Active Constraints')),
          unresolvedUncertainty: collapseMarkdownSection(extractMarkdownSection(handoffArtifact.body, 'Unresolved Uncertainty')),
          decisionPosture: collapseMarkdownSection(extractMarkdownSection(handoffArtifact.body, 'Decision Posture')),
          antiRegression: collapseMarkdownSection(extractMarkdownSection(handoffArtifact.body, 'Anti-Regression')),
          nextActionContext: collapseMarkdownSection(extractMarkdownSection(handoffArtifact.body, 'Next Action')),
        }
      : null,
  };
}

function markdownBullets(section) {
  return normalizeContent(section)
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => /^[-*]\s+/.test(line))
    .map((line) => line.replace(/^[-*]\s+/, '').trim())
    .filter(Boolean);
}

export function deriveNonPhaseState({ planningDir, hasSpec, hasRoadmap, brownfieldChange } = {}) {
  const brownfieldStatus = String(brownfieldChange?.currentStatus || '').trim().toLowerCase();
  if (brownfieldChange?.exists && brownfieldStatus !== 'closed') return 'active_brownfield_change';
  if (hasRoadmap) return null;
  if (hasSpec) return 'between_milestones';
  if (hasSubstantiveCodebaseMaps(planningDir)) return 'codebase_only';
  if (hasQuickLaneArtifacts(planningDir)) return 'quick_lane';
  return null;
}

function splitRequirementList(rawRequirements = '') {
  return String(rawRequirements)
    .split(',')
    .map((entry) => entry.trim())
    .filter(Boolean);
}

function collectPhaseArtifacts(phasesDir) {
  if (!existsSync(phasesDir)) return [];

  const declaredRoot = resolve(phasesDir);
  let phasesRoot;
  try {
    phasesRoot = canonicalPhasePath(declaredRoot);
  } catch {
    return [];
  }
  // A phase root that is itself a link is not the canonical planning root.
  // Refuse it rather than allowing recursive discovery to escape the caller's
  // state tree through a junction or symlink.
  if (!isWithinRoot(declaredRoot, phasesRoot)) return [];

  const artifacts = [];
  const walk = (directory, relativeDirectory) => {
    const entries = readdirSync(directory, { withFileTypes: true })
      .sort((left, right) => left.name.localeCompare(right.name, undefined, { numeric: true, sensitivity: 'base' }));
    for (const entry of entries) {
      const entryPath = join(directory, entry.name);
      const artifactDirectory = relativeDirectory || '';
      if (entry.isSymbolicLink()) continue;
      if (entry.isFile()) {
        const artifact = classifyPhaseArtifact(artifactDirectory, entry.name, entryPath);
        // The parent directory was resolved and contained before enumeration.
        // A regular, non-link immediate child cannot redirect outside it. Avoid
        // resolving every file's complete ancestor chain again for this scan.
        if (artifact) artifacts.push(artifact);
        continue;
      }
      if (entry.isDirectory() && !isPhaseRetentionDirectory(entry.name) && isContainedRealPath(phasesRoot, entryPath)) {
        walk(entryPath, artifactDirectory ? `${artifactDirectory}/${entry.name}` : entry.name);
      }
    }
  };

  walk(phasesDir, '');
  return artifacts.sort(compareArtifactPaths);
}

function isPhaseRetentionDirectory(name) {
  return name.startsWith('_') || name.startsWith('.');
}

function isWithinRoot(root, candidate) {
  const candidateRelative = relative(resolve(root), resolve(candidate));
  return candidateRelative === '' || (!candidateRelative.startsWith('..') && !isAbsolute(candidateRelative));
}

function isContainedRealPath(root, candidate) {
  try {
    return isWithinRoot(root, canonicalPhasePath(candidate));
  } catch {
    return false;
  }
}

function canonicalPhasePath(candidate) {
  // Native Windows resolution avoids repeating JS ancestor walks. Keep the
  // existing resolver elsewhere: native realpath requires /proc on musl Linux.
  return process.platform === 'win32' && realpathSync.native
    ? realpathSync.native(candidate)
    : realpathSync(candidate);
}

function classifyPhaseArtifact(dir, name, path) {
  const baseIdMatch = name.match(/^(\d+(?:\.\d+)*[a-z]?(?:-\d+)?)/i);
  const phaseTokenMatch = (dir ? dir.match(/^(\d+(?:\.\d+)*[a-z]?)-/i) : null)
    || name.match(/^(\d+(?:\.\d+)*[a-z]?)/i);

  if (!baseIdMatch || !phaseTokenMatch) return null;

  let kind = 'other';
  if (isNamedPhaseArtifact(name, baseIdMatch[1], 'PLAN')) kind = 'plan';
  else if (isNamedPhaseArtifact(name, baseIdMatch[1], 'SUMMARY')) kind = 'summary';
  else if (isNamedPhaseArtifact(name, baseIdMatch[1], 'VERIFICATION')) kind = 'verification';
  else if (isNamedPhaseArtifact(name, baseIdMatch[1], 'APPROACH')) kind = 'approach';

  return {
    dir,
    name,
    displayPath: dir ? `${dir}/${name}` : name,
    path: resolve(path),
    baseId: baseIdMatch[1],
    chainKey: `${String(dir || '.').toLowerCase()}/${baseIdMatch[1].toLowerCase()}`,
    phaseToken: normalizePhaseToken(phaseTokenMatch[1]),
    kind,
  };
}

/**
 * Read the scalar `status` from initial, top-level YAML-like frontmatter.
 * This is deliberately narrow: lifecycle authority needs a stable marker, not
 * a general YAML dependency or parser with broader semantics.
 */
export function readPlanStatus(content) {
  const lines = normalizeContent(content).split('\n');
  if (lines[0] !== '---') return null;

  let closingIndex = -1;
  for (let index = 1; index < lines.length; index += 1) {
    if (lines[index] === '---') {
      closingIndex = index;
      break;
    }
  }
  if (closingIndex === -1) {
    throw new Error('PLAN frontmatter starts with --- but is not closed');
  }

  for (const line of lines.slice(1, closingIndex)) {
    const match = line.match(/^status:\s*(.*)$/);
    if (!match) continue;
    const value = stripPlanInlineComment(match[1]).trim();
    if (!value) return '';
    const first = value[0];
    if (first === '"' || first === "'") {
      if (value.length < 2 || value.at(-1) !== first) {
        throw new Error('PLAN status frontmatter scalar has an unmatched quote');
      }
      return value.slice(1, -1).trim().toLowerCase();
    }
    return value.toLowerCase();
  }
  return null;
}

export function isSupersededPlanContent(content) {
  return readPlanStatus(content) === 'superseded';
}

export function findUnpairedPlanArtifacts(artifacts, { companionKind } = {}) {
  const source = Array.isArray(artifacts) ? artifacts : [];
  const normalizedCompanionKind = String(companionKind || '').trim().toLowerCase();
  if (!normalizedCompanionKind) {
    throw new Error('companionKind is required');
  }

  const participatingArtifacts = source.filter(
    (artifact) => artifact.kind === 'plan' || artifact.kind === normalizedCompanionKind
  );
  for (const artifact of participatingArtifacts) {
    if (typeof artifact.chainKey !== 'string' || !artifact.chainKey.trim()) {
      throw new Error(`Plan-chain artifact is missing a normalized chain key: ${artifact.displayPath || artifact.name || 'unknown'}`);
    }
  }

  const companionChainKeys = new Set(
    participatingArtifacts
      .filter((artifact) => artifact.kind === normalizedCompanionKind)
      .map((artifact) => artifact.chainKey)
  );
  return participatingArtifacts.filter(
    (artifact) => artifact.kind === 'plan' && !companionChainKeys.has(artifact.chainKey)
  );
}

/**
 * Resolve a standard roadmap phase selector without allowing same-token
 * directories to collapse into the first filesystem entry.  The emitted
 * `phases/<directory>` spelling is the stable escape hatch for ambiguity.
 */
export function resolveStandardPhaseSelection({ lifecycle, selector } = {}) {
  if (!lifecycle) throw new Error('lifecycle is required');
  const rawSelector = String(selector || '').trim().replace(/\\/g, '/');
  if (!rawSelector) return { status: 'missing' };
  if (rawSelector.startsWith('/') || rawSelector.includes('..')) {
    return { status: 'invalid', reason: 'invalid_phase_selector' };
  }

  const plans = (lifecycle.phaseArtifacts || []).filter((artifact) => artifact.kind === 'plan');
  const candidateForDir = (dir) => {
    const currentPlans = plans.filter((artifact) => artifact.dir === dir);
    if (currentPlans.length === 0) return null;
    const phaseToken = currentPlans[0].phaseToken;
    return {
      authority: 'planning',
      phaseToken,
      dir,
      identity: dir ? `phases/${dir}` : `ROADMAP.md#phase-${phaseToken}`,
      plans: currentPlans.sort(compareArtifactPaths),
    };
  };

  if (rawSelector.startsWith('phases/')) {
    const dir = rawSelector.slice('phases/'.length);
    if (!dir || dir.split('/').some((part) => !part)) return { status: 'invalid', reason: 'invalid_phase_selector' };
    const candidate = candidateForDir(dir);
    return candidate ? { status: 'selected', candidate } : { status: 'missing' };
  }

  const rootIdentity = rawSelector.match(/^ROADMAP\.md#phase-(\d+(?:\.\d+)*[a-z]?)$/i);
  if (rootIdentity) {
    const candidate = candidateForDir('');
    const phaseToken = normalizePhaseToken(rootIdentity[1]);
    if (candidate && candidate.phaseToken === phaseToken) return { status: 'selected', candidate };
    const rootPhase = (lifecycle.phases || []).find((phase) => phase.number === phaseToken);
    return rootPhase
      ? {
          status: 'selected',
          candidate: { authority: 'planning', phaseToken, dir: null, identity: `ROADMAP.md#phase-${phaseToken}`, plans: [] },
        }
      : { status: 'missing' };
  }

  if (rawSelector.includes('/')) return { status: 'invalid', reason: 'invalid_phase_selector' };
  const phaseToken = normalizePhaseToken(rawSelector);
  const candidates = [...new Set(plans.filter((artifact) => artifact.phaseToken === phaseToken).map((artifact) => artifact.dir))]
    .sort((left, right) => left.localeCompare(right, undefined, { numeric: true, sensitivity: 'base' }))
    .map(candidateForDir)
    .filter(Boolean);
  if (candidates.length === 1) return { status: 'selected', candidate: candidates[0] };
  if (candidates.length > 1) return { status: 'ambiguous', choices: candidates.map((candidate) => candidate.identity) };

  const rootPhase = (lifecycle.phases || []).find((phase) => phase.number === phaseToken);
  if (!rootPhase) return { status: 'missing' };
  return {
    status: 'selected',
    candidate: {
      authority: 'planning',
      phaseToken,
      dir: null,
      identity: `ROADMAP.md#phase-${phaseToken}`,
      plans: [],
    },
  };
}

/** Select one current standard plan by its emitted state-relative path. */
export function resolveStandardPlanSelection({ lifecycle, planPath, phaseSelection = null } = {}) {
  if (!lifecycle) throw new Error('lifecycle is required');
  const rawPath = String(planPath || '').trim().replace(/\\/g, '/').replace(/^\.work\//, '');
  if (!rawPath || rawPath.startsWith('/') || rawPath.includes('..') || !rawPath.startsWith('phases/')) {
    return { status: 'invalid', reason: 'invalid_plan_selector' };
  }
  const relativePath = rawPath.slice('phases/'.length);
  const plan = (lifecycle.phaseArtifacts || []).find(
    (artifact) => artifact.kind === 'plan' && artifact.displayPath === relativePath
  );
  if (!plan) return { status: 'missing' };
  if (phaseSelection?.status === 'selected' && phaseSelection.candidate.dir !== plan.dir) {
    return { status: 'invalid', reason: 'plan_phase_mismatch' };
  }
  return { status: 'selected', plan };
}

/** Select one current native PLAN by its emitted milestone-relative path. */
export function resolveNativePlanSelection({ workspaceRoot, phasesDir, identityPrefix = 'milestone/phases', planPath, phaseSelection = null, malformedPlanFrontmatter = null } = {}) {
  const rawPath = String(planPath || '').trim().replace(/\\/g, '/');
  if (!workspaceRoot || !phasesDir || !rawPath || rawPath.startsWith('/') || rawPath.includes('..') || !rawPath.startsWith(`${identityPrefix}/`)) {
    return { status: 'invalid', reason: 'invalid_plan_selector' };
  }
  const relativePath = rawPath.slice(identityPrefix.length + 1);
  if (!relativePath) return { status: 'invalid', reason: 'invalid_plan_selector' };
  const partition = partitionPlanChains(
    collectNativePhaseArtifacts({ workspaceRoot, phasesDir }),
    { companionKinds: ['execute', 'verification'], malformedPlanFrontmatter }
  );
  const plan = partition.currentArtifacts.find((artifact) => (
    artifact.kind === 'plan'
      && relative(resolve(phasesDir), artifact.path).replace(/\\/g, '/') === relativePath
  ));
  if (!plan) return { status: 'missing' };
  if (phaseSelection?.status === 'selected' && (
    phaseSelection.candidate.authority !== 'native' || phaseSelection.candidate.dir !== plan.dir
  )) {
    return { status: 'invalid', reason: 'plan_phase_mismatch' };
  }
  return { status: 'selected', plan, emittedPath: `${identityPrefix}/${relativePath}` };
}

/** Resolve a PLAN selector against exactly one already-selected lifecycle authority. */
export function resolveLifecyclePlanSelection({ lifecycle, workspaceRoot, nativePhasesDir, nativeIdentityPrefix, planPath, phaseSelection = null, malformedPlanFrontmatter = null } = {}) {
  const authority = phaseSelection?.status === 'selected' ? phaseSelection.candidate.authority : null;
  if (authority === 'native' || String(planPath || '').replace(/\\/g, '/').startsWith(`${nativeIdentityPrefix}/`)) {
    return resolveNativePlanSelection({
      workspaceRoot,
      phasesDir: nativePhasesDir,
      identityPrefix: nativeIdentityPrefix,
      planPath,
      phaseSelection,
      malformedPlanFrontmatter,
    });
  }
  return resolveStandardPlanSelection({ lifecycle, planPath, phaseSelection });
}

/** Resolve a Workspine-native milestone phase using the same classifier family. */
export function resolveNativePhaseSelection({ workspaceRoot, phasesDir, selector, identityPrefix = 'milestone/phases', malformedPlanFrontmatter = null } = {}) {
  const rawSelector = String(selector || '').trim().replace(/\\/g, '/');
  if (!workspaceRoot || !phasesDir || !rawSelector) return { status: 'missing' };
  if (rawSelector.startsWith('/') || rawSelector.includes('..')) return { status: 'invalid', reason: 'invalid_phase_selector' };
  const partition = partitionPlanChains(
    collectNativePhaseArtifacts({ workspaceRoot, phasesDir }),
    { companionKinds: ['execute', 'verification'], malformedPlanFrontmatter }
  );
  const plans = partition.currentArtifacts.filter((artifact) => artifact.kind === 'plan');
  const candidateForDir = (dir) => {
    const currentPlans = plans.filter((artifact) => artifact.dir === dir);
    if (currentPlans.length === 0) return null;
    const phaseToken = currentPlans[0].phaseToken;
    return {
      authority: 'native',
      phaseToken,
      dir,
      identity: `${identityPrefix}/${dir}`,
      plans: currentPlans.sort(compareArtifactPaths),
      artifacts: partition.currentArtifacts.filter((artifact) => artifact.dir === dir && artifact.phaseToken === phaseToken),
    };
  };
  if (rawSelector.startsWith(`${identityPrefix}/`)) {
    const dir = rawSelector.slice(identityPrefix.length + 1);
    if (!dir || dir.split('/').some((part) => !part)) return { status: 'invalid', reason: 'invalid_phase_selector' };
    const candidate = candidateForDir(dir);
    return candidate ? { status: 'selected', candidate } : { status: 'missing' };
  }
  if (rawSelector.includes('/')) return { status: 'invalid', reason: 'invalid_phase_selector' };
  const phaseToken = normalizePhaseToken(rawSelector);
  const candidates = [...new Set(plans.filter((artifact) => artifact.phaseToken === phaseToken).map((artifact) => artifact.dir))]
    .sort((left, right) => left.localeCompare(right, undefined, { numeric: true, sensitivity: 'base' }))
    .map(candidateForDir)
    .filter(Boolean);
  if (candidates.length === 1) return { status: 'selected', candidate: candidates[0] };
  if (candidates.length > 1) return { status: 'ambiguous', choices: candidates.map((candidate) => candidate.identity) };
  return { status: 'missing' };
}

/** Combine standard and native candidates before accepting a bare phase token. */
export function resolveLifecyclePhaseSelection({ lifecycle, workspaceRoot, nativePhasesDir, nativeIdentityPrefix, selector, malformedPlanFrontmatter = null } = {}) {
  const standard = resolveStandardPhaseSelection({ lifecycle, selector });
  const native = resolveNativePhaseSelection({
    workspaceRoot,
    phasesDir: nativePhasesDir,
    selector,
    identityPrefix: nativeIdentityPrefix,
    malformedPlanFrontmatter,
  });
  const raw = String(selector || '');
  const standardExact = raw.startsWith('phases/') || raw.startsWith('ROADMAP.md#phase-');
  const nativeExact = nativeIdentityPrefix && raw.startsWith(`${nativeIdentityPrefix}/`);
  if (standardExact) return { ...standard, standard, native };
  if (nativeExact) return { ...native, standard, native };
  const choices = [
    ...(standard.status === 'selected' ? [standard.candidate.identity] : standard.choices || []),
    ...(native.status === 'selected' ? [native.candidate.identity] : native.choices || []),
  ].sort((left, right) => left.localeCompare(right, undefined, { numeric: true, sensitivity: 'base' }));
  if (choices.length > 1) return { status: 'ambiguous', choices, standard, native };
  if (standard.status === 'selected') return { ...standard, standard, native };
  if (native.status === 'selected') return { ...native, standard, native };
  if (standard.status === 'invalid') return { ...standard, standard, native };
  if (native.status === 'invalid') return { ...native, standard, native };
  return { status: 'missing', standard, native };
}

/**
 * Return the exact closure status for the selected current standard chains.
 * A verification artifact is evidence only when its own frontmatter states
 * `status: passed`; filename proximity and other chains cannot satisfy it.
 */
export function evaluateStandardPlanClosure({ lifecycle, selection, readFile = readFileSync } = {}) {
  if (!lifecycle || !selection?.candidate) throw new Error('selected phase identity is required');
  const plans = selection.candidate.plans || [];
  const artifacts = lifecycle.phaseArtifacts || [];
  const chains = plans.map((plan) => {
    const matching = artifacts.filter((artifact) => artifact.chainKey === plan.chainKey);
    const summary = matching.find((artifact) => artifact.kind === 'summary') || null;
    const verification = matching.find((artifact) => artifact.kind === 'verification') || null;
    let verificationStatus = null;
    let verificationError = null;
    if (verification) {
      try {
        verificationStatus = readPlanStatus(readFile(verification.path, 'utf-8'));
      } catch (error) {
        verificationError = error.message;
      }
    }
    return {
      plan,
      summary,
      verification,
      verificationStatus,
      verificationError,
      complete: Boolean(summary && verification && verificationStatus === 'passed'),
    };
  });
  return {
    complete: plans.length > 0 && chains.every((chain) => chain.complete),
    chains,
  };
}

export function evaluateNativePlanClosure({ selection, readFile = readFileSync } = {}) {
  if (!selection?.candidate) throw new Error('selected native phase identity is required');
  const chains = (selection.candidate.plans || []).map((plan) => {
    const matching = (selection.candidate.artifacts || []).filter((artifact) => artifact.chainKey === plan.chainKey);
    const execute = matching.find((artifact) => artifact.kind === 'execute') || null;
    const verification = matching.find((artifact) => artifact.kind === 'verification') || null;
    let verificationStatus = null;
    let verificationError = null;
    if (verification) {
      try {
        verificationStatus = readPlanStatus(readFile(verification.path, 'utf-8'));
      } catch (error) {
        verificationError = error.message;
      }
    }
    return {
      plan,
      execute,
      verification,
      verificationStatus,
      verificationError,
      complete: Boolean(execute && verification && verificationStatus === 'passed'),
    };
  });
  return { complete: chains.length > 0 && chains.every((chain) => chain.complete), chains };
}

function compareArtifactPaths(left, right) {
  return String(left.displayPath || left.name || '').localeCompare(
    String(right.displayPath || right.name || ''),
    undefined,
    { numeric: true, sensitivity: 'base' }
  );
}

/**
 * Partition only a superseded PLAN and its exact configured chain companion.
 * Verification and all unrelated evidence remain visible as current artifacts.
 */
export function partitionPlanChains(artifacts, {
  companionKinds = ['summary', 'verification', 'execute'],
  readFile = readFileSync,
  malformedPlanFrontmatter = null,
} = {}) {
  const source = Array.isArray(artifacts) ? artifacts : [];
  const companionSet = new Set(companionKinds.map((kind) => String(kind).toLowerCase()));
  const historicalChainKeys = new Set();
  for (const artifact of source) {
    const participatesInChain = artifact.kind === 'plan' || companionSet.has(artifact.kind);
    if (participatesInChain && (typeof artifact.chainKey !== 'string' || !artifact.chainKey.trim())) {
      throw new Error(`Plan-chain artifact is missing a normalized chain key: ${artifact.displayPath || artifact.name || 'unknown'}`);
    }
    if (artifact.kind !== 'plan') continue;
    if (!artifact.path) throw new Error(`PLAN artifact is missing an absolute path: ${artifact.displayPath || artifact.name || 'unknown'}`);
    try {
      if (isSupersededPlanContent(readFile(artifact.path, 'utf-8'))) {
        historicalChainKeys.add(artifact.chainKey);
      }
    } catch (error) {
      if (!isPlanFrontmatterError(error)) throw error;
      const issue = {
        path: artifact.path,
        displayPath: artifact.displayPath || artifact.name || artifact.path,
        error: error.message,
        repair: `Repair the retained PLAN frontmatter in ${artifact.displayPath || artifact.name || artifact.path}; preserve the file and rerun lifecycle preflight.`,
      };
      if (Array.isArray(malformedPlanFrontmatter)) malformedPlanFrontmatter.push(issue);
    }
  }

  const currentArtifacts = [];
  const historicalArtifacts = [];
  for (const artifact of source) {
    const historical = historicalChainKeys.has(artifact.chainKey)
      && (artifact.kind === 'plan' || companionSet.has(artifact.kind));
    (historical ? historicalArtifacts : currentArtifacts).push(artifact);
  }
  return {
    currentArtifacts: currentArtifacts.sort(compareArtifactPaths),
    historicalArtifacts: historicalArtifacts.sort(compareArtifactPaths),
  };
}

function isPlanFrontmatterError(error) {
  return /PLAN (?:frontmatter starts with --- but is not closed|status frontmatter scalar has an unmatched quote)/i.test(String(error?.message || ''));
}

/**
 * Classify a Workspine-native phase artifact without widening the filename
 * contract. Bare names are valid only under a numeric phase directory.
 */
export function classifyNativePhaseArtifact({ workspaceRoot, phasesDir = null, filePath } = {}) {
  if (!workspaceRoot || !filePath) return null;
  const path = resolve(filePath);
  const name = basename(path);
  const phasePattern = '\\d+(?:\\.\\d+)*[A-Za-z]?';
  const namedMatch = name.match(new RegExp(`^(${phasePattern})-(PLAN|EXECUTE|VERIFY|VERIFICATION)\\.md$`, 'i'));
  const bareMatch = name.match(/^(PLAN|EXECUTE|VERIFY|VERIFICATION)\.md$/i);
  const parentName = basename(dirname(path));
  const parentMatch = parentName.match(new RegExp(`^(${phasePattern})(?:-|$)`, 'i'));
  const match = namedMatch || (bareMatch && parentMatch ? [name, parentMatch[1], bareMatch[1]] : null);
  if (!match) return null;

  const rawKind = match[2].toLowerCase();
  const kind = rawKind === 'plan' ? 'plan'
    : rawKind === 'execute' ? 'execute'
      : 'verification';
  const phaseToken = normalizePhaseToken(match[1]);
  const dir = phasesDir
    ? relative(resolve(phasesDir), dirname(path)).replace(/\\/g, '/')
    : parentName;
  return {
    dir,
    name,
    phaseToken,
    kind,
    path,
    displayPath: relative(resolve(workspaceRoot), path).replace(/\\/g, '/'),
    chainKey: `${dirname(path).toLowerCase()}/${phaseToken}`,
  };
}

export function collectNativePhaseArtifacts({ workspaceRoot, phasesDir } = {}) {
  if (!workspaceRoot || !phasesDir || !existsSync(phasesDir)) return [];
  const artifacts = [];
  const visit = (dir) => {
    const entries = readdirSync(dir, { withFileTypes: true })
      .sort((left, right) => left.name.localeCompare(right.name, undefined, { numeric: true, sensitivity: 'base' }));
    for (const entry of entries) {
      const entryPath = join(dir, entry.name);
      if (entry.isDirectory()) {
        if (!isPhaseRetentionDirectory(entry.name)) visit(entryPath);
        continue;
      }
      if (!entry.isFile() || !entry.name.toLowerCase().endsWith('.md')) continue;
      const artifact = classifyNativePhaseArtifact({ workspaceRoot, phasesDir, filePath: entryPath });
      if (artifact) artifacts.push(artifact);
    }
  };
  visit(phasesDir);
  return artifacts.sort(compareArtifactPaths);
}

function stripPlanInlineComment(value) {
  const text = String(value || '');
  let quote = null;
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index];
    if (quote) {
      if (quote === '"' && char === '\\') {
        index += 1;
        continue;
      }
      if (char === quote) quote = null;
      continue;
    }
    if (char === '"' || char === "'") {
      quote = char;
      continue;
    }
    if (char === '#') return text.slice(0, index);
  }
  return text;
}

function isNamedPhaseArtifact(name, baseId, kind) {
  return name.toLowerCase() === `${baseId.toLowerCase()}-${kind.toLowerCase()}.md`;
}

function parseMilestoneLedger(content) {
  if (!content) return [];

  const entries = [];
  let current = null;

  for (const line of normalizeContent(content).split('\n')) {
    const headingMatch = line.match(MILESTONE_LEDGER_HEADING_RE);
    if (headingMatch) {
      if (current) entries.push(current);
      current = {
        markedComplete: Boolean(headingMatch[1]),
        version: headingMatch[2],
        title: headingMatch[3].trim(),
        lines: [],
      };
      continue;
    }

    if (current) {
      current.lines.push(line);
    }
  }

  if (current) entries.push(current);

  return entries.map((entry) => {
    const section = entry.lines.join('\n');
    const statusMatch = section.match(/^- Status:\s*(.+)$/im);
    const shipped = entry.markedComplete || /(^- Status:\s*shipped$)|(^- Shipped:\s+)/im.test(section) || /^✅/.test(entry.title);
    return {
      version: entry.version,
      title: entry.title.replace(/^✅\s*/, ''),
      status: statusMatch ? statusMatch[1].trim().toLowerCase() : shipped ? 'shipped' : 'unknown',
      shipped,
    };
  });
}

function deriveCurrentMilestone({ roadmap, planningDir, milestoneLedger, counts }) {
  const normalizedRoadmap = normalizeContent(roadmap);
  const headingMatch = normalizedRoadmap.match(ACTIVE_MILESTONE_HEADING_RE);
  if (!headingMatch) {
    return {
      version: null,
      title: null,
      shippedInLedger: false,
      hasMatchingAudit: false,
      archiveState: 'unknown',
      counts,
    };
  }

  const version = headingMatch[1];
  const title = headingMatch[2].trim();
  const ledgerEntry = milestoneLedger.find((entry) => entry.version === version) || null;
  const auditPath = join(planningDir, `${version}-MILESTONE-AUDIT.md`);
  const hasMatchingAudit = existsSync(auditPath);
  const shippedInLedger = Boolean(ledgerEntry?.shipped);

  return {
    version,
    title,
    shippedInLedger,
    hasMatchingAudit,
    archiveState: shippedInLedger && hasMatchingAudit ? 'archived' : 'active',
    counts,
  };
}

function evaluateRequirementAlignment(spec, phases, phaseStatusAlignment = { mismatches: [] }) {
  const checkedRequirements = new Set(
    [...normalizeContent(spec).matchAll(/- \[x\] \*\*\[([A-Z0-9-]+)]\*\*/g)].map((result) => result[1])
  );

  const roadmapRequirements = new Map();
  for (const phase of phases) {
    for (const requirementId of phase.requirements) {
      roadmapRequirements.set(requirementId, phase.status === 'done');
    }
  }

  const mismatches = [];
  for (const [requirementId, roadmapStatus] of roadmapRequirements.entries()) {
    const specChecked = checkedRequirements.has(requirementId);
    if (roadmapStatus && !specChecked) {
      mismatches.push(`${requirementId} phase complete but SPEC unchecked`);
    }
    if (!roadmapStatus && specChecked) {
      mismatches.push(`${requirementId} SPEC checked but phase incomplete`);
    }
  }

  return {
    checkedRequirements,
    roadmapRequirements,
    mismatches,
  };
}

function readMarkdownArtifact(filePath) {
  const raw = readTextIfExists(filePath);
  const normalized = normalizeContent(raw);
  const match = normalized.match(/^---\n([\s\S]*?)\n---\n?/);
  if (!match) {
    return {
      raw: normalized,
      frontmatter: {},
      body: normalized,
    };
  }

  return {
    raw: normalized,
    frontmatter: parseFrontmatter(match[1]),
    body: normalized.slice(match[0].length),
  };
}

function parseFrontmatter(content) {
  const data = {};
  for (const line of normalizeContent(content).split('\n')) {
    const match = line.match(/^([A-Za-z0-9_-]+):\s*(.+)$/);
    if (!match) continue;
    data[match[1]] = match[2].trim();
  }
  return data;
}

function extractMarkdownHeading(content) {
  return normalizeContent(content).match(/^#\s+(.+)$/m)?.[1]?.trim() || null;
}

function extractMarkdownSection(content, heading) {
  const normalized = normalizeContent(content);
  const headingMatch = new RegExp(`^##\\s+${escapeRegExp(heading)}\\s*$`, 'm').exec(normalized);
  if (!headingMatch) return '';

  const start = headingMatch.index + headingMatch[0].length;
  const remainder = normalized.slice(start).replace(/^\n/, '');
  const nextHeading = /(?:^|\n)##\s+/.exec(remainder);
  const end = nextHeading ? nextHeading.index : remainder.length;
  return remainder.slice(0, end).trim();
}

function extractBulletLabel(section, label) {
  const match = normalizeContent(section).match(
    new RegExp(`^[-*]\\s+${escapeRegExp(label)}\\s*:\\s*(.+)$`, 'im')
  );
  return match ? match[1].trim() : null;
}

function collapseMarkdownSection(section) {
  return normalizeContent(section)
    .split('\n')
    .map((line) => line.replace(/^[-*]\s+/, '').trim())
    .filter(Boolean)
    .join(' ');
}

function parseOwnedPathHints(section) {
  const lines = normalizeContent(section)
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.startsWith('|'));
  const paths = [];

  for (const line of lines.slice(2)) {
    const columns = line.split('|').map((column) => column.trim());
    const owned = columns[3];
    if (!owned) continue;

    for (const candidate of owned.split(',')) {
      const normalized = normalizeOwnedPathHint(candidate);
      if (normalized) paths.push(normalized);
    }
  }

  return [...new Set(paths)];
}

function normalizeOwnedPathHint(value) {
  const normalized = String(value || '')
    .replace(/[`[\]]/g, '')
    .trim()
    .replace(/\\/g, '/');
  if (!normalized) return null;
  if (/^(disjoint write set|owned files \/ modules|what this slice does|planned)$/i.test(normalized)) {
    return null;
  }
  if (!/[/.\\*]/.test(normalized)) return null;
  return normalized;
}

function hasSubstantiveCodebaseMaps(planningDir) {
  const dir = join(planningDir, 'codebase');
  if (!existsSync(dir)) return false;
  return readdirSync(dir).some((entry) => entry.toLowerCase().endsWith('.md'));
}

function hasQuickLaneArtifacts(planningDir) {
  const dir = join(planningDir, 'quick');
  if (!existsSync(dir)) return false;
  return readdirSync(dir).length > 0;
}
