import { describe, expect, it } from 'vitest';
import { OS_READ_TIMEOUT_MS, OS_READ_TRIES, readWithRetry } from '@kimbiseo/contracts';

// An OS reading that fails once (a powershell start that is slow on a loaded PC) is tried again; only two failures are a failed reading.

describe('readWithRetry', () => {
  it('answers the first good reading and does not call again', async () => {
    let calls = 0;
    const r = await readWithRetry(async () => ({ ok: true, stdout: `n${++calls}` }));
    expect(r).toEqual({ ok: true, stdout: 'n1' });
    expect(calls).toBe(1);
  });

  it('a failed reading is tried again and the good answer is used', async () => {
    let calls = 0;
    const r = await readWithRetry(async () => (++calls === 1 ? { ok: false, stdout: '' } : { ok: true, stdout: '123' }));
    expect(r).toEqual({ ok: true, stdout: '123' });
    expect(calls).toBe(2);
  });

  it('two failures are reported as failed, and the tries are bounded', async () => {
    let calls = 0;
    const r = await readWithRetry(async () => ({ ok: false, stdout: `x${++calls}` }));
    expect(r.ok).toBe(false);
    expect(calls).toBe(OS_READ_TRIES);
  });

  it('the timeout of one reading is far above the 15 s that failed on a loaded PC', () => {
    expect(OS_READ_TIMEOUT_MS).toBeGreaterThanOrEqual(60_000);
  });
});
