import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { createMonitor, diskKey, evaluate } from '@kimbiseo/health';
import type { HealthRules } from '@kimbiseo/health';
import { createDiskAlerter, diskAlertText, loadDiskAlertTask } from '../src/disk-alert.js';
import { mayPutExternal } from '../src/health.js';
import { makeTranslate } from '../src/notifier.js';

// The disk alert (core-extensions 4.15.15): one comment per drop, none until the drive has recovered. The whole chain is real (evaluate, the monitor that
// finds the level changes, the alerter); only the ledger and the clock are fakes.

const D = diskKey('buildmachine', 'D');
const RULES: HealthRules = { [D]: { yellow: 100, red: 80 } };
const warns: string[] = [];
const log = { warn: (_m: string, f?: Record<string, unknown>) => void warns.push(String(f?.event)), info: () => {} };

function rig(taskId: string | null = '2003', rules: HealthRules = RULES) {
  const dir = mkdtempSync(join(tmpdir(), 'kim-disk-alert-'));
  const settingsFile = join(dir, 'notify.json');
  if (taskId !== null) writeFileSync(settingsFile, JSON.stringify({ diskAlert: { taskId } }));
  const stateFile = join(dir, 'disk-alert-state.json');
  const posts: Array<{ commandId: string; taskId: string; text: string; kind: string }> = [];
  let failures = 0;
  let refuse = false;
  const ledger = {
    addThread: async (req: { commandId: string; taskId: string; text: string; kind: string }) => {
      if (failures > 0) {
        failures--;
        throw new Error('ledger down');
      }
      if (refuse) return { ok: false as const, reason: 'no-such-task' };
      // like the ledger: a repeated command id writes nothing and answers as before
      if (!posts.some((p) => p.commandId === req.commandId)) posts.push(req);
      return { ok: true as const, seq: posts.length };
    },
  };
  let clock = new Date('2030-01-01T12:00:00.000Z');
  let monitor = createMonitor();
  const alerter = () => createDiskAlerter({ ledger: ledger as never, stateFile, settingsFile, logger: log, now: () => clock });
  let current = alerter();
  /** One evaluation at the current time with a sample of `gib` measured `ageMin` minutes ago (null: no sample at all). */
  const evalOnce = async (gib: number | null, ageMin = 1) => {
    const external = gib === null ? [] : [{ id: D, value: gib, at: new Date(clock.getTime() - ageMin * 60_000).toISOString(), source: 'test' }];
    const report = evaluate({ inputs: { now: clock, external, unknownSince: monitor.unknownSince() }, rules });
    await current.step(report, monitor.step(report).changes);
  };
  return {
    posts,
    stateFile,
    settingsFile,
    evalOnce,
    failNext: (n: number) => (failures = n),
    refuse: (v: boolean) => (refuse = v),
    advance: (min: number) => (clock = new Date(clock.getTime() + min * 60_000)),
    /** Only the alerter starts anew: the monitor has already reported the level change and will not report it again. */
    restartAlerter: () => {
      current = alerter();
    },
    restart: () => {
      monitor = createMonitor();
      current = alerter();
    },
    state: () => JSON.parse(readFileSync(stateFile, 'utf8')) as { lowSince: Record<string, string>; attempt: Record<string, string> },
  };
}

