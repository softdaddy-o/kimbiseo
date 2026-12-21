import { DISK_FREE_OP } from '@kimbiseo/contracts';
import type { DiskFreeDrive } from '@kimbiseo/contracts';
import { DISK_PREFIX, diskKey, parseDiskKey } from '@kimbiseo/health';
import type { HealthRules } from '@kimbiseo/health';
import type { Host } from '@kimbiseo/host';

// The disk of the machine the server runs on is not measured here: disk-local.ts does it with no link. This file serves the linked machines only.
// STOPGAP — cause: the resident runner (resident-runner.md) is not built, so the server has no sanctioned way to measure another machine's disk.
// Why the root fix is late: the runner is a large unit sequenced in the KimBiseo roadmap behind the current assignees units. Removal condition: delete this op
// and collector when the runner sends disk signals for the machine. Owning task: #2003.
//
// Every 15 minutes, for each machine that has an ssh link and at least one disk threshold in `health.json`, the server asks the link for the op `disk-free`
// (one light read-only query) and puts each drive's free GiB into `health.external` with the source `link-ssh-stopgap`. A failed measurement puts nothing:
// the old sample ages out and the signal becomes `unknown` (silent), never red.

export const STOPGAP_SOURCE = 'link-ssh-stopgap';
const SSH_LINK_PLUGIN = 'link-ssh';
const GIB = 1024 ** 3;
const CALL_TIMEOUT_SEC = 60;

export interface DiskCollector {
  /** One pass over the machines now. Never throws. */
  runOnce(): Promise<void>;
  /** Stops the timers and waits for a pass that is running. */
  stop(): Promise<void>;
}

/** The machines that this pass measures: an ssh link and a threshold under `machine.disk_free_gib:<machine>:` in `health.json`. */
export function machinesToMeasure(host: Pick<Host, 'machineLinks'>, rules: HealthRules): string[] {
  const withRules = new Set(Object.keys(rules).filter((k) => k.startsWith(DISK_PREFIX)).map((k) => parseDiskKey(k)?.machine).filter((m): m is string => m !== undefined));
  return [...host.machineLinks].filter(([id, l]) => l.plugin === SSH_LINK_PLUGIN && withRules.has(id)).map(([id]) => id);
}

export function startDiskCollector(o: { host: Pick<Host, 'machineLinks' | 'healthExternal' | 'logger'>; rules: () => HealthRules; intervalMs: number; firstDelayMs?: number; now?: () => Date }): DiskCollector {
  const { host } = o;
  const now = o.now ?? ((): Date => new Date());
  let running: Promise<void> = Promise.resolve();
  let busy = false;
  const failing = new Set<string>();

  async function pass(): Promise<void> {
    for (const machine of machinesToMeasure(host, o.rules())) {
      const entry = host.machineLinks.get(machine);
      if (!entry) continue;
      try {
        const r = await entry.link.exec(DISK_FREE_OP, {}, { timeoutSec: CALL_TIMEOUT_SEC });
        const drives = (r.result as { drives?: DiskFreeDrive[] } | null)?.drives;
        if (r.exitCode !== 0 || r.timedOut || !Array.isArray(drives)) throw new Error('the machine gave no disk list');
        const at = now().toISOString();
        let stored = 0;
        for (const d of drives) {
          if (typeof d !== 'object' || d === null || typeof d.drive !== 'string' || typeof d.freeBytes !== 'number') continue;
          const gib = d.freeBytes / GIB;
          if (!Number.isFinite(gib) || gib < 0) continue;
          try {
            await host.healthExternal.put({ id: diskKey(machine, d.drive), value: Math.round(gib * 100) / 100, at, source: STOPGAP_SOURCE });
            stored++;
          } catch {
            // one drive that does not pass the intake leaves the stored value as it was
          }
        }
        if (stored > 0) failing.delete(machine);
      } catch (e) {
        // Silent by design: nothing is put, the sample ages out. One log line per streak of failures.
        if (!failing.has(machine)) host.logger.warn('the disk of a linked machine could not be measured', { event: 'health.disk_collect.failed', machine, error: (e as Error).message.slice(0, 200) });
        failing.add(machine);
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
    // The first pass comes soon after the start, so a restart does not leave the samples to age out for a whole interval.
    const first = setTimeout(() => void runOnce(), o.firstDelayMs ?? 30_000);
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
