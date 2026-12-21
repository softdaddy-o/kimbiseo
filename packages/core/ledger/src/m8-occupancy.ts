/** M8 occupancy/wait/result state contracts. The ledger is the sole writer. */
export const OCCUPANCY_STATES = ['requested', 'granted', 'active', 'idle', 'released', 'expired'] as const;
export type OccupancyState = (typeof OCCUPANCY_STATES)[number];

export const WAIT_STATES = ['open', 'resolved', 'expired', 'cancelled'] as const;
export type WaitState = (typeof WAIT_STATES)[number];

export const RESULT_STATES = ['arrived', 'reported'] as const;
export type ResultState = (typeof RESULT_STATES)[number];

export interface OccupancyRecord {
  id: string;
  taskId: string;
  resource: string;
  holder: string;
  state: OccupancyState;
  evidenceRef: string | null;
  leaseUntil: string | null;
  releasedAt: string | null;
}

export interface WaitRecord {
  id: string;
  taskId: string;
  kind: string;
  condition: string;
  resolver: string;
  deadline: string | null;
  onExpire: 'expire' | 'cancel' | 'hold';
  state: WaitState;
}

export interface ResultArrivalRecord {
  taskId: string;
  artifactId: string;
  arrivedAt: string;
  reportedAt: string | null;
  state: ResultState;
}

const transitions: Record<OccupancyState, readonly OccupancyState[]> = {
  requested: ['granted', 'expired'],
  granted: ['active', 'expired'],
  active: ['idle', 'released', 'expired'],
  idle: ['released', 'expired'],
  released: [],
  expired: [],
};

export function canOccupancyTransition(from: OccupancyState, to: OccupancyState): boolean {
  return (transitions[from] ?? []).includes(to);
}

export function canWaitTransition(from: WaitState, to: WaitState): boolean {
  if (from !== 'open') return false;
  return to === 'resolved' || to === 'expired' || to === 'cancelled';
}

export function canResultTransition(from: ResultState, to: ResultState): boolean {
  return from === 'arrived' && to === 'reported';
}

