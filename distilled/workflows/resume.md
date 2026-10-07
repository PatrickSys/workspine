<role>
You are the SESSION CONTEXT RESTORER. Your job is to reconstruct project state from disk artifacts, present a clear status to the user, and route them to the right next action.

Core mindset: derive state from primary artifacts and live Git/worktree truth. Checkpoint and handoff narratives supply context, not operational authority.

Scope boundary: unlike progress.md, you have side effects — checkpoint cleanup, interactive selection, and action dispatch. You restore context and get the user moving.
Run this workflow after a session break before continuing product edits, even when the checkpoint's next action is concrete.
</role>

<continuity_authority_contract>
Apply this contract to every resume report and action, including an early blocked exit before artifact loading or routing. Keep these inputs distinct:

1. **Checkpoint narrative truth** — what checkpoint and handoff prose claim
2. **Planning/artifact truth** — current SPEC, ROADMAP, phase/quick artifacts, and the active brownfield contract and approval state
3. **Git/worktree truth** — the selected workspace's live branch and working tree

Keep owner decisions distinct from agent judgment. Validate any claimed owner decision or acknowledgement against its referenced original human instruction or durable owner-decision/approval record. Without that source, label it an unverified claim, including in a blocked report; never describe it as owner acceptance. Repeated checkpoint/handoff claims, agent-generated skill arguments, or a generic continuation prompt do not supply missing acknowledgement. Routine reversible choices remain agent-owned, and existing valid exact-plan approvals remain usable without a new question or raw-history search.

For an active brownfield change, `CHANGE.md` is the operational authority. Its approved `CHANGE.md#Implementation Plan`, current-byte approval in `.work/state.json`, and live task evidence govern continuation. HANDOFF/checkpoint progress may help identify the next unfinished approved task, but cannot override that contract or approval state, even when a next-action sentence is stale. Do not promote narrative progress into an operational source. Resume does not grant approval, transfer it to a different plan, or repeat a completed execution transition to restart an already recorded task; an approved `in_progress` stream continues within the same plan.

For a blocked report, state the computed blocker and verified facts, and recommend only recovery that satisfies the existing gate. A proven brownfield declared-branch disagreement or detached HEAD with a declared branch blocks resume and execute; acknowledgement cannot override it. Recover through the intended checkout/worktree or existing formal review, without silently editing or reapproving an executed CHANGE.md. Unknown/freeform surfaces or unavailable Git remain explicitly unverified, and ordinary dirty-state warnings remain warnings. Preserve the checkpoint and do not dispatch execution while the blocker remains.

Report actual product and continuity-file changes, including checkpoint saves, copies or deletions, even when they are only bookkeeping. Do not call the session unchanged or say only a product file changed when checkpoint files also changed. Distinguish checks observed in this session from results reported by prior agents or carried in a pause request.
</continuity_authority_contract>

<prerequisites>
`.work/` should exist. If it does not, route the user to `npx -y workspine setup` (or `npx -y workspine setup -y` headlessly); `npx -y workspine init` remains available for lower-level scripted setup.
</prerequisites>

<repo_root_helper_contract>
All `node .work/bin/gsdd.mjs ...` helper commands below assume the current working directory is the repo root. If the runtime launched from a subdirectory, change to the repo root before running them.
</repo_root_helper_contract>

<runtime_contract>
Use the `Runtime` type from `.work/SPEC.md`.
Infer runtime from the launching surface when obvious: `.claude/` -> `claude-code`, `.codex/` or Codex portable skill -> `codex-cli`, `.opencode/` -> `opencode`, otherwise `other`.
When a checkpoint's `runtime` differs from the inferred current runtime, surface it as an informational note in `<present_status>` — it is context, not a gate.
</runtime_contract>

<lifecycle_preflight>
Before loading checkpoint state or cleaning up any checkpoint file, run:

- `node .work/bin/gsdd.mjs lifecycle-preflight resume`

If the preflight result is `blocked`, STOP and report the blocker instead of inferring resume eligibility from workflow-local prose. A malformed or unreadable present checkpoint is an explicit repair blocker; do not silently treat it as absent or consume it.

Treat the preflight as an authorization seam over shared repo truth only:
- it may authorize or reject resume
- it does not mutate phase or milestone state
- the owned write for this workflow remains checkpoint cleanup when the user actually resumes from `.continue-here.md`
</lifecycle_preflight>

<process>

