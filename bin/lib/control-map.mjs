// control-map.mjs - computed-first workspace/worktree control map

import { dirname, isAbsolute, join, relative, resolve } from 'path';
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'fs';
import { spawnSync } from 'child_process';
import { output, parseFlagValue } from './cli-utils.mjs';
import { evaluateLifecycleState } from './lifecycle-state.mjs';
import { resolveStateDir } from './state-dir.mjs';
import { mayHaveGitMetadata, resolveWorkspaceContext } from './workspace-root.mjs';

const MAX_DIRTY_BUCKET_ENTRIES = 200;

function isWorkspineBootstrapRepoPath(repoPath) {
  const normalized = normalizeSlashes(String(repoPath || '').replace(/\\/g, '/'));
  if (!normalized || normalized.includes('..')) return false;
  return normalized === 'goal.md'
    || normalized === 'AGENTS.md'
    || normalized.startsWith('.work/')
    || normalized.startsWith('.agents/');
}

function nonBootstrapDirtyCountsFromStatusBuckets(buckets) {
  const countEntries = (entries, pathsForEntry) => entries.filter((entry) => (
    pathsForEntry(entry).some((repoPath) => !isWorkspineBootstrapRepoPath(repoPath))
  )).length;
  return {
    tracked: countEntries(buckets.tracked, trackedStatusEntryPaths),
    untracked: countEntries(buckets.untracked, (repoPath) => [repoPath]),
  };
}

function nonBootstrapDirtyCounts(worktree) {
  if (worktree.dirty?.non_bootstrap_counts) return worktree.dirty.non_bootstrap_counts;
  return nonBootstrapDirtyCountsFromStatusBuckets({
    tracked: worktree.dirty?.tracked || [],
    untracked: worktree.dirty?.untracked || [],
  });
}
const CLEANUP_STATES = Object.freeze(['active', 'paused', 'merged', 'abandoned', 'superseded', 'cleanup_deferred']);
const ACTIVE_ANNOTATION_STATES = Object.freeze(['active', 'paused', 'cleanup_deferred']);
const AUTHORITY_ORDER = Object.freeze([
  'repo_truth',
  'planning_artifacts',
  'checkpoint_narrative',
  'local_annotations',
  'vendor_session_forensics',
]);

function runGit(cwd, args, timeout = 10000) {
  const command = `git ${args.join(' ')}`;
  try {
    const result = spawnSync('git', args, {
      cwd,
      encoding: 'utf-8',
      maxBuffer: 1024 * 1024 * 4,
      timeout,
    });
    const errorMessage = result.error ? result.error.message : '';
    return {
      ok: result.status === 0 && !result.error,
      timedOut: result.error?.code === 'ETIMEDOUT',
      status: result.status ?? (result.error ? -1 : null),
      stdout: String(result.stdout || '').trimEnd(),
      stderr: String(result.stderr || errorMessage || '').trimEnd(),
      command,
    };
  } catch (error) {
    return {
      ok: false,
      timedOut: error.code === 'ETIMEDOUT',
      status: -1,
      stdout: '',
      stderr: error.message,
      command,
    };
  }
}