describe('disk alert', () => {
  it('1-3: a drop into yellow posts one Korean comment on the configured task and records lowSince', async () => {
    const r = rig();
    await r.evalOnce(150);
    expect(r.posts).toEqual([]);
    r.advance(1);
    await r.evalOnce(90, 5);
    expect(r.posts).toHaveLength(1);
    const p = r.posts[0]!;
    expect(p).toMatchObject({ taskId: '2003', kind: 'comment' });
    for (const part of ['buildmachine D', '90 GiB free', 'yellow limit of 100 GiB', 'KST', 'Builds may fail because the disk is full.', 'No further alert until it recovers.']) expect(p.text).toContain(part);
    expect(r.state().lowSince[D]).toBeDefined();
    expect(r.state().attempt[D]).toBeUndefined();
    expect(p.commandId).toMatch(/^disk-alert:machine\.disk_free_gib:buildmachine:D:/);
  });

  it('the text names the red threshold and the sample time in KST', () => {
    const text = diskAlertText({ id: D, value: 70, level: 'red', thresholds: { yellow: 100, red: 80, direction: 'below' }, sampledAt: '2030-01-01T12:00:00.000Z' });
    expect(text).toContain('2030-01-01 21:00 KST');
    expect(text).toContain('red limit of 80 GiB');
    // the owner's wording is a translation of the same keys (a messages file of the settings folder)
    const t = makeTranslate({ 'Builds may fail because the disk is full.': 'TRANSLATED-NOTE', 'Measured at {time}.': 'AT {time}' });
    const translated = diskAlertText({ id: D, value: 70, level: 'red', thresholds: { yellow: 100, red: 80, direction: 'below' }, sampledAt: '2030-01-01T12:00:00.000Z' }, t);
    expect(translated).toContain('TRANSLATED-NOTE');
    expect(translated).toContain('AT 2030-01-01 21:00 KST');
  });

  it('4: with lowSince set nothing is posted again: yellow to red, red to yellow, a gap of samples, a restart', async () => {
    const r = rig();
    await r.evalOnce(90);
    for (const gib of [70, 70, 90, 90, 90]) {
      r.advance(1);
      await r.evalOnce(gib);
    }
    r.advance(40);
    await r.evalOnce(60, 39); // a stale sample: unknown
    r.advance(1);
    await r.evalOnce(60); // low again after the gap
    r.restart();
    await r.evalOnce(60);
    r.advance(1);
    await r.evalOnce(60);
    expect(r.posts).toHaveLength(1);
  });

  it('5: a sample of yellow + 5 GiB or more clears lowSince with no post; the next drop alerts again; 104 GiB does not clear it', async () => {
    const r = rig();
    await r.evalOnce(90);
    expect(r.posts).toHaveLength(1);
    for (const gib of [104, 99, 102, 90]) {
      r.advance(1);
      await r.evalOnce(gib);
    }
    expect(r.posts).toHaveLength(1);
    expect(r.state().lowSince[D]).toBeDefined();
    r.advance(1);
    await r.evalOnce(105);
    expect(r.posts).toHaveLength(1);
    expect(r.state().lowSince[D]).toBeUndefined();
    for (const gib of [105, 105]) {
      r.advance(1);
      await r.evalOnce(gib);
    }
    r.advance(1);
    await r.evalOnce(60);
    expect(r.posts).toHaveLength(2);
    expect(r.posts[1]!.commandId).not.toBe(r.posts[0]!.commandId);
  });

  it('a failed post does not record lowSince and is retried at the next evaluation, once', async () => {
    const r = rig();
    await r.evalOnce(150);
    r.failNext(2);
    r.advance(1);
    await r.evalOnce(90);
    expect(r.posts).toHaveLength(0);
    expect(r.state().lowSince[D]).toBeUndefined();
    r.advance(1);
    await r.evalOnce(90);
    expect(r.posts).toHaveLength(0);
    r.advance(1);
    await r.evalOnce(90);
    expect(r.posts).toHaveLength(1);
    expect(r.state().lowSince[D]).toBeDefined();
    r.advance(1);
    await r.evalOnce(90);
    expect(r.posts).toHaveLength(1);
  });

  it('a post that failed keeps one command id, also across a restart, so a retry writes nothing twice', async () => {
    const r = rig();
    r.failNext(1);
    await r.evalOnce(90);
    const first = r.state().attempt[D];
    expect(first).toBeDefined();
    r.advance(5);
    r.restart();
    await r.evalOnce(90);
    expect(r.posts).toHaveLength(1);
    expect(r.posts[0]!.commandId).toBe(first);
  });

  it('a post that failed before a restart is retried after it even when the level change is not seen again, with the same command id', async () => {
    const r = rig();
    r.failNext(1);
    await r.evalOnce(90);
    const first = r.state().attempt[D];
    expect(r.posts).toHaveLength(0);
    r.restartAlerter();
    r.advance(1);
    await r.evalOnce(90);
    expect(r.posts).toHaveLength(1);
    expect(r.posts[0]!.commandId).toBe(first);
    expect(r.state().lowSince[D]).toBeDefined();
  });

  it('a valid yellow threshold of 0 still clears lowSince at a sample of 5 GiB or more', async () => {
    const rules: HealthRules = { [D]: { yellow: 100, red: 80 } };
    const r = rig('2003', rules);
    await r.evalOnce(90);
    expect(r.state().lowSince[D]).toBeDefined();
    rules[D] = { yellow: 0, red: 0 };
    r.advance(1);
    await r.evalOnce(4);
    expect(r.state().lowSince[D]).toBeDefined();
    r.advance(1);
    await r.evalOnce(5);
    expect(r.state().lowSince[D]).toBeUndefined();
    expect(r.posts).toHaveLength(1);
  });

  it('recovery needs the larger of the two limits plus 5 GiB: a red-only rule, and red above yellow', async () => {
    for (const rule of [{ red: 10 }, { yellow: 20, red: 50 }]) {
      const rules: HealthRules = { [D]: rule };
      const r = rig('2003', rules);
      await r.evalOnce(5);
      expect(r.posts).toHaveLength(1);
      for (const gib of [6, 9, 14]) {
        r.advance(1);
        await r.evalOnce(gib);
      }
      r.advance(1);
      await r.evalOnce(Math.max(rule.yellow ?? 0, rule.red) + 4);
      expect(r.state().lowSince[D]).toBeDefined();
      r.advance(1);
      await r.evalOnce(Math.max(rule.yellow ?? 0, rule.red) + 5);
      expect(r.state().lowSince[D]).toBeUndefined();
      expect(r.posts).toHaveLength(1);
    }
  });

  it('a target task that does not exist is logged once, not every evaluation, and the alert goes out once the task exists', async () => {
    warns.length = 0;
    const r = rig();
    r.refuse(true);
    for (let i = 0; i < 4; i++) {
      r.advance(1);
      await r.evalOnce(90);
    }
    expect(warns.filter((w) => w === 'health.disk_alert.post_failed')).toHaveLength(1);
    expect(r.posts).toHaveLength(0);
    r.refuse(false);
    r.advance(1);
    await r.evalOnce(90);
    expect(r.posts).toHaveLength(1);
  });

  it('a drive that is low is owed an alert whatever the monitor reported: no target at the drop, and a drop after a brief recovery', async () => {
    // Case A: the drop is seen while no target is set (and the level change is gone for good); a target set later still gets the alert.
    const a = rig(null);
    await a.evalOnce(90);
    a.restartAlerter();
    a.advance(1);
    await a.evalOnce(90);
    expect(a.posts).toHaveLength(0);
    writeFileSync(a.settingsFile, JSON.stringify({ diskAlert: { taskId: '2003' } }));
    a.advance(1);
    await a.evalOnce(90);
    expect(a.posts).toHaveLength(1);
    // Case B: the alerter was cleared by a recovered sample, then the drive drops again; only the current level says so.
    const b = rig();
    await b.evalOnce(90);
    b.advance(1);
    await b.evalOnce(110);
    expect(b.state().lowSince[D]).toBeUndefined();
    b.advance(1);
    await b.evalOnce(90);
    expect(b.posts).toHaveLength(2);
  });

  it('a target written as #2003 works; a diskAlert entry with no valid task warns once', async () => {
    warns.length = 0;
    const r = rig('#2003');
    await r.evalOnce(90);
    expect(r.posts).toHaveLength(1);
    expect(r.posts[0]!.taskId).toBe('2003');
    const bad = rig('soon');
    for (let i = 0; i < 3; i++) {
      bad.advance(1);
      await bad.evalOnce(90);
    }
    expect(bad.posts).toHaveLength(0);
    expect(warns.filter((w) => w === 'health.disk_alert.bad_task')).toHaveLength(1);
  });

  it('a notify.json that is not valid JSON warns once and posts nothing', async () => {
    warns.length = 0;
    const r = rig();
    writeFileSync(r.settingsFile, '{ not json');
    for (let i = 0; i < 3; i++) {
      r.advance(1);
      await r.evalOnce(90);
    }
    expect(r.posts).toHaveLength(0);
    expect(warns.filter((w) => w === 'health.disk_alert.bad_task')).toHaveLength(1);
  });

  it('the state is kept across a restart: a drive that is still low after the restart is not announced again', async () => {
    const r = rig();
    await r.evalOnce(90);
    expect(r.posts).toHaveLength(1);
    r.restart();
    r.advance(1);
    await r.evalOnce(90);
    await r.evalOnce(70);
    expect(r.posts).toHaveLength(1);
    expect(existsSync(r.stateFile)).toBe(true);
  });

  it('with no target task nothing is posted, and the alert goes out when a target is set while the drive is still low', async () => {
    const r = rig(null);
    await r.evalOnce(90);
    r.advance(1);
    await r.evalOnce(90);
    expect(r.posts).toEqual([]);
    expect(existsSync(r.stateFile)).toBe(false);
    writeFileSync(r.settingsFile, JSON.stringify({ diskAlert: { taskId: 2003 } }));
    r.advance(1);
    await r.evalOnce(90);
    expect(r.posts).toHaveLength(1);
  });

  it('a drive with no thresholds, or a sample gap, never posts', async () => {
    const r = rig();
    await r.evalOnce(null);
    await r.evalOnce(1, 120);
    expect(r.posts).toEqual([]);
  });
});

