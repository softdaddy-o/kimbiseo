import { z } from 'zod';
import { defineContract } from '../contract.js';
import { CredentialKind, PrincipalKind } from '../principal.js';

/** What the resident server reports about itself (`kim status`, health checks, the upgrade check). */
export const ServerInfo = z.object({
  pid: z.number().int(),
  version: z.string(),
  startedAt: z.string(),
  home: z.string(),
  /** Rounds run since start, and how many of them threw. */
  rounds: z.number().int(),
  roundErrors: z.number().int(),
  lastRoundAt: z.string().nullable(),
  lastRoundMs: z.number().nullable(),
  /** 95th percentile of the last 200 round durations; null before the first round. */
  roundP95Ms: z.number().nullable(),
  lastRoundError: z.string().nullable(),
  /** True while the server accepts no new runs (a manual upgrade is in progress). */
  draining: z.boolean(),
});
export type ServerInfo = z.infer<typeof ServerInfo>;

/** The module the resident server itself implements: control and metrics, never task data. */
export const serverContract = defineContract({
  module: 'server',
  version: '1.1.0',
  commands: {
    /** Asks for a round soon (a client just wrote something). Harmless to repeat. */
    wake: { req: z.object({}).default({}), res: z.object({ ok: z.literal(true) }), naturallyIdempotent: true },
    /** Stops starting new runs; running runs keep going and a new server re-attaches to them. */
    drain: { req: z.object({ commandId: z.string() }), res: z.object({ ok: z.literal(true) }) },
    /** Stops the server after the current round. Running runs are not killed. */
    stop: { req: z.object({ commandId: z.string() }), res: z.object({ ok: z.literal(true) }) },
    /**
     * Issues a credential (caller-identity.md): `user` and `coordinator` only by the user, `session` by the user or a coordinator,
     * `worker` only by the server itself. The token is in this answer only; the server keeps its hash.
     */
    issueCredential: {
      req: z.object({ commandId: z.string(), kind: CredentialKind, subject: z.string().optional(), ttlMin: z.number().int().min(1).nullable().default(null) }),
      res: z.union([z.object({ ok: z.literal(true), id: z.string(), token: z.string(), principal: z.string(), expiresAt: z.string().nullable() }), z.object({ ok: z.literal(false), refusal: z.enum(['not-allowed', 'bad-subject']) })]),
    },
    /** Revokes a credential: the user any, an issuer its own. */
    revokeCredential: {
      req: z.object({ commandId: z.string(), id: z.string().min(1) }),
      res: z.union([z.object({ ok: z.literal(true) }), z.object({ ok: z.literal(false), refusal: z.enum(['not-found', 'not-allowed']) })]),
    },
  },
  queries: {
    info: { req: z.object({}).default({}), res: ServerInfo },
    /** The principal this connection is, as the server sees it. */
    whoami: { req: z.object({}).default({}), res: z.object({ principal: z.string(), kind: PrincipalKind, proven: z.boolean() }) },
    /** The credentials without their hashes. Read by the user only; others see their own issued ones. */
    credentials: {
      req: z.object({}).default({}),
      res: z.array(z.object({ id: z.string(), kind: CredentialKind, subject: z.string(), issuedBy: z.string(), issuedAt: z.string(), expiresAt: z.string().nullable(), revokedAt: z.string().nullable() })),
    },
  },
});
