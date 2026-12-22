// Media on tasks (docs/architecture/media.md): the meta of a `media` artifact, the `media-store` slot, the key rules every store
// applies, and the settings of `config/media.json`. The state transitions are ledger commands (modules/ledger.ts).
import { z } from 'zod';
import type { PluginContext } from './provider.js';

/** Allowed content (decided on the bytes), with the extensions a name may carry for each. */
export const MEDIA_TYPES = {
  'video/mp4': ['mp4', 'm4v'],
  'video/webm': ['webm'],
  'image/gif': ['gif'],
  'image/png': ['png'],
  'image/jpeg': ['jpg', 'jpeg'],
  'image/webp': ['webp'],
} as const;
export type MediaMime = keyof typeof MEDIA_TYPES;
export const MediaMimeSchema = z.enum(Object.keys(MEDIA_TYPES) as [MediaMime, ...MediaMime[]]);

/** `aborted` is the row of an upload that did not end: the storage has no row delete, so it stays and no reader is shown it. */
export const MediaState = z.enum(['pending', 'stored', 'evicting', 'evicted', 'deleted', 'aborted']);
export type MediaState = z.infer<typeof MediaState>;

export const MediaMeta = z.object({
  title: z.string(),
  name: z.string(),
  mime: MediaMimeSchema,
  bytes: z.number().int().positive(),
  by: z.string(),
  capturedBy: z.string().max(64),
  durationSec: z.number().nonnegative().optional(),
  width: z.number().int().positive().optional(),
  height: z.number().int().positive().optional(),
  state: MediaState,
  pinned: z.boolean(),
  /** The hash the client announced at the reserve; `hash` of the artifact is set at the commit. */
  announcedHash: z.string(),
  evictedAt: z.string().optional(),
  /** The object was removed by something outside KimBiseo. */
  lost: z.boolean().optional(),
  /** While `evicting`: whether the row ends `evicted` or `deleted`. */
  removal: z.enum(['evict', 'delete']).optional(),
});
export type MediaMeta = z.infer<typeof MediaMeta>;

export const MEDIA_STORE_ID = /^[a-z0-9][a-z0-9-]{0,63}$/;
/** `path` of a media artifact: `media:<store>/<key>`. */
export const mediaPath = (store: string, key: string): string => `media:${store}/${key}`;
export function parseMediaPath(path: string): { store: string; key: string } | null {
  const m = /^media:([a-z0-9][a-z0-9-]*)\/(.+)$/.exec(path);
  return m ? { store: m[1]!, key: m[2]! } : null;
}

const TEMP_PART = /\.part-[A-Za-z0-9]+$/;
/** True for the temporary name `<key>.part-<upload id>` a store writes under. No key may look like one. */
export const isMediaTempName = (name: string): boolean => TEMP_PART.test(name);

