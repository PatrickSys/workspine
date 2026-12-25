const { spawnSync } = require('node:child_process');
const { describe, test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const ROOT = path.join(__dirname, '..');
const PACKAGE = require(path.join(ROOT, 'package.json'));
const BANNED_TERMS = [
  'delivery spine',
  'workflow spine',
  'control plane',
  'control layer',
  'orchestration layer',
  'evidence-gated',
  'provenance-aware',
  'bounded block',
  'authority router',
  'assurance ladder',
  'evidence contract',
  'directly validated',
];
const RETIRED_HELP_COMMANDS = [
  'session-fingerprint',
  'ui-proof',
  'control-map',
  'closeout-report',
];
const RETIRED_PUBLIC_DOC_COMMANDS = [
  'session-fingerprint',
  'control-map',
  'closeout-report',
];
const RETIRED_CURRENT_EVIDENCE_PATHS = [
  'bin/lib/models.mjs',
  'bin/lib/provenance.mjs',
  'bin/lib/session-fingerprint.mjs',
  'bin/lib/evidence-contract.mjs',
  'bin/lib/closeout-report.mjs',
  'tests/session-fingerprint.test.cjs',
  'tests/gsdd.control-map.test.cjs',
  'tests/gsdd.closeout-report.test.cjs',
];
const RETIRED_CURRENT_COMMAND_PATTERNS = [
  /`gsdd control-map(?:\s|`)/i,
  /`gsdd closeout-report(?:\s|`)/i,
];
const REQUIRED_CURRENT_EVIDENCE_PATHS = [
  'bin/lib/config.mjs',
  'bin/lib/rendering.mjs',
  'bin/lib/control-map.mjs',
  'bin/lib/candidate-provenance.mjs',
  'tests/gsdd.models.test.cjs',
  'tests/gsdd.init.test.cjs',
  'tests/gsdd.surface.test.cjs',
  'tests/phase.test.cjs',
];
const RETIRED_SOURCE_HELPER_PATTERNS = [
  /node \.planning\/bin\/gsdd\.mjs/i,
  /\.planning\/bin/i,
  /\bsession-fingerprint\b/i,
  /\bDirectly validated\b/i,
];
const LEGACY_STATE_MENTION_PATTERN = /\b(legacy|older|retained|old workspace|old workspaces)\b/i;

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

const bannedPattern = new RegExp(BANNED_TERMS.map(escapeRegExp).join('|'), 'i');

function runHelp() {
  const result = spawnSync(process.execPath, ['bin/gsdd.mjs', 'help'], {
    cwd: ROOT,
    encoding: 'utf-8',
  });
  assert.strictEqual(result.status, 0, result.stderr || result.stdout);
  return result.stdout;
}

function listFiles(dir) {
  const entries = fs.readdirSync(dir, { withFileTypes: true });
  return entries.flatMap((entry) => {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) return listFiles(fullPath);
    return [fullPath];
  });
}

function publicDocFiles() {
  return [
    path.join(ROOT, 'README.md'),
    path.join(ROOT, 'distilled', 'README.md'),
    path.join(ROOT, 'distilled', 'SKILL.md'),
    ...listFiles(path.join(ROOT, 'docs')),
  ];
}

function markdownFiles(dir) {
  return listFiles(dir).filter((file) => file.endsWith('.md'));
}

function generatedSourceFiles() {
  const agentSources = markdownFiles(path.join(ROOT, 'agents'))
    .filter((file) => !path.relative(path.join(ROOT, 'agents'), file).replace(/\\/g, '/').startsWith('_archive/'));
  return [
    ...agentSources,
    ...markdownFiles(path.join(ROOT, 'distilled', 'workflows')),
    ...markdownFiles(path.join(ROOT, 'distilled', 'templates')),
    path.join(ROOT, 'bin', 'lib', 'init-runtime.mjs'),
  ];
}

async function loadRenderer() {
  const rendererPath = path.join(ROOT, 'bin', 'lib', 'rendering.mjs');
  return import(`${pathToFileURL(rendererPath).href}?surface=${Date.now()}`);
}

