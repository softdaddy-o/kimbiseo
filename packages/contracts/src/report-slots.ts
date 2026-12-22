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
    let slot = keys.map((k) => byKey.get(k)).find((s) => s !== undefined);
    if (slot) slot.earlier.push(r);
    else {
      slot = { current: r, earlier: [] };
      slots.push(slot);
    }
    for (const k of keys) byKey.set(k, slot);
  }
  return slots;
}
