import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { parseTaskId } from '@kimbiseo/contracts';
import type { ContractClient, HealthReport, HealthScoreSignal, Logger, ledgerContract } from '@kimbiseo/contracts';
import { DISK_RECOVER_GIB, parseDiskKey, signalsOf } from '@kimbiseo/health';
import type { LevelChange } from '@kimbiseo/health';
import { makeTranslate } from './notifier.js';
import type { Translate } from './notifier.js';

// The disk alert (core-extensions 4.15.15): ONE thread comment on a configured task when a drive of a machine first drops below its threshold, and no repeat
// until the drive has recovered. The measured value and its level are derived (core 4.9); the only thing kept here is `lowSince`, which exists to suppress repeats
// and never decides a level. Code decides everything: no model is called, and the user only edits the thresholds (`health.json`) and the target task (`notify.json`).

type Ledger = ContractClient<typeof ledgerContract>;

interface AlertState {
  version: 1;
  /** Per disk id: since when an alert stands (set after a successful post, cleared by a recovered sample). */
  lowSince: Record<string, string>;
  /** Per disk id: the command id of a post that is not confirmed yet, so a retry (also after a restart) writes nothing twice. */
  attempt: Record<string, string>;
}

const empty = (): AlertState => ({ version: 1, lowSince: {}, attempt: {} });

function readState(file: string): AlertState {
  try {
    const s = JSON.parse(readFileSync(file, 'utf8')) as Partial<AlertState>;
    const rec = (v: unknown): Record<string, string> => Object.fromEntries(Object.entries((v ?? {}) as Record<string, unknown>).filter((e): e is [string, string] => typeof e[1] === 'string'));
    if (s && s.version === 1) return { version: 1, lowSince: rec(s.lowSince), attempt: rec(s.attempt) };
  } catch {
    // no state yet, or an unreadable one: it starts empty (at worst one more alert, never a lost one)
  }
  return empty();
}

function writeState(file: string, s: AlertState): void {
  const tmp = `${file}.tmp`;
  writeFileSync(tmp, JSON.stringify(s));
  renameSync(tmp, file);
}

/** What `notify.json` says about the alerts: the target task (`diskAlert.taskId`: `2003`, `"2003"` or `"#2003"`), and whether a `diskAlert` entry exists that names no valid task. */
export function readDiskAlertSetting(file: string): { taskId: string | undefined; invalid: boolean } {
  if (!existsSync(file)) return { taskId: undefined, invalid: false };
  try {
    const raw = JSON.parse(readFileSync(file, 'utf8').replace(/^\uFEFF/, '')) as { diskAlert?: { taskId?: unknown } };
    if (raw?.diskAlert === undefined || raw.diskAlert === null) return { taskId: undefined, invalid: false };
    const id = raw.diskAlert.taskId;
    const text = typeof id === 'number' ? String(id) : id;
    const taskId = typeof text === 'string' ? (parseTaskId(text.trim()) ?? undefined) : undefined;
    return { taskId, invalid: taskId === undefined };
  } catch {
    // the file is there but not readable JSON: the alerts are off, and that is said (once)
    return { taskId: undefined, invalid: true };
  }
}

/** The task that gets the alerts. Absent or malformed: none, and nothing is posted. */
export function loadDiskAlertTask(file: string): string | undefined {
  return readDiskAlertSetting(file).taskId;
}

const kst = (iso: string): string => `${new Date(Date.parse(iso) + 9 * 3_600_000).toISOString().slice(0, 16).replace('T', ' ')} KST`;
const gib = (n: number): string => `${Math.round(n * 10) / 10} GiB`;

/**
 * The text of the one comment. The English keys are the default; the owner's wording (Korean) is a `messages/*.json` file of the settings folder, which
 * the public repository does not hold. A placeholder is `{name}`.
 */
export function diskAlertText(s: Pick<HealthScoreSignal, 'id' | 'value' | 'level' | 'thresholds' | 'sampledAt'>, t: Translate = makeTranslate({})): string {
  const k = parseDiskKey(s.id) as { machine: string; drive: string };
  const red = s.level === 'red';
  return [
    t(red ? 'Low disk space: {machine} {drive}: {free} free, below the red limit of {limit}.' : 'Low disk space: {machine} {drive}: {free} free, below the yellow limit of {limit}.', { machine: k.machine, drive: k.drive, free: gib(s.value as number), limit: gib(red ? s.thresholds.red : s.thresholds.yellow) }),
    t('Measured at {time}.', { time: s.sampledAt ? kst(s.sampledAt) : '-' }),
    t('Builds may fail because the disk is full.'),
    t('No further alert until it recovers.'),
  ].join('\n');
}

