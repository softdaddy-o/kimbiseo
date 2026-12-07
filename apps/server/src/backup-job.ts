import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FORMAT_VERSIONS } from '@kimbiseo/contracts';
import { backupConfigFolder, lastBackupTime, pruneBackups, restoreBackup } from '@kimbiseo/host';
import type { Host } from '@kimbiseo/host';

const MIN = 60_000;
const DAY = 24 * 60 * MIN;

export interface BackupJobOptions {
  host: Host;
  /** The time the server started; the first backup is made `firstDelayMs` later when there is none yet. */
  startedAtMs?: number;
  firstDelayMs?: number;
  /** Test hooks. */
  now?: () => Date;
  everyMs?: number;
  restoreTestEveryMs?: number;
}

export interface BackupJob {
  /** Makes a backup (and prunes, and starts a restore test) when one is due. Cheap when nothing is due. */
  tick(): Promise<void>;
  /** Resolves when a restore test that was started is finished. */
  idle(): Promise<void>;
}

/** The last restore test, kept next to the backups. */
export interface RestoreTestRecord {
  formatVersion: number;
  at: string;
  ok: boolean;
  backup: string;
  reason: string | null;
}

export const restoreTestFile = (target: string): string => join(target, 'restore-test.json');

export function readRestoreTest(target: string): RestoreTestRecord | null {
  try {
    const doc = JSON.parse(readFileSync(restoreTestFile(target), 'utf8')) as RestoreTestRecord;
    return typeof doc.formatVersion === 'number' && doc.formatVersion <= FORMAT_VERSIONS.restoreTest ? doc : null;
  } catch {
    return null;
  }
}

/**
 * The server's backup duty (core 4.20): an hourly backup through its own open database, retention of 24 hourly and 14 daily,
 * and a weekly restore of the newest backup into a scratch folder. A failure is a log line with an `event` name; the server keeps running.
 */
export function createBackupJob(o: BackupJobOptions): BackupJob {
  const { host } = o;
  const now = o.now ?? (() => new Date());
  const startedAt = o.startedAtMs ?? now().getTime();
  const target = host.config.backup?.target ?? join(host.home, 'backups');
  const everyMs = o.everyMs ?? (host.config.backup?.everyMinutes ?? 60) * MIN;
  const testEveryMs = o.restoreTestEveryMs ?? (host.config.backup?.restoreTestEveryDays ?? 7) * DAY;
  const firstDelay = o.firstDelayMs ?? MIN;
  let lastAttempt = 0;
  let testing: Promise<void> | null = null;
  let running = false;

  async function restoreTest(): Promise<void> {
    const backups = existsSync(target) ? readdirSync(target).filter((n) => /^kimbiseo-\d{8}T\d{9}Z$/.test(n)).sort() : [];
    const newest = backups[backups.length - 1];
    if (!newest) return;
    const record: RestoreTestRecord = { formatVersion: FORMAT_VERSIONS.restoreTest, at: now().toISOString(), ok: false, backup: newest, reason: null };
    if (host.config.dataDir) {
      host.logger.warn('restore test skipped: dataDir is set, so a scratch restore would collide with the real data', { event: 'server.backup.restore_test', ok: null, skipped: true });
      return;
    }
    const scratch = mkdtempSync(join(tmpdir(), 'kb-restore-test-'));
    try {
      const env = { ...process.env };
      delete env.KIMBISEO_CONFIG_DIR;
      delete env.KIMBISEO_HOME;
      const r = await restoreBackup({ home: scratch, from: join(target, newest), env });
      record.ok = true;
      host.logger.info('restore test passed', { event: 'server.backup.restore_test', ok: true, backup: newest, configFiles: r.configFiles });
    } catch (e) {
      record.reason = (e as Error).message;
      host.logger.error('restore test FAILED: the newest backup cannot be restored', { event: 'server.backup.restore_test', ok: false, backup: newest, error: record.reason });
    } finally {
      rmSync(scratch, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    }
    writeFileSync(restoreTestFile(target), JSON.stringify(record, null, 2));
  }

  let lastConfigCheck = 0;
  /** Settings-only backup: on every change and once a day, at most one check a minute. */
  function configTick(t: Date): void {
    if (t.getTime() - lastConfigCheck < MIN) return;
    lastConfigCheck = t.getTime();
    try {
      const r = backupConfigFolder(host.configDir, target, t);
      if (r.written) host.logger.info('settings backup written', { event: 'server.backup.config_written', reason: r.reason, file: r.written, removed: r.removed.length });
    } catch (e) {
      host.logger.error('settings backup FAILED', { event: 'server.backup.failed', error: (e as Error).message });
    }
  }

  async function tick(): Promise<void> {
    if (everyMs <= 0 || running) return;
    const t = now();
    configTick(t);
    const last = lastBackupTime(target);
    const due = last ? t.getTime() - last.getTime() >= everyMs : t.getTime() - startedAt >= firstDelay;
    // After a failed attempt wait a while before trying again, so a full disk is not retried every round.
    if (due && t.getTime() - lastAttempt >= Math.min(everyMs, 5 * MIN)) {
      running = true;
      lastAttempt = t.getTime();
      try {
        const r = await host.backup({ to: target, now });
        const removed = pruneBackups(target, t);
        if (removed.length > 0) host.logger.info('old backups removed', { event: 'server.backup.pruned', removed: removed.length });
        for (const w of r.warnings) host.logger.warn(w, { event: 'server.backup.warning' });
      } catch (e) {
        host.logger.error('backup FAILED', { event: 'server.backup.failed', error: (e as Error).message });
      } finally {
        running = false;
      }
    }
    if (testEveryMs > 0 && !testing && lastBackupTime(target)) {
      const prev = readRestoreTest(target);
      if (!prev || t.getTime() - Date.parse(prev.at) >= testEveryMs) {
        testing = restoreTest()
          .catch((e) => host.logger.error('restore test FAILED', { event: 'server.backup.restore_test', ok: false, error: (e as Error).message }))
          .finally(() => {
            testing = null;
          });
      }
    }
  }

  return { tick, idle: async () => void (await testing) };
}
