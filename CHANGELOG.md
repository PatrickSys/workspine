## Rename receipt: `gsdd-cli` is now `workspine`

Every release listed below, up to and including 0.32.0, was published to npm as
`gsdd-cli`. From the next release the npm package name is `workspine`. It still
installs the `gsdd` command as a transitional alias next to the new `workspine`
command so existing installs keep working; that alias remains through 0.35 and
is removed in 0.36. The workspace directory stays `.work/` and the entrypoint stays
`bin/gsdd.mjs`. The workflow command IDs moved off the `gsdd-` prefix to `work-`
(`work-plan`, `work-execute`, `work-verify`, and the rest).

The release history below is left verbatim, retired package name and old command
IDs included, because rewriting shipped release notes would falsify them. That is
why `CHANGELOG.md` is the single entry in `docs/RENAME-ALLOWLIST.txt`, the pinned
list of paths allowed to keep pre-rename text.

Plain `workspine update` now bridges recognized official pre-rename `.work`
installs and removes stale local `gsdd-*` skills only when their exact historical
bytes prove they were Workspine-generated. Modified, unknown, additional, or
otherwise unprovable legacy files are never silently adopted or deleted.

## 0.36.1

A patch release for moving old workspaces, checking them and setting up a project. No commands were added or
removed. Notes for 0.35.1 to 0.36.0 are on the [releases page](https://github.com/PatrickSys/workspine/releases).

### What changes for you

* **Moving a `.planning/` workspace.** After an interrupted `setup --migrate --yes`, setup no longer says the workspace
  is ready when it is not. Run the same command again to finish. The original files it replaces stay in a
  `.workspine-migration-originals-*` folder in the project root. Delete it when you no longer need it.
* **Health.** `health` now reports unfinished moves, missing or changed backups, broken launchers and unreadable files. It
  no longer warns when Git only changed line endings.
* **Project brief.** Importing a brief again no longer replaces your edits in `.work/PROJECT_BRIEF.md`. The command stops
  with an error instead. 0.36.0 replaced them.
* **Setup and update.** Both check for write access and for files they do not own before they change anything.
* **Roadmap archives.** `<details>` in a code block, or in inline code or a comment on one line, no longer hides the
  phases after it.

### Known issues

* **Windows and macOS: a move interrupted at its very first step.** If it stops right after it creates an empty
  `.workspine-migration-pending.json` folder, setup refuses to continue. `.planning/` has not been touched. Check that no
  other setup is running, delete that empty folder and run `setup --migrate --yes` again. 0.36.0 did not have this problem.
* **A launcher you edited in a workspace moved by 0.36.0.** If you changed `.work/bin/gsdd.mjs` by hand, `setup`, `init` and
  `update` refuse and keep your edit. 0.36.0 replaced it without asking. Move your copy out of the project and run
  `npx -y workspine@latest update` to get a new launcher.
* **An interrupted move with a new brief.** If `init --migrate --brief <file>` stops while it writes the new brief, the next
  run refuses and keeps all files. You then have to recover by hand.
* **An empty `.workspine-recovery-*` folder.** `setup` refuses while one exists, even if the workspace is fine. `health`
  names the folder, and `update` still works. If the folder is empty, you can delete it.
* **Workspaces from 0.33 or 0.34 that were set up without an `AGENTS.md`.** `update` refuses and changes nothing, as in
  0.36.0.
* **`<details>` as plain text in a roadmap.** An escaped `\\<details>`, or one inside a comment or inline code that spans
  several lines, still hides the phases after it, as in 0.36.0. Put it in inline code on one line instead.

# [0.35.0](https://github.com/PatrickSys/workspine/compare/v0.34.0...v0.35.0) (2026-08-31)

### Bug Fixes

* bind final workflow approval evidence ([4943bba](https://github.com/PatrickSys/workspine/commit/4943bba39fd4aeb3c9c399d922abd7adcf63ed49))
* close native witness edge cases ([dad75c0](https://github.com/PatrickSys/workspine/commit/dad75c0cacc3c31edd99e907b4a057839a8ffea1))
* harden native checkpoint witness ([87d89bd](https://github.com/PatrickSys/workspine/commit/87d89bdbeb1cbd251ca4af7ff7742750df3fd78f))
* recognize native workflow witnesses ([c8b4c7c](https://github.com/PatrickSys/workspine/commit/c8b4c7c08090df5fc04860b1836221d748ec26bc))
* use working Windows sandbox posture ([d46238f](https://github.com/PatrickSys/workspine/commit/d46238f5eab2355624e88e7db69f85b01e2f8939))
* harden native checkpoint witnessing ([8189d16](https://github.com/PatrickSys/workspine/commit/8189d161cee108db34e69d6e6c4e8165e8bb17fd))
* isolate native Codex transport ([b8845b9](https://github.com/PatrickSys/workspine/commit/b8845b9745f21632f5efd7ed65a366ef99311d4f))
* restore isolated Codex qualification ([0bff575](https://github.com/PatrickSys/workspine/commit/0bff575bfe28e52f1f83ab4e83009f54525d81e6))
* bootstrap fresh brownfield planning ([068f95c](https://github.com/PatrickSys/workspine/commit/068f95cd2a3562176a064f009d8e1ae8a8c45211))
* canonicalize brownfield research output ([8731c9f](https://github.com/PatrickSys/workspine/commit/8731c9f2ab4dbbbd90c51dde08610d998da7df5f))
* keep pause checkpoints resume-valid ([a5f0ebd](https://github.com/PatrickSys/workspine/commit/a5f0ebd7dbc4260a5aadedda80e48574caf1b85a))
* bind execution to owner approval ([f4c4574](https://github.com/PatrickSys/workspine/commit/f4c45749dd0470b3d8fc3541c2801751b30e011e))
* use canonical work plan paths ([d499c75](https://github.com/PatrickSys/workspine/commit/d499c7552fae7af602444480af54ac77ae59345f))
* admit out-of-band Codex diagnostics ([214e1b8](https://github.com/PatrickSys/workspine/commit/214e1b8060fcade76b9972e17b8883c80271f6a5))
* use reviewed Codex workspace approval ([65ad913](https://github.com/PatrickSys/workspine/commit/65ad913519deeb9c1c2cbe803da77b4350901275))
* accept nonfatal Codex diagnostics ([7f66141](https://github.com/PatrickSys/workspine/commit/7f661412f645ad3523855ad4c07cb55134d6cde2))
* isolate retained evaluator workspaces ([30363c9](https://github.com/PatrickSys/workspine/commit/30363c94bf3ebdaefff16318eecd3723070ac01e))
* accept native optional item lifecycles ([85e2d87](https://github.com/PatrickSys/workspine/commit/85e2d8735cf6801a91bf7b10523f287d3ea7f25f))
* parse native Codex item lifecycles ([fdd8a43](https://github.com/PatrickSys/workspine/commit/fdd8a43160021a63022370eda2dcd08ff4246a7d))
* preserve exact network guard evidence ([4b2b0ab](https://github.com/PatrickSys/workspine/commit/4b2b0ab2b700a3628c4654cab2332514de40f74a))
* require owner-bound plan approval ([a7f9e92](https://github.com/PatrickSys/workspine/commit/a7f9e92f555c4e5ee1334b953c4e8806f28abf11))
* enforce core workflow ordering ([0613e9c](https://github.com/PatrickSys/workspine/commit/0613e9c74fd3c8a0a98947f13d7a6801682aa92b))
* contain malformed question state ([211ffbd](https://github.com/PatrickSys/workspine/commit/211ffbd0bb75492b8612e9e5d163928fe938bdd7))
* preserve brownfield flow authority ([ab817ce](https://github.com/PatrickSys/workspine/commit/ab817ce9dd274aa267ae8c0ee3b6cfcd50b1196d))
* preserve lifecycle preflight json ([1cf196d](https://github.com/PatrickSys/workspine/commit/1cf196d228052284c8d651d46bf0e9b6c29b212f))
* reject malformed mutator commands ([f6e4a0d](https://github.com/PatrickSys/workspine/commit/f6e4a0d0bfbbb8973fd22bd30a892c74a4cbac92))
* reconcile all owned local adapters ([f3090d0](https://github.com/PatrickSys/workspine/commit/f3090d0a56b9879c4d7cffc205fabe9a22486a16))
* fail closed on invalid lifecycle state ([1e60b70](https://github.com/PatrickSys/workspine/commit/1e60b70a0b72d269a9f3ab0fd5c51184805b6c99))
* validate release dispatch sha ([82f5c4c](https://github.com/PatrickSys/workspine/commit/82f5c4ce300380e993bdff9e95fec61c37fee243))
* contain workspace root admission ([62381c1](https://github.com/PatrickSys/workspine/commit/62381c12c9747804d6e9f70f2cb3b67c4452538d))
* reject invalid mutating flags and make help and version zero-write ([3faafb1](https://github.com/PatrickSys/workspine/commit/3faafb159a30543840d57a1049330b38262001cf))

### Features

* add global update and health ([5310fe3](https://github.com/PatrickSys/workspine/commit/5310fe3042c39fe5fd3177bc4d28b6ed7b3a8869))
* add first-time setup command ([4949d4a](https://github.com/PatrickSys/workspine/commit/4949d4ae1413d4809a08acee72760b91560d6c0a))

# [0.32.0](https://github.com/PatrickSys/workspine/compare/v0.31.2...v0.32.0) (2026-07-12)


### Features

* gsdd journey ascii timeline of milestones and phases ([a3b8d82](https://github.com/PatrickSys/workspine/commit/a3b8d8276c37a3ef7dff1406627d52b5d1fac39a))

## [0.31.2](https://github.com/PatrickSys/workspine/compare/v0.31.1...v0.31.2) (2026-07-12)


### Bug Fixes

* remember always creates candidates; drop --by-user authority flag ([f8b1426](https://github.com/PatrickSys/workspine/commit/f8b142656b3758e9d2c6fb5254faba765a674346))

## [0.31.1](https://github.com/PatrickSys/workspine/compare/v0.31.0...v0.31.1) (2026-07-12)


### Bug Fixes

* repo-current decision records reach every phase digest ([192f736](https://github.com/PatrickSys/workspine/commit/192f7369843b076c64b121e5ae81d7d3648694ca))

# [0.31.0](https://github.com/PatrickSys/workspine/compare/v0.30.0...v0.31.0) (2026-07-12)


### Features

* decision digest accountability and lifecycle ops (M1c-2) ([59054e1](https://github.com/PatrickSys/workspine/commit/59054e1a258ccb4cffd3f2de009607fb8e576ea8))

# [0.30.0](https://github.com/PatrickSys/workspine/compare/v0.29.2...v0.30.0) (2026-07-12)


### Features

* decision records store with recall (M1c-1) ([9a637ba](https://github.com/PatrickSys/workspine/commit/9a637ba489ebf14cff3dafaa166fe8548ef24acb))

## [0.29.2](https://github.com/PatrickSys/workspine/compare/v0.29.1...v0.29.2) (2026-07-11)


### Bug Fixes

* resolve active milestone from .work/milestones and retire paid known-failure ([953c12b](https://github.com/PatrickSys/workspine/commit/953c12b113d6ac89d33342741e7929f2cea94d11))

## [0.29.1](https://github.com/PatrickSys/workspine/compare/v0.29.0...v0.29.1) (2026-07-09)


### Bug Fixes

* ignore retired health ids in truth check ([dd02a6a](https://github.com/PatrickSys/workspine/commit/dd02a6a46246a0b609da26b57e0f16b451afbc51))

# [0.29.0](https://github.com/PatrickSys/workspine/compare/v0.28.0...v0.29.0) (2026-07-08)


### Bug Fixes

* harden browser proof verification ([829f0c8](https://github.com/PatrickSys/workspine/commit/829f0c83223554d91d67d8eafebb335b398ff4d1))


### Features

* slim plan contract ([bc819b0](https://github.com/PatrickSys/workspine/commit/bc819b0bb28955eae5e660bf66ea8e20b5a07b88))

# [0.28.0](https://github.com/PatrickSys/workspine/compare/v0.27.0...v0.28.0) (2026-07-08)


### Bug Fixes

* **m0b:** surface next control-map blockers ([9b80e80](https://github.com/PatrickSys/workspine/commit/9b80e80eb35df54fa39dc0055362170d330bacd7))
* **m0e:** align CLI and public surface language ([f5ab619](https://github.com/PatrickSys/workspine/commit/f5ab619a15ac22cb14eec9888d78c17cae9fee7d))
* release stdin after init prompts ([a6162c3](https://github.com/PatrickSys/workspine/commit/a6162c33da5b41b99eb1c406d3646c4a5fca57f0))
* route brownfield planning by authority ([5d4dbb0](https://github.com/PatrickSys/workspine/commit/5d4dbb04d89d94cdb925f3cc2457697ef581f8db))


### Features

* add boxed next card snapshot ([0d50190](https://github.com/PatrickSys/workspine/commit/0d501905651d29c580da81b46d7454b6de88a9bb))
* add state directory resolver ([b4eae8c](https://github.com/PatrickSys/workspine/commit/b4eae8c93a905c7c8bc53bb451d2ec64d452ffd5))
* fold gap planning into plan workflow ([11a4ddd](https://github.com/PatrickSys/workspine/commit/11a4ddd8026dcec16a21072ddb4d59fe87fada04))
* write init state to work folder ([cb4e850](https://github.com/PatrickSys/workspine/commit/cb4e850600d2952e53321d6ffe8665ac0017d53d))

# [0.27.0](https://github.com/PatrickSys/workspine/compare/v0.26.0...v0.27.0) (2026-06-29)


### Features

* add detected global install auto mode ([7dc178e](https://github.com/PatrickSys/workspine/commit/7dc178e8127f9dd4a467dbb72b36e0b3c762ce8a))

# [0.26.0](https://github.com/PatrickSys/workspine/compare/v0.25.0...v0.26.0) (2026-06-21)


### Features

* add rigor knob (low/medium/high/max) with per-step overrides ([ac1c180](https://github.com/PatrickSys/workspine/commit/ac1c180169e778ca9d542038afcb79f5e902ec3d))
* add Workspine next continuity router ([#115](https://github.com/PatrickSys/workspine/issues/115)) ([a94325e](https://github.com/PatrickSys/workspine/commit/a94325e02f8c68f81c834db187b3ae2235b7eea2))
* close v1.9 phase 64 — regression sweep with LF normalization ([6dd2b6a](https://github.com/PatrickSys/workspine/commit/6dd2b6afb0be900061b7d61d54cc0afdd1ec24a2))

# [0.25.0](https://github.com/PatrickSys/workspine/compare/v0.24.0...v0.25.0) (2026-05-10)


### Bug Fixes

* address closeout review feedback ([c20b8d1](https://github.com/PatrickSys/workspine/commit/c20b8d1f2acc74522ae7939bf66791468366f3f8))


### Features

* harden local state closeout checks ([7177816](https://github.com/PatrickSys/workspine/commit/7177816f13bd74d005e49acabb747066013c590f))

# [0.24.0](https://github.com/PatrickSys/workspine/compare/v0.23.0...v0.24.0) (2026-05-08)


### Bug Fixes

* harden verify closure gates ([1474e24](https://github.com/PatrickSys/workspine/commit/1474e240a094ca005e8174ed5fa3bd8074aae665))


### Features

* gate verification on ui proof ([619306f](https://github.com/PatrickSys/workspine/commit/619306f698a2d7ce3c1ebc3db732d9f3dfdf97a9))

# [0.23.0](https://github.com/PatrickSys/workspine/compare/v0.22.0...v0.23.0) (2026-05-08)


### Bug Fixes

* harden control map review findings ([c41023a](https://github.com/PatrickSys/workspine/commit/c41023aff132c9944baa84094a4d13650b91a482))


### Features

* add computed control map ([2bab950](https://github.com/PatrickSys/workspine/commit/2bab950627c80b1e932cf44b5733fe346d953e74))

# [0.22.0](https://github.com/PatrickSys/workspine/compare/v0.21.0...v0.22.0) (2026-05-08)


### Features

* bake agent-browser into UI proof workflow ([9d49792](https://github.com/PatrickSys/workspine/commit/9d497925dd9e88eee3284eb54bfaf36347262781))

# [0.21.0](https://github.com/PatrickSys/workspine/compare/v0.20.0...v0.21.0) (2026-05-03)


### Features

* add UI proof comparison command ([24d1e9d](https://github.com/PatrickSys/workspine/commit/24d1e9da8f5901693f9fe197b7e8c123d26643af))

# [0.20.0](https://github.com/PatrickSys/workspine/compare/v0.19.3...v0.20.0) (2026-04-29)


### Features

* add UI proof validation contract ([#100](https://github.com/PatrickSys/workspine/issues/100)) ([209394d](https://github.com/PatrickSys/workspine/commit/209394de3195108d084b03277a9ff3ec7d060968))

## [0.19.3](https://github.com/PatrickSys/workspine/compare/v0.19.2...v0.19.3) (2026-04-29)


### Bug Fixes

* prefer brownfield current status posture ([#99](https://github.com/PatrickSys/workspine/issues/99)) ([3b461ad](https://github.com/PatrickSys/workspine/commit/3b461ad0fb9bc1d2e9f7c49614ae8874bbed80be))

## [0.19.2](https://github.com/PatrickSys/workspine/compare/v0.19.1...v0.19.2) (2026-04-28)


### Bug Fixes

* clarify health runtime surface detection ([488afa5](https://github.com/PatrickSys/workspine/commit/488afa52d165be816569deb369010115a7908b89))

## [0.19.1](https://github.com/PatrickSys/workspine/compare/v0.19.0...v0.19.1) (2026-04-28)


### Bug Fixes

* harden execution context intake ([8dd5511](https://github.com/PatrickSys/workspine/commit/8dd55111ddda8774805e803a4ccd56ad424b8b5a))

# [0.19.0](https://github.com/PatrickSys/workspine/compare/v0.18.5...v0.19.0) (2026-04-24)


### Bug Fixes

* accept successful npm token exchange responses ([e58847f](https://github.com/PatrickSys/workspine/commit/e58847f5d6c2cea4eaf029c19839d4944cce40c6))
* fail fast without npm trusted publishing ([e3b3578](https://github.com/PatrickSys/workspine/commit/e3b35782d59acae22f07a3d7ab95321233556c63))
* resolve installer stall and add clear completion signal ([#91](https://github.com/PatrickSys/workspine/issues/91)) ([017620f](https://github.com/PatrickSys/workspine/commit/017620fc4bf5db25dec3aadd65afaa14b879d242))


### Features

* add brownfield change continuity flow ([2915854](https://github.com/PatrickSys/workspine/commit/2915854f9e5a061182a49e4280efa34949957936))

## [0.18.5](https://github.com/PatrickSys/workspine/compare/v0.18.4...v0.18.5) (2026-04-24)


### Bug Fixes

* add npm token release fallback ([6a98aca](https://github.com/PatrickSys/workspine/commit/6a98acaab56ee0b11df81ac56df5e845d5a6a42a))
* enable trusted publishing release plugin ([0c22342](https://github.com/PatrickSys/workspine/commit/0c2234266da741382fa41194513cdfe23b56060d))
* repair release automation ([871f945](https://github.com/PatrickSys/workspine/commit/871f9458ec5a7b7302ea7b126ed2bafb54888e65))

# [0.18.0](https://github.com/PatrickSys/workspine/compare/v0.17.0...v0.18.0) (2026-04-19)

Milestone: **v1.4.0 — Launch Surface Coherence**

### Features

* rewrite README identity, lineage paragraph, and product story for launch ([04c0b15](https://github.com/PatrickSys/workspine/commit/04c0b15))
* add CREDITS.md with fork lineage and upstream attribution ([46c1cd8](https://github.com/PatrickSys/workspine/commit/46c1cd8))
* session reconciliation guard with planning-state drift detection (W12) ([0f8d323](https://github.com/PatrickSys/workspine/commit/0f8d323))
* public surface reconciliation — proof-split wording, lifecycle phrase, retained contracts ([e83004d](https://github.com/PatrickSys/workspine/commit/e83004d))

### Bug Fixes

* nested phase artifact classification and plan discovery ([0a1d821](https://github.com/PatrickSys/workspine/commit/0a1d821))
* DESIGN.md health check table missing W10 row ([0f8d323](https://github.com/PatrickSys/workspine/commit/0f8d323))
* design decision count 51→52 across README and distilled/README ([04c0b15](https://github.com/PatrickSys/workspine/commit/04c0b15))

### Housekeeping

* package.json version 0.18.0, repository URL updated to workspine
* .mailmap for contributor identity consolidation
* FUNDING.yml and SECURITY.md references updated
* FRAMEWORK_VERSION bumped to v1.4
* framework state: 52 design decisions, 14 workflows, 1,381 tests across 13 test files
* npm tarball now ships public docs/proof surfaces plus `distilled/EVIDENCE-INDEX.md` and `distilled/SKILL.md`
* `gsdd help` now reflects the full workflow surface and helper commands more cleanly
* launch docs now align on Node 20+, qualified-support caveats, and milestone-continuation surfaces

# [0.17.0](https://github.com/PatrickSys/get-shit-done-distilled/compare/v0.16.1...v0.17.0) (2026-04-16)


### Bug Fixes

* harden codex plan-execute boundary ([d4361c5](https://github.com/PatrickSys/get-shit-done-distilled/commit/d4361c5c74bd928cf0a57408cb4720f0704ad47c))
* harden quick brownfield review flow ([a49b98e](https://github.com/PatrickSys/get-shit-done-distilled/commit/a49b98ee66f056f448a2460f47e559d10d9e6b8b))


### Features

* clarify brownfield entry and non-phase routing ([b490cfc](https://github.com/PatrickSys/get-shit-done-distilled/commit/b490cfc59012b14617c3d203bfd84e4290944817))
* clarify brownfield quick routing ([9084072](https://github.com/PatrickSys/get-shit-done-distilled/commit/9084072d182030b3a945803213bd1afbe8d12bed))

## [0.16.1](https://github.com/PatrickSys/get-shit-done-distilled/compare/v0.16.0...v0.16.1) (2026-04-14)


### Bug Fixes

* keep launch-surface guards on tracked files ([3186d92](https://github.com/PatrickSys/get-shit-done-distilled/commit/3186d92311a4317345e6ca9d259fafb1693e07f2))

# [0.16.0](https://github.com/PatrickSys/get-shit-done-distilled/compare/v0.15.1...v0.16.0) (2026-04-13)


### Bug Fixes

* harden provenance transition checks ([5bdb9a9](https://github.com/PatrickSys/get-shit-done-distilled/commit/5bdb9a9a38a63aefe6e9cf6520a5ee10f6dc86a9))


### Features

* harden workflow provenance and transition safety ([9f4e485](https://github.com/PatrickSys/get-shit-done-distilled/commit/9f4e485ae75b1cb6a2242a93d66015e9bfe1b288))

## [0.15.1](https://github.com/PatrickSys/get-shit-done-distilled/compare/v0.15.0...v0.15.1) (2026-04-13)


### Bug Fixes

* **phase:** replace process.exit(1) with process.exitCode=1 in cmdVerify/cmdScaffold ([6254a35](https://github.com/PatrickSys/get-shit-done-distilled/commit/6254a35cdf27422f8c91efdd331be9c2f21d2b7f))
* reset in-process cli exit state ([fe89796](https://github.com/PatrickSys/get-shit-done-distilled/commit/fe897965710e379afd730684bea3bbcb485cbc35))

# [0.15.0](https://github.com/PatrickSys/get-shit-done-distilled/compare/v0.14.0...v0.15.0) (2026-04-12)


### Bug Fixes

* add health truth consistency guards ([c025441](https://github.com/PatrickSys/get-shit-done-distilled/commit/c0254419384a96c812849556721a3236a9c93392))
* harden deterministic workflow helper contracts ([7a23a5b](https://github.com/PatrickSys/get-shit-done-distilled/commit/7a23a5b8ceb2a10750dde827f3095a16ed493463))


### Features

* add deterministic workflow CLI helpers ([8f09d6b](https://github.com/PatrickSys/get-shit-done-distilled/commit/8f09d6b8f0222a536281537e7b818daeebef8e69))
* reduce init ceremony and consumer AGENTS.md ([c47c555](https://github.com/PatrickSys/get-shit-done-distilled/commit/c47c555ec27d613b166438789b6228310adcce11))

# [0.14.0](https://github.com/PatrickSys/get-shit-done-distilled/compare/v0.13.5...v0.14.0) (2026-04-11)


### Features

* framework health truth checks and self-health reconciliation ([8bb1d01](https://github.com/PatrickSys/get-shit-done-distilled/commit/8bb1d017f8f7bc72c032e6388df49a3f3d67a211))

## [0.13.5](https://github.com/PatrickSys/get-shit-done-distilled/compare/v0.13.4...v0.13.5) (2026-04-10)


### Bug Fixes

* **opencode:** use subagent mode for gsdd-approach-explorer ([3c5e993](https://github.com/PatrickSys/get-shit-done-distilled/commit/3c5e993d1912b0e06b60606342591ec85bbad4a2))

## [0.13.4](https://github.com/PatrickSys/get-shit-done-distilled/compare/v0.13.3...v0.13.4) (2026-04-10)


### Bug Fixes

* close plan-checker discuss gate and scaffold regression checks ([18a3287](https://github.com/PatrickSys/get-shit-done-distilled/commit/18a32875fac56f8dd5ad0e3fd4a3042ac70fee8f))
* close plan-checker discuss gate, scaffold regression, and v1.0.0 milestone ([#73](https://github.com/PatrickSys/get-shit-done-distilled/issues/73)) ([6a10b05](https://github.com/PatrickSys/get-shit-done-distilled/commit/6a10b05738a384eca4acfc39ae9a952f79853b0e))
* require PR creation in executor git rules ([f63bf68](https://github.com/PatrickSys/get-shit-done-distilled/commit/f63bf68e4353e6924d95914ab7a990f3f46f386f))

## [0.13.3](https://github.com/PatrickSys/get-shit-done-distilled/compare/v0.13.2...v0.13.3) (2026-04-10)


### Bug Fixes

* keep launch proof posture out of consumer governance ([#72](https://github.com/PatrickSys/get-shit-done-distilled/issues/72)) ([31155b2](https://github.com/PatrickSys/get-shit-done-distilled/commit/31155b211bde993c539b7109e1c30ea5afeed55d))

## [0.13.2](https://github.com/PatrickSys/get-shit-done-distilled/compare/v0.13.1...v0.13.2) (2026-04-09)


### Bug Fixes

* add git delivery visibility checks ([#70](https://github.com/PatrickSys/get-shit-done-distilled/issues/70)) ([d6e6b6e](https://github.com/PatrickSys/get-shit-done-distilled/commit/d6e6b6e62c3c9d997ed2c41ac6aa75f3cdaf4548))

## [0.13.1](https://github.com/PatrickSys/get-shit-done-distilled/compare/v0.13.0...v0.13.1) (2026-04-08)


### Bug Fixes

* normalize CRLF in parseFrontmatter to fix Windows checkout regression ([#68](https://github.com/PatrickSys/get-shit-done-distilled/issues/68)) ([023d27a](https://github.com/PatrickSys/get-shit-done-distilled/commit/023d27a554cc599a5f92ac8cc14c9a5027f43739))

# [0.13.0](https://github.com/PatrickSys/get-shit-done-distilled/compare/v0.12.0...v0.13.0) (2026-04-06)


### Features

* add cross-runtime fixture validation for OpenCode and Codex CLI ([8509a91](https://github.com/PatrickSys/get-shit-done-distilled/commit/8509a91e2aae746d38cc7d1dcc24f27c1d3e0b47))

# [0.12.0](https://github.com/PatrickSys/get-shit-done-distilled/compare/v0.11.0...v0.12.0) (2026-04-05)


### Features

* session-boundary safety via .bak fallback judgment (D42) ([#65](https://github.com/PatrickSys/get-shit-done-distilled/issues/65)) ([86cb2f7](https://github.com/PatrickSys/get-shit-done-distilled/commit/86cb2f71032b5238cb1c78a383253ebe46351f1b))

# [0.11.0](https://github.com/PatrickSys/get-shit-done-distilled/compare/v0.10.0...v0.11.0) (2026-04-03)


### Features

* add checkpoint backup safety via .continue-here.bak (I29) ([#63](https://github.com/PatrickSys/get-shit-done-distilled/issues/63)) ([4798962](https://github.com/PatrickSys/get-shit-done-distilled/commit/4798962d847a098828f0cb9019eeb9654fe5b7bc))

# [0.10.0](https://github.com/PatrickSys/get-shit-done-distilled/compare/v0.9.0...v0.10.0) (2026-04-03)


### Features

* add runtime provenance to pause/resume checkpoint boundary ([#62](https://github.com/PatrickSys/get-shit-done-distilled/issues/62)) ([77b8a94](https://github.com/PatrickSys/get-shit-done-distilled/commit/77b8a9446deaeef63fd9de3c2e4e1edf9b66a364))

# [0.9.0](https://github.com/PatrickSys/get-shit-done-distilled/compare/v0.8.0...v0.9.0) (2026-03-31)


### Features

* simplify phase 9 cross-runtime contract ([#60](https://github.com/PatrickSys/get-shit-done-distilled/issues/60)) ([043063e](https://github.com/PatrickSys/get-shit-done-distilled/commit/043063e68d696983037aa832fbfa09bb63470a13))

# [0.8.0](https://github.com/PatrickSys/get-shit-done-distilled/compare/v0.7.0...v0.8.0) (2026-03-30)


### Features

* add compressed judgment handoffs ([#59](https://github.com/PatrickSys/get-shit-done-distilled/issues/59)) ([3beb12c](https://github.com/PatrickSys/get-shit-done-distilled/commit/3beb12cfaa3bbcf4f10b45963926860cbf5307b3))

# [0.7.0](https://github.com/PatrickSys/get-shit-done-distilled/compare/v0.6.3...v0.7.0) (2026-03-30)


### Features

* harden resume continuity boundaries ([#58](https://github.com/PatrickSys/get-shit-done-distilled/issues/58)) ([df7e789](https://github.com/PatrickSys/get-shit-done-distilled/commit/df7e7893aa3d411f4166549cdb190fae0a015ec7))

## [0.6.3](https://github.com/PatrickSys/get-shit-done-distilled/compare/v0.6.2...v0.6.3) (2026-03-29)


### Bug Fixes

* explicit OIDC exchange step for npm trusted publisher auth ([0f34c38](https://github.com/PatrickSys/get-shit-done-distilled/commit/0f34c388b13c4a3b15bbaaceb7bc5abc6bf7f256))

## [0.6.2](https://github.com/PatrickSys/get-shit-done-distilled/compare/v0.6.1...v0.6.2) (2026-03-29)


### Bug Fixes

* remove @semantic-release/npm to unblock OIDC trusted publisher ([4c49322](https://github.com/PatrickSys/get-shit-done-distilled/commit/4c4932298d623bc72f38630b593f66d443001333))

## [0.6.1](https://github.com/PatrickSys/get-shit-done-distilled/compare/v0.6.0...v0.6.1) (2026-03-29)


### Bug Fixes

* add registry-url to setup-node so npm uses OIDC trusted publisher ([4e1853e](https://github.com/PatrickSys/get-shit-done-distilled/commit/4e1853eaec71e40537c93309d8207165a966f71a))

# [0.6.0](https://github.com/PatrickSys/get-shit-done-distilled/compare/v0.5.0...v0.6.0) (2026-03-29)


### Bug Fixes

* skip .internal-research/gaps.md guards in CI (gitignored file) ([4ce0d51](https://github.com/PatrickSys/get-shit-done-distilled/commit/4ce0d517bc4224d9f3009787851205eb897e3480))
* upgrade CI to Node 22 (Node 20 actions deprecated June 2026) ([99ee48f](https://github.com/PatrickSys/get-shit-done-distilled/commit/99ee48f901c6c18cbaed7d2d8a9e8e7d17994c8a))


### Features

* milestone lifecycle — distill complete-milestone, new-milestone, plan-milestone-gaps ([#54](https://github.com/PatrickSys/get-shit-done-distilled/issues/54)) ([6412401](https://github.com/PatrickSys/get-shit-done-distilled/commit/6412401786596b36934328fef893fe16283b67a7))
* Phase 5 — evidence index, I27 accept-by-design (D38), G31/G32/G33 guards ([e8416b6](https://github.com/PatrickSys/get-shit-done-distilled/commit/e8416b656be23a429d4bdad5a74771911a8154f9))
* v0.6.0 — UX clarity, workflow depth, UAT ([#56](https://github.com/PatrickSys/get-shit-done-distilled/issues/56)) ([261011c](https://github.com/PatrickSys/get-shit-done-distilled/commit/261011c77e707ddce8095d0685be63c925cb3078))

# [0.5.0](https://github.com/PatrickSys/get-shit-done-distilled/compare/v0.4.1...v0.5.0) (2026-03-28)


### Features

* adapter constants, subagentFiles contract, kind enforcement, 9-dimension coverage ([#52](https://github.com/PatrickSys/get-shit-done-distilled/issues/52)) ([c4f5e2e](https://github.com/PatrickSys/get-shit-done-distilled/commit/c4f5e2ec8ca1bd2744f983cd38463ff911af916f))

## [0.4.1](https://github.com/PatrickSys/get-shit-done-distilled/compare/v0.4.0...v0.4.1) (2026-03-28)


### Bug Fixes

* verify.md updates ROADMAP [x] on pass (I27 sub-gap b) ([#51](https://github.com/PatrickSys/get-shit-done-distilled/issues/51)) ([1487522](https://github.com/PatrickSys/get-shit-done-distilled/commit/1487522609941ddda5cbdd4b61deb5884c1d590b))

# [0.4.0](https://github.com/PatrickSys/get-shit-done-distilled/compare/v0.3.1...v0.4.0) (2026-03-27)


### Bug Fixes

* merge floating spec-creation sections into unified numbered list ([#49](https://github.com/PatrickSys/get-shit-done-distilled/issues/49)) ([c5263a7](https://github.com/PatrickSys/get-shit-done-distilled/commit/c5263a7a48425bd19f9390e36d463353d3ea8da0))


### Features

* spec/plan quality hardening + outcome-based verification contracts ([#50](https://github.com/PatrickSys/get-shit-done-distilled/issues/50)) ([5b1ad53](https://github.com/PatrickSys/get-shit-done-distilled/commit/5b1ad533338b0bb0949a5c9da8ff2397ea437d49))

## [0.3.1](https://github.com/PatrickSys/get-shit-done-distilled/compare/v0.3.0...v0.3.1) (2026-03-25)


### Bug Fixes

* align skills-native runtime guidance ([#46](https://github.com/PatrickSys/get-shit-done-distilled/issues/46)) ([111471c](https://github.com/PatrickSys/get-shit-done-distilled/commit/111471cb343a968a48bf94f2bb08ccb79a44f92c))

# [0.3.0](https://github.com/PatrickSys/get-shit-done-distilled/compare/v0.2.0...v0.3.0) (2026-03-24)


### Bug Fixes

* trigger release after tag repair ([af8e40e](https://github.com/PatrickSys/get-shit-done-distilled/commit/af8e40e29f960c254a788bedcaaac890a43b2f3d))
* update models hint test for both-override suppression logic ([3d962e0](https://github.com/PatrickSys/get-shit-done-distilled/commit/3d962e07d2576dc629460c9362d5e658e0d263af))


### Features

* interactive init wizard + explicit governance consent (D36) ([#46](https://github.com/PatrickSys/get-shit-done-distilled/issues/46))
* hardening propagation + outcome dimension (D30, D31) ([#44](https://github.com/PatrickSys/get-shit-done-distilled/issues/44)) ([25dde9d](https://github.com/PatrickSys/get-shit-done-distilled/commit/25dde9d3cb982514921db783473a6014c407ca1c))
* quick workflow alignment hardening + context engineering (D32, D33, D34) ([#45](https://github.com/PatrickSys/get-shit-done-distilled/issues/45)) ([ecccd5c](https://github.com/PatrickSys/get-shit-done-distilled/commit/ecccd5c6080244d4997c37993a53bf9f8208b829))

Current framework state: 39 design decisions documented in `distilled/DESIGN.md`.

# [0.2.0](https://github.com/PatrickSys/get-shit-done-distilled/compare/v0.1.0...v0.2.0) (2026-03-24)


### Bug Fixes

* update models hint test for both-override suppression logic ([3d962e0](https://github.com/PatrickSys/get-shit-done-distilled/commit/3d962e07d2576dc629460c9362d5e658e0d263af))


### Features

* approach exploration with hybrid architecture (D29) ([1fd8fd8](https://github.com/PatrickSys/get-shit-done-distilled/commit/1fd8fd81c610e1d096cee99270842b97967361e8))
* hardening propagation + outcome dimension (D30, D31) ([#44](https://github.com/PatrickSys/get-shit-done-distilled/issues/44)) ([25dde9d](https://github.com/PatrickSys/get-shit-done-distilled/commit/25dde9d3cb982514921db783473a6014c407ca1c))
* quick workflow alignment hardening + context engineering (D32, D33, D34) ([#45](https://github.com/PatrickSys/get-shit-done-distilled/issues/45)) ([ecccd5c](https://github.com/PatrickSys/get-shit-done-distilled/commit/ecccd5c6080244d4997c37993a53bf9f8208b829))

# Changelog

All notable changes to Workspine will be documented in this file.

Format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/).

For the upstream GSD changelog, see [get-shit-done/CHANGELOG.md](https://github.com/gsd-build/get-shit-done/blob/main/CHANGELOG.md).

## [0.1.0] - 2026-03-19

Initial public release. 35 merged PRs, 862 structural assertions, 35 design decisions.

### Added

**Core Framework**
- 9 canonical role contracts distilled from GSD's 11 (mapper, researcher, synthesizer, planner, executor, verifier, roadmapper, integration-checker, debugger)
- 10 delegate instructions (4 mapper, 4 researcher, 1 synthesizer, 1 plan-checker) with two-layer architecture separating durable role contracts from thin task-specific wrappers
- 14 workflows: new-project, map-codebase, plan, execute, verify, verify-work, audit-milestone, complete-milestone, new-milestone, plan-milestone-gaps, quick, pause, resume, progress
- Living specification model (SPEC.md replaces GSD's separate PROJECT.md + REQUIREMENTS.md)
- Phased delivery plan with inline status (ROADMAP.md replaces STATE.md)
- 4-file codebase standard (STACK, ARCHITECTURE, CONVENTIONS, CONCERNS) — drops state that rots
- Advisory git protocol — repo conventions take precedence over framework defaults
- Context isolation — delegates write documents to disk and return summaries, orchestrators never accumulate full content

**Plan Checking**
- Fresh-context adversarial plan checking — checker runs in separate context from planner to avoid inherited blind spots (validated by Huang et al. ICLR 2024)
- 7-dimension evaluation schema: requirement coverage, task completeness, dependency correctness, key-link completeness, scope sanity, must-have quality, context compliance
- Max-3 cycle loop — plan → check → revise, escalates to human after cycle 3 (matches SELF-REFINE NeurIPS 2023 sweet spot)
- Typed JSON checker output for machine-parseable orchestration
- Reduced-assurance fallback when platform cannot spawn independent checker

**Adapter System**
- Adapter generation architecture — vendor-specific files generated from vendor-agnostic markdown, no lossy conversion between formats
- Claude Code native adapter: skill-primary plan surface (works around subagent nesting constraint), thin command alias, native plan-checker agent
- OpenCode native adapter: specialized command (`subtask: false`), hidden subagent (`mode: subagent`)
- Codex CLI native adapter: portable skill as entry surface, `.codex/agents/gsdd-plan-checker.toml` (read-only sandbox, high reasoning effort)
- Governance adapters: bounded block in root AGENTS.md for Cursor, Copilot, and Gemini CLI without overwriting existing AGENTS.md content
- Single-source plan-checker rendering — all three native adapters render from `distilled/templates/delegates/plan-checker.md`

**Model Control**
- Semantic model profiles (`quality`/`balanced`/`budget`) with per-runtime translation
- Per-agent profile overrides (`agentModelProfiles.<agent>`)
- Per-runtime model overrides (`runtimeModelOverrides.<runtime>.<agent>`) for Claude, OpenCode, and Codex
- Two-layer model ID injection prevention: regex whitelist at CLI boundary + format-specific escaping at adapter layer
- CLI: `gsdd models show|profile|agent-profile|set|clear|clear-agent-profile`

**CLI**
- `gsdd init` with auto-detection, `--tools` platform selection, `--auto`/`--brief` headless mode
- `gsdd update` with `--templates` flag for role contract and delegate refresh
- Template versioning via SHA-256 generation manifest — detects user modifications before overwriting
- `gsdd find-phase`, `gsdd verify`, `gsdd scaffold phase`
- Composition root boundary — `bin/gsdd.mjs` is a 100-line facade delegating to extracted modules

**Testing**
- 862 structural assertions across 9 test files, 0 failures
- 13 invariant suites (I-series): delegate-role integrity, role structure, delegate thinness, workflow references, session management, artifact schemas, plan-checker dimensions, vendor API cleanliness, deprecation guards, initial-read enforcement
- 20 guard suites (G-series): cross-document schema consistency, file size bounds, XML well-formedness, artifact lifecycle chain, DESIGN.md registry, auto-mode contract, generation manifest, CLI module boundary, Codex doc contract, documentation accuracy, models pre-init safety, health module contract, OWASP authorization matrix, distillation ledger, mapper output quantification, consumer governance completeness, consumer first-run accuracy, session continuity contracts, consumer surface completeness
- 5 scenario suites (S-series): greenfield golden path, brownfield path, quick-task path, native runtime chain, config-to-content propagation
- Functional test suites: init/update, model propagation, generation manifest, plan adapter surfaces, audit-milestone, health diagnostics

**Documentation**
- 27 evidence-backed design decisions in `distilled/DESIGN.md` (D1-D27), each citing GSD source files and external research
- Role contract README with canonical role inventory
- Distillation ledger (`agents/DISTILLATION.md`) documenting GSD-to-GSDD role distillation rationale