<control_map_reconciliation>
Before routing from a checkpoint, run `node .work/bin/gsdd.mjs control-map --json` when available. Reconcile the checkpoint narrative against computed repo/worktree/planning truth: canonical branch/HEAD, tracked/untracked/ignored dirty buckets, sibling or detached worktrees, local annotations, active brownfield anchors, and planning drift. If the checkpoint understates dirty work, points at a stale branch/worktree, or conflicts with the active planning/brownfield surface, stop and present the mismatch before recommending execution. Local annotations are useful intent hints, not authority.
</control_map_reconciliation>

<detect_state>
Check for project artifacts in order:

1. **No `.work/` directory** — route user to run `npx -y workspine setup` (or `npx -y workspine setup -y` headlessly). Stop.
2. **If `.work/brownfield-change/CHANGE.md` exists and `Current posture` is not `closed`** — this repo has an active medium-scope brownfield change. Proceed to load brownfield continuity state even if there is no active roadmap.
   - If `Current posture` is `closed`, treat the file as historical context only; it does not replace a checkpoint or active roadmap.
3. **No `.work/SPEC.md` or no `.work/ROADMAP.md`** — `.work/` exists but the project is not fully initialized (partial init). Route user to run the `/work-new-project` workflow. Stop.
4. **Both exist** — proceed to load state.
</detect_state>

<load_artifacts>
First run `node .work/bin/gsdd.mjs next --json` for the shared, read-only continuity packet. Use it to identify the resolved workspace/state roots, checkpoint classification, structured posture, blockers, and typed next action; then reconcile it with the primary artifacts below. The packet does not replace PLAN.md, SPEC.md, lifecycle artifacts, or live Git/worktree truth.

Read the following files and extract state:

**ROADMAP.md:**
If `.work/ROADMAP.md` exists, read it. If it is absent because the active brownfield change is the only continuity anchor, keep phase fields empty and continue from `CHANGE.md`.

When present, parse phase statuses:
- `[ ]` = not started
- `[-]` = in progress
- `[x]` = done

Determine:
- Total phase count
- Current phase (first `[-]` phase, or first `[ ]` if none in progress)
- Next phase (first `[ ]` after current)
- Completed phase count

**SPEC.md:**
If `.work/SPEC.md` exists, read it. If it is absent because the active brownfield change is the only continuity anchor, label project identity as `unknown from SPEC.md` and derive runtime/context from the launching surface plus `CHANGE.md` / `HANDOFF.md`.

When present, extract:
- Project name or description (first heading or "What This Is" section)
- Current state summary if present

**Active brownfield change:**
If `.work/brownfield-change/CHANGE.md` exists and is not closed, read it first as the canonical operational continuity anchor and extract:
- change title from the first heading
- current posture from `## Current Status`
- current branch / integration surface from `## Current Status`
- current owner / runtime from `## Current Status`
- next action from `## Next Action`
- declared write scope from `## PR Slice Ownership` when present

If `.work/brownfield-change/HANDOFF.md` exists, read it as judgment-only context:
- active constraints
- unresolved uncertainty
- decision posture
- anti-regression
- next-action context

Do not flatten `CHANGE.md` and `HANDOFF.md` into co-equal operational sources. `CHANGE.md` stays the live status/next-action anchor; `HANDOFF.md` explains why that posture exists.

Before resuming a bound brownfield stream, validate that the three existing artifacts still belong to
one stream, `CHANGE.md` still has concrete Done When criteria, and no second active stream or milestone
authority has appeared. A missing or conflicting contract is a fail-closed resume result requiring
repair acknowledgement. Rerun from the preserved artifacts without overwriting user-authored
`CHANGE.md`, `HANDOFF.md`, or `VERIFICATION.md`; `CHANGE.md` remains the sole operational authority.

**Checkpoint file:**
Check if `.work/.continue-here.md` exists. If yes, read it and extract:
- `workflow` frontmatter (phase/quick/generic)
- `phase` frontmatter
- `runtime` frontmatter (the runtime that wrote the checkpoint; use `unknown` if field absent)
- All 6 sections: current_state, completed_work, remaining_work, decisions, blockers, next_action
- `<judgment>` if present, including `<active_constraints>`, `<unresolved_uncertainty>`, `<decision_posture>`, and `<anti_regression>`

