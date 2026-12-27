import { describe, expect, it } from 'vitest';
import { SIGNALS, createMonitor, evaluate, signalsOf, unknownRuleKeys } from '@kimbiseo/health';
import type { HealthInputs } from '@kimbiseo/health';

const NOW = new Date('2030-01-01T12:00:00.000Z');
const ago = (sec: number): string => new Date(NOW.getTime() - sec * 1000).toISOString();
const base = (over: Partial<HealthInputs> = {}): HealthInputs => ({ now: NOW, ...over });
const level = (inputs: HealthInputs, id: string, rules = {}) => signalsOf(evaluate({ inputs, rules })).find((s) => s.id === id)!;

describe('the signals the resources module owns', () => {
  const ids = ['resources.lease_overrun', 'resources.lease_unstarted', 'resources.lease_leftover', 'resources.check_unread', 'resources.enum_check_pending', 'resources.yield_ignored', 'resources.would_end'];
  const rs = (over: Record<string, { level: 'ok' | 'warn' | 'critical'; value: number }> = {}) =>
    ids.map((name) => ({ name, reason: 'fine', ...(over[name] ?? { level: 'ok' as const, value: 0 }) }));

  it('are unknown when the resources module was not read, and when it did not report one of them (never a silent green)', () => {
    for (const id of ids) expect(level(base(), id).level).toBe('unknown');
    expect(level(base({ resourceSignals: null }), ids[0]!).level).toBe('unknown');
    expect(level(base({ resourceSignals: rs().filter((x) => x.name !== ids[2]) }), ids[2]!).level).toBe('unknown');
  });

  it('take the verdict of the module: ok is green, warn is yellow, critical is red (overrun only; the others never go past yellow)', () => {
    for (const id of ids) expect(level(base({ resourceSignals: rs() }), id).level).toBe('green');
    for (const id of ids) expect(level(base({ resourceSignals: rs({ [id]: { level: 'warn', value: 2 } }) }), id)).toMatchObject({ level: 'yellow', value: 2 });
    expect(level(base({ resourceSignals: rs({ [ids[0]!]: { level: 'critical', value: 1 } }) }), ids[0]!).level).toBe('red');
    for (const id of ids.slice(1)) expect(level(base({ resourceSignals: rs({ [id]: { level: 'critical', value: 1 } }) }), id).level).toBe('yellow');
  });

  it('carry the module\'s reason for a signal that is not green', () => {
    const r = signalsOf(evaluate({ inputs: base({ resourceSignals: [{ name: ids[1]!, level: 'warn', value: 1, reason: '1 grant will be revoked as not-started soon: pc' }, ...rs().slice(0, 1)] }), rules: {} })).find((x) => x.id === ids[1])!;
    expect(JSON.stringify(r)).toContain('revoked as not-started soon');
  });
});

