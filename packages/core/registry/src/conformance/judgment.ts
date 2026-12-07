import { JudgmentPreparedSchema, consultJudgment } from '@kimbiseo/contracts';
import type { JudgmentEngine, JudgmentInput, JudgmentPrepared, JudgmentSiteName } from '@kimbiseo/contracts';
import type { ConformanceCase } from './types.js';

export interface JudgmentKit {
  engine: JudgmentEngine;
  /** The manifest says the engine returns runs. */
  llm: boolean;
}

const SITES: JudgmentSiteName[] = ['inbox', 'thread', 'wait', 'role:supervisor'];

const sample = (site: JudgmentSiteName): JudgmentInput => ({
  site,
  persona: { name: 'Conformance', tone: 'short', identity: 'a test persona', rules: 'request only allowed actions', appended: [], sitePrompt: `the ${site} site`, allowedOps: [] },
  bundle: {
    entries: [{ id: 'e1', by: 'user', text: 'please look at this', at: '2030-01-01T00:00:00.000Z', taskId: null }],
    context: { conformance: true },
  },
  resultSchema: { type: 'object' },
});

/** Settles within the limit, whatever the engine does. */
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

/** One answer per site: a prepared value, or null when the engine rejected with an Error (a failure is allowed, the core falls back to the code default). */
async function answers(kit: JudgmentKit): Promise<Array<{ site: JudgmentSiteName; prepared: JudgmentPrepared | null }>> {
  const out: Array<{ site: JudgmentSiteName; prepared: JudgmentPrepared | null }> = [];
  for (const site of SITES) {
    const r = await within(15000, Promise.resolve().then(() => kit.engine.prepare(sample(site))));
    if (!r.ok) {
      if (r.error instanceof Error && !/did not answer/.test(r.error.message)) {
        out.push({ site, prepared: null });
        continue;
      }
      throw r.error instanceof Error ? r.error : new Error('rejected with something that is not an Error');
    }
    out.push({ site, prepared: r.value });
  }
  return out;
}

/**
 * The contract of a judgment engine (core-extensions 4.17.3). With `conformance: true` in the bundle context an engine must not
 * contact a model or any outside system: it answers with a result, or rejects.
 */
export const judgmentCases: ConformanceCase<JudgmentKit>[] = [
  {
    name: 'prepare answers every site with a run or a result in the documented shape, or rejects with an Error',
    async run(kit) {
      for (const { site, prepared } of await answers(kit)) {
        if (prepared === null) continue;
        const parsed = JudgmentPreparedSchema.safeParse(prepared);
        if (!parsed.success) throw new Error(`site ${site}: ${parsed.error.issues.map((i) => `${i.path.join('.')} ${i.message}`).join('; ')}`);
      }
    },
  },
  {
    name: 'an engine that declares llm: false returns only results',
    async run(kit) {
      if (kit.llm) return;
      for (const { site, prepared } of await answers(kit)) if (prepared && prepared.kind === 'run') throw new Error(`site ${site}: a run from an engine with llm: false`);
    },
  },
  {
    name: 'an answer or a rejection that comes after the time limit is ignored (no unhandled rejection, the caller got the timeout)',
    async run(kit) {
      const unhandled: unknown[] = [];
      const onUnhandled = (e: unknown): void => void unhandled.push(e);
      process.on('unhandledRejection', onUnhandled);
      try {
        const late = (fail: boolean): JudgmentEngine => ({
          capabilities: kit.engine.capabilities,
          prepare: async (input) => {
            await new Promise((r) => setTimeout(r, 80));
            if (fail) throw new Error('late failure');
            return kit.engine.prepare(input);
          },
        });
        for (const fail of [false, true]) {
          const out = await consultJudgment(late(fail), sample('inbox'), { timeoutMs: 10 });
          if (out.ok || out.reason !== 'timeout') throw new Error('the caller did not get a timeout');
        }
        await new Promise((r) => setTimeout(r, 200));
        if (unhandled.length > 0) throw new Error('a late answer or rejection was not handled');
      } finally {
        process.off('unhandledRejection', onUnhandled);
      }
    },
  },
  {
    name: 'prepare does not change its input',
    async run(kit) {
      const input = sample('inbox');
      const before = JSON.stringify(input);
      await within(15000, Promise.resolve().then(() => kit.engine.prepare(input)));
      if (JSON.stringify(input) !== before) throw new Error('the engine changed its input');
    },
  },
];
