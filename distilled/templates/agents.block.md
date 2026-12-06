## GSDD Governance (Generated)

Managed by `gsdd`; edit the framework template, not this block.

Lifecycle: `new-project -> plan -> execute -> verify -> audit-milestone`.

Core skills: `work-new-project`, `work-plan`, `work-execute`, `work-verify`, `work-progress`.
Planning state: `.work/` (legacy `.planning/` workspaces are still read). Portable workflows: `.agents/skills/work-*/SKILL.md`.
Install/repair: `npx -y workspine init` creates repo-local skills and planning state; `npx -y workspine health` verifies repo-local generated surfaces; `npx -y workspine update` repairs repo-local drift. `npx -y workspine install --global` is for fresh personal-agent installation; inspect an existing global install with `npx -y workspine health --global` and follow its safe-update or manual-resolution guidance.

Invoke: `/work-plan` (Claude, OpenCode; Cursor/Copilot/Gemini when skill discovery is available) · `$work-plan` (Codex CLI, plan-only until `$work-execute`) · open SKILL.md directly elsewhere.

Rules:
1. Read before writing roadmap work: `.work/SPEC.md`, `.work/ROADMAP.md`, `.work/config.json`, and the relevant phase plan when one exists; use matching `.planning/` paths only in legacy workspaces.
2. Stay in scope. Implement only what the approved plan or direct user request says. Record unrelated ideas as TODOs.
3. Verify before claiming done: artifact exists, content is substantive, and it is wired into the system.
4. Research unfamiliar domains from real docs and code; never hallucinate paths or APIs.
5. Do not pollute core workflows with vendor-specific syntax; workflow entry lives in `.agents/skills/`, helpers in `.work/bin/`, and native adapters in their tool-specific directories.
6. Git guidance in `.work/config.json` -> `gitProtocol` is advisory; follow the repo's own conventions first.

If `.work/` is missing, run `npx -y workspine setup` then `work-new-project`. For lower-level scripted setup, use `npx -y workspine init`.
