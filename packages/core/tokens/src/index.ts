import { ADOPT_UNVERSIONED, SCHEMA_VERSIONS, ensureSchema, tokensContract as tokensContractDef } from '@kimbiseo/contracts';
import type { Clock, CollectionSchema, Handlers, IdFactory, Rec, Storage } from '@kimbiseo/contracts';
import { createOutbox, iso, newId, systemClock, traceOutboxSchema } from '@kimbiseo/contracts';
import type { UsageRow, tokensContract } from '@kimbiseo/contracts';


export const tokensSchema: CollectionSchema[] = [
  {
    name: 'reservations',
    fields: {
      runKey: { type: 'string' },
      taskId: { type: 'string', nullable: true },
      account: { type: 'string' },
      estimate: { type: 'int' },
      state: { type: 'string', enum: ['held', 'settled', 'released'] },
      at: { type: 'timestamp' },
    },
    unique: [['runKey']],
  },
  {
    name: 'usage',
    fields: {
      runId: { type: 'string' },
      taskId: { type: 'string', nullable: true },
      account: { type: 'string' },
      provider: { type: 'string' },
      model: { type: 'string' },
      input: { type: 'int' },
      cachedInput: { type: 'int' },
      output: { type: 'int' },
      costUsd: { type: 'json', nullable: true },
      costBasis: { type: 'string', enum: ['reported', 'priced', 'none'] },
      at: { type: 'timestamp' },
    },
    unique: [['runId']],
    indexes: [['taskId']],
  },
  { name: 'commands', fields: { result: { type: 'json' }, at: { type: 'timestamp' } } },
  traceOutboxSchema,
];

export interface TokensOptions {
  storage: Storage;
  clock?: Clock;
  ids?: IdFactory;
}

const row = (r: Rec): UsageRow => ({ ...(r as unknown as UsageRow), costUsd: (r.costUsd as number | null) ?? null });

/**
 * First slice: `reserve` always allows (budget decisions arrive with the budget milestone) but keeps the
 * real contract shape, writes a reservation row and a trace decision. `record` stores one usage row per run.
 */
export async function createTokens(opts: TokensOptions): Promise<{ handlers: Handlers<typeof tokensContract> }> {
  const { storage } = opts;
  const clock = opts.clock ?? systemClock;
  const ids = opts.ids ?? newId;
  await storage.define(tokensSchema);
  await ensureSchema({ storage: storage, namespace: 'tokens', migrations: [ADOPT_UNVERSIONED], current: SCHEMA_VERSIONS.tokens!, appVersion: tokensContractDef.version, now: () => clock.now() });
  const outbox = createOutbox(storage, clock);

  const handlers: Handlers<typeof tokensContract> = {
    async reserve(req) {
      return storage.transaction(async (tx) => {
        const prev = await tx.get('commands', req.commandId);
        if (prev) return prev.result as never;
        const at = iso(clock.now());
        const reservationId = ids();
        await tx.insert('reservations', { id: reservationId, runKey: req.runKey, taskId: req.taskId, account: 'default', estimate: req.estimate, state: 'held', at });
        const result = { allow: true, account: 'default', reservationId, reasonCode: 'stub-allow', retryAt: null };
        await tx.insert('commands', { id: req.commandId, result, at });
        await outbox.record(tx, {
          component: 'tokens',
          kind: 'decision',
          name: 'tokens.reserve.allowed',
          actor: 'tokens',
          taskId: req.taskId,
          commandId: req.commandId,
          reason: 'stub-allow',
          inputs: { runKey: req.runKey, provider: req.provider, tier: req.tier, estimate: req.estimate },
          outcome: 'allow',
        });
        return result;
      });
    },

    async record(req) {
      return storage.transaction(async (tx) => {
        const prev = await tx.get('commands', req.commandId);
        if (prev) return { ok: true, recorded: false };
        if ((await tx.find('usage', { where: { runId: req.runId }, limit: 1 })).length > 0) return { ok: true, recorded: false };
        const at = iso(clock.now());
        const u = req.usage;
        await tx.insert('usage', {
          id: ids(),
          runId: req.runId,
          taskId: req.taskId,
          account: req.account,
          provider: req.provider,
          model: req.model,
          input: u?.input ?? 0,
          cachedInput: u?.cachedInput ?? 0,
          output: u?.output ?? 0,
          costUsd: u?.costUsd ?? null,
          costBasis: u ? (u.costUsd !== undefined ? 'reported' : 'priced') : 'none',
          at,
        });
        if (req.reservationId) await tx.update('reservations', req.reservationId, { state: 'settled' });
        await tx.insert('commands', { id: req.commandId, result: { ok: true, recorded: true }, at });
        await outbox.record(tx, {
          component: 'tokens',
          kind: 'action',
          name: 'tokens.usage.recorded',
          actor: 'tokens',
          taskId: req.taskId,
          runId: req.runId,
          commandId: req.commandId,
          inputs: { model: req.model, usage: u },
          outcome: u ? 'recorded' : 'no-usage',
        });
        return { ok: true, recorded: true };
      });
    },

    async release({ commandId, reservationId }) {
      return storage.transaction(async (tx) => {
        if (await tx.get('commands', commandId)) return { ok: true };
        const at = iso(clock.now());
        await tx.update('reservations', reservationId, { state: 'released' });
        await tx.insert('commands', { id: commandId, result: { ok: true }, at });
        return { ok: true };
      });
    },

    async usage({ runId, taskId }) {
      const where = runId ? { runId } : taskId ? { taskId } : undefined;
      const rows = await storage.transaction((tx) => tx.find('usage', { where, limit: 500 }));
      return rows.map(row);
    },

    async traceOutbox({ afterSeq, limit }) {
      return (await outbox.read(afterSeq, limit)) as never;
    },
    async traceAck({ uptoSeq }) {
      return { removed: await outbox.ack(uptoSeq) };
    },
  };
  return { handlers };
}