describe('signals (a row per threshold)', () => {
  it('lists every signal of the table that this build measures (M4 and the tracker lag of M5), and all are unknown without inputs', () => {
    expect(SIGNALS.map((s) => s.id)).toEqual([
      'dispatcher.cycle_p95', 'dispatcher.queue_age', 'dispatcher.unplaced', 'dispatcher.judgment_refused', 'ledger.milestone_idle', 'ledger.inbox_age', 'ledger.held_back_questions', 'resources.machine_idle', 'resources.lease_overrun', 'resources.lease_unstarted', 'resources.lease_leftover', 'resources.check_unread', 'resources.enum_check_pending', 'resources.yield_ignored', 'resources.would_end', 'ledger.change_would_refuse', 'ledger.stalled_waits', 'sessions.failure_rate', 'tokens.budget_blocked',
      'server.backup_freshness', 'trace.write_failures', 'server.endpoint_protection', 'server.media_config', 'media.used_pct', 'media.store', 'media.drift', 'media.lost', 'server.web_strings_missing', 'saga.inconsistency_age', 'tracker.sync_lag', 'tracker.plugin_missing',
      'context.base_tokens', 'context.after_mandatory_reads', 'context.compactions_per_run', 'context.reread_ratio', 'context.calls_after_blocked',
    ]);
    const r = evaluate({ inputs: base() });
    expect(signalsOf(r).every((s) => s.level === 'unknown')).toBe(true);
    expect(r.overall.level).toBe('unknown');
    expect(r.overall.score).toBeNull();
  });

  it.each([[1500, 'green'], [2500, 'yellow'], [6000, 'red']])('dispatcher.cycle_p95: p95 of %i ms is %s', (ms, want) => {
    const rounds = Array.from({ length: 5 }, () => ({ atMs: NOW.getTime(), ms }));
    expect(level(base({ rounds }), 'dispatcher.cycle_p95').level).toBe(want);
  });

  it('dispatcher.cycle_p95 uses the last hour only', () => {
    const old = Array.from({ length: 5 }, () => ({ atMs: NOW.getTime() - 2 * 3600_000, ms: 6000 }));
    expect(level(base({ rounds: old }), 'dispatcher.cycle_p95').level).toBe('unknown');
  });

  it.each([[10 * 60, 'green'], [31 * 60, 'yellow'], [121 * 60, 'red']])('dispatcher.queue_age: oldest ready task %i s is %s, with the task as reason', (sec, want) => {
    const s = level(base({ readyTasks: [{ taskId: 'new', since: ago(5) }, { taskId: 'old', since: ago(sec) }] }), 'dispatcher.queue_age');
    expect(s.level).toBe(want);
    if (want !== 'green') expect(s.reasons[0]).toEqual({ taskId: 'old' });
  });

  it('dispatcher.queue_age: an empty queue is green, and a queue that was not read is unknown', () => {
    expect(level(base({ readyTasks: [] }), 'dispatcher.queue_age').level).toBe('green');
    expect(level(base(), 'dispatcher.queue_age').level).toBe('unknown');
  });

  it('dispatcher.unplaced: one ready task with no mapped workspace is red at once, naming the task and why; none is green; unread is unknown', () => {
    const s = level(base({ unplaced: [{ taskId: 't9', project: 'P-x', why: 'no workspace is mapped for project P-x (machines.json)' }] }), 'dispatcher.unplaced');
    expect(s.level).toBe('red');
    expect(s.reasons[0]).toMatchObject({ taskId: 't9' });
    expect(level(base({ unplaced: [] }), 'dispatcher.unplaced').level).toBe('green');
    expect(level(base(), 'dispatcher.unplaced').level).toBe('unknown');
  });

  it('dispatcher.judgment_refused: a judgment that could not start inside its limits is red at once, with the reason; none is green; unread is unknown', () => {
    const s = level(base({ judgment: { refused: { at: '2030-01-01T00:00:00.000Z', detail: 'confinement-unavailable: too old' } } }), 'dispatcher.judgment_refused');
    expect(s.level).toBe('red');
    expect(s.reasons[0]?.note).toContain('confinement-unavailable: too old');
    expect(level(base({ judgment: { refused: null } }), 'dispatcher.judgment_refused').level).toBe('green');
    expect(level(base({ judgment: null }), 'dispatcher.judgment_refused').level).toBe('unknown');
  });

  it.each([[5, 'green'], [16, 'yellow'], [59, 'yellow'], [61, 'red']])('ledger.inbox_age: the oldest new entry %i minutes old is %s; an empty inbox is green and an unread one is unknown', (min, want) => {
    expect(level(base({ inbox: [{ entryId: 'new', since: ago(60) }, { entryId: 'old', since: ago(min * 60) }] }), 'ledger.inbox_age').level).toBe(want);
    expect(level(base({ inbox: [] }), 'ledger.inbox_age').level).toBe('green');
    expect(level(base(), 'ledger.inbox_age').level).toBe('unknown');
  });

  it.each([[0, 'green'], [1, 'yellow'], [4, 'yellow'], [5, 'red']])('ledger.stalled_waits: %i late waits is %s', (n, want) => {
    const openWaits = Array.from({ length: n }, (_, i) => ({ waitId: `w${i}`, taskId: `t${i}`, escalateAfter: ago(60) }));
    openWaits.push({ waitId: 'future', taskId: 'tf', escalateAfter: new Date(NOW.getTime() + 60_000).toISOString() });
    expect(level(base({ openWaits }), 'ledger.stalled_waits').level).toBe(want);
  });

  it.each([[9, 'green'], [11, 'yellow'], [26, 'red']])('sessions.failure_rate: %i of 100 is %s; under 5 runs it is unknown', (pct, want) => {
    const finishedRuns = Array.from({ length: 100 }, (_, i) => ({ runId: `r${i}`, failed: i < pct }));
    expect(level(base({ finishedRuns }), 'sessions.failure_rate').level).toBe(want);
    expect(level(base({ finishedRuns: finishedRuns.slice(0, 4) }), 'sessions.failure_rate').level).toBe('unknown');
  });

  it('tokens.budget_blocked: blocked over 30 minutes is yellow, over 2 hours is red', () => {
    expect(level(base({ budgetBlocked: [{ taskId: 'a', since: ago(10 * 60) }] }), 'tokens.budget_blocked').level).toBe('green');
    expect(level(base({ budgetBlocked: [{ taskId: 'a', since: ago(40 * 60) }] }), 'tokens.budget_blocked').level).toBe('yellow');
    expect(level(base({ budgetBlocked: [{ taskId: 'a', since: ago(3 * 3600) }] }), 'tokens.budget_blocked').level).toBe('red');
  });

  it('server.backup_freshness: age of the last backup and the state of the restore test', () => {
    const b = (lastBackupAt: string | null, lastRestoreTest: { at: string; ok: boolean; backup: string } | null = null) => base({ backup: { lastBackupAt, lastRestoreTest, disabled: false } });
    expect(level(b(ago(30 * 60)), 'server.backup_freshness').level).toBe('green');
    expect(level(b(ago(3 * 3600)), 'server.backup_freshness').level).toBe('yellow');
    expect(level(b(ago(27 * 3600)), 'server.backup_freshness').level).toBe('red');
    expect(level(b(ago(60), { at: ago(9 * 86400), ok: true, backup: 'x' }), 'server.backup_freshness').level).toBe('yellow');
    const failed = level(b(ago(60), { at: ago(60), ok: false, backup: 'x' }), 'server.backup_freshness');
    expect(failed.level).toBe('red');
    expect(failed.reasons[0]?.note).toMatch(/failed/);
    expect(level(base({ backup: { lastBackupAt: null, lastRestoreTest: null, disabled: false } }), 'server.backup_freshness').level).toBe('unknown');
    expect(level(base({ backup: { lastBackupAt: null, lastRestoreTest: null, disabled: true } }), 'server.backup_freshness').level).toBe('unknown');
  });

  it('the media signals: the fill of the store, a store that does not answer, outside bytes and lost objects', () => {
    const media = (m: Partial<NonNullable<Parameters<typeof base>[0]>['media']>) => base({ media: { usedBytes: 50, capBytes: 100, outsideBytes: 0, storeDownSince: null, lost: [], ...(m as object) } });
    expect(level(media({}), 'media.used_pct').level).toBe('green');
    expect(level(media({ usedBytes: 80 }), 'media.used_pct').level).toBe('yellow');
    expect(level(media({ usedBytes: 95 }), 'media.used_pct').level).toBe('red');
    expect(level(media({ storeDownSince: ago(1) }), 'media.store').level).toBe('yellow');
    expect(level(media({ storeDownSince: ago(2 * 3600) }), 'media.store').level).toBe('red');
    expect(level(media({ outsideBytes: 1 }), 'media.drift').level).toBe('yellow');
    expect(level(base({ webStringsMissing: [] }), 'server.web_strings_missing').level).toBe('green');
    expect(level(base({ webStringsMissing: ['Play'] }), 'server.web_strings_missing')).toMatchObject({ level: 'yellow', value: 1, reasons: [{ note: 'web-strings.json has no entry for "Play"' }] });
    expect(level(base({ webStringsMissing: null }), 'server.web_strings_missing')).toMatchObject({ level: 'unknown', unavailable: true });
    expect(level(media({ lost: [{ artifactId: 'a', taskId: '1', at: ago(60) }] }), 'media.lost').level).toBe('yellow');
    expect(level(base(), 'media.store').level).toBe('unknown');
  });

  it('server.endpoint_protection: a server.json that could not be restricted is yellow, with the reason', () => {
    expect(level(base({ endpointProtection: { ok: true } }), 'server.endpoint_protection').level).toBe('green');
    const bad = level(base({ endpointProtection: { ok: false, reason: 'icacls failed' } }), 'server.endpoint_protection');
    expect(bad.level).toBe('yellow');
    expect(bad.reasons[0]?.note).toMatch(/icacls failed/);
    expect(level(base(), 'server.endpoint_protection').level).toBe('unknown');
  });

  it('resources.machine_idle: the longest idle machine, named with its holder; not read is unknown; never seen is not counted', () => {
    const row = (idleHours: number | null, heldBy: { holder: string; resourceId: string } | null = null) => ({ machine: 'pc', idleHours, heldBy, lastUseAt: null });
    expect(level(base({ machineIdle: [row(1)] }), 'resources.machine_idle').level).toBe('green');
    const y = level(base({ machineIdle: [row(7, { holder: 'session-a', resourceId: 'pc' })] }), 'resources.machine_idle');
    expect(y.level).toBe('yellow');
    expect(y.reasons[0]?.note).toMatch(/pc has had no running work for 7 hours; it is held by session-a/);
    expect(level(base({ machineIdle: [row(80)] }), 'resources.machine_idle').level).toBe('red');
    expect(level(base({ machineIdle: [row(null)] }), 'resources.machine_idle').level).toBe('green');
    expect(level(base(), 'resources.machine_idle').level).toBe('unknown');
  });

  it('trace.write_failures: age of the oldest outbox row', () => {
    expect(level(base({ traceOutbox: [] }), 'trace.write_failures').level).toBe('green');
    expect(level(base({ traceOutbox: [{ module: 'ledger', oldestAt: ago(6 * 60) }] }), 'trace.write_failures').level).toBe('yellow');
    expect(level(base({ traceOutbox: [{ module: 'ledger', oldestAt: ago(2 * 3600) }, { module: 'tokens', oldestAt: ago(10) }] }), 'trace.write_failures').level).toBe('red');
  });

  it('saga.inconsistency_age: yellow over 2 minutes, red over 15, with task and run ids', () => {
    const inc = (ageSec: number) => base({ inconsistencies: [{ taskId: 't1', runId: 'r1', ageSec }] });
    expect(level(base({ inconsistencies: [] }), 'saga.inconsistency_age').level).toBe('green');
    expect(level(inc(130), 'saga.inconsistency_age').level).toBe('yellow');
    const red = level(inc(16 * 60), 'saga.inconsistency_age');
    expect(red.level).toBe('red');
    expect(red.reasons).toEqual([{ taskId: 't1', runId: 'r1' }]);
  });
});