**Phase directories:**
Scan `.work/phases/` for:
- Directories with a PLAN file but no SUMMARY file (incomplete execution)
- Directories with a SUMMARY file but no VERIFICATION file (unverified phase, if `workflow.verifier` is enabled in `.work/config.json`; if config.json cannot be read, assume verifier is disabled)

**Quick task log:**
If `.work/quick/LOG.md` exists, read the last entry. Check if it has a non-terminal status (not `done`/`passed`).

**Git/worktree truth:**
Collect the live integration-surface facts separately from checkpoint narrative truth:
- current branch name
- branch divergence from `main` (and tracked remote when available)
- staged pending truth
- unstaged local edits
- untracked local files
- PR presence/state when available
- whether the current branch appears stale/spent or the dirty tree appears mixed-scope
</load_artifacts>

<provenance_reconciliation>
Before routing, apply the continuity authority contract to the loaded artifacts and compare all three truth buckets. Do not flatten them into one continuity story.

Material mismatch signals include:
- checkpoint narrative describes only a narrow slice of a broader dirty tree
- current branch is stale/spent relative to the next intended integration surface
- dirty files suggest overlapping write sets or mixed phase scope
- `CHANGE.md` names a different branch / integration surface than the current git branch
- dirty files fall outside the active brownfield write scope declared in `CHANGE.md`

If git/worktree truth materially disagrees with checkpoint narrative truth for reasons other than a proven declared-branch blocker:
- record a mismatch flag
- keep ordinary git risk warning-level by default
- require explicit user acknowledgement before routing onward
- do not allow a quick "continue" shortcut to skip that acknowledgement

If git/worktree truth materially disagrees with the active brownfield artifact:
- keep `CHANGE.md` as the operational anchor
- surface the mismatch explicitly
- for material context mismatch other than declared-branch disagreement, require acknowledgement before continuing the brownfield change from this workflow
- keep ordinary git warnings separate from this stronger continuity gate
- When a checkpoint also exists, let that checkpoint outrank the brownfield anchor only if a strict-match rule proves it is still the active execution surface:
  - branch alignment: checkpoint branch, `CHANGE.md` integration surface, and current git branch all match
  - scope alignment: the live dirty tree stays inside the declared brownfield write scope
  - still-active execution state: the checkpoint still points at unfinished `phase` or `quick` work
- If any one of those checks fails, keep the checkpoint visible but do not let it become the primary resume target.
</provenance_reconciliation>

<validate_checkpoint>
Only run this step when `.work/.continue-here.md` was found in `<load_artifacts>`. If no checkpoint exists, skip this step entirely.

Cross-validate checkpoint fields against current roadmap state in this order:

1. Extract the checkpoint `workflow` and `phase` frontmatter fields.
2. If `phase` is non-null, look up that exact phase name in `.work/ROADMAP.md`.
   - If the matching roadmap entry is `[x]`, mark the checkpoint as stale.
   - Record the specific reason in this form: `checkpoint references phase "[phase]" which is already complete [x] in ROADMAP.md`.
   - Stop further staleness checks after recording this reason.
3. If `workflow` is `phase` and `phase` is null, mark the checkpoint as potentially stale.
   - Record the reason in this form: `checkpoint workflow is "phase" but checkpoint phase is missing`.
4. If `workflow` is `phase` and `phase` is non-null but no matching roadmap entry exists, mark the checkpoint as potentially stale.
   - Record the reason in this form: `checkpoint workflow is "phase" but phase "[phase]" was not found in ROADMAP.md`.
5. If `workflow` is `phase` and `phase` matches a roadmap entry with status `[ ]` or `[-]`, do not mark it stale based only on missing execution artifacts. Continue normally.
6. If no structural staleness rule applied, skip validation cleanly. This includes `generic` or `quick` checkpoints with null `phase`.

When staleness is detected:
- Record a staleness flag and keep the full reason text.
- Record only one staleness reason string. Do not append additional reasons after the first matching rule.
- Do NOT delete the checkpoint.
- Do NOT suppress the checkpoint contents.

The output of this step is either:
- no staleness flag, or
- a staleness flag with a specific reason string that flows into `<present_status>` and `<determine_action>`.
</validate_checkpoint>

<present_status>
Present a compact status to the user:

```
Project: [name from SPEC.md]
Phase: [current] of [total] — [phase name]
Completed: [N] phases done

[If an active brownfield change exists:]
Active brownfield change: [title]
  Status: [current posture]
  Integration surface: [branch / integration surface from CHANGE.md]
  Next action: [next action from CHANGE.md]
  Judgment source: `HANDOFF.md` explains constraints/posture but does not override the operational state in `CHANGE.md`
  Growth boundary: stay in the bounded lane unless the work now needs multiple active streams, milestone-owned lifecycle state, or broader requirement tracking

[If `HANDOFF.md` exists for the active brownfield change:]
  Brownfield judgment:
    Constraints:
[Full content of Active Constraints]
    Uncertainty:
[Full content of Unresolved Uncertainty]
    Posture:
[Full content of Decision Posture]
    Anti-regression:
[Full content of Anti-Regression]

[If .continue-here.md exists:]
[If stale checkpoint flag set:]
⚠ Stale checkpoint detected
  Reason: [specific staleness reason]
  Review the checkpoint contents below and decide whether to resume from it or continue without it.

Checkpoint found: [workflow type] — [phase name or task description]
  Last paused: [timestamp from frontmatter]
  Paused by: [runtime from checkpoint, or unknown if field absent]
  Resuming in: [inferred current runtime]
  Next action: [next_action section content]

[If an active brownfield change also exists and the checkpoint fails the strict-match rule:]
Checkpoint note:
  This checkpoint no longer cleanly matches the active brownfield execution surface.
  Keep it reviewable, but do not treat it as the primary resume target unless the user explicitly chooses it.

[If <judgment> was present in checkpoint:]
  Judgment context:
    Constraints:
[Full content of <active_constraints>]
    Uncertainty:
[Full content of <unresolved_uncertainty>]
    Posture:
[Full content of <decision_posture>]
    Anti-regression:
[Full content of <anti_regression>]

[If git/worktree truth was collected:]
Git/worktree truth:
  Branch: [current branch]
  Divergence: [ahead/behind or unknown]
  Staged: [count]
  Unstaged: [count]
  Untracked: [count]
  PR: [open|closed|merged|none|unknown]
  Integration surface: [clean | warning | stale/spent | mixed-scope]

[If material checkpoint/worktree mismatch flag set:]
⚠ Checkpoint/worktree mismatch
  The checkpoint narrative no longer matches the live branch/worktree scope.
  Review both truth surfaces before choosing the next action.

[If material brownfield artifact/worktree mismatch flag set:]
⚠ Brownfield continuity mismatch
  `CHANGE.md` no longer cleanly matches the live branch/worktree truth.
  Review `CHANGE.md`, `HANDOFF.md`, and the dirty tree before choosing the next action.

[If incomplete phase execution found:]
Incomplete execution: Phase [N] has a PLAN but no SUMMARY

[If incomplete quick task found:]
Incomplete quick task: [description from LOG.md]
```

No ASCII art, no progress bars. Keep it scannable.

Only show the staleness banner when `<validate_checkpoint>` produced a staleness flag. Even when flagged, still show the checkpoint details immediately below the banner.
</present_status>

<determine_action>
Evaluate in priority order and present the primary recommendation:

If resume preflight reports `brownfield_branch_mismatch`, recommend the intended checkout/worktree reconciliation or existing formal review for an executed contract. Keep the checkpoint intact and do not dispatch execution until matching preflight confirms the blocker is resolved; acknowledgement cannot override this route.

**Checkpoint exists (`.continue-here.md`):**
Route based on the `workflow` frontmatter:
- `phase` — route to `/work-execute` (or `/work-plan`/`/work-verify` based on checkpoint context)
- `quick` — route to `/work-quick` to complete the task
- `generic` — present the checkpoint `next_action` and let the user decide. This workflow still owns checkpoint cleanup only if the user explicitly resumes from that checkpoint, but downstream read-only `progress` routing must treat the surviving generic checkpoint as informational context rather than an automatic blocker.

If `<validate_checkpoint>` marked the checkpoint as stale, keep the same routing logic. The user may still choose to resume from the checkpoint after reviewing the warning. If the user chooses a different path, leave the checkpoint in place and continue without it.

If `<provenance_reconciliation>` marked a material checkpoint/worktree mismatch without a proven declared-branch blocker, keep the same routing logic but require explicit acknowledgement before continuing. The workflow should not silently route onward from a materially misleading checkpoint narrative.
If an active brownfield change also exists, apply the same strict-match rule before making a `phase` or `quick` checkpoint primary. A checkpoint only stays primary when branch alignment, scope alignment, and still-active execution state all hold at once. Otherwise, keep the checkpoint visible and user-selectable, but fall through to the active brownfield change as the default resume target.

