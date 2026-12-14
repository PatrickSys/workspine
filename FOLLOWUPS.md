# Follow-ups

## Test runner diagnostics

Copy `tests/run-all.cjs` into a scratch directory with a `known-failures.json` containing `{"allowed":[]}`. Put the following in `sample.test.cjs` and run `NODE_OPTIONS=--test-reporter=tap node run-all.cjs` in that directory.

```js
const { describe, test } = require('node:test');

test('multiline diagnostic', () => {
  throw new Error('before\n...\nafter');
});

describe('Health — INFO: phase completion count', () => {
  test('I2 counts only the active milestone phases, not archived phases nested in details', () => {
    throw new Error('phase count regression');
  });
});
```

- **TAP diagnostic ends at an indented ellipsis.** The summary prints `before` and drops `after` and the stack. The raw TAP includes the whole error. This affects the rendering of a specific assertion message. The runner reports the failed file and exits with status 1, as it did at the base, and the defect is confined to CI diagnostics.
- **The suite filter hides a failing leaf whose name starts with an invariant ID.** The summary reports the failed parent and omits the `I2 counts only …` leaf. The raw TAP names both. The base has the same filter and exit status 1. This is a longstanding CI reporting issue, with execution and workspace data unaffected.

## Interrupted replacement brief

1. Create a workspace with `.planning/config.json` containing `{"initVersion":"v1.1"}`, no `.planning/PROJECT_BRIEF.md`, and `replacement.md` containing `new brief`.
2. Run `workspine init --migrate --auto --tools agents --brief replacement.md`. Interrupt the write to `.work/.PROJECT_BRIEF.md.<transaction>.migration-tmp` after the bytes `new`. To reproduce the interruption deterministically, preload a migration mutation observer that writes those bytes and exits after `openSync` on that scratch path.
3. Rerun the same command without the interruption. The retry exits with status 1 and reports `Migration output changed after interruption` for the scratch file. The workspace files, recovery files and original `replacement.md` keep their contents.

This requires a separately supplied new brief and an interruption inside its scratch write. Recovery stops promptly when it cannot verify the prefix and leaves the files in place for manual recovery. The case affects recovery availability after that interruption. Setup with a complete brief uses the ordinary copy path.