describe('aggregation, settings and level changes', () => {
  it('a module level is its worst signal, unknown is left out of scores, and unknown for over an hour counts as yellow', () => {
    const inputs = base({ readyTasks: [{ taskId: 'o', since: ago(40 * 60) }], rounds: [{ atMs: NOW.getTime(), ms: 100 }] });
    const r = evaluate({ inputs });
    expect(r.modules.dispatcher).toMatchObject({ level: 'yellow' });
    // A read that failed (null) and stays failed for over an hour is yellow.
    const stuck = evaluate({ inputs: { ...base({ readyTasks: null }), unknownSince: { 'dispatcher.queue_age': ago(2 * 3600) } } });
    expect(signalsOf(stuck).find((s) => s.id === 'dispatcher.queue_age')?.level).toBe('yellow');
    expect(r.overall.level).toBe('yellow');
  });

  it('health.json thresholds replace the defaults, and an unknown name is reported', () => {
    const inputs = base({ readyTasks: [{ taskId: 'o', since: ago(10 * 60) }] });
    expect(level(inputs, 'dispatcher.queue_age').level).toBe('green');
    expect(level(inputs, 'dispatcher.queue_age', { 'dispatcher.queue_age': { yellow: 5 } }).level).toBe('yellow');
    expect(unknownRuleKeys({ 'dispatcher.queue_age': {}, 'nope.signal': {} })).toEqual(['nope.signal']);
  });

  it('the same inputs and time give the same report', () => {
    const inputs = base({ readyTasks: [{ taskId: 'o', since: ago(40 * 60) }] });
    expect(evaluate({ inputs })).toEqual(evaluate({ inputs }));
  });

  it('downward moves apply at once, upward moves need two evaluations that agree, and a first green is not recorded', () => {
    const m = createMonitor();
    const at = (min: number) => base({ readyTasks: [{ taskId: 'o', since: ago(min * 60) }] });
    const step = (min: number) => m.step(evaluate({ inputs: at(min) })).changes.filter((c) => c.id === 'dispatcher.queue_age');
    expect(step(5)).toEqual([]);
    expect(step(200)).toMatchObject([{ from: 'green', to: 'red' }]);
    expect(step(5)).toEqual([]);
    expect(step(5)).toMatchObject([{ from: 'red', to: 'green' }]);
  });
});

