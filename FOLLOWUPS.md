# Test runner follow-ups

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
