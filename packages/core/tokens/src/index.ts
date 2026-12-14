import { ADOPT_UNVERSIONED, AccountConfig, SCHEMA_VERSIONS, ensureSchema, requireTaskIdColumns, TASK_ID_COLUMNS, evaluateModelPermission, tokensContract as tokensContractDef, usageCandidates, UsageReading } from '@kimbiseo/contracts';
import type { Clock, CollectionSchema, DbMigration, Handlers, IdFactory, ModulePlugin, Rec, Storage, Tx, UsageLookup } from '@kimbiseo/contracts';
import { createOutbox, iso, newId, systemClock, traceOutboxSchema } from '@kimbiseo/contracts';
import type { AccountStatus, UsageRow, tokensContract } from '@kimbiseo/contracts';
import { chooseAccount, effectiveWindow, evaluateAccount, mergeVerdict } from './decision.js';
import type { AccountVerdict, WindowRow } from './decision.js';
import { defaultPrices, priceUsage } from './prices.js';
import type { PriceTable } from './prices.js';

export { chooseAccount, effectiveWindow, evaluateAccount, mergeVerdict } from './decision.js';
export type { AccountInput, AccountVerdict, Effective, WindowRow, WindowVerdict } from './decision.js';
export { PriceTableSchema, defaultPrices, overlayPrices, priceUsage } from './prices.js';
export type { PriceTable } from './prices.js';