describe('signals that cannot be measured here never turn yellow', () => {
  it('a build without the data, a switched-off backup, too few runs and the context family stay unknown for good, and the score stays green', () => {
    const inputs = base({
      readyTasks: [],
      unplaced: [],
      inbox: [],
      openWaits: [],
      heldBackQuestions: [],
      rounds: [{ atMs: NOW.getTime(), ms: 100 }],
      traceOutbox: [],
      inconsistencies: [],
      endpointProtection: { ok: true },
      mediaConfigProblem: null,
      media: { usedBytes: 0, capBytes: 100, outsideBytes: 0, storeDownSince: null, lost: [] },
      machineIdle: [],
      changeAuthorship: { mode: 'warn', wouldRefuse: 0, registrations: 1 },
      resourceSignals: ['resources.lease_overrun', 'resources.lease_unstarted', 'resources.lease_leftover', 'resources.check_unread', 'resources.enum_check_pending', 'resources.yield_ignored', 'resources.would_end'].map((name) => ({ name, level: 'ok' as const, value: 0, reason: 'fine' })),
      backup: { lastBackupAt: null, lastRestoreTest: null, disabled: true },
      finishedRuns: [{ runId: 'a', failed: true }],
      // even if a cache said they were unknown for a day
      unknownSince: Object.fromEntries(SIGNALS.map((x) => [x.id, ago(24 * 3600)])),
    });
    const r = evaluate({ inputs });
    const by = (id: string) => signalsOf(r).find((x) => x.id === id)!;
    for (const id of ['tokens.budget_blocked', 'server.backup_freshness', 'sessions.failure_rate', 'context.base_tokens', 'context.reread_ratio']) {
      expect(by(id)).toMatchObject({ level: 'unknown', unavailable: true });
    }
    expect(r.overall.level).toBe('green');
  });

  it('the monitor does not start the one-hour clock for them, and a failed read that comes back does not flap', () => {
    const m = createMonitor();
    const t0 = evaluate({ inputs: base({ readyTasks: [{ taskId: 'o', since: ago(200 * 60) }] }) });
    expect(m.step(t0).changes.filter((c) => c.id === 'dispatcher.queue_age')).toMatchObject([{ from: null, to: 'red' }]);
    expect(Object.keys(m.unknownSince())).not.toContain('tokens.budget_blocked');
    // one failed read: the shown level stays red and nothing is recorded
    const failed = m.step(evaluate({ inputs: base({ readyTasks: null }) }));
    expect(failed.changes.filter((c) => c.id === 'dispatcher.queue_age')).toEqual([]);
    expect(failed.shown['dispatcher.queue_age']).toBe('red');
    expect(m.unknownSince()['dispatcher.queue_age']).toBeDefined();
  });
});

