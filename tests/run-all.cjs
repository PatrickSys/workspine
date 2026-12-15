/**
 * Runs every tests/*.test.cjs SEQUENTIALLY and reports ALL failures.
 * Replaces the old `a && b && c` chain, which stopped at the first red file
 * and masked every failure after it (bit M0c twice).
 * Known, named debts live in tests/known-failures.json.
 */
const { spawnSync } = require('child_process');
const fs = require('fs');
const path = require('path');

const testsDir = __dirname;
const files = fs.readdirSync(testsDir).filter((f) => f.endsWith('.test.cjs')).sort();
const known = JSON.parse(fs.readFileSync(path.join(testsDir, 'known-failures.json'), 'utf-8')).allowed;
const stripAnsi = (text) => String(text).replace(/\x1B\[[0-9;]*[A-Za-z]/g, '');
const parentSuitePattern = /^(?:G|I)\d+[a-z]?\b/;

function failureDetails(match) {
  const rest = match.input.slice(match.index + match[0].length);
  if (match[0].trimStart().startsWith('✖')) {
    // The spec reporter puts the message (including any diff) before the frames.
    const [block] = rest.slice(rest.indexOf('\n') + 1).split(/\n(?:test at |✖ )/, 1);
    const lines = block.split(/\r?\n/);
    const firstFrame = lines.findIndex((line) => /^\s+at /.test(line));
    return lines.slice(0, firstFrame < 0 ? lines.length : firstFrame + 3).join('\n').trim();
  }

  // TAP fields can be single lines or indented YAML blocks.
  const [block] = rest.split(/^ *\.\.\.\r?$/m, 1);
  const message = block.match(/^( *)error: (?:\|[-+]?\r?\n)?(.*(?:\r?\n\1  .*)*)/m)?.[2];
  const stack = block.match(/^( *)stack: \|[-+]?((?:\r?\n\1  .*){1,3})/m)?.[2];
  return [message, stack].filter(Boolean).join('').trim();
}

function parseFailedTests(output) {
  const cleanOutput = stripAnsi(output);
  const failureSummary = cleanOutput.includes('✖ failing tests:')
    ? cleanOutput.split('✖ failing tests:').pop()
    : cleanOutput;
  const matches = [
    ...failureSummary.matchAll(/^[^\S\n]*✖ (.+?)(?: \(|$)/gmu),
    ...cleanOutput.matchAll(/^[^\S\n]*not ok \d+ - (.+?)$/gmu),
  ];
  const details = new Map();
  for (const match of matches) {
    const name = match[1].trim();
    if (!details.has(name)) details.set(name, []);
    details.get(name).push(failureDetails(match));
  }
  const names = [...details.keys()];
  const leafNames = names.filter((name) => !parentSuitePattern.test(name));
  return { names: leafNames.length ? leafNames : names, details };
}

let hardFailures = 0;
for (const file of files) {
  const rel = `tests/${file}`;
  const r = spawnSync(process.execPath, [path.join(testsDir, file)], { encoding: 'utf-8' });
  if (r.status === 0) {
    console.log(`PASS ${rel}`);
    continue;
  }
  const combinedOutput = r.stdout + r.stderr;
  const { names: failedTests, details } = parseFailedTests(combinedOutput);
  const unexpected = failedTests.filter((t) => !known.some((k) => k.file === rel && t.includes(k.test)));
  if (failedTests.length > 0 && unexpected.length === 0) {
    console.log(`PASS ${rel} (known failures only: ${failedTests.join('; ')})`);
  } else {
    hardFailures += 1;
    console.log(`FAIL ${rel}`);
  }
  for (const t of failedTests) {
    console.log(`  ${unexpected.includes(t) ? '✖' : 'known failure:'} ${t}`);
    for (const detail of details.get(t)) {
      if (detail) console.log(`    ${detail.replaceAll('\n', '\n    ')}`);
    }
  }
  if (failedTests.length === 0) {
    console.log('  ✖ <could not parse failing test names — full output below>');
    console.log(combinedOutput.slice(-2000));
  }
}
console.log(hardFailures === 0 ? `ALL GREEN (${files.length} files; known debts tolerated per known-failures.json)` : `${hardFailures} file(s) with unexpected failures`);
process.exitCode = hardFailures === 0 ? 0 : 1;
