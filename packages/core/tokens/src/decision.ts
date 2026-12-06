import type { AccountConfig } from '@kimbiseo/contracts';

// The budget decision of `tokens.reserve` (core 4.15.16). Everything here is a pure function of its inputs,
// so the decision table in test/fixtures/decision-table.json can run every row through it.

/** One stored measurement: a row per (account, kind, source). */
export interface WindowRow {
  account: string;
  kind: string;
  source: string;
  usedPct: number;
  resetAt: string | null;
  observedAt: string;
}

export type Effective = { state: 'measured' | 'bound' | 'stale' | 'reset'; row: WindowRow } | { state: 'none' };

const ms = (s: string): number => Date.parse(s);

/**
 * The value the decision uses for one (account, kind): the newest row that is neither stale nor past its reset
 * time; on a tie the larger `usedPct`. When no row is usable the state says why:
 * - `bound`: every row is stale but at least one has a reset time still ahead. Usage only grows inside a window, so the
 *   largest such value is a lower bound of the real one and the decision may use it conservatively;
 * - `reset`: the newest row is past its reset time; `stale`: stale and no reset time to tell; `none`: no row.
 */
export function effectiveWindow(rows: readonly WindowRow[], now: Date, staleAfterSec: number): Effective {
  if (rows.length === 0) return { state: 'none' };
  const t = now.getTime();
  const usable = rows.filter((r) => t - ms(r.observedAt) <= staleAfterSec * 1000 && (r.resetAt === null || ms(r.resetAt) > t));
  const order = (a: WindowRow, b: WindowRow): number => ms(b.observedAt) - ms(a.observedAt) || b.usedPct - a.usedPct;
  if (usable.length > 0) return { state: 'measured', row: [...usable].sort(order)[0] as WindowRow };
  const ahead = rows.filter((r) => r.resetAt !== null && ms(r.resetAt) > t);
  if (ahead.length > 0) return { state: 'bound', row: [...ahead].sort((a, b) => b.usedPct - a.usedPct || ms(b.observedAt) - ms(a.observedAt))[0] as WindowRow };
  const newest = [...rows].sort(order)[0] as WindowRow;
  return { state: newest.resetAt !== null && ms(newest.resetAt) <= t ? 'reset' : 'stale', row: newest };
}

export interface MergeInput {
  stored: Pick<WindowRow, 'observedAt'> | null;
  at: string;
  now: Date;
}

/** The merge rule for a reading (from a reader or from `observe`): newer than the stored row of its key, and not from the future. */
export function mergeVerdict(i: MergeInput): 'applied' | 'older' | 'future' {
  if (ms(i.at) > i.now.getTime() + 60_000) return 'future';
  if (i.stored && ms(i.stored.observedAt) >= ms(i.at)) return 'older';
  return 'applied';
}

export interface AccountInput {
  cfg: Pick<AccountConfig, 'id' | 'windows' | 'ceilingPct' | 'staleAfterSec'>;
  rows: readonly WindowRow[];
  /** Tokens held by reservations that have not expired. */
  heldTokens: number;
  /** For a window: tokens recorded after its newest measurement (the measurement does not contain them yet). */
  recordedSince(observedAt: string): number;
  estimate: number;
  now: Date;
}

export interface WindowVerdict {
  kind: string;
  state: Effective['state'];
  usedPct: number | null;
  /** The window as a percent after this reservation (a lower bound for `bound`). Null when there is no value to use. */
  projectedPct: number | null;
  /** `ceilingPct` minus the projection, never below 0. Null when not measured. */
  headroomPct: number | null;
  permit: boolean;
  retryAt: string | null;
}

export interface AccountVerdict {
  account: string;
  permit: boolean;
  /** True when at least one window could not be measured (the permit is a fail-open one). */
  unmeasured: boolean;
  retryAt: string | null;
  /** Smallest headroom over the measured windows (null when none is measured). */
  headroomPct: number | null;
  windows: WindowVerdict[];
}

const pct = (tokens: number, capacity: number): number => (tokens / capacity) * 100;

/** Rows D4 to D7 of the decision table for one account. */
export function evaluateAccount(i: AccountInput): AccountVerdict {
  const kinds = Object.keys(i.cfg.windows);
  const windows: WindowVerdict[] = kinds.map((kind) => {
    const capacity = (i.cfg.windows[kind] as { capacityTokens: number }).capacityTokens;
    const eff = effectiveWindow(
      i.rows.filter((r) => r.kind === kind),
      i.now,
      i.cfg.staleAfterSec,
    );
    if (eff.state !== 'measured' && eff.state !== 'bound') return { kind, state: eff.state, usedPct: null, projectedPct: null, headroomPct: null, permit: true, retryAt: null };
    const projected = eff.row.usedPct + pct(i.heldTokens + i.recordedSince(eff.row.observedAt) + i.estimate, capacity);
    const permit = projected <= i.cfg.ceilingPct;
    return {
      kind,
      state: eff.state,
      usedPct: eff.row.usedPct,
      projectedPct: projected,
      // A lower bound says nothing about the room left, so a bound never ranks as a measured account.
      headroomPct: eff.state === 'bound' ? null : Math.max(0, i.cfg.ceilingPct - projected),
      permit,
      retryAt: permit ? null : eff.row.resetAt,
    };
  });
  const refused = windows.filter((w) => !w.permit);
  const measured = windows.filter((w) => w.state === 'measured');
  const times = refused.map((w) => w.retryAt).filter((x): x is string => x !== null);
  return {
    account: i.cfg.id,
    permit: refused.length === 0,
    unmeasured: windows.length === 0 || windows.some((w) => w.state !== 'measured'),
    retryAt: times.length > 0 ? ([...times].sort((a, b) => ms(b) - ms(a))[0] ?? null) : null,
    headroomPct: measured.length > 0 ? Math.min(...measured.map((w) => w.headroomPct as number)) : null,
    windows,
  };
}

/** Row D8: among the accounts that permit, a measured one beats an unmeasured one, then the larger headroom, then settings order. */
export function chooseAccount(verdicts: readonly AccountVerdict[]): AccountVerdict | null {
  const ok = verdicts.filter((v) => v.permit);
  if (ok.length === 0) return null;
  const rank = (v: AccountVerdict): [number, number] => [v.headroomPct === null ? 1 : 0, -(v.headroomPct ?? 0)];
  let best = ok[0] as AccountVerdict;
  for (const v of ok.slice(1)) {
    const [a1, a2] = rank(v);
    const [b1, b2] = rank(best);
    if (a1 < b1 || (a1 === b1 && a2 < b2)) best = v;
  }
  return best;
}