describe('a dispatcher that runs no round', () => {
  it('is unknown at first and yellow after an hour, because a stuck dispatcher must not look healthy', () => {
    expect(level(base({ rounds: null }), 'dispatcher.cycle_p95').level).toBe('unknown');
    const stuck = evaluate({ inputs: { ...base({ rounds: null }), unknownSince: { 'dispatcher.cycle_p95': ago(2 * 3600) } } });
    expect(signalsOf(stuck).find((x) => x.id === 'dispatcher.cycle_p95')?.level).toBe('yellow');
  });
});

describe('a read that keeps failing stays yellow', () => {
  it('stays yellow in the report one minute after the hour, and an hour later too; a read that works clears it', () => {
    const m = createMonitor();
    const t0 = Date.parse('2030-01-01T00:00:00Z');
    const run = (min: number, openWaits: Array<{ waitId: string; taskId: string; escalateAfter: string | null }> | null) => {
      const now = new Date(t0 + min * 60_000);
      const inputs = { ...base({ openWaits }), now, unknownSince: m.unknownSince() };
      const r = evaluate({ inputs });
      m.step(r);
      return signalsOf(r).find((x) => x.id === 'ledger.stalled_waits')!.level;
    };
    expect(run(0, null)).toBe('unknown');
    expect(run(30, null)).toBe('unknown');
    expect(run(61, null)).toBe('yellow');
    expect(run(62, null)).toBe('yellow');
    expect(run(120, null)).toBe('yellow');
    expect(run(121, [])).toBe('green');
    expect(run(122, null)).toBe('unknown');
  });
});