function initializeFreshFixture() {
  const fixtureRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'gsdd-surface-'));
  try {
    const result = spawnSync(process.execPath, [
      path.join(ROOT, 'bin', 'gsdd.mjs'),
      'init',
      '--auto',
      '--tools',
      'agents',
    ], {
      cwd: fixtureRoot,
      encoding: 'utf-8',
    });
    assert.strictEqual(result.status, 0, result.stderr || result.stdout);
    return fixtureRoot;
  } catch (error) {
    fs.rmSync(fixtureRoot, { recursive: true, force: true });
    throw error;
  }
}

describe('public surface language gate', () => {
  test('README keeps the settled relaunch surface concise and problem-first', () => {
    const readme = fs.readFileSync(path.join(ROOT, 'README.md'), 'utf8');
    const setupCtas = readme.match(/^npx -y workspine setup$/gm) || [];
    const routeSection = readme.match(/Setup adds Workspine[\s\S]*?(?=\n## |$)/)?.[0] || '';
    const problemIndex = readme.indexOf('A coding agent can move fast');
    const descriptorIndex = readme.indexOf('An AI development harness for coding agents.');

    assert.match(readme, /An AI development harness for coding agents\./);
    assert.match(readme, /It brings decisions to you and keeps development consistent across agents and sessions\./);
    assert.ok(problemIndex !== -1 && problemIndex < descriptorIndex, 'README must lead with the user problem');
    const loopPictures = [...readme.matchAll(/https:\/\/raw\.githubusercontent\.com\/PatrickSys\/workspine\/main\/(\.github\/readme\/loop[a-z-]*\.svg)/g)].map(match => match[1]);
    assert.strictEqual(new Set(loopPictures).size, 4, 'README must show the loop for desktop and phone, light and dark');
    for (const file of loopPictures) assert.ok(fs.existsSync(path.join(ROOT, file)), `${file} must exist`);
    assert.match(readme, /<img [^>]*loop\.svg"[^>]* alt="[^"]{100,}"/, 'the loop picture must be described for people who cannot see it');
    assert.strictEqual(setupCtas.length, 1, 'README must have one exact setup CTA');
    assert.match(readme, /npm.s published `latest`/i,
      'the setup command must identify the published package channel');
    assert.match(readme, /`main`[^.]*unreleased/i,
      'repository instructions must not imply candidate changes are published');
    assert.match(readme, /installed `\.agents\/skills\/work-\*\/SKILL\.md`/i,
      'a stranger must know which workflow instructions match the installed version');
    for (const route of ['work-quick', 'work-plan', 'work-new-project']) {
      assert.match(routeSection, new RegExp(`\\b${route}\\b`), `README route section must include ${route}`);
    }
    assert.match(readme, /migrat/i, 'README must explain the migration path');
    assert.match(readme, /The chat can end\. The decisions stay with the work\./,
      'README must keep the approved continuity line');
    assert.match(readme, /https:\/\/github\.com\/PatrickSys\/workspine\/issues\/new\?template=friction\.yml/,
      'README friction CTA must open the canonical GitHub form');
    assert.doesNotMatch(readme, /\b(?:evaluator|oracle|regrade|receipt|provider-free|campaign|matrix|sealed)\b/i,
      'README must not expose internal evaluation language');
    assert.doesNotMatch(readme, /\b(?:Claude Code|OpenCode|Codex CLI)\b/,
      'README must not imply runtime outcomes that the relaunch has not established');
    assert.doesNotMatch(readme, /—/, 'README must not contain em dashes');
  });

  test('published release instructions request latest and explain local npm resolution', () => {
    const readme = fs.readFileSync(path.join(ROOT, 'README.md'), 'utf8');
    assert.match(readme, /npx -y workspine@latest setup/);
    assert.match(readme, /npx -y workspine@latest health/);
    for (const file of ['README.md', 'docs/USER-GUIDE.md', 'docs/RUNTIME-SUPPORT.md']) {
      const text = fs.readFileSync(path.join(ROOT, file), 'utf8');
      assert.match(text, /npx -y workspine@latest update/, file);
      assert.match(text, /local (dependency|version|install)/i, file);
      assert.match(text, /npx`? (may|can) contact the (npm )?registry/i, file);
      assert.doesNotMatch(text, /Both are network-free|This installs npm's published `latest`/i, file);
    }
  });

  test('installed browser proof guidance resolves to local failure definitions', (t) => {
    for (const flags of [[], ['--all']]) {
      const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'workspine-proof-'));
      t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
      for (const args of [['setup', ...flags, '--yes'], ['update']]) {
        const result = spawnSync(process.execPath, [path.join(ROOT, 'bin/gsdd.mjs'), ...args], { cwd, encoding: 'utf8' });
        assert.strictEqual(result.status, 0, result.stderr);
        const template = '.work/templates/ui-proof.md';
        const text = fs.readFileSync(path.join(cwd, template), 'utf8');
        assert.doesNotMatch(text, /distilled\/references\/proof-rules\.md/);
        const causes = ['product_bug', 'missing_infra', 'flaky_harness', 'ambiguous_spec'];
        for (const cause of causes) assert.ok(text.includes('`' + cause + '`'), cause);
        for (const [skill, role] of [['execute', 'executor'], ['verify', 'verifier']]) {
          const files = [`.agents/skills/work-${skill}/SKILL.md`, `.work/templates/roles/${role}.md`];
          if (flags.length) files.push(`.claude/skills/work-${skill}/SKILL.md`, `.opencode/commands/work-${skill}.md`);
          for (const file of files) {
            const content = fs.readFileSync(path.join(cwd, file), 'utf8');
            assert.doesNotMatch(content, /distilled\/references\/proof-rules\.md/, file);
            if (file.startsWith('.work/templates/roles/')) {
              assert.ok(content.includes(template), file);
            } else {
              for (const cause of causes) assert.ok(content.includes('`' + cause + '`'), file + ' ' + cause);
            }
          }
        }
      }
    }
  });

  test('first-use surfaces lead with the owner-controlled plan, execute, and verify loop', async () => {
    const readme = fs.readFileSync(path.join(ROOT, 'README.md'), 'utf8');
    const guide = fs.readFileSync(path.join(ROOT, 'docs', 'USER-GUIDE.md'), 'utf8');
    const { getHelpText } = await import(`${pathToFileURL(path.join(ROOT, 'bin', 'lib', 'init-runtime.mjs')).href}?ux=${Date.now()}`);
    const help = getHelpText();
    const guideOpening = guide.split('## Table of Contents')[0];

    for (const [name, surface] of [['README', readme], ['User Guide opening', guideOpening], ['CLI help', help]]) {
      assert.match(surface, /work-plan[\s\S]*owner approval[\s\S]*work-execute[\s\S]*work-verify/i,
        `${name} must show the trustworthy loop in order`);
      assert.ok(surface.indexOf('work-plan') < surface.indexOf('work-quick'),
        `${name} must present the trustworthy loop before the lighter shortcut`);
    }
    assert.match(help, /First use:/);
    assert.match(help, /More:/);
    assert.match(guideOpening, /detailed reference/i);
  });

  test('User Guide checker dimension summary follows the production dimension list', async () => {
    const guide = fs.readFileSync(path.join(ROOT, 'docs', 'USER-GUIDE.md'), 'utf8');
    const { PLAN_CHECK_DIMENSIONS } = await import(`${pathToFileURL(path.join(ROOT, 'bin', 'lib', 'plan-constants.mjs')).href}?guideDimensions=${Date.now()}`);
    assert.match(guide, new RegExp(`The ${PLAN_CHECK_DIMENSIONS.length} check dimensions:`));
    for (const dimension of PLAN_CHECK_DIMENSIONS) {
      assert.match(guide, new RegExp(dimension.split('_').join('[\\s-]+'), 'i'),
        `User Guide must include plan-check dimension ${dimension}`);
    }
  });

  test('default CLI help is a one-screen first-use summary while advanced commands remain discoverable', async () => {
    const { getHelpText } = await import(`${pathToFileURL(path.join(ROOT, 'bin', 'lib', 'init-runtime.mjs')).href}?compact=${Date.now()}`);
    const help = getHelpText();
    const guide = fs.readFileSync(path.join(ROOT, 'docs', 'USER-GUIDE.md'), 'utf8');
    const everydayCommands = ['setup', 'update', 'health', 'next'];
    const referenceCommands = [
      'init', 'install', 'journey', 'remember',
      'decisions', 'models', 'rigor', 'find-phase', 'verify', 'scaffold', 'file-op',
      'phase-status', 'lifecycle-preflight', 'lifecycle-transition', 'git-identity', 'help',
    ];

    assert.ok(help.trim().split(/\r?\n/).length <= 60,
      'default help must preserve progressive disclosure instead of becoming the full reference manual');
    for (const command of everydayCommands) {
      assert.match(help, new RegExp(`^\\s*${command.replace('-', '\\-')}\\b`, 'm'), `${command} must remain in first-use help`);
    }
    for (const command of referenceCommands) {
      assert.match(guide, new RegExp(`\\b${command.replace('-', '\\-')}\\b`), `${command} must remain discoverable in the User Guide`);
    }
    assert.match(guide, /workspine help[^\n]*concise first-use and core-command summary/i);
    assert.doesNotMatch(guide, /workspine help[^\n]*Show all commands/i);
    assert.doesNotMatch(help, /^(Platforms \(for --tools\)|Global install targets|Notes|Examples|Workflows \(run via\)|Reference and advanced commands):/m,
      'reference catalogs must not be front-loaded into default help');
    assert.match(help, /docs\/USER-GUIDE\.md[\s\S]*docs\/RUNTIME-SUPPORT\.md/, 'default help must point to detailed reference material');
  });

  test('public compatibility and issue forms describe the current release surface', () => {
    const readme = fs.readFileSync(path.join(ROOT, 'README.md'), 'utf8');
    const friction = fs.readFileSync(path.join(ROOT, '.github', 'ISSUE_TEMPLATE', 'friction.yml'), 'utf8');
    const bugReport = fs.readFileSync(path.join(ROOT, '.github', 'ISSUE_TEMPLATE', 'bug_report.yml'), 'utf8');

    assert.match(readme, /compatibility command `workspine init` remains available throughout\s+the `0\.35\.x` release line\./i);
    assert.doesNotMatch(readme, /compatibility command `workspine init`[^\n]*0\.35\.0/i);
    assert.match(readme, /The `gsdd` binary alias is removed in 0\.36\./i);

    const frictionVersionField = friction.match(/id: workspine-version[\s\S]*?(?=\n  - type:|$)/)?.[0] || '';
    assert.match(frictionVersionField, /placeholder:\s*0\.35\.x/);
    assert.doesNotMatch(frictionVersionField, /0\.35\.0/);

    const bugReportVersionField = bugReport.match(/id: version[\s\S]*?(?=\n  - type:|$)/)?.[0] || '';
    assert.match(bugReportVersionField, /placeholder:[^\n]*0\.35\.x/);
    assert.doesNotMatch(bugReportVersionField, /1\.18\.0|0\.35\.0/);

    assert.match(bugReport, /label: Workspine version\b/);
    assert.doesNotMatch(bugReport, /label: workspine Version\b/);
    assert.match(bugReport, /description: "Run: npx -y workspine --version"/);
    assert.doesNotMatch(bugReport, /npm list -g workspine/);
    assert.match(bugReport, /placeholder: \|[\s\S]*Run npx -y workspine setup/i);
    assert.doesNotMatch(bugReport, /workspine init/);
    for (const runtime of ['Claude Code', 'Codex CLI', 'OpenCode']) {
      assert.match(bugReport, new RegExp(`- ${runtime}`), `bug form must offer ${runtime}`);
    }
  });

  test('help output has no banned terms or legacy state folder mentions', () => {
    const help = runHelp();
    assert.doesNotMatch(help, bannedPattern);
    assert.doesNotMatch(help, /\.planning/);
  });

  test('public docs have no banned terms and only legacy-labeled .planning mentions', () => {
    for (const file of publicDocFiles()) {
      const relativePath = path.relative(ROOT, file).replace(/\\/g, '/');
      const content = fs.readFileSync(file, 'utf-8');
      assert.doesNotMatch(content, bannedPattern, `${relativePath} contains a banned public-surface term`);
      for (const command of RETIRED_PUBLIC_DOC_COMMANDS) {
        assert.doesNotMatch(
          content,
          new RegExp(escapeRegExp(command), 'i'),
          `${relativePath} documents retired helper command ${command}`
        );
      }

      const lines = content.split(/\r?\n/);
      lines.forEach((line, index) => {
        if (!line.includes('.planning')) return;
        assert.match(
          line,
          /legacy/i,
          `${relativePath}:${index + 1} mentions .planning without labeling it legacy`
        );
      });
    }
  });

  test('help output does not expose retired helper commands', () => {
    const help = runHelp();
    for (const command of RETIRED_HELP_COMMANDS) {
      assert.doesNotMatch(help, new RegExp(escapeRegExp(command), 'i'));
    }
  });

  test('consumer source surfaces do not carry retired helper paths or proof overclaims', () => {
    for (const file of generatedSourceFiles()) {
      const relativePath = path.relative(ROOT, file).replace(/\\/g, '/');
      const content = fs.readFileSync(file, 'utf-8');
      for (const pattern of RETIRED_SOURCE_HELPER_PATTERNS) {
        assert.doesNotMatch(
          content,
          pattern,
          `${relativePath} carries retired helper path, retired helper command, or proof overclaim`
        );
      }
    }
  });

  test('consumer source surfaces do not use .planning as the default state path', () => {
    for (const file of generatedSourceFiles()) {
      const relativePath = path.relative(ROOT, file).replace(/\\/g, '/');
      const lines = fs.readFileSync(file, 'utf-8').split(/\r?\n/);
      lines.forEach((line, index) => {
        if (!line.includes('.planning')) return;
        assert.match(
          line,
          LEGACY_STATE_MENTION_PATTERN,
          `${relativePath}:${index + 1} mentions .planning without framing it as legacy support`
        );
      });
    }
  });

  test('design records legacy planning helpers as historical rather than current command authority', () => {
    const design = fs.readFileSync(path.join(ROOT, 'distilled', 'DESIGN.md'), 'utf-8');
    const decisionHeadings = [
      'D51 - Deterministic Runtime Surface Freshness',
      'D58 - Local Workflow Helper Launcher',
      'D64 - Work-Native Continuity Authority',
    ];

    for (const heading of decisionHeadings) {
      const sectionStart = design.indexOf(`## ${heading}`);
      assert.notStrictEqual(sectionStart, -1, `DESIGN must retain ${heading}`);
      const nextSection = design.indexOf('\n## ', sectionStart + heading.length);
      const section = design.slice(sectionStart, nextSection === -1 ? undefined : nextSection);
      const disposition = section.match(/\*\*Current disposition \(2026-08-12\):\*\*([^\n]+)/);

      assert.ok(disposition, `${heading} must contain an explicit current disposition`);
      assert.match(
        disposition[1],
        /\.work\/bin\/gsdd\.mjs.*sole active lifecycle and helper root/i,
        `${heading} must name .work/bin/gsdd.mjs as the sole active lifecycle and helper root`
      );
      assert.match(
        disposition[1],
        /\.planning\/.*(?:legacy|migration|diagnostic)|(?:legacy|migration|diagnostic).*\.planning\//i,
        `${heading} must limit .planning to legacy migration or diagnostic handling`
      );
      assert.match(
        disposition[1],
        /(?:blocks mutation|never .*write|neither select nor write)/i,
        `${heading} must rule out .planning as a current lifecycle write authority`
      );
    }
  });

  test('documents the main and generated helper command boundary from fresh render output', async () => {
    const mainSource = fs.readFileSync(path.join(ROOT, 'bin', 'gsdd.mjs'), 'utf-8');
    const readme = fs.readFileSync(path.join(ROOT, 'README.md'), 'utf-8');
    const design = fs.readFileSync(path.join(ROOT, 'distilled', 'DESIGN.md'), 'utf-8');
    const evidence = fs.readFileSync(path.join(ROOT, 'distilled', 'EVIDENCE-INDEX.md'), 'utf-8');
    const { renderPlanningCliLauncher } = await loadRenderer();
    const fixtureRoot = initializeFreshFixture();

    try {
      const helper = fs.readFileSync(path.join(fixtureRoot, '.work', 'bin', 'gsdd.mjs'), 'utf-8');
      assert.strictEqual(helper, renderPlanningCliLauncher({ packageName: PACKAGE.name, packageVersion: PACKAGE.version }), 'fresh init must use the versioned renderer output');
      assert.doesNotMatch(mainSource, /['"]control-map['"]\s*:/, 'main package CLI must not register control-map');
      assert.match(helper, /['"]control-map['"]\s*:/, 'generated helper must retain read-only control-map');
      assert.doesNotMatch(helper, /\bannotate\b|\bcloseout-report\b/i, 'generated helper must not expose retired mutation or report commands');
      assert.match(design, /Current disposition.*generated.*helper.*read-only control-map/is);
      assert.match(evidence, /Current disposition.*generated.*helper.*read-only control-map/is);
    } finally {
      fs.rmSync(fixtureRoot, { recursive: true, force: true });
    }
  });

  test('generated helper help and work-verify lifecycle examples use the .work phase root', async () => {
    const fixtureRoot = initializeFreshFixture();

    try {
      const helperResult = spawnSync(process.execPath, [path.join(fixtureRoot, '.work', 'bin', 'gsdd.mjs'), 'help'], {
        cwd: fixtureRoot,
        encoding: 'utf-8',
      });
      assert.strictEqual(helperResult.status, 0, helperResult.stderr || helperResult.stdout);
      const verifyWorkflow = fs.readFileSync(path.join(fixtureRoot, '.agents', 'skills', 'work-verify', 'SKILL.md'), 'utf8');

      for (const [surface, content] of [
        ['generated helper help', helperResult.stdout],
        ['work-verify workflow', verifyWorkflow],
      ]) {
        assert.doesNotMatch(content, /--(?:plan|artifact) phases\//, `${surface} must not advertise bare phase paths`);
        assert.match(content, /--plan \.work\/phases\/\{phase_dir\}\/\{plan_id\}-PLAN\.md/, `${surface} must show the .work plan path`);
        assert.match(content, /--artifact \.work\/phases\/\{phase_dir\}\/\{plan_id\}-(?:SUMMARY|VERIFICATION)\.md/, `${surface} must show the .work artifact path`);
      }
    } finally {
      fs.rmSync(fixtureRoot, { recursive: true, force: true });
    }
  });

  test('renderer callers bind generated helpers to package metadata and helper policy strips only its flag', async () => {
    const runtimeFreshness = fs.readFileSync(path.join(ROOT, 'bin', 'lib', 'runtime-freshness.mjs'), 'utf8');
    const initFlow = fs.readFileSync(path.join(ROOT, 'bin', 'lib', 'init-flow.mjs'), 'utf8');
    assert.match(runtimeFreshness, /packageName:\s*PACKAGE_JSON\.name/);
    assert.match(runtimeFreshness, /packageVersion:\s*PACKAGE_JSON\.version/);
    assert.match(initFlow, /packageName,\s*packageVersion/);
    const updateAwareness = await import(`${pathToFileURL(path.join(ROOT, 'bin', 'lib', 'update-awareness.mjs')).href}?surface-policy=${Date.now()}`);
    assert.deepStrictEqual(updateAwareness.stripUpdateNoticeFlag(['--json', '--no-update-notice', '1', '--no-update-notice']), ['--json', '1']);
    const launcher = (await loadRenderer()).renderPlanningCliLauncher({ packageName: PACKAGE.name, packageVersion: PACKAGE.version });
    assert.match(launcher, /const PACKAGE_VERSION = "0\.35\.0";/);
    assert.doesNotMatch(launcher, /const PACKAGE_VERSION = '0\.35\.0';/);
    for (const command of ['control-map', 'decisions', 'file-op', 'git-identity', 'lifecycle-preflight', 'phase-status', 'remember', 'verify', 'next']) {
      assert.match(launcher, new RegExp(command.replace('-', '\\-')));
    }
  });

  test('owned references and package metadata state the bounded update-awareness contract', () => {
    const help = runHelp();
    assert.match(help, /docs\/RUNTIME-SUPPORT\.md/,
      'Compact help must route bounded update-awareness details to the runtime reference.');
    assert.match(help, /Node >=22/);
    assert.match(help, /^\s*update\b/m);
    assert.match(help, /^\s*health\b/m);
    // Detailed operational controls stay in the guide/runtime reference so the README remains progressive.
    for (const [relative, updatePattern] of [
      ['docs/USER-GUIDE.md', /npx -y workspine update/],
      ['docs/RUNTIME-SUPPORT.md', /npx -y workspine update/],
    ]) {
      const content = fs.readFileSync(path.join(ROOT, relative), 'utf8');
      assert.match(content, /GSDD_UPDATE_AWARENESS=0/);
      assert.match(content, updatePattern);
      assert.match(content, /Node >=22|Node `>=22`/);
      assert.match(content, /network-free/);
      assert.doesNotMatch(content, /Runtime floor: Node 20\+|Node 20\+/);
    }
    assert.strictEqual(PACKAGE.engines.node, '>=22');
    assert.strictEqual(require(path.join(ROOT, 'package-lock.json')).packages[''].engines.node, '>=22');
  });

  test('opt-out wording is explicit in the public reference and generated surface', async () => {
    const guide = fs.readFileSync(path.join(ROOT, 'docs', 'USER-GUIDE.md'), 'utf8');
    assert.match(guide, /--no-update-notice/);
    assert.match(guide, /GSDD_UPDATE_AWARENESS=0/);
    assert.match(guide, /WORKSPINE_UPDATE_AWARENESS=0/);
    const { renderPlanningCliLauncher } = await loadRenderer();
    const launcher = renderPlanningCliLauncher({ packageName: PACKAGE.name, packageVersion: PACKAGE.version });
    assert.match(launcher, /Node >=22/);
    assert.match(launcher, /--no-update-notice/);
    assert.match(launcher, /GSDD_UPDATE_AWARENESS=0/);
    assert.match(launcher, /WORKSPINE_UPDATE_AWARENESS=0/);
    assert.match(launcher, /sequential|best-effort/i);
    assert.match(launcher, /no lock|no concurrency guarantee/i);
    assert.doesNotMatch(launcher, /at most once per 24 hours/i);
  });

  test('design and evidence indexes do not present finite retired paths as current evidence', () => {
    for (const relativePath of ['distilled/DESIGN.md', 'distilled/EVIDENCE-INDEX.md']) {
      const content = fs.readFileSync(path.join(ROOT, relativePath), 'utf-8');
      for (const retiredPath of RETIRED_CURRENT_EVIDENCE_PATHS) {
        assert.doesNotMatch(
          content,
          new RegExp(escapeRegExp(retiredPath), 'i'),
          `${relativePath} must not present retired path ${retiredPath} as current evidence`
        );
      }
      for (const retiredPattern of RETIRED_CURRENT_COMMAND_PATTERNS) {
        const matchingLines = content.split(/\r?\n/).filter((line) => retiredPattern.test(line));
        for (const line of matchingLines) {
          assert.match(
            line,
            /historical|retired|not (?:a |the )?public|not shipped|must not|does not expose/i,
            `${relativePath} must label retired command token ${retiredPattern} as non-current`
          );
        }
      }
    }
    for (const currentPath of REQUIRED_CURRENT_EVIDENCE_PATHS) {
      assert.ok(fs.existsSync(path.join(ROOT, currentPath)), `current evidence path must exist: ${currentPath}`);
    }
  });
});
