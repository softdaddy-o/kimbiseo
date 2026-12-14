// R9 supersede family. Kept apart from decisions.ts, whose functions read fields only (G4): the family is read from the
// request id, which callers write by the convention <task>-<purpose>-<n>[-<suffix>].

/**
 * R9 supersede family of a request id: the id without its last segment of digits only (`k7-stone-1-bin` and
 * `k7-stone-2-bin` are one family, `k7-pp-2-bin` is another). An id with no such segment, and a JSON-list id of an
 * imported request, is its own family. Subagents of one session share the session id, so only a retry of the same
 * request (same family) closes the older one; requests of other families wait side by side.
 */
export function requestFamily(requestKey: string): string {
  if (requestKey.startsWith('[')) return requestKey;
  const parts = requestKey.split('-');
  for (let i = parts.length - 1; i > 0; i--) {
    if (/^\d+$/.test(parts[i]!)) return [...parts.slice(0, i), ...parts.slice(i + 1)].join('-');
  }
  return requestKey;
}

/** R9: a new request supersedes an older waiting one of the same work item and session only when both are of one family. */
export function supersedes(newKey: string, oldKey: string): boolean {
  return newKey !== oldKey && requestFamily(newKey) === requestFamily(oldKey);
}
