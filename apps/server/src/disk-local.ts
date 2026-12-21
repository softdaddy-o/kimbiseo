import { statfs } from 'node:fs/promises';
import { DISK_PREFIX, diskKey, parseDiskKey } from '@kimbiseo/health';
import type { HealthRules } from '@kimbiseo/health';
import type { Host } from '@kimbiseo/host';

// The disk of the machine this server runs on, measured by the server itself (no link, no stopgap): every few minutes the free GiB of each drive that has a threshold under
// `machine.disk_free_gib:<machine>:<drive>` in `health.json` goes into `health.external` with the source `server-local`. The id of the local machine is `pc` in the health keys.
// A drive that cannot be read puts nothing: the old sample ages out and the signal becomes `unknown` (silent), never red. The ssh collector (disk-collector.ts) stays for the linked
// machines until the resident runner sends their disks.

export const LOCAL_SOURCE = 'server-local';
export const LOCAL_MACHINE = 'pc';
const GIB = 1024 ** 3;

export interface LocalDiskMeter {
  runOnce(): Promise<void>;
  stop(): Promise<void>;
}

/** The drives of the machine that `health.json` has a threshold for. */
export function drivesToMeasure(rules: HealthRules, machine: string): string[] {
  return Object.keys(rules)
    .filter((k) => k.startsWith(DISK_PREFIX))
    .map((k) => parseDiskKey(k))
    .filter((p): p is NonNullable<typeof p> => p != null && p.machine === machine)
    .map((p) => p.drive);
}

const defaultPath = (drive: string): string | null => (process.platform === 'win32' ? `${drive}:\\` : null);

export function startLocalDiskMeter(o: {
  host: Pick<Host, 'healthExternal' | 'logger'>;
  rules: () => HealthRules;
  intervalMs: number;
  firstDelayMs?: number;
  machine?: string;
  now?: () => Date;
  /** Test seams: the path of a drive and the file-system call. */
  pathOf?: (drive: string) => string | null;
  statfs?: (path: string) => Promise<{ bavail: number | bigint; bsize: number | bigint }>;
}): LocalDiskMeter {
  const { host } = o;
  const machine = o.machine ?? LOCAL_MACHINE;
  const now = o.now ?? ((): Date => new Date());
  const pathOf = o.pathOf ?? defaultPath;
  const read = o.statfs ?? ((p: string) => statfs(p));
  const failing = new Set<string>();
  let busy = false;
  let running: Promise<void> = Promise.resolve();

  async function pass(): Promise<void> {
    for (const drive of drivesToMeasure(o.rules(), machine)) {
      const path = pathOf(drive);
      if (path === null) continue;
      try {
        const s = await read(path);
        const gib = (Number(s.bavail) * Number(s.bsize)) / GIB;
        if (!Number.isFinite(gib) || gib < 0) throw new Error('the drive gave no free size');
        await host.healthExternal.put({ id: diskKey(machine, drive), value: Math.round(gib * 100) / 100, at: now().toISOString(), source: LOCAL_SOURCE });
        failing.delete(drive);
      } catch (e) {
        if (!failing.has(drive)) host.logger.warn('a local drive could not be measured', { event: 'health.disk_local.failed', machine, drive, error: (e as Error).message.slice(0, 200) });
        failing.add(drive);
      }
    }
  }

  const runOnce = async (): Promise<void> => {
    if (busy) return;
    busy = true;
    running = pass()
      .catch(() => undefined)
      .finally(() => {
        busy = false;
      });
    await running;
  };

  const timers: NodeJS.Timeout[] = [];
  if (o.intervalMs > 0) {
    const first = setTimeout(() => void runOnce(), o.firstDelayMs ?? 5_000);
    const every = setInterval(() => void runOnce(), o.intervalMs);
    first.unref();
    every.unref();
    timers.push(first, every);
  }
  return {
    runOnce,
    async stop() {
      for (const t of timers) {
        clearTimeout(t);
        clearInterval(t);
      }
      await running;
    },
  };
}