/** Read a literal branch declaration, allowing only Markdown/display decoration. */
export function resolveGitBranchDeclaration({ workspaceRoot, surface } = {}) {
  const declaration = typeof surface === 'string' ? surface.trim() : '';
  if (!declaration || /^(?:unknown|unverified|tbd)$/i.test(declaration)) return null;
  const unwrap = (value) => value.replace(/^`([^`]+)`$/, '$1');
  const candidates = [
    unwrap(declaration),
    unwrap(declaration.replace(/\s*\([^()]*\)\s*$/, '').trim()),
  ];
  for (const candidate of new Set(candidates)) {
    if (!candidate) continue;
    const branch = candidate.replace(/^refs\/heads\//, '');
    const checked = runGit(workspaceRoot, ['check-ref-format', '--branch', branch]);
    // Git owns ref-name syntax. Reject revision expansions such as @{-1}.
    if (checked.ok && checked.stdout === branch) return branch;
  }
  return null;
}

function runIgnoredCount(cwd) {
  const result = runGit(cwd, ['ls-files', '-o', '-i', '--exclude-standard']);
  if (!result.ok) {
    return {
      ok: false,
      count: 0,
      error: result.stderr || result.stdout || 'git ls-files ignored count failed',
    };
  }

  const count = result.stdout ? result.stdout.split('\n').filter(Boolean).length : 0;
  return { ok: true, count };
}

function normalizeSlashes(value) {
  return String(value || '').replace(/\\/g, '/');
}

function trimPathSlashes(value) {
  const normalized = normalizeSlashes(value).trim().replace(/^\.\/+/, '');
  if (!normalized || normalized === '.') return '.';
  return normalized.replace(/\/+$/g, '');
}

function normalizeRepoPath(rawPath, worktreePath = null) {
  const raw = normalizeSlashes(rawPath).trim();
  if (!raw) return null;
  const absolute = isAbsolute(raw) ? resolve(raw) : null;
  if (absolute && worktreePath && isInsideOrSame(worktreePath, absolute)) {
    return trimPathSlashes(relative(resolve(worktreePath), absolute));
  }
  return trimPathSlashes(raw);
}

function pathsIntersect(leftPath, rightPath) {
  const left = trimPathSlashes(leftPath);
  const right = trimPathSlashes(rightPath);
  if (!left || !right) return false;
  if (left === '.' || right === '.') return true;
  return left === right || left.startsWith(`${right}/`) || right.startsWith(`${left}/`);
}

function trackedStatusEntryPaths(entry) {
  const payload = String(entry || '').slice(3).trim();
  if (!payload) return [];
  if (payload.includes(' -> ')) return payload.split(' -> ').map((part) => part.trim()).filter(Boolean);
  return [payload];
}

function workspacePathLabel(workspaceRoot, targetPath) {
  const absolute = resolve(targetPath);
  const rel = relative(workspaceRoot, absolute);
  if (rel === '') return '.';
  if (!rel.startsWith('..') && !isAbsolute(rel)) return normalizeSlashes(rel);
  return normalizeSlashes(absolute);
}

function isInsideOrSame(parentPath, targetPath) {
  const rel = relative(resolve(parentPath), resolve(targetPath));
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
}

function safeReadJson(filePath) {
  try {
    return { ok: true, value: JSON.parse(readFileSync(filePath, 'utf-8')) };
  } catch (error) {
    return { ok: false, error: error.message };
  }
}

function parseStatusBuckets(statusOutput) {
  const buckets = {
    branch_line: null,
    tracked: [],
    untracked: [],
    ignored: [],
  };

  for (const rawLine of String(statusOutput || '').split('\n')) {
    const line = rawLine.trimEnd();
    if (!line) continue;
    if (line.startsWith('## ')) {
      buckets.branch_line = line.slice(3);
      continue;
    }
    const code = line.slice(0, 2);
    const file = line.slice(3);
    if (code === '??') buckets.untracked.push(file);
    else if (code === '!!') buckets.ignored.push(file);
    else buckets.tracked.push(line);
  }

  return buckets;
}

function capBucket(entries) {
  return entries.length > MAX_DIRTY_BUCKET_ENTRIES ? entries.slice(0, MAX_DIRTY_BUCKET_ENTRIES) : entries;
}

function upstreamRefGone(branchLine) {
  return branchLine?.endsWith(' [gone]') ?? false;
}

function parseAheadBehind(branchLine) {
  if (upstreamRefGone(branchLine) || !branchLine?.includes('...')) return { ahead: null, behind: null };
  const ahead = branchLine.match(/ahead (\d+)/)?.[1];
  const behind = branchLine.match(/behind (\d+)/)?.[1];
  return {
    ahead: ahead === undefined ? 0 : Number(ahead),
    behind: behind === undefined ? 0 : Number(behind),
  };
}

function dirtyRepoPathEntries(worktree) {
  const entries = [];
  for (const entry of worktree.dirty.tracked || []) {
    for (const repoPath of trackedStatusEntryPaths(entry)) {
      const normalized = normalizeRepoPath(repoPath, worktree.path);
      if (!normalized) continue;
      entries.push({
        worktree_id: worktree.id,
        worktree_path: worktree.path,
        kind: 'tracked',
        repo_path: normalized,
      });
    }
  }
  for (const entry of worktree.dirty.untracked || []) {
    const normalized = normalizeRepoPath(entry, worktree.path);
    if (!normalized) continue;
    entries.push({
      worktree_id: worktree.id,
      worktree_path: worktree.path,
      kind: 'untracked',
      repo_path: normalized,
    });
  }
  return entries;
}

function annotationWriteEntries(worktrees, annotations) {
  const byPath = new Map(worktrees.map((entry) => [normalizeSlashes(resolve(entry.path)), entry]));
  const entries = [];
  for (const annotation of annotations.worktrees || []) {
    if (!ACTIVE_ANNOTATION_STATES.includes(annotation.cleanup_state)) continue;
    if (!annotation.normalized_path || !Array.isArray(annotation.write_set) || annotation.write_set.length === 0) continue;
    const worktree = byPath.get(normalizeSlashes(resolve(annotation.normalized_path)));
    if (!worktree) continue;
    for (const rawPath of annotation.write_set) {
      if (typeof rawPath !== 'string') continue;
      const repoPath = normalizeRepoPath(rawPath, worktree.path);
      if (!repoPath) continue;
      entries.push({
        annotation_id: annotation.id,
        worktree_id: worktree.id,
        worktree_path: worktree.path,
        raw_path: normalizeSlashes(rawPath),
        repo_path: repoPath,
        cleanup_state: annotation.cleanup_state,
      });
    }
  }
  return entries;
}

function findWriteSetOverlaps(writeEntries) {
  const overlaps = [];
  for (let leftIndex = 0; leftIndex < writeEntries.length; leftIndex += 1) {
    for (let rightIndex = leftIndex + 1; rightIndex < writeEntries.length; rightIndex += 1) {
      const left = writeEntries[leftIndex];
      const right = writeEntries[rightIndex];
      if (left.annotation_id === right.annotation_id) continue;
      if (!pathsIntersect(left.repo_path, right.repo_path)) continue;
      overlaps.push({
        left_annotation_id: left.annotation_id,
        left_worktree_id: left.worktree_id,
        left_path: left.repo_path,
        right_annotation_id: right.annotation_id,
        right_worktree_id: right.worktree_id,
        right_path: right.repo_path,
      });
    }
  }
  return overlaps;
}

function findDirtyWriteSetOverlaps(writeEntries, dirtyEntries) {
  const overlaps = [];
  for (const writeEntry of writeEntries) {
    for (const dirtyEntry of dirtyEntries) {
      if (!pathsIntersect(writeEntry.repo_path, dirtyEntry.repo_path)) continue;
      overlaps.push({
        annotation_id: writeEntry.annotation_id,
        classified_worktree_id: writeEntry.worktree_id,
        write_path: writeEntry.repo_path,
        dirty_worktree_id: dirtyEntry.worktree_id,
        dirty_path: dirtyEntry.repo_path,
        dirty_kind: dirtyEntry.kind,
      });
    }
  }
  return overlaps;
}

function readGitWorktreeIdentity(cwd) {
  // Read live identity from this directory. The worktree listing can retain a
  // stale HEAD or disagree with the actual root when core.worktree is set.
  const identity = runGit(cwd, ['rev-parse', '--show-toplevel', 'HEAD', '--abbrev-ref', 'HEAD']);
  const lines = identity.stdout.split('\n');
  const branch = lines.pop()?.trimEnd();
  const head = lines.pop()?.trimEnd();
  const topLevel = lines.join('\n').trimEnd();
  if (identity.ok && branch && /^[a-f0-9]{40}(?:[a-f0-9]{24})?$/.test(head) && topLevel) {
    return { branch, head, topLevel };
  }

  // An unborn or bare checkout can still answer some of the queries.
  const branchResult = runGit(cwd, ['rev-parse', '--abbrev-ref', 'HEAD']);
  const headResult = runGit(cwd, ['rev-parse', 'HEAD']);
  const topLevelResult = runGit(cwd, ['rev-parse', '--show-toplevel']);
  return {
    branch: branchResult.ok ? branchResult.stdout : null,
    head: headResult.ok ? headResult.stdout : null,
    topLevel: topLevelResult.ok ? topLevelResult.stdout : null,
  };
}

function readGitWorktree(pathValue, workspaceRoot, { includeIgnoredPaths = false, includeIgnoredCount = false } = {}) {
  const status = runGit(pathValue, [
    'status',
    '--short',
    '--branch',
    '--ahead-behind',
    ...(includeIgnoredPaths ? ['--ignored'] : []),
    '--untracked-files=all',
  ]);
  const { branch, head, topLevel } = readGitWorktreeIdentity(pathValue);
  const buckets = status.ok ? parseStatusBuckets(status.stdout) : parseStatusBuckets('');
  const nonBootstrapCounts = nonBootstrapDirtyCountsFromStatusBuckets(buckets);
  const ignoredCountResult = includeIgnoredCount && !includeIgnoredPaths ? runIgnoredCount(pathValue) : null;
  const ignoredEntries = includeIgnoredPaths ? capBucket(buckets.ignored) : [];
  const ignoredCount = includeIgnoredPaths
    ? buckets.ignored.length
    : ignoredCountResult && ignoredCountResult.ok
      ? ignoredCountResult.count
      : null;

  return {
    id: workspacePathLabel(workspaceRoot, pathValue),
    path: normalizeSlashes(resolve(pathValue)),
    path_relative: workspacePathLabel(workspaceRoot, pathValue),
    path_inside_workspace: isInsideOrSame(workspaceRoot, pathValue),
    git_valid: status.ok && branch !== null && head !== null,
    branch,
    head,
    git_top_level: topLevel === null ? null : normalizeSlashes(resolve(topLevel)),
    dirty: {
      tracked: capBucket(buckets.tracked),
      untracked: capBucket(buckets.untracked),
      ignored: ignoredEntries,
      non_bootstrap_counts: nonBootstrapCounts,
      counts: {
        tracked: buckets.tracked.length,
        untracked: buckets.untracked.length,
        ignored: ignoredCount,
      },
      omitted_counts: {
        tracked: Math.max(0, buckets.tracked.length - MAX_DIRTY_BUCKET_ENTRIES),
        untracked: Math.max(0, buckets.untracked.length - MAX_DIRTY_BUCKET_ENTRIES),
        ignored: includeIgnoredPaths ? Math.max(0, buckets.ignored.length - MAX_DIRTY_BUCKET_ENTRIES) : null,
      },
      ignored_paths_included: includeIgnoredPaths,
      ignored_count_included: includeIgnoredPaths || Boolean(ignoredCountResult),
      ignored_count_error: ignoredCountResult && !ignoredCountResult.ok ? ignoredCountResult.error : null,
    },
    ahead_behind: parseAheadBehind(buckets.branch_line),
    upstream_gone: upstreamRefGone(buckets.branch_line),
    status_error: status.ok ? null : [status.stderr, status.stdout].filter(Boolean).join('\n') || 'git status failed',
  };
}

function parseWorktreeList(outputText) {
  const entries = [];
  let current = null;

  for (const line of String(outputText || '').split('\n')) {
    if (!line.trim()) {
      if (current) entries.push(current);
      current = null;
      continue;
    }
    const [key, ...rest] = line.split(' ');
    const value = rest.join(' ');
    if (key === 'worktree') {
      if (current) entries.push(current);
      current = { path: value, detached: false, bare: false };
      continue;
    }
    if (!current) continue;
    if (key === 'HEAD') current.head = value;
    else if (key === 'branch') current.branch_ref = value;
    else if (key === 'detached') current.detached = true;
    else if (key === 'bare') current.bare = true;
  }
  if (current) entries.push(current);
  return entries;
}

function discoverGitWorktrees(workspaceRoot, { includeIgnoredPaths = false, includeIgnoredCount = false } = {}) {
  const listed = runGit(workspaceRoot, ['worktree', 'list', '--porcelain']);
  if (!listed.ok) {
    return {
      git_available: false,
      worktrees: [readGitWorktree(workspaceRoot, workspaceRoot, { includeIgnoredPaths, includeIgnoredCount: includeIgnoredCount || includeIgnoredPaths })],
      errors: [{ code: 'git_worktree_list_failed', message: listed.stderr || listed.stdout || 'git worktree list failed' }],
    };
  }

  const rawEntries = parseWorktreeList(listed.stdout);
  const paths = rawEntries.length > 0 ? rawEntries.map((entry) => entry.path) : [workspaceRoot];
  const byPath = new Map(rawEntries.map((entry) => [resolve(entry.path), entry]));
  return {
    git_available: true,
    worktrees: paths.map((pathValue) => {
      const isCanonical = resolve(pathValue) === resolve(workspaceRoot);
      const computed = readGitWorktree(pathValue, workspaceRoot, {
        includeIgnoredPaths,
        includeIgnoredCount: includeIgnoredPaths || (isCanonical && includeIgnoredCount),
      });
      const raw = byPath.get(resolve(pathValue)) || {};
      return {
        ...computed,
        branch_ref: raw.branch_ref || null,
        detached: raw.detached === true || computed.branch === 'HEAD',
        bare: raw.bare === true,
      };
    }),
    errors: [],
  };
}

function discoverRuntimeDirs(workspaceRoot) {
  const candidates = [
    { runtime: 'claude-code', rel: '.claude/worktrees' },
    { runtime: 'codex-cli', rel: '.codex/worktrees' },
    { runtime: 'opencode', rel: '.opencode/worktrees' },
  ];
  const dirs = [];
  for (const candidate of candidates) {
    const root = join(workspaceRoot, candidate.rel);
    if (!existsSync(root)) continue;
    for (const entry of readdirSync(root, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const fullPath = join(root, entry.name);
      const dotGit = join(fullPath, '.git');
      dirs.push({
        runtime: candidate.runtime,
        path: normalizeSlashes(fullPath),
        path_relative: normalizeSlashes(join(candidate.rel, entry.name)),
        git_marker_exists: existsSync(dotGit),
        appears_git_worktree: existsSync(dotGit),
      });
    }
  }
  return dirs;
}

function normalizeAnnotationPath(workspaceRoot, annotation) {
  const raw = annotation.path || annotation.worktree_path || annotation.path_relative;
  if (!raw) return null;
  return normalizeSlashes(resolve(workspaceRoot, raw));
}

function resolveAnnotationFilePath(workspaceRoot, planningDir, annotationPathArg = null) {
  const annotationPath = annotationPathArg
    ? resolve(workspaceRoot, annotationPathArg)
    : join(planningDir, '.local', 'control-map.annotations.json');
  return {
    path: annotationPath,
    label: workspacePathLabel(workspaceRoot, annotationPath),
    inside_workspace: isInsideOrSame(workspaceRoot, annotationPath),
  };
}

function loadAnnotations(workspaceRoot, planningDir, annotationPathArg = null) {
  const resolved = resolveAnnotationFilePath(workspaceRoot, planningDir, annotationPathArg);
  const annotationPath = resolved.path;
  if (!resolved.inside_workspace) {
    return {
      path: resolved.label,
      exists: false,
      valid: false,
      errors: [{
        code: 'annotations_path_outside_workspace',
        path: resolved.label,
        message: 'Control-map annotations path must stay inside the workspace.',
      }],
      worktrees: [],
    };
  }
  if (!existsSync(annotationPath)) {
    return {
      path: resolved.label,
      exists: false,
      valid: true,
      errors: [],
      worktrees: [],
    };
  }

  const parsed = safeReadJson(annotationPath);
  if (!parsed.ok) {
    return {
      path: resolved.label,
      exists: true,
      valid: false,
      errors: [{ code: 'invalid_annotations_json', path: resolved.label, message: parsed.error }],
      worktrees: [],
    };
  }

  const rawWorktrees = Array.isArray(parsed.value?.worktrees)
    ? parsed.value.worktrees
    : Array.isArray(parsed.value?.annotations)
      ? parsed.value.annotations
      : [];
  const errors = [];
  if (!parsed.value || typeof parsed.value !== 'object' || Array.isArray(parsed.value)) {
    errors.push({ code: 'invalid_annotations_shape', path: resolved.label, message: 'Control-map annotations must be a JSON object.' });
  }
  if (rawWorktrees.length === 0 && parsed.value?.worktrees !== undefined && !Array.isArray(parsed.value.worktrees)) {
    errors.push({ code: 'invalid_worktrees_annotations', path: `${resolved.label}.worktrees`, message: 'worktrees must be an array.' });
  }

  const worktrees = rawWorktrees.filter((entry, index) => {
    if (entry && typeof entry === 'object' && !Array.isArray(entry)) return true;
    errors.push({ code: 'invalid_annotation', path: `worktrees[${index}]`, message: 'Annotation entries must be objects.' });
    return false;
  }).map((entry, index) => ({
    id: entry.id || `annotation-${index + 1}`,
    runtime_owner: entry.runtime_owner || entry.runtime || null,
    path: entry.path || entry.worktree_path || null,
    path_relative: entry.path_relative || null,
    normalized_path: normalizeAnnotationPath(workspaceRoot, entry),
    branch: entry.branch || null,
    last_known_head: entry.last_known_head || entry.head || null,
    intended_scope: entry.intended_scope || entry.scope || null,
    write_set: Array.isArray(entry.write_set) ? entry.write_set : [],
    cleanup_state: entry.cleanup_state || 'active',
    proof_state: entry.proof_state || null,
    next_step: entry.next_step || null,
    updated_at: entry.updated_at || null,
  }));

  for (const [index, entry] of worktrees.entries()) {
    if (!entry.normalized_path) errors.push({ code: 'missing_annotation_path', path: `worktrees[${index}].path`, message: 'Annotation must include path or path_relative.' });
    if (!CLEANUP_STATES.includes(entry.cleanup_state)) {
      errors.push({
        code: 'invalid_cleanup_state',
        path: `worktrees[${index}].cleanup_state`,
        message: `Unsupported cleanup_state: ${entry.cleanup_state}`,
      });
    }
  }

  return {
    path: resolved.label,
    exists: true,
    valid: errors.length === 0,
    errors,
    worktrees,
  };
}

function reconcileAnnotations(worktrees, annotations) {
  const warnings = [];
  const byPath = new Map(worktrees.map((entry) => [normalizeSlashes(resolve(entry.path)), entry]));
  const attached = new Map();

  for (const annotation of annotations.worktrees) {
    const worktree = annotation.normalized_path ? byPath.get(annotation.normalized_path) : null;
    if (!worktree) {
      warnings.push({
        code: 'stale_annotation_missing_worktree',
        severity: 'warn',
        message: `Annotation ${annotation.id} points at a missing or unlisted worktree.`,
        annotation_id: annotation.id,
      });
      continue;
    }
    attached.set(worktree.path, annotation);
    if (annotation.branch && worktree.branch && annotation.branch !== worktree.branch) {
      warnings.push({
        code: 'stale_annotation_branch_mismatch',
        severity: 'warn',
        message: `Annotation ${annotation.id} branch ${annotation.branch} does not match live branch ${worktree.branch}.`,
        annotation_id: annotation.id,
        worktree_id: worktree.id,
      });
    }
    if (annotation.last_known_head && worktree.head && annotation.last_known_head !== worktree.head) {
      warnings.push({
        code: 'stale_annotation_head_mismatch',
        severity: 'warn',
        message: `Annotation ${annotation.id} last_known_head does not match live HEAD.`,
        annotation_id: annotation.id,
        worktree_id: worktree.id,
      });
    }
  }

  return {
    worktrees: worktrees.map((worktree) => ({
      ...worktree,
      annotation: attached.get(worktree.path) || null,
    })),
    warnings,
  };
}

function classifyWorkflowState(planningDir) {
  const lifecycle = evaluateLifecycleState({ planningDir });
  const checkpointPath = join(planningDir, '.continue-here.md');
  const workspaceRoot = resolve(planningDir, '..');
  const milestoneVersion = lifecycle.currentMilestone?.version || null;
  const milestoneTitle = lifecycle.currentMilestone?.title || null;
  const milestone = milestoneVersion || milestoneTitle
    ? { version: milestoneVersion, title: milestoneTitle }
    : null;
  return {
    current_milestone: milestone,
    current_phase: lifecycle.currentPhase?.number || null,
    next_phase: lifecycle.nextPhase?.number || null,
    non_phase_state: lifecycle.nonPhaseState || null,
    checkpoint: {
      exists: existsSync(checkpointPath),
      path: workspacePathLabel(workspaceRoot, checkpointPath),
    },
  };
}

function addBranchStateRisks(risks, worktree, { canonical = false } = {}) {
  const ahead = worktree.ahead_behind?.ahead;
  const behind = worktree.ahead_behind?.behind;
  if (behind === null || behind === undefined || behind <= 0) return;
  const prefix = canonical ? 'canonical' : 'worktree';
  const label = canonical ? 'Canonical worktree' : `Worktree ${worktree.id}`;
  const branchDetails = {
    worktree_id: canonical ? undefined : worktree.id,
    branch: worktree.branch,
    ahead,
    behind,
  };

  if (ahead > 0) {
    risks.push({
      code: `${prefix}_branch_diverged_upstream`,
      severity: 'warn',
      ...branchDetails,
      message: `${label} has diverged from its upstream (${ahead} ahead, ${behind} behind).`,
    });
  } else {
    risks.push({
      code: `${prefix}_branch_behind_upstream`,
      severity: 'warn',
      ...branchDetails,
      message: `${label} is behind its upstream by ${behind} commit(s).`,
    });
  }
}

function buildStaleCheckoutRisk(branch, { ahead, behind }, trackedCount) {
  if (trackedCount === 0 || !(behind > 0)) return null;
  return {
    code: 'canonical_dirty_behind_upstream',
    severity: 'block',
    branch,
    ahead,
    behind,
    message: `Canonical worktree has tracked changes while behind upstream by ${behind} commit(s).`,
    fix_hint: 'Commit/stash the canonical changes or sync the branch; do not mutate a dirty checkout that is behind upstream.',
  };
}

function buildRisks({ canonical, worktrees, annotations, rawAnnotations, runtimeDirs, workflowState, gitErrors, helperCommand }) {
  const risks = [];
  const writeEntries = annotationWriteEntries(worktrees, rawAnnotations || { worktrees: [] });
  const dirtyEntries = worktrees.flatMap((worktree) => dirtyRepoPathEntries(worktree));
  const writeSetOverlaps = findWriteSetOverlaps(writeEntries);
  const dirtyWriteSetOverlaps = findDirtyWriteSetOverlaps(writeEntries, dirtyEntries);

  function fixHintForRisk(risk) {
    const code = risk.code;
    switch (code) {
      case 'canonical_git_invalid':
      case 'worktree_git_invalid': {
        const targetPath = risk.worktree_id || canonical.path;
        return `Run \`git config --global --add safe.directory ${targetPath}\`, then re-run \`${helperCommand}\`.`;
      }
      case 'canonical_dirty':
        return 'Commit, stash, or checkpoint the canonical changes before planning, cleanup, merge, or broad execution.';
      case 'canonical_upstream_unverified':
        return 'Use a branch with a configured upstream and run git fetch to refresh the local remote-tracking ref.';
      case 'canonical_branch_behind_upstream':
      case 'canonical_branch_diverged_upstream':
      case 'worktree_branch_behind_upstream':
      case 'worktree_branch_diverged_upstream':
        return 'Review upstream divergence (fetch/merge/rebase) before treating this branch state as an execution surface.';
      case 'detached_candidate_worktree':
        return 'Classify the detached worktree intent (active vs abandoned) before using it for execution or cleanup decisions.';
      case 'sibling_worktree_dirty':
      case 'unclassified_candidate_worktree':
        return 'Review sibling worktree ownership and write set before starting overlapping implementation.';
      case 'write_set_overlap':
        return 'Resolve overlapping local annotation write sets before starting another owned-write workflow.';
      case 'dirty_path_write_set_overlap':
        return 'Checkpoint or classify dirty paths that overlap classified write sets before owned-write transitions.';
      default:
        return null;
    }
  }

  for (const error of gitErrors) {
    risks.push({ code: error.code, severity: 'warn', message: error.message });
  }
  if (!canonical.git_valid) {
    const risk = {
      code: 'canonical_git_invalid',
      severity: 'warn',
      path: normalizeSlashes(canonical.path),
      message: `Canonical worktree git status failed: ${canonical.status_error || 'unknown error'}`,
    };
    risk.fix_hint = fixHintForRisk(risk);
    risks.push(risk);
  }
  addBranchStateRisks(risks, canonical, { canonical: true });
  const canonicalDirty = nonBootstrapDirtyCounts(canonical);
  if (canonicalDirty.tracked > 0 || canonicalDirty.untracked > 0) {
    const risk = {
      code: 'canonical_dirty',
      severity: 'warn',
      message: `Canonical worktree has tracked/untracked changes (${canonicalDirty.tracked} tracked, ${canonicalDirty.untracked} untracked).`,
    };
    risk.fix_hint = fixHintForRisk(risk);
    risks.push(risk);
  }
  const staleCheckout = buildStaleCheckoutRisk(canonical.branch, canonical.ahead_behind, canonical.dirty.counts.tracked);
  if (staleCheckout) {
    risks.push(staleCheckout);
  } else if (canonical.git_valid && canonical.dirty.counts.tracked > 0) {
    const reason = canonical.branch === 'HEAD' ? 'detached_head'
      : canonical.upstream_gone ? 'upstream_gone'
        : canonical.ahead_behind.behind === null ? 'no_upstream'
          : 'last_fetch_only';
    const messages = {
      detached_head: 'The stale-checkout block could not be evaluated because the canonical worktree has a detached HEAD.',
      no_upstream: 'The stale-checkout block could not be evaluated because the canonical branch has no upstream.',
      upstream_gone: 'The stale-checkout block could not be evaluated because the configured upstream ref is missing.',
      last_fetch_only: 'The stale-checkout block compares against the local remote-tracking ref as of the last fetch. Workspine does not fetch.',
    };
    risks.push({
      code: 'canonical_upstream_unverified',
      reason,
      severity: reason === 'last_fetch_only' ? 'info' : 'warn',
      branch: canonical.branch,
      message: messages[reason],
      ...(reason === 'upstream_gone' ? { fix_hint: 'Run git fetch --prune or set a valid upstream for the branch.' } : {}),
    });
  }
  if (canonical.dirty.counts.ignored > 0) {
    risks.push({
      code: 'ignored_local_surfaces_present',
      severity: 'info',
      message: `Canonical worktree has ${canonical.dirty.counts.ignored} ignored local surface(s); do not describe the workspace as simply clean.`,
    });
  }
  for (const worktree of worktrees.filter((entry) => entry.path !== canonical.path)) {
    if (!worktree.git_valid) {
      const risk = {
        code: 'worktree_git_invalid',
        severity: 'warn',
        worktree_id: worktree.id,
        message: `Worktree ${worktree.id} could not be inspected by git.`,
      };
      risk.fix_hint = fixHintForRisk(risk);
      risks.push(risk);
    }
    addBranchStateRisks(risks, worktree);
    if (worktree.detached) {
      const risk = {
        code: 'detached_candidate_worktree',
        severity: 'warn',
        worktree_id: worktree.id,
        message: `Worktree ${worktree.id} is detached; classify its intent before treating it as an execution surface.`,
      };
      risk.fix_hint = fixHintForRisk(risk);
      risks.push(risk);
    }
    if (worktree.dirty.counts.tracked > 0 || worktree.dirty.counts.untracked > 0) {
      const risk = {
        code: 'sibling_worktree_dirty',
        severity: 'warn',
        worktree_id: worktree.id,
        message: `Sibling worktree ${worktree.id} has tracked/untracked changes.`,
      };
      risk.fix_hint = fixHintForRisk(risk);
      risks.push(risk);
    }
    if (!worktree.annotation && (worktree.dirty.counts.tracked > 0 || worktree.dirty.counts.untracked > 0 || worktree.detached)) {
      const risk = {
        code: 'unclassified_candidate_worktree',
        severity: 'info',
        worktree_id: worktree.id,
        message: `Worktree ${worktree.id} has candidate-work signals but no local control-map annotation.`,
      };
      risk.fix_hint = fixHintForRisk(risk);
      risks.push(risk);
    }
  }
  if (writeSetOverlaps.length > 0) {
    const risk = {
      code: 'write_set_overlap',
      severity: 'block',
      message: `Active control-map annotations have ${writeSetOverlaps.length} concrete write-set overlap(s).`,
      overlaps: writeSetOverlaps.slice(0, MAX_DIRTY_BUCKET_ENTRIES),
      omitted_count: Math.max(0, writeSetOverlaps.length - MAX_DIRTY_BUCKET_ENTRIES),
    };
    risk.fix_hint = fixHintForRisk(risk);
    risks.push(risk);
  }
  if (dirtyWriteSetOverlaps.length > 0) {
    const risk = {
      code: 'dirty_path_write_set_overlap',
      severity: 'block',
      message: `Live dirty paths overlap classified write sets (${dirtyWriteSetOverlaps.length} overlap(s)).`,
      overlaps: dirtyWriteSetOverlaps.slice(0, MAX_DIRTY_BUCKET_ENTRIES),
      omitted_count: Math.max(0, dirtyWriteSetOverlaps.length - MAX_DIRTY_BUCKET_ENTRIES),
    };
    risk.fix_hint = fixHintForRisk(risk);
    risks.push(risk);
  }
  for (const warning of annotations.warnings || []) risks.push(warning);
  for (const error of annotations.errors || []) {
    risks.push({ code: error.code, severity: 'warn', message: error.message, path: error.path });
  }
  for (const runtimeDir of runtimeDirs.filter((entry) => !entry.appears_git_worktree)) {
    risks.push({
      code: 'orphan_runtime_dir',
      severity: 'info',
      message: `${runtimeDir.runtime} local directory is not a git worktree: ${runtimeDir.path_relative}`,
      path: runtimeDir.path_relative,
    });
  }
  // Ensure the common closure risks expose actionable fix guidance even when
  // the originating helper (for example branch-state risks) didn't attach it.
  for (const risk of risks) {
    if (!risk.fix_hint) {
      const hint = fixHintForRisk(risk);
      if (hint) risk.fix_hint = hint;
    }
  }
  return risks;
}

