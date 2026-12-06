// The matching itself, kept free of everything else so a worker thread can run it (a regular expression runs synchronously and
// cannot be stopped from the thread it runs on).

/** The payload fields of a `tracker.write` that carry content. The others (`tracker`, `externalId`, `field`) only say where it goes. */
export const CONTENT_FIELDS = ['summary', 'text', 'mapped'] as const;

/** A rule as it crosses to the worker: plain data, the regular expression as source and flags. */
export interface WireRule {
  id: string;
  source: string;
  flags: string;
  action: 'deny' | 'ask' | 'mask';
  replacement: string;
  fields: readonly string[] | null;
}

export interface WireHit {
  id: string;
  action: WireRule['action'];
  field: string;
}

export interface WireResult {
  hits: WireHit[];
  masked: Record<string, unknown> | null;
}

/** The longest field value that is judged (1 MiB, to protect memory). A longer one is denied, never cut: what was not checked does not go out. */
export const MAX_SCAN = 1_048_576;

/** What the rules say about one payload: the matching rules, and the payload with the `mask` matches replaced. */
export function evaluateWire(rules: readonly WireRule[], payload: unknown): WireResult {
  const obj = payload && typeof payload === 'object' && !Array.isArray(payload) ? (payload as Record<string, unknown>) : null;
  if (!obj) return { hits: [], masked: null };
  const hits: WireHit[] = [];
  const masked: Record<string, unknown> = { ...obj };
  let changed = false;
  for (const rule of rules) {
    const re = new RegExp(rule.source, rule.flags);
    for (const field of rule.fields ?? CONTENT_FIELDS) {
      const value = obj[field];
      if (typeof value !== 'string') continue;
      re.lastIndex = 0;
      if (!re.test(value)) continue;
      hits.push({ id: rule.id, action: rule.action, field });
      if (rule.action === 'mask') {
        const now = masked[field];
        if (typeof now === 'string') {
          re.lastIndex = 0;
          masked[field] = now.replace(re, () => rule.replacement);
          changed = true;
        }
      }
    }
  }
  return { hits, masked: changed ? masked : null };
}