export const tokensSchema: CollectionSchema[] = [
  {
    name: 'accounts',
    fields: {
      provider: { type: 'string' },
      status: { type: 'string', enum: ['available', 'limited', 'disabled'] },
      observedAt: { type: 'timestamp', nullable: true },
    },
  },
  {
    name: 'windows',
    fields: {
      account: { type: 'string' },
      kind: { type: 'string' },
      source: { type: 'string' },
      usedPct: { type: 'json' },
      resetAt: { type: 'timestamp', nullable: true },
      observedAt: { type: 'timestamp' },
    },
    unique: [['account', 'kind', 'source']],
    indexes: [['account']],
  },
  {
    name: 'reservations',
    fields: {
      runKey: { type: 'string' },
      taskId: { type: 'intid', nullable: true },
      account: { type: 'string' },
      // Version 2 columns: nullable because rows of version 1 do not have them.
      provider: { type: 'string', nullable: true },
      tier: { type: 'string', nullable: true },
      estimate: { type: 'int' },
      state: { type: 'string', enum: ['held', 'settled', 'released'] },
      at: { type: 'timestamp' },
      expiresAt: { type: 'timestamp', nullable: true },
    },
    unique: [['runKey']],
    indexes: [['account']],
  },
  {
    name: 'usage',
    fields: {
      runId: { type: 'string' },
      taskId: { type: 'intid', nullable: true },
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

/**
 * 1 -> 2: reservations gain `provider`, `tier` and `expiresAt`, and `accounts` and `windows` appear (all created by
 * `define`). A reservation of version 1 was only a stub hold and has no end time, so it is released here.
 */
export const TOKENS_MIGRATIONS: ReadonlyArray<DbMigration> = [
  ADOPT_UNVERSIONED,
  {
    from: 1,
    to: 2,
    name: 'release stub reservations that have no end time',
    async run(tx) {
      for (const r of await tx.find('reservations', { where: { state: 'held', expiresAt: null }, limit: 10000 })) await tx.update('reservations', r.id as string, { state: 'released' });
    },
  },
  {
    // Task ids are integers (docs/architecture/task-ids.md); only `kim migrate task-ids` converts an existing database.
    from: 2,
    to: 3,
    name: 'task ids are integers',
    check: requireTaskIdColumns(TASK_ID_COLUMNS.tokens!),
    async run() {},
  },
];

export interface TokensOptions {
  storage: Storage;
  clock?: Clock;
  ids?: IdFactory;
  /** The account list (settings `accounts/*.json`). Without accounts every reservation is an unmeasured permit. */
  accounts?: AccountConfig[];
  /** Loaded usage readers (the registry's `usage` lookup). Without it nothing is read automatically. */
  usage?: UsageLookup;
  prices?: PriceTable;
  /** An account whose read failed or came back empty is not read again for this long during `reserve`. */
  refreshBackoffSec?: number;
}

/** The public shape of a usage row: only the contract's fields, so every transport gives the same answer. */
const row = (r: Rec): UsageRow => ({
  runId: r.runId as string,
  taskId: (r.taskId as string | null) ?? null,
  account: r.account as string,
  provider: r.provider as string,
  model: r.model as string,
  input: r.input as number,
  cachedInput: r.cachedInput as number,
  output: r.output as number,
  costUsd: (r.costUsd as number | null) ?? null,
  costBasis: r.costBasis as UsageRow['costBasis'],
  at: r.at as string,
});
const windowRow = (r: Rec): WindowRow => ({
  account: r.account as string,
  kind: r.kind as string,
  source: r.source as string,
  usedPct: r.usedPct as number,
  resetAt: (r.resetAt as string | null) ?? null,
  observedAt: r.observedAt as string,
});
const windowId = (account: string, kind: string, source: string): string => `${account}|${kind}|${source}`;
/** Normalizes any parseable time to the stored form (`Z`, milliseconds). */
const norm = (s: string): string => new Date(s).toISOString();

/** Why a reader's answer is not usable, or null when every reading is valid. `kinds` are the windows its manifest declares. */
function invalidReading(readings: unknown, kinds: readonly string[]): string | null {
  if (!Array.isArray(readings)) return 'the answer is not a list';
  for (const [i, raw] of readings.entries()) {
    const p = UsageReading.safeParse(raw);
    if (!p.success) return `reading ${i}: ${p.error.issues[0]?.path.join('.') || 'value'} is not valid`;
    const r = p.data;
    if (Number.isNaN(Date.parse(r.at))) return `reading ${i}: at is not a time`;
    if (r.resetAt !== null && Number.isNaN(Date.parse(r.resetAt))) return `reading ${i}: resetAt is not a time`;
    if (kinds.length > 0 && !kinds.includes(r.kind)) return `reading ${i}: kind is not one the plugin declares`;
  }
  return null;
}

const DEFAULT_ACCOUNT = 'default';
const DEFAULT_TTL_SEC = 3600;

/**
 * `reserve` decides with the account windows (core 4.15.16): the model permission, then each account of the provider
 * against its windows. `record` stores one usage row per run and settles the reservation. `observe` and `refresh` put
 * measurements in through one merge rule. Fail-open applies only where a window cannot be measured.
 */
export async function createTokens(opts: TokensOptions): Promise<{ handlers: Handlers<typeof tokensContract> }> {
  const { storage } = opts;
  const clock = opts.clock ?? systemClock;
  const ids = opts.ids ?? newId;
  const accounts = opts.accounts ?? [];
  const prices = opts.prices ?? defaultPrices();
  const backoffMs = (opts.refreshBackoffSec ?? 30) * 1000;
  const lastRefreshTry = new Map<string, number>();
  await storage.define(tokensSchema);
  await ensureSchema({ storage, namespace: 'tokens', migrations: TOKENS_MIGRATIONS, current: SCHEMA_VERSIONS.tokens!, appVersion: tokensContractDef.version, now: () => clock.now() });
  const outbox = createOutbox(storage, clock);

  // The account rows hold the observed state; the list itself is the settings file.
  await storage.transaction(async (tx) => {
    for (const a of accounts) {
      const status = a.enabled ? 'available' : 'disabled';
      const prev = await tx.get('accounts', a.id);
      if (!prev) await tx.insert('accounts', { id: a.id, provider: a.provider, status, observedAt: null });
      else if (prev.provider !== a.provider || prev.status !== status) await tx.update('accounts', a.id, { provider: a.provider, status });
    }
  });

  const accountById = (id: string): AccountConfig | undefined => accounts.find((a) => a.id === id);

  /** The merge rule, inside a transaction. Used by `observe` and by readers. */
  async function applyReading(tx: Tx, account: AccountConfig, r: { kind: string; usedPct: number; resetAt: string | null; source: string; at: string }): Promise<'applied' | 'older' | 'future'> {
    const now = clock.now();
    const id = windowId(account.id, r.kind, r.source);
    const stored = await tx.get('windows', id);
    const at = norm(r.at);
    const verdict = mergeVerdict({ stored: stored ? { observedAt: stored.observedAt as string } : null, at, now });
    const inputs = { account: account.id, kind: r.kind, source: r.source, usedPct: r.usedPct, at };
    if (verdict !== 'applied') {
      await outbox.record(tx, { component: 'tokens', kind: 'decision', name: 'tokens.window.ignored', actor: 'tokens', reason: verdict, inputs, outcome: 'ignored' });
      return verdict;
    }
    const body = { usedPct: r.usedPct, resetAt: r.resetAt === null ? null : norm(r.resetAt), observedAt: at };
    if (stored) await tx.update('windows', id, body);
    else await tx.insert('windows', { id, account: account.id, kind: r.kind, source: r.source, ...body });
    await tx.update('accounts', account.id, { observedAt: at });
    await outbox.record(tx, { component: 'tokens', kind: 'action', name: 'tokens.window.observed', actor: 'tokens', reason: 'applied', inputs, outcome: 'applied' });
    return 'applied';
  }

  /** Asks the reader candidates of one account. The first that returns readings is merged; the others are not asked. */
  async function readAccount(account: AccountConfig): Promise<{ reader: string | null; read: number; applied: number; reason: 'ok' | 'no-reader' | 'failed' | 'empty' }> {
    const catalog = opts.usage?.list() ?? [];
    const candidates = usageCandidates({ provider: account.provider, reader: account.usage.reader }, catalog);
    if (candidates.length === 0) return { reader: null, read: 0, applied: 0, reason: 'no-reader' };
    let failed = false;
    for (const id of candidates) {
      const reader = opts.usage?.get(id);
      if (!reader) continue;
      let readings: UsageReading[];
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        readings = await Promise.race([
          reader.readUsage({ id: account.id, provider: account.provider, options: account.usage.options }),
          new Promise<never>((_, reject) => {
            timer = setTimeout(() => reject(new Error(`no answer within ${account.usage.timeoutSec} s`)), account.usage.timeoutSec * 1000);
          }),
        ]);
      } catch (e) {
        failed = true;
        await storage.transaction((tx) =>
          outbox.record(tx, { component: 'tokens', kind: 'failure', name: 'tokens.usage.read_failed', actor: 'tokens', reason: 'read-failed', inputs: { account: account.id, reader: id }, outcome: 'unmeasured', error: { class: 'usage-read', message: (e as Error).message.slice(0, 200) } }),
        );
        continue;
      } finally {
        if (timer) clearTimeout(timer);
      }
      if (Array.isArray(readings) && readings.length === 0) continue;
      // A value the reader returns is checked like any input: a bad one is that plugin's error, not "cannot measure".
      const bad = invalidReading(readings, catalog.find((c) => c.id === id)?.windows ?? []);
      if (bad !== null) {
        failed = true;
        await storage.transaction((tx) =>
          outbox.record(tx, { component: 'tokens', kind: 'failure', name: 'tokens.usage.read_failed', actor: 'tokens', reason: 'invalid-reading', inputs: { account: account.id, reader: id }, outcome: 'skipped', error: { class: 'usage-invalid', message: bad.slice(0, 200) } }),
        );
        continue;
      }
      let applied = 0;
      await storage.transaction(async (tx) => {
        for (const r of readings as UsageReading[]) if ((await applyReading(tx, account, { kind: r.kind, usedPct: r.usedPct, resetAt: r.resetAt, source: r.source, at: r.at })) === 'applied') applied++;
      });
      return { reader: id, read: readings.length, applied, reason: 'ok' };
    }
    return { reader: null, read: 0, applied: 0, reason: failed ? 'failed' : 'empty' };
  }

  /** A remembered permit answers a replay only while its reservation is still held; after the end the command is decided again. */
  async function replayable(tx: Tx, prev: Rec | null, now: Date): Promise<unknown> {
    if (!prev) return undefined;
    const result = prev.result as { reservationId?: string | null };
    if (!result.reservationId) return undefined;
    const r = await tx.get('reservations', result.reservationId);
    if (!r) return undefined;
    // A settled reservation belongs to a run that finished: its tokens are recorded, so deciding again would count them twice.
    if (r.state === 'settled') return prev.result;
    if (r.state !== 'held' || (r.expiresAt !== null && Date.parse(r.expiresAt as string) <= now.getTime())) return undefined;
    return prev.result;
  }

  const heldOf = (rows: Rec[], account: string, now: number): number =>
    rows.filter((r) => r.account === account && r.state === 'held' && r.expiresAt !== null && Date.parse(r.expiresAt as string) > now).reduce((s, r) => s + (r.estimate as number), 0);

  const handlers: Handlers<typeof tokensContract> = {
    async reserve(req) {
      const replay = await storage.transaction(async (tx) => replayable(tx, await tx.get('commands', req.commandId), clock.now()));
      if (replay) return replay as never;

      const provider = req.provider;
      const candidates = accounts.filter((a) => a.provider === provider && a.enabled && !req.excludeAccounts.includes(a.id));

      // Read the windows that have no usable value, before the decision, so no I/O happens inside the transaction.
      for (const a of candidates) {
        const kinds = Object.keys(a.windows);
        if (kinds.length === 0) continue;
        const rows = await storage.transaction((tx) => tx.find('windows', { where: { account: a.id }, limit: 1000 }));
        const now = clock.now();
        const missing = kinds.some((k) => effectiveWindow(rows.filter((r) => r.kind === k).map(windowRow), now, a.staleAfterSec).state !== 'measured');
        const tried = lastRefreshTry.get(a.id);
        if (!missing || (tried !== undefined && now.getTime() - tried < backoffMs)) continue;
        lastRefreshTry.set(a.id, now.getTime());
        await readAccount(a);
      }

      return storage.transaction(async (tx) => {
        const now = clock.now();
        const prev = await tx.get('commands', req.commandId);
        const again = await replayable(tx, prev, now);
        if (again) return again as never;
        const at = iso(now);
        const base = { runKey: req.runKey, provider: req.provider, tier: req.tier, estimate: req.estimate };
        const finish = async (result: { allow: boolean; account: string | null; reservationId: string | null; reasonCode: string; retryAt: string | null }, name: 'tokens.reserve.allowed' | 'tokens.reserve.denied' | 'tokens.reserve.unmeasured', inputs: Record<string, unknown>) => {
          // Only a permit is remembered for replay. A refusal is decided again, because the budget moves with time.
          if (result.allow) {
            if (prev) await tx.update('commands', req.commandId, { result, at });
            else await tx.insert('commands', { id: req.commandId, result, at });
          }
          await outbox.record(tx, {
            component: 'tokens',
            kind: 'decision',
            name,
            actor: 'tokens',
            taskId: req.taskId,
            commandId: req.commandId,
            reason: result.reasonCode,
            inputs: { ...base, ...inputs },
            outcome: result.allow ? 'allow' : 'deny',
          });
          return result;
        };
        const hold = async (account: string, ttlSec: number) => {
          const body = { taskId: req.taskId, account, state: 'held', at, expiresAt: iso(new Date(now.getTime() + ttlSec * 1000)), ...base };
          // The run key is unique: a command decided again after its reservation ended reuses that row instead of adding a second one.
          const [old] = await tx.find('reservations', { where: { runKey: req.runKey }, limit: 1 });
          if (old) {
            await tx.update('reservations', old.id as string, body);
            return old.id as string;
          }
          const reservationId = ids();
          await tx.insert('reservations', { id: reservationId, ...body });
          return reservationId;
        };

        // D1: the model permission, the same function the post-run check uses.
        if (req.model !== undefined && req.allowModels) {
          const d = evaluateModelPermission(req.allowModels, { model: req.model, now, task: req.taskId, project: req.project });
          if (!d.allowed) return finish({ allow: false, account: null, reservationId: null, reasonCode: 'model-not-allowed', retryAt: d.retryAt }, 'tokens.reserve.denied', { model: req.model, why: d.reason });
        }

        // Reservations past their end do not count, and are released here.
        const held = await tx.find('reservations', { where: { state: 'held' }, limit: 5000 });
        for (const r of held) {
          if (r.expiresAt !== null && Date.parse(r.expiresAt as string) <= now.getTime()) {
            await tx.update('reservations', r.id as string, { state: 'released' });
            r.state = 'released';
          }
        }

        const ofProvider = accounts.filter((a) => a.provider === provider);
        // D2: no account for this provider in the settings: nothing can be measured.
        if (ofProvider.length === 0) {
          const reservationId = await hold(DEFAULT_ACCOUNT, DEFAULT_TTL_SEC);
          return finish({ allow: true, account: DEFAULT_ACCOUNT, reservationId, reasonCode: 'unmeasured', retryAt: null }, 'tokens.reserve.unmeasured', { why: 'no-account-configured' });
        }
        // D3
        if (candidates.length === 0) return finish({ allow: false, account: null, reservationId: null, reasonCode: 'no-account', retryAt: null }, 'tokens.reserve.denied', { why: 'all-disabled-or-excluded' });

        const verdicts: AccountVerdict[] = [];
        for (const a of candidates) {
          const rows = (await tx.find('windows', { where: { account: a.id }, limit: 1000 })).map(windowRow);
          const used = await tx.find('usage', { where: { account: a.id }, limit: 5000 });
          verdicts.push(
            evaluateAccount({
              cfg: a,
              rows,
              heldTokens: heldOf(held, a.id, now.getTime()),
              recordedSince: (observedAt) => used.filter((u) => Date.parse(u.at as string) > Date.parse(observedAt)).reduce((s, u) => s + (u.input as number) + (u.output as number), 0),
              estimate: req.estimate,
              now,
            }),
          );
        }
        const chosen = chooseAccount(verdicts);
        const summary = verdicts.map((v) => ({ account: v.account, permit: v.permit, unmeasured: v.unmeasured, headroomPct: v.headroomPct }));
        if (!chosen) {
          // D9
          const times = verdicts.map((v) => v.retryAt).filter((x): x is string => x !== null);
          const retryAt = times.length > 0 ? ([...times].sort()[0] ?? null) : null;
          return finish({ allow: false, account: null, reservationId: null, reasonCode: 'budget-exhausted', retryAt }, 'tokens.reserve.denied', { accounts: summary });
        }
        const account = accountById(chosen.account) as AccountConfig;
        const reservationId = await hold(chosen.account, account.reservationTtlSec);
        const reasonCode = chosen.unmeasured ? 'unmeasured' : 'ok';
        return finish({ allow: true, account: chosen.account, reservationId, reasonCode, retryAt: null }, chosen.unmeasured ? 'tokens.reserve.unmeasured' : 'tokens.reserve.allowed', { account: chosen.account, accounts: summary });
      });
    },

    async record(req) {
      return storage.transaction(async (tx) => {
        const prev = await tx.get('commands', req.commandId);
        if (prev) return { ok: true, recorded: false };
        if ((await tx.find('usage', { where: { runId: req.runId }, limit: 1 })).length > 0) return { ok: true, recorded: false };
        const at = iso(clock.now());
        const u = req.usage;
        let costUsd: number | null = null;
        let costBasis: 'reported' | 'priced' | 'none' = 'none';
        if (u) {
          if (u.costUsd !== undefined) {
            costUsd = u.costUsd;
            costBasis = 'reported';
          } else {
            costUsd = priceUsage(prices, req.model, u);
            costBasis = costUsd === null ? 'none' : 'priced';
          }
        }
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
          costUsd,
          costBasis,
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
          inputs: { model: req.model, usage: u, costBasis },
          outcome: u ? 'recorded' : 'no-usage',
        });
        return { ok: true, recorded: true };
      });
    },

    async release({ commandId, reservationId }) {
      return storage.transaction(async (tx) => {
        if (await tx.get('commands', commandId)) return { ok: true };
        const at = iso(clock.now());
        const r = await tx.get('reservations', reservationId);
        // A reservation that is already settled stays settled.
        if (r && r.state === 'held') {
          await tx.update('reservations', reservationId, { state: 'released' });
          await outbox.record(tx, { component: 'tokens', kind: 'action', name: 'tokens.reservation.released', actor: 'tokens', commandId, inputs: { reservationId, account: r.account }, outcome: 'released' });
        }
        await tx.insert('commands', { id: commandId, result: { ok: true }, at });
        return { ok: true };
      });
    },

    async observe(req) {
      const account = accountById(req.account);
      if (!account) return { ok: true, applied: false, reason: 'unknown-account' as const };
      const at = req.at ?? iso(clock.now());
      const verdict = await storage.transaction((tx) => applyReading(tx, account, { kind: req.kind, usedPct: req.usedPct, resetAt: req.resetAt, source: req.source, at }));
      return { ok: true, applied: verdict === 'applied', reason: verdict };
    },

    async refresh({ account }) {
      const cfg = accountById(account);
      if (!cfg) return { ok: true, reader: null, read: 0, applied: 0, reason: 'unknown-account' as const };
      lastRefreshTry.set(cfg.id, clock.now().getTime());
      const r = await readAccount(cfg);
      return { ok: r.reason === 'ok', ...r };
    },

    async usage({ runId, taskId }) {
      const where = runId ? { runId } : taskId ? { taskId } : undefined;
      const rows = await storage.transaction((tx) => tx.find('usage', { where, limit: 500 }));
      return rows.map(row);
    },

    async status({ account }) {
      const now = clock.now();
      return storage.transaction(async (tx) => {
        const held = await tx.find('reservations', { where: { state: 'held' }, limit: 5000 });
        const out: AccountStatus[] = [];
        for (const a of accounts.filter((x) => !account || x.id === account)) {
          const rows = (await tx.find('windows', { where: { account: a.id }, limit: 1000 })).map(windowRow);
          const heldTokens = heldOf(held, a.id, now.getTime());
          const used = await tx.find('usage', { where: { account: a.id }, limit: 5000 });
          const kinds = [...new Set([...Object.keys(a.windows), ...rows.map((r) => r.kind)])];
          out.push({
            account: a.id,
            provider: a.provider,
            status: a.enabled ? 'available' : 'disabled',
            ceilingPct: a.ceilingPct,
            windows: kinds.map((kind) => {
              const eff = effectiveWindow(rows.filter((r) => r.kind === kind), now, a.staleAfterSec);
              const capacity = a.windows[kind]?.capacityTokens;
              const heldPct = capacity ? (heldTokens / capacity) * 100 : 0;
              // Tokens recorded after the measurement are not in it yet, so they count here as in the decision.
              const sincePct = capacity && eff.state === 'measured' ? (used.filter((u) => Date.parse(u.at as string) > Date.parse(eff.row.observedAt)).reduce((n, u) => n + (u.input as number) + (u.output as number), 0) / capacity) * 100 : 0;
              const shown = eff.state === 'none' ? null : eff.row;
              return {
                kind,
                state: eff.state,
                usedPct: shown?.usedPct ?? null,
                resetAt: shown?.resetAt ?? null,
                source: shown?.source ?? null,
                observedAt: shown?.observedAt ?? null,
                heldPct,
                headroomPct: eff.state === 'measured' ? Math.max(0, a.ceilingPct - eff.row.usedPct - heldPct - sincePct) : null,
              };
            }),
          });
        }
        return out;
      });
    },

    async checkModels({ models, taskId, project, allowModels }) {
      const now = clock.now();
      const violations: Array<{ model: string; reason: string }> = [];
      for (const model of [...new Set(models)]) {
        const d = evaluateModelPermission(allowModels, { model, now, task: taskId, project });
        if (!d.allowed) violations.push({ model, reason: d.reason });
      }
      if (violations.length > 0) {
        await storage.transaction((tx) => outbox.record(tx, { component: 'tokens', kind: 'decision', name: 'tokens.models.refused', actor: 'tokens', taskId, reason: 'model-not-allowed', inputs: { violations }, outcome: 'refused' }));
      }
      return { violations };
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

/**
 * Tokens as a module a topology can load (`package: "@kimbiseo/tokens"`). `options.accounts` is the account list,
 * and `options.deterministic` ({ start, stepMs, idPrefix }) makes the clock and ids repeatable, for contract tests
 * across transports. A module started this way has no usage readers; the host that has a registry passes them.
 */
export const module: ModulePlugin<typeof tokensContract> = {
  contract: tokensContractDef,
  async create(ctx) {
    const o = ctx.options as { deterministic?: { start?: string; stepMs?: number; idPrefix?: string }; accounts?: unknown[] };
    let clock: Clock = ctx.clock;
    let ids: IdFactory = newId;
    if (o.deterministic) {
      let t = Date.parse(o.deterministic.start ?? '2030-01-01T00:00:00.000Z');
      const step = o.deterministic.stepMs ?? 0;
      clock = {
        now: () => {
          const d = new Date(t);
          t += step;
          return d;
        },
      };
      let n = 0;
      const prefix = o.deterministic.idPrefix ?? 'tok';
      ids = () => `${prefix}-${String(++n).padStart(4, '0')}`;
    }
    return createTokens({ storage: ctx.storage, clock, ids, accounts: (o.accounts ?? []).map((a) => AccountConfig.parse(a)) });
  },
};
