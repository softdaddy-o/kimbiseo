import { mkdtempSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { client, ledgerContract, nullLogger } from '@kimbiseo/contracts';
import type { JudgmentEngine, JudgmentInput, Storage } from '@kimbiseo/contracts';
import { createDispatcher } from '@kimbiseo/dispatcher';
import { auditAdapter } from '@kimbiseo/host';
import { createLedger } from '@kimbiseo/ledger';
import { resourcesSchema } from '@kimbiseo/resources';
import { sessionsSchema } from '@kimbiseo/sessions';
import { createInprocTransport, createTestStorage, fixedClock, removeDirPatiently } from '@kimbiseo/sdk/testing';

describe('the audit on a real ledger (2168)', () => {
  let storage: Storage;
  let dir: string;
  const clock = fixedClock('2030-01-01T00:00:00.000Z', 1);
  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), 'kb-audit-'));
    storage = await createTestStorage({ id: 's', options: {}, clock, logger: nullLogger });
    await storage.namespace('sessions').define(sessionsSchema);
    await storage.namespace('resources').define(resourcesSchema);
  });
  afterEach(async () => {
    await storage.close();
    await removeDirPatiently(dir);
  });

  async function world(answer: (input: JudgmentInput) => Array<Record<string, unknown> & { op: string }>) {
    const transport = createInprocTransport({ validateResponses: true });
    transport.mount(ledgerContract, (await createLedger({ storage: storage.namespace('ledger'), clock })).handlers);
    const ledger = client(ledgerContract, transport);
    const asked: JudgmentInput[] = [];
    const engine: JudgmentEngine = {
      capabilities: { llm: false },
      prepare: async (input) => {
        asked.push(input);
        return { kind: 'result', result: { summary: 'looked', actions: answer(input) } };
      },
    };
    const adapter = auditAdapter({ storage: (ns) => storage.namespace(ns), ledger, file: join(dir, 'audit.md') });
    const d = await createDispatcher({
      storage: storage.namespace('dispatcher'),
      ledger,
      sessions: { active: async () => [], get: async () => null } as never,
      tokens: {} as never,
      providers: () => [],
      profiles: { judgment: { model: 'm', timeoutSec: 60, prefer: ['fake'] } } as never,
      workDir: dir,
      clock,
      acceptNew: () => false,
      audit: adapter,
      judgment: { engines: () => ({ get: () => engine, list: () => [{ id: 'fake', llm: false }] }), sandboxDir: dir, minGapSec: 0 },
    });
    const created = await ledger.create({ commandId: 'c1', title: 'Fix the sync', body: { prompt: 'x' }, lane: 'normal', actor: 'user', ack: 'auto', project: null, origin: 'local', state: 'ready' });
    if (!created.ok) throw new Error('not created');
    const audits = () => asked.filter((i) => i.site === 'audit');
    /** The rounds just after the next half hour, when the facts are collected. */
    const nextSlot = async () => {
      const at = clock.now().getTime();
      await rounds(1_800_000 - (at % 1_800_000) + 1000);
    };
    const rounds = async (ms: number) => {
      clock.advance(ms);
      await d.tick();
      await d.judgmentIdle();
      await d.tick();
      await d.judgmentIdle();
    };
    return { ledger, d, adapter, id: created.id, audits, rounds, nextSlot };
  }

  it('a check that the user adds to audit.md is asked, recorded and told without a change of code, and closes when it is removed', async () => {
    const w = await world((input) => ((input.bundle.context.checks as string[]).includes('Ready work') ? [{ op: 'finding', check: 'Ready work', subject: { kind: 'task', id: '1' }, severity: 'info', who: 'worker', reason: 'it is ready', next: 'start it' }] : []));
    await w.nextSlot();
    await w.nextSlot();
    expect(w.audits()).toHaveLength(1);
    expect(w.audits()[0]!.persona.sitePrompt).toContain('Site audit');
    expect((await w.d.handlers.audit({}, undefined as never)).findings).toEqual([]);

    writeFileSync(join(dir, 'audit.md'), '## Ready work\nEvery task that is ready.\n');
    expect(await w.d.handlers.auditRun({ commandId: 'r1', actor: 'session:x' }, undefined as never)).toMatchObject({ ok: false, reason: 'not-owner' });
    expect(await w.d.handlers.auditRun({ commandId: 'r2', actor: 'user' }, undefined as never)).toMatchObject({ ok: true });
    await w.rounds(1000);
    const now = await w.d.handlers.audit({}, undefined as never);
    expect(now).toMatchObject({ enabled: true, instruction: { source: 'file', checks: ['Ready work'] }, lastRound: { summary: 'looked', opened: 1 }, findings: [{ check: 'Ready work', taskId: w.id, state: 'open' }] });
    expect((await w.ledger.thread({ taskId: w.id })).filter((e) => e.by === 'audit').map((e) => e.text)).toEqual([`[audit:info] Ready work: it is ready -> start it (task ${w.id})`]);
    // The records are on the audit's own task, which nobody is asked to do.
    const own = (await w.ledger.find({ states: ['backlog'] })).filter((t) => t.title === 'Operational audit findings');
    expect(own).toHaveLength(1);
    expect((await w.ledger.artifactsList({ taskId: own[0]!.id, limit: 100 })).map((a) => a.path).sort()).toEqual(['audit-finding', 'audit-round', 'audit-round']);
    expect(await w.ledger.artifactsList({ taskId: w.id, limit: 100 })).toEqual([]);

    writeFileSync(join(dir, 'audit.md'), '## Something else\nx\n');
    await w.nextSlot();
    expect((await w.d.handlers.audit({}, undefined as never)).findings).toEqual([expect.objectContaining({ state: 'resolved', note: 'check-removed' })]);
  });

  it('an answer that names something the facts do not hold is recorded nowhere, and the audit waits after two failed runs', async () => {
    const w = await world(() => [{ op: 'finding', check: 'Task stands still', subject: { kind: 'task', id: '999' }, severity: 'info', who: 'worker', reason: 'r', next: 'n' }]);
    for (let i = 0; i < 5; i++) await w.nextSlot();
    expect(w.audits().length).toBe(4); // two runs of two tries each
    expect(await w.d.handlers.audit({}, undefined as never)).toMatchObject({ lastRound: null, lastFailure: { why: expect.stringContaining('subject must be') }, findings: [] });
  });

  it('a settings file that cannot be read, and a store that cannot be read, end the round', async () => {
    const w = await world(() => []);
    expect(await w.adapter.instruction()).toBeNull();
    mkdirSync(join(dir, 'audit.md'));
    await expect(w.adapter.instruction()).rejects.toThrow();
    const broken = auditAdapter({ storage: (ns) => (ns === 'resources' ? ({ transaction: async () => { throw new Error('no read'); } } as never) : storage.namespace(ns)), ledger: w.ledger, file: 'x' });
    await expect(broken.load()).rejects.toThrow('no read');
  });
});
