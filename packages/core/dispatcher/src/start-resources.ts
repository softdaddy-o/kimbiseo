/**
 * The resources one automatic start must hold together (docs/architecture/occupancy-v2.md 1.1). Pure: no I/O.
 * A decision function, not a stored field.
 */

/** `options.resource` first, then each non-empty string of `options.busyOn` (exact ids), without repeats. Without `options.resource` the set is empty (busyOn is read only with it). */
export function startResourceSet(options: Record<string, unknown> | null | undefined): string[] {
  const first = typeof options?.resource === 'string' && options.resource !== '' ? options.resource : null;
  if (first === null) return [];
  const more = Array.isArray(options?.busyOn) ? (options!.busyOn as unknown[]).filter((x): x is string => typeof x === 'string' && x !== '') : [];
  return [...new Set([first, ...more])];
}

/** N2: an id that no active resource defines would be refused for good by `resources.request` (`unknown-resource`), so it is found before a run is made. */
export function validateStartResourceSet(ids: readonly string[], definedActive: ReadonlySet<string>): { ok: true } | { ok: false; bad: string[] } {
  const bad = ids.filter((id) => !definedActive.has(id));
  return bad.length === 0 ? { ok: true } : { ok: false, bad };
}