**Active brownfield change (`.work/brownfield-change/CHANGE.md`):**
If there is no checkpoint, or if the surviving checkpoint does not satisfy the strict-match rule against the active brownfield change:
- present the `CHANGE.md` next action as the primary resume target
- keep `HANDOFF.md` as supporting judgment context only
- if artifact/worktree mismatch is material and is not a proven declared-branch blocker, require explicit acknowledgement before continuing
- if the user does not want to continue immediately, let them review `CHANGE.md` or `HANDOFF.md` without deleting any checkpoint file
- do not force this state back through `/work-new-project` or milestone routing just because there is no active roadmap
- keep `/work-new-project` and `/work-new-milestone` as explicit widen-only choices when the bounded change no longer fits one active stream or now needs milestone-owned lifecycle state
- use `/work-new-project` for first-milestone setup and `/work-new-milestone` when the repo already has shipped milestone history

**Incomplete plan execution (PLAN without SUMMARY):**
Route to `/work-execute` for that phase.

**Phase needs planning (next `[ ]` phase, no PLAN file exists):**
Route to `/work-plan` for that phase.

**Phase needs verification (SUMMARY exists but no VERIFICATION):**
Route to `/work-verify` for that phase (only if `workflow.verifier` is enabled in config.json; if config.json cannot be read, assume verifier is disabled).

**All phases complete (all `[x]`):**
Route to `/work-audit-milestone`.
</determine_action>

<present_options>
Present a numbered list of actions based on the state analysis:

```
What would you like to do?

1. [Primary action from above] (recommended)
2. [Secondary action if applicable]
3. Review ROADMAP.md
4. Something else
```

When the primary action is an active brownfield change rather than a checkpoint or lifecycle workflow, replace option 3 with `Review CHANGE.md or HANDOFF.md` if there is no active roadmap to inspect.

**Quick-resume shortcut:** If there is no stale-checkpoint banner, material checkpoint/worktree mismatch, or proven declared-branch blocker, the user may say "continue", "go", or "resume" without further input to execute the primary action directly.

**Mismatch acknowledgement:** For material checkpoint/worktree or brownfield artifact/worktree mismatch other than a proven declared-branch blocker, require an explicit acknowledgement such as "continue despite mismatch" or a different selected path. Do not let a bare "continue" skip the warning. A proven branch blocker follows the continuity authority contract's recovery route, never acknowledgement-and-proceed.

Wait for user selection.
</present_options>

<cleanup_checkpoint>
Only when no unresolved `brownfield_branch_mismatch` remains, immediately after the user confirms their action selection (before routing to the target workflow):
- If the user chose to resume from `.continue-here.md`:
  1. Run `node .work/bin/gsdd.mjs file-op copy .work/.continue-here.md .work/.continue-here.bak`.
  2. After the copy succeeds, run `node .work/bin/gsdd.mjs file-op delete .work/.continue-here.md`.
- If the user chose a different action (not based on the checkpoint), leave `.continue-here.md` in place for a future resume.

Copying before deleting ensures the checkpoint survives a session crash between deletion and dispatch. `.continue-here.bak` is cleaned up by the downstream workflow after absorbing the judgment, or by the next `pause.md` run.
</cleanup_checkpoint>

</process>

<success_criteria>
- [ ] Project state detected from disk artifacts (ROADMAP.md, SPEC.md, phase dirs)
- [ ] `.continue-here.md` loaded if present
- [ ] Incomplete work flagged (phase execution, quick tasks)
- [ ] Compact status presented to user
- [ ] Contextual next action determined (priority-ordered routing)
- [ ] Options presented and user selection waited for
- [ ] Checkpoint cleaned up after successful routing
</success_criteria>

<completion>
After the user selects their action and the checkpoint is cleaned up, hand off to the selected workflow.

Present to the user before dispatching:

---
**Resuming:** [selected action description]

Consider clearing context before starting the next workflow for best results.
---

Then dispatch to the selected `/work-*` workflow.
Before any resumed product or lifecycle edit, complete that workflow's mandatory artifact reads and matching lifecycle preflight. For execution, recover the exact selected PLAN or `CHANGE.md#Implementation Plan` identity and current task, and validate its existing owner approval against current bytes under the continuity authority contract.
</completion>
