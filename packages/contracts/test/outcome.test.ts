import { describe, expect, it } from 'vitest';
import { OUTCOME_PROTOCOL, readOutcome } from '../src/index.js';

describe('readOutcome', () => {
  it('reads the last line and strips it', () => {
    expect(readOutcome('found it\nKIM-OUTCOME: done\n')).toEqual({ verdict: 'done', text: 'found it' });
    expect(readOutcome('already registered\n**KIM-OUTCOME: not-done**').verdict).toBe('not-done');
  });
  it('an answer without the line has no verdict (the #2171 kind of answer)', () => {
    expect(readOutcome('This session has no shell, so nothing was done.').verdict).toBe('missing');
    expect(readOutcome('KIM-OUTCOME: done\nbut not really').verdict).toBe('missing');
    expect(OUTCOME_PROTOCOL).toContain('KIM-OUTCOME:');
  });
});
