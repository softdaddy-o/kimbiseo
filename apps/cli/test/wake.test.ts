import { leftOutLine } from '../src/audit-commands.js';
import { afterEach, describe, expect, it } from 'vitest';
import { kim, makeHome, seedTask } from './helpers.js';
import type { TestHome } from './helpers.js';

// `kim task wait <id> --until|--in [--note] | --clear [--reason]` and its old name `kim wake` (ledger V26, V35): a wake is a time wait.
// `kim task after <id> <others...> [--any] | --clear` (ledger.waitFor: V21 and V34 in one transition; V35u).

const homes: TestHome[] = [];
afterEach(async () => {
  for (const h of homes.splice(0)) await h.cleanup();
});

describe('kim task wait and kim wake', () => {
  it('sets a wake as a time wait, shows it in wait, show and ls, and clears it', async () => {
    const h = makeHome();
    homes.push(h);
    const id = await seedTask(h, 'check the build');
    expect((await kim(h, ['task', 'wait', id])).stdout.trim()).toBe(`wake of #${id}: none`);
    const set = await kim(h, ['task', 'wait', id, '--in', '1d', '--note', 'check again', '--for', 'task']);
    expect(set.code).toBe(0);
    expect(set.stdout).toMatch(new RegExp(`^wake of #${id}: \\d{4}-\\d{2}-\\d{2} \\d{2}:\\d{2} - check again \\(waiting\\)`));
    const body = JSON.parse((await kim(h, ['wake', id, '--json'])).stdout) as { ok: boolean; wake: { at: string; note: string; legacy: boolean } };
    expect(body).toMatchObject({ ok: true, wake: { note: 'check again', legacy: false } });
    expect(Math.abs(Date.parse(body.wake.at) - (Date.now() + 86_400_000))).toBeLessThan(120_000);
    expect((await kim(h, ['show', id])).stdout).toMatch(/status: waiting — until /);
    expect((await kim(h, ['ls'])).stdout).toMatch(/check the build\s+\[waiting — until /);
    const cleared = await kim(h, ['wake', id, '--clear']);
    expect(cleared.stdout.trim()).toBe(`wake of #${id} cleared (ready)`);
    expect(JSON.parse((await kim(h, ['show', id, '--json'])).stdout).task).toMatchObject({ state: 'ready' });
    // for the owner: the task is assigned to the owner with the same command
    expect((await kim(h, ['task', 'wait', id, '--in', '1d', '--note', 'ask the vendor', '--for', 'owner'])).code).toBe(0);
    expect(JSON.parse((await kim(h, ['show', id, '--json'])).stdout).task).toMatchObject({ state: 'waiting', assignees: ['person:owner'] });
    await kim(h, ['wake', id, '--clear']);
    // --clear with a reason ends any open wait (V35)
    await kim(h, ['task', 'wait', id, '--until', 'tomorrow 09:00']);
    const ended = await kim(h, ['task', 'wait', id, '--clear', '--reason', 'not needed']);
    expect(ended.stdout.trim()).toBe(`wait of #${id} cleared (ready)`);
  });

  it('a bad time, a clash of options, a repeating wake, a past time and a missing task exit 2 and change nothing', async () => {
    const h = makeHome();
    homes.push(h);
    const id = await seedTask(h, 'x');
    const cases: Array<[string[], RegExp]> = [
      [['--until', 'next week'], /cannot read the time/],
      [['--in', '5s'], /cannot read/],
      [['--every', '1d'], /repeating wakes were removed/],
      [['--until', 'tomorrow', '--in', '1d'], /not both/],
      [['--clear', '--in', '1d'], /cannot be combined/],
      [['--note', 'only a note'], /goes with/],
      [['--in', '1h', '--note', 'n'], /--note needs --for/],
      [['--in', '1h', '--for', 'someone'], /--for is owner or task/],
      [['--for', 'owner'], /--for goes with a time/],
      [['--until', '2020-01-01T09:00:00Z'], /refused: wake-in-past/],
      [['--clear'], /refused: no-wake/],
      [['--in', '1h', '--reason', 'r'], /--reason goes with --clear/],
    ];
    for (const [args, msg] of cases) {
      const r = await kim(h, ['task', 'wait', id, ...args]);
      expect(r.code, args.join(' ')).toBe(2);
      expect(r.stderr, args.join(' ')).toMatch(msg);
    }
    expect((await kim(h, ['wake', id, '--every', '2h'])).stderr).toMatch(/repeating wakes were removed/);
    expect((await kim(h, ['wake', 'no-such-task', '--in', '1h'])).code).toBe(2);
    expect((await kim(h, ['handback', id, '--for', 'owner'])).stderr).toMatch(/--for is owner or task, and goes with --wait-for/);
    expect((await kim(h, ['handback', id, '--wait-for', '1d', '--note', 'n'])).stderr).toMatch(/refused: wake-for-required \(say who the note is for/);
    // the refusal prints the whole command; --to does not go with --wait-for, so it is not repeated
    const refused = await kim(h, ['handback', id, '--wait-for', '1d', '--to', 'inherit', '--note', "it's $5"]);
    expect(refused.stderr).toContain(`type instead: kim handback ${id} --wait-for '1d' --note 'it'\\''s $5' --for owner\n`);
    expect(JSON.parse((await kim(h, ['handback', id, '--wait-for', '1d', '--note', 'n', '--json'])).stdout).typeInstead).toEqual([`kim handback ${id} --wait-for '1d' --note 'n' --for owner`, `kim handback ${id} --wait-for '1d' --note 'n' --for task`]);
    const line = (await kim(h, ['wake', id, '--in', '1h', '--note', 'look again'])).stderr.split('\n').find((l) => l.endsWith('--for task'))!.trim();
    expect(JSON.parse((await kim(h, ['task', 'wait', id, '--in', '1h', '--note', 'n', '--json'])).stdout)).toMatchObject({ ok: false, reason: 'wake-for-required', typeInstead: [expect.stringContaining('--for owner'), expect.stringContaining('--for task')] });
    expect(line).toBe(`kim task wait ${id} --in '1h' --note 'look again' --for task`);
    expect(JSON.parse((await kim(h, ['show', id, '--json'])).stdout).task.state).toBe('ready');
    expect((await kim(h, ['task', 'wait', id, '--in', '1h', '--note', 'look again', '--for', 'task'])).code).toBe(0);
    expect(JSON.parse((await kim(h, ['show', id, '--json'])).stdout).task.state).toBe('waiting');
  });
  it('a session that may not name the owner gets the sentence for the coordinator with the time, and a wait without a note that works', async () => {
    const h = makeHome();
    homes.push(h);
    const id = await seedTask(h, 'x');
    expect((await kim(h, ['task', 'executor', id, 'external'])).code).toBe(0);
    h.env.KIM_SESSION_ID = '5a3f2c1e-7b7d-4a86-9f10-2f6b6c1d0e11';
    const claimed = await kim(h, ['claim', id]);
    expect(claimed.code, claimed.stderr).toBe(0);
    const r = JSON.parse((await kim(h, ['handback', id, '--wait-for', '2030-01-31T09:00', '--note', 'submit the change', '--for', 'owner', '--json'])).stdout) as { reason: string; typeInstead: string[] };
    expect(r).toMatchObject({ reason: 'wake-not-owner', typeInstead: [`kim chat --task ${id} 'For the owner, at 2030-01-31 09:00: submit the change'`, `kim handback ${id} --wait-for '2030-01-31T09:00'`] });
    const done = await kim(h, ['handback', id, '--wait-for', '2030-01-31T09:00']);
    expect(done.code, done.stderr).toBe(0);
  });
  it('the line about what an audit did not read names them', () => {
    expect(leftOutLine(['task:1', 'task:2', 'project:p'])).toContain('NOT looked at in that judgment, because the facts were too many: 2 tasks (#1, #2), 1 project (p).');
  });
});

describe('kim task after', () => {
  it('waits for other tasks in one transition, adds to the set, and --clear drops the precedence', async () => {
    const h = makeHome();
    homes.push(h);
    const a = await seedTask(h, 'editor run');
    const b = await seedTask(h, 'second run');
    const id = await seedTask(h, 'test build');
    const r = await kim(h, ['task', 'after', id, a, '--reason', 'needs the editor']);
    expect(r.code, r.stderr).toBe(0);
    expect(r.stdout.trim()).toBe(`#${id} waits for #${a} (waiting)`);
    expect((await kim(h, ['task', 'after', id, `#${b}`, '--reason', 'and the second run'])).stdout.trim()).toBe(`#${id} waits for #${a}, #${b} (waiting)`);
    expect(JSON.parse((await kim(h, ['show', id, '--json'])).stdout).task).toMatchObject({ state: 'waiting', blockedBy: [a, b] });
    const cleared = await kim(h, ['task', 'after', id, '--clear', '--reason', 'not needed']);
    expect(cleared.stdout.trim()).toBe(`#${id} no longer waits for other tasks (ready)`);
    expect(JSON.parse((await kim(h, ['show', id, '--json'])).stdout).task).toMatchObject({ state: 'ready', blockedBy: [] });
  });

  it('refuses a missing reason, no tasks, --clear with tasks, itself and a waiting task with another wait', async () => {
    const h = makeHome();
    homes.push(h);
    const a = await seedTask(h, 'a');
    const id = await seedTask(h, 'b');
    expect((await kim(h, ['task', 'after', id, a])).code).not.toBe(0);
    expect((await kim(h, ['task', 'after', id, '--reason', 'r'])).stderr).toMatch(/name the tasks/);
    expect((await kim(h, ['task', 'after', id, a, '--clear', '--reason', 'r'])).stderr).toMatch(/--clear takes no other tasks/);
    expect((await kim(h, ['task', 'after', id, id, '--reason', 'r'])).stderr).toMatch(/refused: blockedBy-self/);
    await kim(h, ['task', 'wait', id, '--in', '1h']);
    const r = await kim(h, ['task', 'after', id, a, '--reason', 'r']);
    expect(r.code).toBe(2);
    expect(r.stderr).toMatch(/refused: already-waiting/);
    // a wait that is not a wake needs --clear --reason (V35); a task wait with an open predecessor stays
    const c = await seedTask(h, 'c');
    await kim(h, ['task', 'after', c, a, '--reason', 'r']);
    expect((await kim(h, ['task', 'wait', c, '--clear'])).stderr).toMatch(/the open wait is a task wait; end it with --clear --reason/);
    expect((await kim(h, ['task', 'wait', c, '--clear', '--reason', 'r'])).stderr).toMatch(/refused: still-blocked/);
    // held with the wait kept: resume first
    await kim(h, ['hold', c, '--reason', 'pause']);
    expect((await kim(h, ['task', 'wait', c, '--clear', '--reason', 'r'])).stderr).toMatch(/the task is held with an open task wait; resume it first/);
  });
});