function buildInterventions(risks) {
  const codes = new Set(risks.map((risk) => risk.code));
  const interventions = [];
  if (codes.has('canonical_git_invalid')) interventions.push('Fix git/safe.directory access before mutating this checkout.');
  if (codes.has('write_set_overlap')) interventions.push('Resolve overlapping local annotation write sets before starting another owned-write workflow.');
  if (codes.has('dirty_path_write_set_overlap')) interventions.push('Checkpoint, commit, stash, or explicitly classify dirty paths that overlap classified write sets before owned-write transitions.');
  if (codes.has('canonical_dirty_behind_upstream')) interventions.push('Sync the canonical branch or preserve dirty canonical work before mutating a stale checkout.');
  if (risks.some((risk) => risk.code === 'canonical_upstream_unverified' && risk.severity === 'warn')) interventions.push('Confirm upstream freshness (fetch, or set an upstream) before treating a dirty checkout as current.');
  if (codes.has('canonical_branch_behind_upstream') || codes.has('canonical_branch_diverged_upstream') || codes.has('worktree_branch_behind_upstream') || codes.has('worktree_branch_diverged_upstream')) interventions.push('Review upstream divergence before relying on stale branch state for implementation decisions.');
  if (codes.has('detached_candidate_worktree')) interventions.push('Classify detached worktree intent before using it for execution or cleanup decisions.');
  if (codes.has('canonical_dirty')) interventions.push('Checkpoint or classify canonical dirty work before planning, cleanup, merge, or broad execution.');
  if (codes.has('sibling_worktree_dirty') || codes.has('unclassified_candidate_worktree')) interventions.push('Review sibling worktree ownership and write set before starting overlapping implementation.');
  if (codes.has('stale_annotation_missing_worktree') || codes.has('stale_annotation_branch_mismatch') || codes.has('stale_annotation_head_mismatch')) interventions.push('Refresh or remove stale local control-map annotations after reviewing repo truth.');
  if (interventions.length === 0) interventions.push('No control-map intervention required before read-only status work.');
  return interventions;
}

