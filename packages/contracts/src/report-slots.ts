/** The part of a report artifact the grouping reads. */
export interface ReportLike { id: string; hash: string; registeredAt: string; meta?: unknown }

/**
 * One current report per name (docs/architecture/reports.md): reports of the same file name (without the `-<hash>` suffix an attach adds) or the same title are
 * versions of one report. Derived only; every version stays stored. Newest first, the first version of each group is the current one.
 * The function is self-contained because the web page runs its source text.
 */
export function reportSlots<T extends ReportLike>(reports: readonly T[]): Array<{ current: T; earlier: T[] }> {
  const rows = reports.slice().sort((a, b) => Date.parse(b.registeredAt || '') - Date.parse(a.registeredAt || '') || String(b.id).localeCompare(String(a.id)));
  const slots: Array<{ current: T; earlier: T[] }> = [];
  const byKey = new Map<string, { current: T; earlier: T[] }>();
  for (const r of rows) {
    const meta = (r.meta && typeof r.meta === 'object' ? r.meta : {}) as { name?: unknown; title?: unknown };
    const keys: string[] = [];
    if (typeof meta.name === 'string') {
      let name = meta.name.toLowerCase();
      for (const n of [24, 8]) name = name.split('-' + String(r.hash).slice(0, n).toLowerCase() + '.').join('.');
      keys.push('n:' + name);
    }
    if (typeof meta.title === 'string' && meta.title.trim() !== '') keys.push('t:' + meta.title.trim().toLowerCase());
    const found = [...new Set(keys.map((k) => byKey.get(k)).filter((s): s is { current: T; earlier: T[] } => s !== undefined))];
    let slot = found[0];
    if (!slot) slots.push((slot = { current: r, earlier: [] }));
    else {
      // A report that shares a key with two groups makes them one. The groups were opened newest first, so the first keeps its current.
      found.sort((a, b) => slots.indexOf(a) - slots.indexOf(b));
      slot = found[0]!;
      for (const other of found.slice(1)) {
        slot.earlier.push(other.current, ...other.earlier);
        slots.splice(slots.indexOf(other), 1);
        for (const [k, v] of byKey) if (v === other) byKey.set(k, slot);
      }
      slot.earlier.push(r);
    }
    for (const k of keys) byKey.set(k, slot);
  }
  return slots;
}
