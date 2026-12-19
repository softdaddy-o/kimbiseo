// `kim grant reclaim`: what the owner may do for each reading of the holder (resource-liveness.md 7b). Pure.
// idle, gone: the owner's decision goes ahead. alive: needs --confirm-alive. unknown: the reading could not be made (no observation, an inactive or missing
// resource, a failed read), so nothing ends by itself: it needs --confirm-unknown. A granted lease with no reading at all counts as unknown.

export type Reading = 'alive' | 'idle' | 'gone' | 'unknown';

export interface GateInput {
  /** One entry per granted lease of the request, `null` for a lease the resource view did not show. */
  readings: ReadonlyArray<Reading | null>;
  confirmAlive: boolean;
  confirmUnknown: boolean;
}

export type GateResult = { go: true } | { go: false; reason: 'alive' | 'unknown' };

export function reclaimGate(i: GateInput): GateResult {
  const rs = i.readings.map((r) => r ?? 'unknown');
  if (rs.includes('alive') && !i.confirmAlive) return { go: false, reason: 'alive' };
  if (rs.includes('unknown') && !i.confirmUnknown) return { go: false, reason: 'unknown' };
  return { go: true };
}
