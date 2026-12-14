import { afterAll, afterEach } from 'vitest';
import { installGuard, takeRefusals } from './no-process.js';

installGuard();

// A refused call fails the test even when the code under test caught the error and went on (for example a conformance
// run that turns a failed `git` call into a skipped case).
afterEach(() => {
  const refused = takeRefusals();
  if (refused.length > 0) throw new Error(`the unit level refused: ${[...new Set(refused)].join(', ')}; move the file to integration.json or use a fake`);
});

// A refusal swallowed in a hook or at module scope is not seen by `afterEach`; the end of the file reports it.
afterAll(() => {
  const refused = takeRefusals();
  if (refused.length > 0) throw new Error(`the unit level refused: ${[...new Set(refused)].join(', ')} outside a test; move the file to integration.json or use a fake`);
});
