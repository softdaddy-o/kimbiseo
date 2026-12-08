import { afterEach } from 'vitest';
import { installGuard, takeRefusals } from './no-process.js';

installGuard();

// A refused call fails the test even when the code under test caught the error and went on (for example a conformance
// run that turns a failed `git` call into a skipped case).
afterEach(() => {
  const refused = takeRefusals();
  if (refused.length > 0) throw new Error(`the unit level refused: ${[...new Set(refused)].join(', ')}; move the file to integration.json or use a fake`);
});