describe('who may put a measurement', () => {
  it('a worker or session credential (a run of a model) may not; the owner, the host and the local command line may', () => {
    for (const kind of ['worker', 'session']) expect(mayPutExternal({ kind })).toBe(false);
    for (const kind of ['user', 'system', 'unknown', 'declared', 'coordinator', 'runner']) expect(mayPutExternal({ kind })).toBe(true);
  });
});

describe('the target task setting', () => {
  it('is diskAlert.taskId of notify.json: a task number as text or number; anything else is none', () => {
    const dir = mkdtempSync(join(tmpdir(), 'kim-disk-alert-'));
    const f = join(dir, 'notify.json');
    expect(loadDiskAlertTask(f)).toBeUndefined();
    for (const [doc, want] of [[{ diskAlert: { taskId: '2003' } }, '2003'], [{ diskAlert: { taskId: 2003 } }, '2003'], [{ diskAlert: { taskId: 'abc' } }, undefined], [{ diskAlert: {} }, undefined], [{ enabled: true }, undefined]] as const) {
      writeFileSync(f, JSON.stringify(doc));
      expect(loadDiskAlertTask(f)).toBe(want);
    }
    writeFileSync(f, '{ broken');
    expect(loadDiskAlertTask(f)).toBeUndefined();
  });
});
