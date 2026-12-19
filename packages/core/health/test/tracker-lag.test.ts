import { describe, expect, it } from 'vitest';
import { HealthRulesSchema, createMonitor, evaluate, signalsOf, trackerInputOf } from '@kimbiseo/health';
import type { HealthInputs } from '@kimbiseo/health';

// `tracker.sync_lag` (core 4.9): the lag of the most delayed link, and `conflict` links.

const NOW = new Date('2030-01-01T12:00:00.000Z');
const status = (over: { maxLagSec?: number; links?: Record<string, number>; reasons?: string[]; openLinks?: Array<{ id: string; taskId: string; syncState: string }> } = {}) => ({ openLinks: over.openLinks ?? [], links: { ok: 1, lagging: 0, conflict: 0, unlinked: 0, ...over.links }, maxLagSec: over.maxLagSec ?? 0, reasons: over.reasons ?? [] });
const link = (id: string, syncState: string) => ({ id, taskId: `task-${id}`, syncState });
const sig = (tracker: HealthInputs['tracker']) => signalsOf(evaluate({ inputs: { now: NOW, ...(tracker !== undefined ? { tracker } : {}) } })).find((s) => s.id === 'tracker.sync_lag')!;

describe('tracker.sync_lag', () => {
  it.each([[0, 'green'], [15 * 60, 'green'], [15 * 60 + 1, 'yellow'], [2 * 3600, 'yellow'], [2 * 3600 + 1, 'red']])('a link failing for %i s is %s', (sec, want) => {
    expect(sig(trackerInputOf(status({ maxLagSec: sec }))).level).toBe(want);
  });

  it('a link in conflict is red at once, whatever the lag, and says which link and task', () => {
    const s = sig(trackerInputOf(status({ links: { ok: 0, conflict: 1 }, openLinks: [link('fake:EXT-1', 'conflict')] })));
    expect(s.level).toBe('red');
    expect(s.reasons).toEqual(expect.arrayContaining([{ taskId: 'task-fake:EXT-1', note: 'link fake:EXT-1 is conflict' }]));
  });

  it('with the plugin off the reason names it, and the lagging links are listed with their tasks', () => {
    const s = sig(trackerInputOf(status({ maxLagSec: 20 * 60, links: { ok: 0, lagging: 2 }, reasons: ['plugin-missing'], openLinks: [link('a', 'lagging'), link('b', 'lagging')] })));
    expect(s.level).toBe('yellow');
    expect(s.reasons.map((r) => r.note)).toEqual(['plugin-missing', 'link a is lagging', 'link b is lagging']);
    expect(s.reasons.map((r) => r.taskId)).toEqual([undefined, 'task-a', 'task-b']);
  });

  it('a tracker that could not be read is unknown (never red), and a build that does not read it is unavailable', () => {
    expect(sig(null).level).toBe('unknown');
    const off = sig(undefined);
    expect(off.level).toBe('unknown');
    expect(off.unavailable).toBe(true);
  });

  it('a health.json that lowers the red threshold of tracker.plugin_missing (read through the rules schema, as the server does) cannot make it red', () => {
    const rules = HealthRulesSchema.parse(JSON.parse('{"signals":{"tracker.plugin_missing":{"yellow":0,"red":0}}}')).signals;
    const signal = signalsOf(evaluate({ inputs: { now: NOW, tracker: trackerInputOf({ ...status(), missingPlugins: ['a', 'b', 'c'] }) }, rules })).find((x) => x.id === 'tracker.plugin_missing')!;
    // the threshold is the lowered one, the level is capped by the signal's maxLevel in evaluate()
    expect(signal.thresholds).toMatchObject({ yellow: 0, red: 0 });
    expect(signal.level).toBe('yellow');
  });

  it('a status without openLinks (an older server) is unavailable, not green', () => {
    const { openLinks: _omit, ...old } = status({ links: { ok: 0, conflict: 3 }, maxLagSec: 3 * 3600 });
    expect(trackerInputOf(old)).toBeUndefined();
    const s = sig(trackerInputOf(old));
    expect(s.level).toBe('unknown');
    expect(s.unavailable).toBe(true);
  });

  it('a healthy tracker with no links is green with value 0', () => {
    const s = sig(trackerInputOf(status({ links: { ok: 0 } })));
    expect(s).toMatchObject({ level: 'green', value: 0, module: 'tracker' });
  });

  it('red is shown at once, and recovery to green is shown after two evaluations that agree (flap suppression)', () => {
    const monitor = createMonitor();
    const step = (sec: number) => monitor.step(evaluate({ inputs: { now: NOW, tracker: trackerInputOf(status({ maxLagSec: sec })) } }));
    expect(step(3 * 3600).shown['tracker.sync_lag']).toBe('red');
    expect(step(0).shown['tracker.sync_lag']).toBe('red');
    expect(step(0).shown['tracker.sync_lag']).toBe('green');
  });

  it('tracker.plugin_missing: green with none, yellow (never red) with a tracker that has no plugin, unknown when unread', () => {
    const missing = (tracker: HealthInputs['tracker']) => signalsOf(evaluate({ inputs: { now: NOW, ...(tracker !== undefined ? { tracker } : {}) } })).find((s) => s.id === 'tracker.plugin_missing')!;
    expect(missing(trackerInputOf(status())).level).toBe('green');
    const bad = missing(trackerInputOf({ ...status(), missingPlugins: ['tracker-k'] }));
    expect(bad.level).toBe('yellow');
    expect(bad.reasons).toEqual([{ note: 'no plugin is configured for the tracker tracker-k' }]);
    expect(missing(trackerInputOf({ ...status(), missingPlugins: ['a', 'b', 'c'] })).level).toBe('yellow');
    // a rule that lowers the red threshold cannot make it red
    const lowered = signalsOf(evaluate({ inputs: { now: NOW, tracker: trackerInputOf({ ...status(), missingPlugins: ['a', 'b'] }) }, rules: { 'tracker.plugin_missing': { yellow: 1, red: 1 } } })).find((s) => s.id === 'tracker.plugin_missing')!;
    expect(lowered.level).toBe('yellow');
    // links of finished tasks are not in openLinks: neither the level nor any reason comes from them
    const sync = (openLinks: Array<{ id: string; taskId: string; syncState: string }>, extra = {}) => signalsOf(evaluate({ inputs: { now: NOW, tracker: trackerInputOf({ ...status({ links: { conflict: 2, lagging: 3 }, openLinks }), ...extra }) } })).find((s) => s.id === 'tracker.sync_lag')!;
    // a finished task had a lagging and a conflict link (not listed); one open task has a lagging link: yellow, only the open one is a reason
    const lag = sync([link('open', 'lagging')], { maxLagSec: 20 * 60 });
    expect(lag.level).toBe('yellow');
    expect(lag.reasons.map((r) => r.taskId)).toEqual(['task-open']);
    expect(sync([link('open', 'conflict'), link('open2', 'lagging')], { maxLagSec: 20 * 60 })).toMatchObject({ level: 'red' });
    const quiet = sync([]);
    expect(quiet.level).toBe('green');
    expect(quiet.reasons).toEqual([]);
    expect(missing(null).level).toBe('unknown');
    expect(missing(undefined).unavailable).toBe(true);
  });
});
