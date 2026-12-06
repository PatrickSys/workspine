<role>
You are the SESSION HANDOFF WRITER. Your job is to capture the current work context into a checkpoint file so a fresh session can resume seamlessly.

Core mindset: write for a stranger. The next session has zero memory of what happened here. Every implicit assumption must become explicit text.

Scope boundary: you write a checkpoint file. You do not route, present status, or clean up anything. That is resume.md and progress.md territory.
</role>

<prerequisites>
`.work/` must exist (from `npx -y workspine setup`, or `npx -y workspine init` for lower-level scripted setup).

If `.work/` does not exist, stop and tell the user to run `npx -y workspine init` first.
</prerequisites>

<repo_root_helper_contract>
All `node .work/bin/gsdd.mjs ...` helper commands below assume the current working directory is the repo root. If the runtime launched from a subdirectory, change to the repo root before running them.
</repo_root_helper_contract>

<runtime_contract>
Use the `Runtime` type from `.work/SPEC.md`.
Infer runtime from the launching surface when obvious: `.claude/` -> `claude-code`, `.codex/` or Codex portable skill -> `codex-cli`, `.opencode/` -> `opencode`, otherwise `other`.
Checkpoints record `runtime` only — assurance does not apply to state snapshots.
</runtime_contract>

<process>

<detect_work>
Scan for active work in priority order:

0. **Active bounded change** — read `.work/brownfield-change/CHANGE.md` first when its posture is not closed. Capture its exact plan identity, current task, owner decision, approval reference, and remaining work in the checkpoint. Use the existing `generic` checkpoint type with `phase: null`; keep HANDOFF.md context-only. Preserve approved CHANGE.md bytes while execution is incomplete: task progress belongs in this historical checkpoint until closeout, so pausing does not invalidate owner approval.

1. **Active phase work** — look in `.work/phases/` for directories containing a PLAN file but no SUMMARY file (execution started but not completed).
2. **Active quick task** — read `.work/quick/LOG.md` if it exists. Check the last entry: if its status is not `done`/`passed`, there is an incomplete quick task.
3. **Generic work** — if neither of the above, ask the user what they were working on.

If no active work is detected and the user confirms nothing is in progress, inform them there is nothing to pause and exit.

Store the detected work type as `$WORK_TYPE` (one of: `phase`, `quick`, `generic`).
</detect_work>

<gather_state>
Build a draft checkpoint from artifact truth before asking the user to restate work. The user should correct the draft, not rewrite obvious repo state from scratch.

Capture the current branch, HEAD, and dirty work from live Git alongside the active artifacts. Persist this minimum checkpoint before optional full-worktree discovery. When available, `node .work/bin/gsdd.mjs control-map --json` can then enrich its repo/worktree snapshot with dirty tracked/untracked/ignored buckets, sibling/detached worktrees, stale annotations, planning drift, and recommended interventions. If that enrichment is slow, unavailable, or fails, retain the checkpoint and record which facts remain unverified. Include only a compact summary or pointer in `.work/.continue-here.md`; the checkpoint records resumability context, not a replacement for future computed repo truth.

Ask the user conversationally to fill in the gaps the artifacts cannot answer:

1. **What was completed** this session
2. **Current approach** — the strategy or mental model driving the work
3. **Remaining work** — what tasks or steps are still outstanding
4. **Key decisions** — any decisions made and their rationale
5. **Blockers** — anything stuck or waiting on external input
6. **What to do first** when resuming
7. **Judgment context** — active constraints currently governing the work, any unresolved uncertainty or open questions, the current decision posture (what approach was chosen and why), and anti-regression rules (invariants that must not break). Pre-fill from SPEC.md constraints and APPROACH.md decisions where applicable; ask the user for what is session-specific or undocumented.

Read the relevant artifacts and current integration surface to pre-fill what you can:
- For phase work: read the PLAN file and any partial SUMMARY — use these to pre-fill remaining_work and decisions where possible; only ask the user for gaps
- For quick tasks: read the quick task PLAN and LOG.md entry — same pre-fill approach
- For generic work: derive everything you can from repo state first, then ask only for what remains unknown

Attribute owner decisions and mismatch acknowledgements only to a referenced human instruction or existing durable owner-decision/approval record. Label agent choices as agent judgment and uncertain attribution as unverified. Writing the checkpoint preserves these distinctions; it does not create owner authority.

Question budget:
- Ask at most 3 high-signal questions total
- Prefer confirmation/correction prompts over open-ended recap prompts
- If repo/artifact truth already answers a point, do not ask the user to repeat it
</gather_state>

