import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import { ConfigError, PluginSlot, parseJsonFile, zodProblems } from '@kimbiseo/contracts';

/** The version of the pack format this program reads: a pack is loaded only when its major version is the same (packs.md 1.2). */
export const PACK_API_MAJOR = 1;

/** Slots the registry knows: the contracts' PluginSlot is the one list. A pack that `requires` another slot is refused with the missing slot named. */
export const KNOWN_SLOTS: readonly string[] = PluginSlot.options;

const ProvidesSchema = z
  .object({
    plugins: z.array(z.string()).default([]),
    schedules: z.array(z.string()).default([]),
    templates: z.array(z.string()).default([]),
    profiles: z.array(z.string()).default([]),
    policies: z.array(z.string()).default([]),
    channels: z.array(z.string()).default([]),
    instructions: z.array(z.string()).default([]),
    messages: z.array(z.string()).default([]),
    views: z.array(z.string()).default([]),
    /** Layer 3 of the built-in persona (core-extensions 4.17.3): a site prompt file per site, replacing the built-in one (later pack wins). */
    judgmentPrompts: z.partialRecord(z.enum(['inbox', 'thread', 'wait']), z.string().min(1)).default({}),
    /** Layer 3 defaults: display name and tone (a user's `persona.json` wins), and instruction files appended after the common rules. */
    persona: z
      .object({ name: z.string().trim().min(1).max(60).optional(), tone: z.string().trim().min(1).max(300).optional(), instructions: z.array(z.string().min(1)).default([]) })
      .strict()
      .optional(),
    /** Role files (`roles/*.json`, core-extensions 4.17.4): additional personas with a site, ops and a wake trigger. */
    roles: z.array(z.string()).default([]),
    /** Command files (`commands/*.json`, packs.md 1.10): each is run as `kim <pack id> <name>`. */
    commands: z.array(z.string()).default([]),
  })
  // The keys of `provides` are an open list: unknown keys are warned about and ignored (the minor-version rule).
  .passthrough();

export const PackRequiresSchema = z
  .object({
    core: z.string().optional(),
    slots: z.array(z.string()).default([]),
    packs: z.record(z.string(), z.object({ source: z.string().min(1), range: z.string().default('') }).strict()).default({}),
  })
  .strict();

export const PackManifestSchema = z
  .object({
    kind: z.literal('pack'),
    id: z.string().regex(/^[a-z0-9][a-z0-9-]*$/, 'a pack id uses lowercase letters, digits and dashes'),
    apiVersion: z.string().regex(/^\d+(\.\d+)?$/),
    requires: PackRequiresSchema.default({ slots: [], packs: {} }),
    provides: ProvidesSchema.default({ plugins: [], schedules: [], templates: [], profiles: [], policies: [], channels: [], instructions: [], messages: [], views: [], judgmentPrompts: {}, roles: [], commands: [] }),
    configSchema: z.string().optional(),
    permissions: z
      .object({ exec: z.array(z.string()).default([]), network: z.array(z.string()).default([]), files: z.array(z.string()).default([]) })
      .strict()
      .default({ exec: [], network: [], files: [] }),
    /** Names of secrets only. The values are resolved elsewhere. */
    secrets: z.array(z.string()).default([]),
    /** Bundle packs: value presets per included pack. */
    presets: z.record(z.string(), z.record(z.string(), z.unknown())).default({}),
  })
  .strict();
export type PackManifest = z.infer<typeof PackManifestSchema>;

export interface LoadedPack {
  dir: string;
  /** `name` and `version` of package.json. */
  packageName: string;
  version: string;
  manifest: PackManifest;
  /** Keys of `provides` this program does not know. */
  unknownProvides: string[];
}

/** Reads and checks the manifest of a pack folder (the `kimbiseo` field of package.json). */
export function readPackManifest(dir: string): LoadedPack {
  const file = join(dir, 'package.json');
  if (!existsSync(file)) throw new ConfigError([{ file, field: '', reason: 'a pack folder needs a package.json' }]);
  const pkg = parseJsonFile(file, readFileSync(file, 'utf8')) as { name?: unknown; version?: unknown; kimbiseo?: unknown };
  if (!pkg.kimbiseo || typeof pkg.kimbiseo !== 'object') throw new ConfigError([{ file, field: 'kimbiseo', reason: 'missing: a pack declares itself with the "kimbiseo" field' }]);
  const parsed = PackManifestSchema.safeParse(pkg.kimbiseo);
  if (!parsed.success) throw new ConfigError(zodProblems(file, parsed.error).map((p) => ({ ...p, field: `kimbiseo${p.field ? `.${p.field}` : ''}` })));
  const major = Number.parseInt(parsed.data.apiVersion.split('.')[0] as string, 10);
  if (major !== PACK_API_MAJOR) {
    throw new ConfigError([{ file, field: 'kimbiseo.apiVersion', reason: `pack format ${parsed.data.apiVersion} is not readable: this program reads pack format ${PACK_API_MAJOR}.x` }]);
  }
  const version = typeof pkg.version === 'string' ? pkg.version : '0.0.0';
  const known = new Set(Object.keys(ProvidesSchema.shape));
  const unknownProvides = Object.keys(parsed.data.provides).filter((k) => !known.has(k));
  return { dir, packageName: typeof pkg.name === 'string' ? pkg.name : parsed.data.id, version, manifest: parsed.data, unknownProvides };
}
