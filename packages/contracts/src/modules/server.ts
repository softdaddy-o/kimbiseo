import { z } from 'zod';
import { defineContract } from '../contract.js';
import { CredentialKind, PrincipalKind } from '../principal.js';
import { MEDIA_CHUNK_BYTES } from '../media.js';
import { MediaRefusal, MediaStatus } from './ledger.js';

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

/** The time the report is built for (an ISO time); without it the time of the request. It lets a caller ask for the same report twice. */
export const OverviewSort = z.enum(['activity', 'running', 'tag']);
export type OverviewSort = z.infer<typeof OverviewSort>;

const ReportAt = z.string().min(1).max(40).optional();

/** A report document. Its fields are fixed by docs/architecture/reports.md and built by the code of `kim report`; the contract names only what every document has. */
export const ReportDocument = z.object({ schema: z.string(), at: z.string(), partial: z.boolean(), warnings: z.array(z.object({ source: z.string(), message: z.string() })) }).catchall(z.unknown());
export type ReportDocument = z.infer<typeof ReportDocument>;

/** A fixed sentence of a card as its key (`OwnerCardSay`). */
const Say = z.object({ key: z.string(), vals: z.record(z.string(), z.union([z.string(), z.object({ at: z.string() }), z.object({ is: z.string() })])).optional() });
/** The owner cards of the open items of the owner (docs/architecture/owner-card.md 6b): one card per item id, derived on read by the code of the CLI (`readOwnerCards`), so the web draws the rows that `kim todo show` prints and nothing else. */
export const OwnerCardsDocument = z.object({
  cards: z.record(
    z.string(),
    z.object({
      kind: z.enum(['decide', 'review', 'submit', 'act', 'spec']),
      rows: z.array(z.object({ key: z.string(), label: z.string(), labelWords: Say.optional(), text: z.string().optional(), fixed: z.literal(true).optional(), words: z.union([Say, z.array(Say)]).optional(), list: z.array(z.string()).optional(), parts: z.array(z.object({ head: z.string(), link: z.string().optional(), words: Say.optional(), notes: z.array(z.object({ word: z.string(), text: z.string(), words: Say.optional(), link: z.string().optional() })) })).optional() })),
      answerWith: z.array(z.string()),
      missing: z.array(z.string()),
    }),
  ),
  /** Sources that could not be read; a card whose source is missing says so in its `Missing` row. */
  notes: z.array(z.object({ source: z.string(), message: z.string() })),
});
export type OwnerCardsDocument = z.infer<typeof OwnerCardsDocument>;

/** What may be attached as a report (docs/architecture/reports.md, section 7): the formats and the size limit. */
export const REPORT_FORMATS = ['md', 'txt', 'html'] as const;
/** Below the 1 MiB body of the http entrance even when every line break and quote of a text is escaped, so one limit holds on every entrance. */
export const REPORT_MAX_BYTES = 500_000;
/**
 * The limit of an html report: it carries its screenshots inside itself as data: images, which a text report does not. One setting, kept apart from the limit of the other formats.
 * The body of the one call that carries it (`reportAttach`) is allowed to be as large as its worst case: every byte of the limit written as a six-byte JSON escape.
 */
export const REPORT_HTML_MAX_BYTES = 5_000_000;
export const REPORT_ATTACH_BODY_MAX_BYTES = REPORT_HTML_MAX_BYTES * 6 + 65_536;
/** The size limit of a report of this format (`REPORT_FORMATS`). */
export function reportMaxBytes(format: (typeof REPORT_FORMATS)[number]): number {
  return format === 'html' ? REPORT_HTML_MAX_BYTES : REPORT_MAX_BYTES;
}

/** The refusals of `reportAttach` and `reportDocument`: a name for each, so a caller can tell the cause. */
const ReportAttachRefusal = z.enum(['no-such-task', 'bad-name', 'bad-format', 'empty', 'too-large', 'not-text', 'write-failed', 'register-failed']);
const ReportReadRefusal = z.enum(['not-found', 'not-a-report', 'unopenable', 'missing-file', 'too-large']);

export const MediaUploadStep = z.union([
  z.object({ done: z.literal(false), uploadId: z.string(), received: z.number().int() }),
  z.object({
    done: z.literal(true),
    result: z.union([
      z.object({ ok: z.literal(true), artifactId: z.string(), path: z.string(), bytes: z.number().int(), hash: z.string(), mime: z.string(), title: z.string() }),
      MediaRefusal.extend({ object: z.string().optional() }),
    ]),
  }),
]);
export type MediaUploadStep = z.infer<typeof MediaUploadStep>;

export const MediaUsage = MediaStatus.extend({ storeReachable: z.boolean() });
export type MediaUsage = z.infer<typeof MediaUsage>;