/** A key is relative segments separated by `/`: no `..`, drive, backslash, control character, trailing dot or space, and no temporary name. */
export function isSafeMediaKey(key: string): boolean {
  if (key === '' || key.length > 400 || isMediaTempName(key)) return false;
  // eslint-disable-next-line no-control-regex
  return key.split('/').every((s) => s !== '' && s !== '.' && s !== '..' && !/[\\:*?"<>|\u0000-\u001f]/.test(s) && !/[. ]$/.test(s) && !/^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(s));
}

/** The last part of a key, from the name a writer gave: letters, digits, dot, dash and underscore of any language; the extension is kept. */
export function safeMediaName(name: string): string {
  let s = (name.split(/[\\/]/).pop() ?? '').normalize('NFC').replace(/[^\p{L}\p{M}\p{N}._-]+/gu, '-').replace(/\.part-/gi, '-part-').replace(/^[.-]+/, '').replace(/[. ]+$/, '');
  const dot = s.lastIndexOf('.');
  const ext = dot > 0 ? s.slice(dot).slice(0, 12) : '';
  const stem = dot > 0 ? s.slice(0, dot) : s;
  // A file system counts bytes (255 per name), so a name in a non-Latin script gets fewer characters.
  s = [...stem].slice(0, 60).join('') + ext;
  return s === '' ? 'media' : s;
}

export const mediaKey = (taskId: string, hash: string, name: string): string => `${taskId}/${hash.slice(0, 16)}-${safeMediaName(name)}`;

export type MediaStoreErrorCode = 'unsafe-path' | 'store-unavailable' | 'too-large' | 'not-found' | 'bad-range';
export class MediaStoreError extends Error {
  override name = 'MediaStoreError';
  constructor(
    readonly code: MediaStoreErrorCode,
    message: string,
  ) {
    super(message);
  }
}

export const MediaStoreCapabilities = z.object({ range: z.boolean(), signedUrl: z.boolean(), maxObjectBytes: z.number().int().positive().nullable() });
export type MediaStoreCapabilities = z.infer<typeof MediaStoreCapabilities>;

export interface MediaStore {
  /** The configured store id. */
  id: string;
  capabilities: MediaStoreCapabilities;
  /** Writes under a temporary name and moves into place only when the stream ended; answers what it saw. More bytes than announced: `too-large`, no object. */
  put(key: string, body: AsyncIterable<Uint8Array>, info: { bytes: number; mime: string }): Promise<{ bytes: number; hash: string }>;
  /** `range` is inclusive. */
  open(key: string, range?: { start: number; end: number }): Promise<{ body: AsyncIterable<Uint8Array>; bytes: number }>;
  /** null only when the object is certainly not there; an unreachable store throws. */
  stat(key: string): Promise<{ bytes: number } | null>;
  /** true when the object is gone (also when it was not there). */
  delete(key: string): Promise<boolean>;
  /** Committed objects under this installation's prefix; temporary parts are not counted. */
  usage(): Promise<{ bytes: number }>;
  /** Deletes temporary parts older than this whose upload is not running; answers how many. */
  sweepTemp(olderThanSeconds: number): Promise<number>;
  signedUrl?(key: string, seconds: number): Promise<string>;
}

export const MediaStoreManifestSchema = z.object({
  slot: z.literal('media-store'),
  apiVersion: z.string(),
  capabilities: MediaStoreCapabilities,
});

export interface MediaStorePlugin {
  manifest: z.infer<typeof MediaStoreManifestSchema>;
  /** `ctx.id` is the configured store id, `ctx.options` the store's options. */
  create(ctx: PluginContext): Promise<MediaStore> | MediaStore;
}

/** Opens a store of a loaded `media-store` plugin under the configured store id. */
export interface MediaStoreLookup {
  open(pluginId: string, store: { id: string; options: Record<string, unknown> }): Promise<MediaStore | undefined>;
}

const GIB = 1024 ** 3;
export const MEDIA_DEFAULT_CAP_BYTES = 10 * GIB;
export const MEDIA_DEFAULT_MAX_FILE_BYTES = GIB;

const byteCount = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);

/** `config/media.json` as written. */
export const MediaFileSchema = z
  .object({
    schemaVersion: z.literal(1),
    store: z
      .object({ plugin: z.string().min(1), id: z.string().regex(MEDIA_STORE_ID), options: z.record(z.string(), z.unknown()).default({}) })
      .strict()
      .default({ plugin: 'local-fs', id: 'local', options: {} }),
    capBytes: byteCount.default(MEDIA_DEFAULT_CAP_BYTES),
    maxFileBytes: byteCount.default(MEDIA_DEFAULT_MAX_FILE_BYTES),
    headroomBytes: z.number().int().nonnegative().optional(),
    evict: z.enum(['oldest-first', 'off']).default('oldest-first'),
    maxAgeDays: z.number().positive().optional(),
  })
  .strict()
  .refine((c) => c.headroomBytes === undefined || c.headroomBytes < c.capBytes, { message: 'must be less than capBytes', path: ['headroomBytes'] })
  .transform((c) => ({
    ...c,
    // Never more than half the cap; headroom defaults to 5% of the cap.
    maxFileBytes: Math.min(c.maxFileBytes, Math.floor(c.capBytes / 2)),
    headroomBytes: c.headroomBytes ?? Math.floor(c.capBytes / 20),
  }));
/** The settings with every default filled in. */
export type MediaConfig = z.output<typeof MediaFileSchema>;
export const defaultMediaConfig = (): MediaConfig => MediaFileSchema.parse({ schemaVersion: 1 });

/** A pending upload older than this is taken as dead; it is longer than the longest upload the transport allows. */
export const MEDIA_PENDING_MAX_MS = 60 * 60 * 1000;
/** Media attached this recently is not evicted. */
export const MEDIA_PROTECT_RECENT_MS = 24 * 60 * 60 * 1000;
/** A reading of `usage()` older than this is not used. */
export const MEDIA_USAGE_FRESH_MS = 60 * 60 * 1000;

/** The most one `mediaUploadChunk` call carries: small enough for every transport's line and body limits. */
export const MEDIA_CHUNK_BYTES = 512 * 1024;