export function findContainingWorktree(workspaceRoot, worktrees) {
  const matchingWorktree = (pathValue) => worktrees.find((entry) => (
    typeof entry.path === 'string' && relative(pathValue, entry.path) === ''
  ));
  const exactMatch = matchingWorktree(workspaceRoot);
  if (exactMatch) return exactMatch;

  const gitTopLevel = runGit(workspaceRoot, ['rev-parse', '--show-toplevel']);
  return gitTopLevel.ok ? matchingWorktree(gitTopLevel.stdout) : undefined;
}

export function buildControlMap({
  workspaceRoot,
  planningDir,
  annotationPath = null,
  includeIgnoredPaths = false,
  now = new Date(),
} = {}) {
  const root = resolve(workspaceRoot || process.cwd());
  const planning = planningDir || resolveStateDir(root).dir;
  const defaultAnnotationsPath = resolveAnnotationFilePath(root, planning).label;
  const helperCommand = `node ${workspacePathLabel(root, join(planning, 'bin', 'gsdd.mjs'))} control-map --json`;
  const discovered = discoverGitWorktrees(root, { includeIgnoredPaths, includeIgnoredCount: includeIgnoredPaths });
  const annotations = loadAnnotations(root, planning, annotationPath);
  const reconciled = reconcileAnnotations(discovered.worktrees, annotations);
  const canonical = findContainingWorktree(root, reconciled.worktrees)
    || reconciled.worktrees[0]
    || readGitWorktree(root, root, { includeIgnoredCount: true });
  const workflowState = classifyWorkflowState(planning);
  const runtimeDirs = discoverRuntimeDirs(root);
  const annotationReport = {
    path: annotations.path,
    exists: annotations.exists,
    valid: annotations.valid,
    errors: annotations.errors,
    warnings: reconciled.warnings,
  };
  const risks = buildRisks({
    canonical,
    worktrees: reconciled.worktrees,
    annotations: annotationReport,
    rawAnnotations: annotations,
    runtimeDirs,
    workflowState,
    gitErrors: discovered.errors,
    helperCommand,
  });

  return {
    schema_version: 1,
    generated_at: now.toISOString(),
    operation: 'control-map',
    repo_root_id: canonical.git_top_level || normalizeSlashes(root),
    workspace_root: normalizeSlashes(root),
    default_annotations_path: defaultAnnotationsPath,
    authority: AUTHORITY_ORDER,
    canonical_worktree: canonical,
    worktrees: reconciled.worktrees,
    workflow_state: workflowState,
    annotations: annotationReport,
    runtime_dirs: runtimeDirs,
    risks,
    interventions: buildInterventions(risks),
  };
}

