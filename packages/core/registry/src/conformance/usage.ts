import { UsageReading } from '@kimbiseo/contracts';
import type { UsageReader } from '@kimbiseo/contracts';
import type { ConformanceCase } from './types.js';

export interface UsageKit {
  reader: UsageReader;
  providers: string[];
  windows: string[];
}

const probe = (kit: UsageKit) => ({ id: 'conformance', provider: kit.providers[0] as string, options: { conformance: true } });

/** Settles within the limit, whatever the reader does. */
function within<T>(ms: number, p: Promise<T>): Promise<{ ok: true; value: T } | { ok: false; error: unknown }> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve({ ok: false, error: new Error(`did not answer within ${ms} ms`) }), ms);
    p.then(
      (value) => {
        clearTimeout(timer);
        resolve({ ok: true, value });
      },
      (error: unknown) => {
        clearTimeout(timer);
        resolve({ ok: false, error });
      },
    );
  });
}

/**
 * The contract of a usage reader (core 4.15.16). With the option `conformance: true` a reader must not contact any
 * real account: it answers with no readings or rejects. A rejection is allowed (it means "cannot measure").
 */
export const usageCases: ConformanceCase<UsageKit>[] = [
  {
    name: 'readUsage returns valid readings or rejects with an Error',
    async run(kit) {
      const r = await within(15000, Promise.resolve(kit.reader.readUsage(probe(kit))));
      if (!r.ok) {
        if (r.error instanceof Error && !/did not answer/.test(r.error.message)) return;
        throw r.error instanceof Error ? r.error : new Error('rejected with something that is not an Error');
      }
      if (!Array.isArray(r.value)) throw new Error('readUsage must return an array');
      for (const x of r.value) {
        const parsed = UsageReading.safeParse(x);
        if (!parsed.success) throw new Error(`invalid reading: ${parsed.error.issues.map((i) => `${i.path.join('.')} ${i.message}`).join('; ')}`);
      }
    },
  },
  {
    name: 'readings use only the window kinds the manifest declares',
    async run(kit) {
      if (kit.windows.length === 0) return;
      const r = await within(15000, Promise.resolve(kit.reader.readUsage(probe(kit))));
      if (!r.ok) return;
      for (const x of r.value) if (!kit.windows.includes(x.kind)) throw new Error(`reading kind "${x.kind}" is not in the manifest windows`);
    },
  },
  {
    name: 'the manifest lists at least one provider',
    async run(kit) {
      if (kit.providers.length === 0) throw new Error('providers is empty');
    },
  },
];
