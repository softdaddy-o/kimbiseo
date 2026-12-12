import { afterEach, describe, expect, it } from 'vitest';
import { kim, makeHome, seedTask } from './helpers.js';
import type { TestHome } from './helpers.js';

// `kim wake <id> [--at|--in|--every] [--note] [--clear]` (ledger V26): sets, shows and clears the wake; `kim ls` and `kim show` read the same fields.

const homes: TestHome[] = [];
afterEach(async () => {
  for (const h of homes.splice(0)) await h.cleanup();
});

describe('kim wake', () => {
  it('sets a one-time and a repeating wake, shows it in wake, show and ls, and clears it', async () => {
    const h = makeHome();
    homes.push(h);
    const id = await seedTask(h, 'check the build');
    expect((await kim(h, ['wake', id])).stdout.trim()).toBe(`wake of #${id}: none`);
    const set = await kim(h, ['wake', id, '--in', '1d', '--note', 'check again']);
    expect(set.code).toBe(0);
    expect(set.stdout).toMatch(new RegExp(`^wake of #${id}: \\d{4}-\\d{2}-\\d{2} \\d{2}:\\d{2} - check again`));
    const body = JSON.parse((await kim(h, ['wake', id, '--json'])).stdout) as { wakeAt: string; wakeEverySec: number | null; wakeNote: string };
    expect(body).toMatchObject({ ok: true, wakeEverySec: null, wakeNote: 'check again' });
    expect(Math.abs(Date.parse(body.wakeAt) - (Date.now() + 86_400_000))).toBeLessThan(120_000);
    const rep = await kim(h, ['wake', id, '--every', '2h']);
    expect(rep.code).toBe(0);
    expect(rep.stdout).toMatch(/ every 2h\s*$/);
    expect((await kim(h, ['show', id])).stdout).toMatch(/wake:   \d{4}-\d{2}-\d{2} \d{2}:\d{2} every 2h/);
    const ls = await kim(h, ['ls']);
    expect(ls.stdout).toMatch(/wake \d{4}-\d{2}-\d{2} \d{2}:\d{2} \/2h\s+check the build/);
    const listed = JSON.parse((await kim(h, ['ls', '--json'])).stdout) as { tasks: Array<{ id: string; wakeAt: string | null; wakeEverySec: number | null }> };
    expect(listed.tasks.find((t) => t.id === id)).toMatchObject({ wakeEverySec: 7200 });
    const cleared = await kim(h, ['wake', id, '--clear']);
    expect(cleared.stdout.trim()).toBe(`wake of #${id} cleared`);
    expect(JSON.parse((await kim(h, ['show', id, '--json'])).stdout).task).toMatchObject({ wakeAt: null, wakeEverySec: null, wakeNote: null });
    expect((await kim(h, ['ls'])).stdout).not.toMatch(/wake /);
  });

  it('a bad time, a clash of options, a past time and a missing task exit 2 and change nothing', async () => {
    const h = makeHome();
    homes.push(h);
    const id = await seedTask(h, 'x');
    const cases: Array<[string[], RegExp]> = [
      [['--at', 'next week'], /cannot read the time/],
      [['--in', '5s'], /cannot read/],
      [['--every', '1m'], /5 minutes to 365 days/],
      [['--at', 'tomorrow', '--in', '1d'], /not both/],
      [['--clear', '--in', '1d'], /cannot be combined/],
      [['--note', 'only a note'], /goes with/],
      [['--at', '2020-01-01T09:00:00Z'], /refused: wake-in-past/],
    ];
    for (const [args, msg] of cases) {
      const r = await kim(h, ['wake', id, ...args]);
      expect(r.code, args.join(' ')).toBe(2);
      expect(r.stderr, args.join(' ')).toMatch(msg);
    }
    expect((await kim(h, ['wake', 'no-such-task', '--in', '1h'])).code).toBe(2);
    expect(JSON.parse((await kim(h, ['show', id, '--json'])).stdout).task.wakeAt).toBeNull();
  });
});