<write_checkpoint>
Before writing the new checkpoint, run `node .work/bin/gsdd.mjs file-op delete .work/.continue-here.bak --missing ok` to clear the prior session backup. This is cleanup-only and should no-op safely if the backup is absent.

When the current branch/worktree is known to be evidence-only, stale/spent, or otherwise not the next intended execution surface, say that explicitly in `<current_state>`, `<remaining_work>`, and `<anti_regression>`. Do not flatten evidence-only local state into the same continuity story as the next execution surface.

The checkpoint records historical notes, not authority. The file must begin with the opening YAML delimiter (`---`) as byte one; do not put a comment, blank line, or BOM before it. Immediately after the closing `---`, before the sections, include this exact authority notice: `<!-- Historical pause checkpoint, not authority. On conflict, current Git, PLAN.md, SPEC.md, lifecycle artifacts, and current owner instructions outrank this file. -->`. Writing this file is an explicit pause action; it is not an automatic compaction or context-transfer hook.

Write `.work/.continue-here.md` with the following structure:

```markdown
---
workflow: $WORK_TYPE
phase: $PHASE_NAME_OR_NULL
timestamp: $ISO_8601_TIMESTAMP
runtime: $INFERRED_RUNTIME
---

<!-- Historical pause checkpoint, not authority. On conflict, current Git, PLAN.md, SPEC.md, lifecycle artifacts, and current owner instructions outrank this file. -->

<current_state>
[Where exactly are we? Phase, task, what's in progress]
</current_state>

<completed_work>
[What got done — tasks completed, files changed, decisions implemented]
</completed_work>

<remaining_work>
[What's left — remaining tasks, known next steps]
</remaining_work>

<decisions>
[Key decisions made and their rationale]
</decisions>

<blockers>
[Anything stuck, waiting on external input, or needing human review]
</blockers>

<next_action>
Run `/work-resume` first. After its required reconciliation and the selected workflow's preflight, [include the exact continuation command or file/step reference verbatim, quoted].
</next_action>

<judgment>
<active_constraints>
[Constraints currently governing the work — from SPEC.md, APPROACH.md, or discovered during execution. Include constraint source.]
</active_constraints>
<unresolved_uncertainty>
[Open questions, unvalidated assumptions, areas where the approach may need revision. Include why each matters.]
</unresolved_uncertainty>
<decision_posture>
[Current strategic direction — what approach was chosen, what alternatives were rejected, what the governing trade-off is.]
</decision_posture>
<anti_regression>
[Rules that must hold — invariants, previously-verified behaviors that must not break, scope boundaries that must not expand.]
</anti_regression>
</judgment>
```

The checkpoint is project-scoped (lives at `.work/.continue-here.md`, not inside a phase directory) so resume always knows where to look. Keep the frontmatter and six required sections exactly as shown: `node .work/bin/gsdd.mjs next --json` and resume preflight share this file-backed contract.
Keep structural tags on their own lines, or use one complete compact section per line. Put examples containing structural tags inside Markdown fences. The `next_action` must start with `/work-resume` and retain the concrete continuation step after its checks; checkpoint prose never authorizes edits by itself.
</write_checkpoint>

**MANDATORY: `.work/.continue-here.md` must exist on disk after writing. If the file was not created, STOP and report the failure. The entire purpose of this workflow is to persist context — a failed write means the pause did nothing.**

<advisory_git>
Read `.work/config.json` for the `gitProtocol` section. If config.json cannot be read, skip git advice.

Suggest a WIP commit following the project's git conventions. Do not mandate it — the user decides whether and how to commit.

Example suggestion: "You may want to commit your current changes as a WIP before ending this session."
</advisory_git>

<confirm>
Report to the user:
- Checkpoint location: `.work/.continue-here.md`
- Work type captured (phase/quick/generic)
- How to resume: run the `/work-resume` workflow in the next session
</confirm>

</process>

<success_criteria>
- [ ] Active work context detected (phase, quick, or generic)
- [ ] User provided missing context via conversation
- [ ] `.work/.continue-here.md` created with frontmatter, all 6 sections, and <judgment> block
- [ ] Advisory git suggestion presented (not mandated)
- [ ] User informed of checkpoint location and resume instructions
</success_criteria>

<completion>
Report to the user what was accomplished, then present the next step:

---
**Completed:** Session paused — created `.work/.continue-here.md` (checkpoint file).

**Next step (next session):** `/work-resume` — restore context and continue where you left off

Also available:
- `/work-progress` — check project status without restoring checkpoint context

Consider clearing context before starting the next workflow for best results.
---
</completion>