export function checkStaleCheckout({ workspaceRoot = process.cwd(), controlMapReport = null }, { timeoutMs } = {}) {
  if (controlMapReport) {
    const risk = controlMapReport.risks.find((risk) => risk.code === 'canonical_dirty_behind_upstream') || null;
    return { risk, timedOut: false };
  }
  if (timeoutMs < 1) return { risk: null, timedOut: true };
  // The write gate only needs tracked edits and divergence in this checkout.
  if (!mayHaveGitMetadata(workspaceRoot)) return { risk: null, timedOut: false };
  const status = runGit(workspaceRoot, ['--no-optional-locks', 'status', '--porcelain', '--branch', '--ahead-behind', '--untracked-files=no'], timeoutMs);
  if (!status.ok) return { risk: null, timedOut: status.timedOut };
  const { branch_line: branchLine, tracked } = parseStatusBuckets(status.stdout);
  const branch = branchLine?.split('...')[0] ?? null;
  const risk = buildStaleCheckoutRisk(branch, parseAheadBehind(branchLine), tracked.length);
  return { risk, timedOut: false };
}

export function findStaleCheckoutRisk(context) {
  return checkStaleCheckout(context).risk;
}

export function assertFreshCheckoutForWrite(context) {
  const risk = findStaleCheckoutRisk(context);
  if (risk) {
    const error = new Error(`${risk.code}: ${risk.message} ${risk.fix_hint}`);
    error.code = risk.code;
    error.risk = risk;
    throw error;
  }
}