/** The module the resident server itself implements: control and metrics, never task data. */
export const serverContract = defineContract({
  module: 'server',
  version: '1.5.0',
  commands: {
    /** Asks for a round soon (a client just wrote something). Harmless to repeat. */
    wake: { req: z.object({}).default({}), res: z.object({ ok: z.literal(true) }), naturallyIdempotent: true },
    reloadConfig: { req: z.object({ commandId: z.string() }), res: z.object({ ok: z.literal(true), changed: z.boolean(), active: z.number().int(), inactive: z.number().int(), resources: z.number().int() }) },
    /**
     * Attaches a document to a task as a report (docs/architecture/reports.md, section 7): the server stores the file under `reports/<task>/` of its home and
     * registers one artifact of kind `report` (path `report:<task>/<name>`, hash, meta title/format/bytes/name). The same name and content attach once
     * (the answer says `duplicate`); the same name with other content is stored under a name that ends in the first 8 characters of the hash. No task state changes.
     */
    reportAttach: {
      req: z.object({ commandId: z.string(), taskId: z.string().min(1), name: z.string().min(1).max(200), title: z.string().max(200).optional(), content: z.string().max(REPORT_HTML_MAX_BYTES), runId: z.string().nullable().default(null) }),
      res: z.union([z.object({ ok: z.literal(true), artifactId: z.string(), path: z.string(), hash: z.string(), bytes: z.number().int(), format: z.enum(REPORT_FORMATS), title: z.string(), duplicate: z.boolean() }), z.object({ ok: z.literal(false), reason: ReportAttachRefusal })]),
    },
    /**
     * Attaches a picture or clip to a task (media.md section 5) over a connection that carries no raw stream: the caller opens its own file, announces size
     * and hash here and sends the bytes with `mediaUploadChunk`. The server never opens a path a caller names. `done`: there is nothing more to send.
     */
    mediaUploadStart: {
      req: z.object({ commandId: z.string(), taskId: z.string().min(1), name: z.string().min(1).max(255), title: z.string().max(200).optional(), capturedBy: z.string().min(1).max(200).optional(), runId: z.string().nullable().default(null), bytes: z.number().int().nonnegative(), hash: z.string().max(64) }),
      res: MediaUploadStep,
    },
    /** The next chunk, base64; `offset` is what was sent before it. Only the principal that started the upload may send. */
    mediaUploadChunk: {
      req: z.object({ commandId: z.string(), uploadId: z.string().min(1), offset: z.number().int().nonnegative(), data: z.string().min(1).max(Math.ceil(MEDIA_CHUNK_BYTES / 3) * 4) }),
      res: MediaUploadStep,
    },
    /** `media.delete`: the object is deleted from its store. The owner or a coordinator. */
    mediaDelete: {
      req: z.object({ commandId: z.string(), artifactId: z.string().min(1) }),
      res: z.union([z.object({ ok: z.literal(true), artifactId: z.string() }), MediaRefusal.extend({ object: z.string().optional() })]),
    },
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
    /** What `kim media usage` shows: the ledger's figures with the store's, and whether the store answered. `null`: the store could not be opened at all. */
    mediaUsage: { req: z.object({}).default({}), res: z.object({ usage: MediaUsage.nullable(), problem: z.string().nullable() }) },
    /** The principal this connection is, as the server sees it. */
    whoami: { req: z.object({}).default({}), res: z.object({ principal: z.string(), kind: PrincipalKind, proven: z.boolean() }) },
    /**
     * The owner reports of `kim report` (docs/architecture/reports.md), built by the server with the same code the command runs: the answer is the document of
     * `kim report progress --json` (schema `kim.report.progress/2`). `limit` and `projects` are the options of the command.
     */
    reportProgress: { req: z.object({ at: ReportAt, limit: z.number().int().min(1).max(9999).optional(), projects: z.number().int().min(1).max(9999).optional() }).default({}), res: ReportDocument },
    /** The document of `kim report away --json` (schema `kim.report.away/1`). `since` is the text of `--since` (an ISO time with a zone, a date, or a time of day); without it the window starts at the last input of the owner. */
    reportAway: { req: z.object({ at: ReportAt, since: z.string().min(1).max(40).optional(), limit: z.number().int().min(1).max(9999).optional() }).default({}), res: ReportDocument },
    /** The document of `kim overview --json` (schema `kim.overview/1`, docs/architecture/overview-page.md). `company`: only company work, by the groups that `overview.json` of this server names. */
    overview: { req: z.object({ at: ReportAt, company: z.boolean().default(false), tag: z.string().optional(), sort: OverviewSort.optional() }).default({ company: false }), res: ReportDocument },
    /** The owner cards of the open items of the owner, by item id (owner-card.md 6b); read-only, built on read. */
    ownerCards: { req: z.object({}).default({}), res: OwnerCardsDocument },
    /**
     * The text of one report of a task (section 7 of reports.md). The server opens the file only when it lies inside `reports/<task>/` of its home and is a plain file;
     * `hashOk` is false when the file changed after it was attached.
     */
    reportDocument: {
      req: z.object({ taskId: z.string().min(1), artifactId: z.string().min(1) }),
      res: z.union([
        z.object({ ok: z.literal(true), artifactId: z.string(), taskId: z.string(), name: z.string(), title: z.string(), format: z.enum(REPORT_FORMATS), bytes: z.number().int(), hash: z.string(), hashOk: z.boolean(), registeredAt: z.string(), by: z.string().nullable(), text: z.string() }),
        z.object({ ok: z.literal(false), reason: ReportReadRefusal }),
      ]),
    },
    /** The credentials without their hashes. Read by the user only; others see their own issued ones. */
    credentials: {
      req: z.object({}).default({}),
      res: z.array(z.object({ id: z.string(), kind: CredentialKind, subject: z.string(), issuedBy: z.string(), issuedAt: z.string(), expiresAt: z.string().nullable(), revokedAt: z.string().nullable() })),
    },
  },
});