describe('percentile', () => {
  it('uses the nearest rank, and p at or below 0 gives the smallest value, never undefined', async () => {
    const { percentile } = await import('../src/signals.js');
    expect(percentile([], 95)).toBeNull();
    expect(percentile([9], 0)).toBe(9);
    expect(percentile([5, 1, 3], 0)).toBe(1);
    expect(percentile([5, 1, 3], -1)).toBe(1);
    expect(percentile([5, 1, 3], 95)).toBe(5);
  });
});

describe('ledger.change_would_refuse', () => {
  it('counts the would-refuse records of mode warn as yellow (never red), is 0 in mode on, and is unknown when the state was not read', () => {
    const lvl = (changeAuthorship: HealthInputs['changeAuthorship']) => signalsOf(evaluate({ inputs: base({ changeAuthorship }) })).find((x) => x.id === 'ledger.change_would_refuse')!;
    expect(lvl({ mode: 'warn', wouldRefuse: 0, registrations: 3 }).level).toBe('green');
    expect(lvl({ mode: 'warn', wouldRefuse: 2, registrations: 3 })).toMatchObject({ level: 'yellow', value: 2 });
    expect(lvl({ mode: 'warn', wouldRefuse: 5000000, registrations: 3 }).level).toBe('yellow');
    expect(lvl({ mode: 'on', wouldRefuse: 9, registrations: 3 }).level).toBe('green');
    expect(lvl(null).level).toBe('unknown');
  });
});

describe('ledger.held_back_questions', () => {
  const row = (over: Record<string, unknown>) => ({ askId: 'q1', taskId: 't1', toRead: true, since: ago(3600), ...over });
  it('is yellow for a question nobody read for in two hours, and for one a coordinator left for a day; never red', () => {
    const level = (rows: unknown[]) => signalsOf(evaluate({ inputs: base({ heldBackQuestions: rows as never }) })).find((s) => s.id === 'ledger.held_back_questions')!;
    expect(level([]).level).toBe('green');
    expect(level([row({})]).level).toBe('green');
    expect(level([row({ since: ago(3 * 3600) })])).toMatchObject({ level: 'yellow' });
    expect(level([row({ since: ago(90 * 3600) })]).level).toBe('yellow');
    expect(level([row({ toRead: false, since: ago(20 * 3600) })]).level).toBe('green');
    expect(level([row({ toRead: false, since: ago(25 * 3600) })]).level).toBe('yellow');
  });
});

describe('ledger.milestone_idle', () => {
  it('counts deterministic active and next idle milestones and remains unknown when unread', () => {
    const report = evaluate({ inputs: base({ milestoneIdle: [
      { milestoneId: 'P/M1', projectId: 'P', status: 'active', taskCount: 0 },
      { milestoneId: 'P/M2', projectId: 'P', status: 'next', taskCount: 0 },
    ] }) });
    expect(signalsOf(report).find((s) => s.id === 'ledger.milestone_idle')).toMatchObject({ value: 2, level: 'yellow' });
    expect(signalsOf(evaluate({ inputs: base() })).find((s) => s.id === 'ledger.milestone_idle')?.level).toBe('unknown');
  });
});