export interface DiskAlerter {
  /** One health evaluation: clears recovered drives, then posts for a drive that dropped (or whose post has not succeeded yet). Never throws. */
  step(report: HealthReport, changes: LevelChange[]): Promise<void>;
}

export function createDiskAlerter(o: { ledger: Pick<Ledger, 'addThread'>; stateFile: string; settingsFile: string; logger: Pick<Logger, 'warn' | 'info'>; t?: Translate; now?: () => Date }): DiskAlerter {
  const { ledger, stateFile, settingsFile, logger } = o;
  const now = o.now ?? ((): Date => new Date());
  // A drive whose post failed or had no target yet: tried again at the next evaluation while it stays low (the level change itself is seen only once).
  const waiting = new Set<string>();
  // A failed post is logged once per drive until it succeeds or the drive recovers (a missing target task would otherwise log every minute).
  const warned = new Set<string>();
  let warnedSetting = false;
  return {
    async step(report, changes) {
      try {
        const disks = signalsOf(report).filter((s) => parseDiskKey(s.id) !== null);
        if (disks.length === 0 && changes.length === 0) return;
        const state = readState(stateFile);
        let dirty = false;
        for (const s of disks) {
          // A recovered sample clears the suppression, with no post. It reads the sample itself, not the level, so a gap in the samples keeps it.
          if (s.value !== null && s.value >= Math.max(s.thresholds.yellow, s.thresholds.red) + DISK_RECOVER_GIB && (state.lowSince[s.id] !== undefined || state.attempt[s.id] !== undefined)) {
            delete state.lowSince[s.id];
            delete state.attempt[s.id];
            waiting.delete(s.id);
            warned.delete(s.id);
            dirty = true;
          }
        }
        for (const c of changes) if (parseDiskKey(c.id) !== null && (c.to === 'yellow' || c.to === 'red')) waiting.add(c.id);
        // Eligibility is the current state, not the one-time level change: any drive that is low now and has no alert standing is owed one (the monitor reports a
        // drop once, and not at all when the drive was only briefly green). `changes` is only a hint.
        for (const s of disks) if ((s.level === 'yellow' || s.level === 'red') && state.lowSince[s.id] === undefined) waiting.add(s.id);
        // An outstanding attempt is on disk: after a restart it is posted again (same command id) while the drive is still low.
        for (const id of Object.keys(state.attempt)) waiting.add(id);
        const setting = readDiskAlertSetting(settingsFile);
        const taskId = setting.taskId;
        if (setting.invalid && !warnedSetting) logger.warn('diskAlert in notify.json names no valid task, so no disk alert is posted', { event: 'health.disk_alert.bad_task' });
        warnedSetting = setting.invalid;
        for (const id of [...waiting]) {
          const s = disks.find((d) => d.id === id);
          if (!s || state.lowSince[id] !== undefined || (s.level !== 'yellow' && s.level !== 'red')) {
            // Gone, already alerted, or no longer low (unknown gap, or back to green before the post): nothing to say now.
            if (!s || s.level === 'green' || state.lowSince[id] !== undefined) waiting.delete(id);
            continue;
          }
          if (!taskId) continue;
          const commandId = state.attempt[id] ?? `disk-alert:${id}:${now().toISOString()}`;
          if (state.attempt[id] === undefined) {
            state.attempt[id] = commandId;
            writeState(stateFile, state);
          }
          let ok = false;
          try {
            const r = await ledger.addThread({ commandId, taskId, by: 'server', kind: 'comment', text: diskAlertText(s, o.t), runId: null, ref: null });
            ok = r.ok === true;
            if (!ok && !warned.has(id)) logger.warn('the disk alert could not be posted', { event: 'health.disk_alert.post_failed', signal: id, reason: (r as { reason?: string }).reason ?? 'refused' });
          } catch (e) {
            if (!warned.has(id)) logger.warn('the disk alert could not be posted', { event: 'health.disk_alert.post_failed', signal: id, error: (e as Error).message.slice(0, 200) });
          }
          if (!ok) {
            warned.add(id);
            continue;
          }
          warned.delete(id);
          state.lowSince[id] = now().toISOString();
          delete state.attempt[id];
          waiting.delete(id);
          dirty = true;
          logger.info('a disk alert was posted', { event: 'health.disk_alert.posted', signal: id, taskId });
        }
        if (dirty) writeState(stateFile, state);
      } catch (e) {
        logger.warn('the disk alert step failed', { event: 'health.disk_alert.failed', error: (e as Error).message.slice(0, 200) });
      }
    },
  };
}
