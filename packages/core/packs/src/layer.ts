import { existsSync, readFileSync, readdirSync, realpathSync, statSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { z } from 'zod';
import { PackRoleSchema, packRoleProblem, parseJsonFile, upgradeConfigDoc } from '@kimbiseo/contracts';
import type { ConfigProblem, PackRole } from '@kimbiseo/contracts';
import { dropInDir, readPacksFile, readValuesFile } from './files.js';
import type { PackEntry, PackPaths } from './files.js';
import { readPackManifest } from './manifest.js';
import type { LoadedPack } from './manifest.js';
import { effectiveValues, render, validateValues } from './values.js';

/** `dir/*.json` style patterns: one `*` in the last segment, or a plain file or folder path. */
export function expandGlob(root: string, pattern: string): string[] {
  const full = resolve(root, pattern);
  // A pattern may not leave the pack folder (a `..` in provides would read the user's own files as if the pack offered them).
  const rel = relative(resolve(root), full);
  if (rel.startsWith('..') || isAbsolute(rel)) throw new Error(`"${pattern}" points outside the pack folder`);
  if (!pattern.includes('*')) return existsSync(full) ? [full] : [];
  const dir = dirname(full);
  if (!existsSync(dir) || !statSync(dir).isDirectory()) return [];
  const re = new RegExp('^' + (full.slice(dir.length + 1).replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*')) + '$');
  return readdirSync(dir).filter((n) => re.test(n)).sort().map((n) => join(dir, n));
}

export const ScheduleDefSchema = z
  .object({
    id: z.string().min(1),
    /** A fixed interval: a whole number and `s`, `m`, `h` or `d`. */
    every: z.string().regex(/^\d+[smhd]$/, 'use a whole number and s, m, h or d, for example 15m').optional(),
    /** A standard five-field cron expression (minute hour day-of-month month day-of-week) in the local time of the server. Use this or `every`. */
    cron: z.string().min(1).optional(),
    /** `skip`: a missed slot is not run later (only the slot of now). `catchup-one`: one run for however many slots were missed. */
    missedPolicy: z.enum(['skip', 'catchup-one']).default('skip'),
    enabled: z.boolean().default(true),
    template: z
      .object({
        title: z.string().min(1),
        body: z.record(z.string(), z.unknown()).default({}),
        /** Only the normal lane: the fast lane belongs to the user (the ledger refuses it for any other actor). */
        lane: z.literal('normal').default('normal'),
        project: z.string().nullable().default(null),
      })
      .strict(),
  })
  .strict()
  .refine((d) => (d.every === undefined) !== (d.cron === undefined), { message: 'give exactly one of every and cron', path: ['every'] });
export type ScheduleDef = z.infer<typeof ScheduleDefSchema>;

export function everyMs(every: string): number {
  const n = Number.parseInt(every, 10);
  return n * ({ s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000 }[every.slice(-1) as 's' | 'm' | 'h' | 'd'] as number);
}

export interface LayerSchedule extends ScheduleDef {
  /** `<packId>/<id>`: stable and unique across packs. */
  key: string;
  packId: string;
}

/** One command file of a pack (`commands/*.json`, packs.md 1.10). */
export const CommandFileSchema = z
  .object({
    name: z.string().regex(/^[a-z0-9][a-z0-9-]*$/, 'a command name uses lowercase letters, digits and dashes'),
    description: z.string(),
    entry: z.string().min(1),
    args: z.array(z.object({ name: z.string().regex(/^[a-z0-9][a-z0-9-]*$/, 'an argument name uses lowercase letters, digits and dashes'), required: z.boolean().default(false), description: z.string().default('') }).strict()).default([]),
    options: z
      .array(
        z
          .object({
            flag: z.string().regex(/^--[a-z0-9][a-z0-9-]*$/, 'a flag looks like --name'),
            /** The placeholder name of the value. Absent: the option is a switch. */
            value: z.string().min(1).optional(),
            description: z.string().default(''),
            default: z.string().optional(),
          })
          .strict(),
      )
      .default([]),
  })
  .strict();
export type CommandFile = z.infer<typeof CommandFileSchema>;

/** A pack command that passed its checks. `entry` is the absolute real path of a file inside the pack folder. */
export interface LayerCommand {
  packId: string;
  name: string;
  description: string;
  entry: string;
  packDir: string;
  args: CommandFile['args'];
  options: CommandFile['options'];
  file: string;
}

/** Why a command file is refused, or null. `raw` is the document before values are filled in. */
function commandProblem(packDirReal: string, c: CommandFile, raw: unknown, values: Record<string, unknown>): { reason: string } | { entry: string } {
  if (isAbsolute(c.entry) || /^[A-Za-z]:|^[\\/]/.test(c.entry)) return { reason: `entry "${c.entry}" must be a relative path inside the pack folder` };
  if (c.entry.split(/[\\/]/).includes('..')) return { reason: `entry "${c.entry}" may not contain ..` };
  const rawOptions = raw && typeof raw === 'object' ? (raw as { options?: unknown }).options : undefined;
  if (Array.isArray(rawOptions)) {
    for (const o of rawOptions) {
      const d = o && typeof o === 'object' ? (o as { default?: unknown }).default : undefined;
      if (typeof d !== 'string') continue;
      for (const m of d.matchAll(/\$\{values\.([A-Za-z0-9_.-]+)\}/g)) {
        const v = values[m[1] as string];
        if (typeof v !== 'string') return { reason: `default of ${String((o as { flag?: unknown }).flag)} uses value ${m[1]}, which is ${v === undefined ? 'not set' : 'not a string'}` };
      }
    }
  }
  let real: string;
  try {
    real = realpathSync(resolve(packDirReal, c.entry));
  } catch {
    return { reason: `entry "${c.entry}" is not a file` };
  }
  const rel = relative(packDirReal, real);
  if (rel === '' || rel === '..' || rel.startsWith('..' + sep) || isAbsolute(rel)) return { reason: `entry "${c.entry}" resolves outside the pack folder` };
  if (!statSync(real).isFile()) return { reason: `entry "${c.entry}" is not a file` };
  return { entry: real };
}

export interface LayerProfile {
  name: string;
  packId: string;
  doc: unknown;
  file: string;
}

/** A pack's persona contribution (layer 3), texts already read. */
export interface LayerPersona {
  packId: string;
  name?: string;
  tone?: string;
  /** Appended instruction texts, in the pack's order. */
  instructions: string[];
}

/** A pack role that passed its checks, with its prompt text read. */
export interface LayerRole extends PackRole {
  packId: string;
  promptText: string;
}

export interface PackLayer {
  schedules: LayerSchedule[];
  /** Persona contributions in application order (a later pack wins for name and tone; instructions add up). */
  persona: LayerPersona[];
  /** Site prompt overrides in application order (a later pack wins). */
  judgmentPrompts: Array<{ packId: string; site: 'inbox' | 'thread' | 'wait'; text: string; file: string }>;
  /** Pack roles that loaded. A role with ops outside its site, or a duplicate id, is left out and listed in `invalid`. */
  roles: LayerRole[];
  /** Settings a pack provides that were refused (`server.config.invalid`); the rest of the pack still applies. */
  invalid: Array<{ packId: string; what: string; reason: string }>;
  /** Raw profile documents; the host validates them with its profile schema. */
  profiles: LayerProfile[];
  templates: Array<{ name: string; packId: string; doc: unknown }>;
  messages: Record<string, string>;
  /** Commands of the enabled packs, in application order (packs.md 1.10). A refused command is left out and a line is added to `warnings`. */
  commands: LayerCommand[];
  /** Folders to add to the registry's plugin search path (packs.md 1.3: found as if in `pluginDirs`). */
  pluginDirs: string[];
  /** Packs that were applied, in application order. */
  applied: Array<{ id: string; version: string; dir: string }>;
  /** Packs that were left out (fail-open): the pack and why. The server starts anyway. */
  failures: Array<{ packId: string; problems: ConfigProblem[] }>;
  warnings: string[];
}

export interface LayerOptions {
  /** Host id of the placement; values under `hosts.<hostId>` win on that host. Default `main`. */
  hostId?: string;
}

export function packDir(paths: PackPaths, entry: PackEntry): string {
  if (entry.source && 'path' in entry.source) return resolve(entry.source.path);
  return dropInDir(paths, entry.id);
}

/** Applies dependency packs first, in the order of packs.json otherwise. */
function order(loaded: Array<{ entry: PackEntry; pack: LoadedPack }>): Array<{ entry: PackEntry; pack: LoadedPack }> {
  const byId = new Map(loaded.map((l) => [l.pack.manifest.id, l]));
  const out: typeof loaded = [];
  const seen = new Set<string>();
  const visit = (l: { entry: PackEntry; pack: LoadedPack }) => {
    if (seen.has(l.pack.manifest.id)) return;
    seen.add(l.pack.manifest.id);
    for (const dep of Object.keys(l.pack.manifest.requires.packs)) {
      const d = byId.get(dep);
      if (d) visit(d);
    }
    out.push(l);
  };
  loaded.forEach(visit);
  return out;
}

/**
 * Computes the pack layer for one start: for every enabled pack, read the manifest, fill the values, validate them,
 * and read the files the pack provides with `${values.x}` filled in. A pack that fails is left out and reported;
 * the others still apply (fail-open).
 */
export function loadPackLayer(paths: PackPaths, opts: LayerOptions = {}): PackLayer {
  const hostId = opts.hostId ?? 'main';
  const layer: PackLayer = { schedules: [], persona: [], judgmentPrompts: [], roles: [], invalid: [], profiles: [], templates: [], messages: {}, commands: [], pluginDirs: [], applied: [], failures: [], warnings: [] };
  const file = join(paths.configDir, 'packs.json');
  let entries: PackEntry[];
  try {
    entries = readPacksFile(paths).packs.filter((p) => p.enabled);
  } catch (e) {
    layer.failures.push({ packId: '(packs.json)', problems: [{ file, field: '', reason: (e as Error).message }] });
    return layer;
  }
  const loaded: Array<{ entry: PackEntry; pack: LoadedPack }> = [];
  for (const entry of entries) {
    try {
      const pack = readPackManifest(packDir(paths, entry));
      if (pack.manifest.id !== entry.id) throw new Error(`the folder holds pack "${pack.manifest.id}", not "${entry.id}"`);
      loaded.push({ entry, pack });
    } catch (e) {
      layer.failures.push({ packId: entry.id, problems: [{ file, field: entry.id, reason: (e as Error).message }] });
    }
  }
  for (const { entry, pack } of order(loaded)) {
    const id = pack.manifest.id;
    const valuesFile = (() => {
      try {
        return readValuesFile(paths, id);
      } catch (e) {
        layer.failures.push({ packId: id, problems: [{ file: join(paths.configDir, 'packs.values', `${id}.json`), field: '', reason: (e as Error).message }] });
        return undefined;
      }
    })();
    if (valuesFile === undefined) continue;
    const values = effectiveValues(pack, valuesFile, hostId);
    const problems = validateValues(pack, values, `packs.values/${id}.json`);
    if (problems.length > 0) {
      layer.failures.push({ packId: id, problems });
      continue;
    }
    const missing = new Set<string>();
    const read = (pattern: string): Array<{ file: string; doc: unknown }> =>
      expandGlob(pack.dir, pattern).map((f) => {
        const raw = parseJsonFile(f, readFileSync(f, 'utf8'));
        const doc = render(upgradeConfigDoc(f, raw).doc, values, (k) => missing.add(k));
        if (missing.size > 0) throw new Error(`${f}: uses values that are not set: ${[...missing].join(', ')}`);
        return { file: f, doc };
      });
    try {
      const mine: LayerSchedule[] = [];
      for (const p of pack.manifest.provides.schedules) {
        for (const { file: f, doc } of read(p)) {
          const parsed = ScheduleDefSchema.safeParse(stripVersion(doc));
          if (!parsed.success) throw new Error(`${f}: ${parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ')}`);
          if (!parsed.data.enabled) continue;
          // A schedule makes a task that a provider (LLM) run works on. This build has no executor for a `command` step, so a schedule that
          // carries one is left out and said so; otherwise it would start a provider run on every slot that never runs the command.
          if (parsed.data.template.body.command !== undefined) {
            layer.warnings.push(`pack ${id}: schedule ${parsed.data.id} carries a command step, which this build cannot run; the schedule is not started`);
            continue;
          }
          mine.push({ ...parsed.data, key: `${id}/${parsed.data.id}`, packId: id });
        }
      }
      const commands: LayerCommand[] = [];
      if (pack.manifest.provides.commands.length > 0) {
        let packReal: string | null = null;
        try {
          packReal = realpathSync(pack.dir);
        } catch {
          layer.warnings.push(`pack ${id}: the pack folder cannot be resolved; its commands are left out`);
        }
        const seenFiles = new Set<string>();
        const found: Array<{ f: string; raw: unknown; data?: CommandFile; error?: string }> = [];
        for (const p of pack.manifest.provides.commands) {
          let files: string[] = [];
          try {
            files = expandGlob(pack.dir, p);
          } catch (e) {
            layer.warnings.push(`pack ${id}: commands "${p}": ${(e as Error).message}`);
          }
          for (const f of packReal === null ? [] : files) {
            // One file matched by two patterns is one command, not a duplicate.
            if (seenFiles.has(f)) continue;
            seenFiles.add(f);
            try {
              const raw = upgradeConfigDoc(f, parseJsonFile(f, readFileSync(f, 'utf8'))).doc;
              const parsed = CommandFileSchema.safeParse(stripVersion(render(raw, values)));
              if (!parsed.success) found.push({ f, raw, error: parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ') });
              else found.push({ f, raw, data: parsed.data });
            } catch (e) {
              found.push({ f, raw: undefined, error: (e as Error).message });
            }
          }
        }
        // A name used by more than one file is refused in every one of them: keeping one would depend on the file order.
        const count = new Map<string, number>();
        for (const x of found) if (x.data) count.set(x.data.name, (count.get(x.data.name) ?? 0) + 1);
        for (const x of found) {
          const fail = (reason: string) => layer.warnings.push(`pack ${id}: command file ${stem(x.f)} is left out: ${reason}`);
          if (!x.data) {
            fail(x.error ?? 'unreadable');
            continue;
          }
          if ((count.get(x.data.name) ?? 0) > 1) {
            fail(`command name ${x.data.name} is used twice in this pack`);
            continue;
          }
          const checked = commandProblem(packReal as string, x.data, x.raw, values);
          if ('reason' in checked) {
            fail(checked.reason);
            continue;
          }
          commands.push({ packId: id, name: x.data.name, description: x.data.description, entry: checked.entry, packDir: packReal as string, args: x.data.args, options: x.data.options, file: x.f });
        }
      }
      const profiles: LayerProfile[] = [];
      for (const p of pack.manifest.provides.profiles) for (const { file: f, doc } of read(p)) profiles.push({ name: stem(f), packId: id, doc, file: f });
      const templates: PackLayer['templates'] = [];
      for (const p of pack.manifest.provides.templates) for (const { file: f, doc } of read(p)) templates.push({ name: stem(f), packId: id, doc });
      const messages: Record<string, string> = {};
      for (const p of pack.manifest.provides.messages) {
        for (const { doc } of read(p)) Object.assign(messages, z.record(z.string(), z.string()).parse(stripVersion(doc)));
      }
      // Text files of the persona layer (Markdown): read as they are, from inside the pack only.
      const text = (pattern: string): Array<{ file: string; text: string }> => expandGlob(pack.dir, pattern).map((f) => ({ file: f, text: readFileSync(f, 'utf8').trim() }));
      const prompts: PackLayer['judgmentPrompts'] = [];
      for (const [site, p] of Object.entries(pack.manifest.provides.judgmentPrompts) as Array<['inbox' | 'thread' | 'wait', string]>) {
        const found = text(p);
        if (found.length !== 1) throw new Error(`judgmentPrompts.${site}: "${p}" must name exactly one file in the pack`);
        prompts.push({ packId: id, site, text: (found[0] as { text: string }).text, file: (found[0] as { file: string }).file });
      }
      const personaDecl = pack.manifest.provides.persona;
      const personaPart: LayerPersona | null = personaDecl
        ? {
            packId: id,
            ...(personaDecl.name ? { name: personaDecl.name } : {}),
            ...(personaDecl.tone ? { tone: personaDecl.tone } : {}),
            instructions: personaDecl.instructions.flatMap((p) => {
              const found = text(p);
              if (found.length === 0) layer.warnings.push(`pack ${id}: persona instructions "${p}" match no file`);
              return found.map((t) => t.text);
            }),
          }
        : null;
      const roles: LayerRole[] = [];
      const invalid: PackLayer['invalid'] = [];
      for (const p of pack.manifest.provides.roles) {
        let docs: Array<{ file: string; doc: unknown }>;
        try {
          docs = read(p);
        } catch (e) {
          invalid.push({ packId: id, what: `roles ${p}`, reason: (e as Error).message });
          continue;
        }
        for (const { file: f, doc } of docs) {
          const parsed = PackRoleSchema.safeParse(stripVersion(doc));
          if (!parsed.success) {
            invalid.push({ packId: id, what: `role ${stem(f)}`, reason: parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ') });
            continue;
          }
          const problem = packRoleProblem(parsed.data) ?? (layer.roles.some((r) => r.id === parsed.data.id) || roles.some((r) => r.id === parsed.data.id) ? `role id ${parsed.data.id} is already loaded` : null);
          let promptFile: Array<{ file: string; text: string }>;
          try {
            promptFile = text(parsed.data.prompt);
          } catch (e) {
            invalid.push({ packId: id, what: `role ${parsed.data.id}`, reason: (e as Error).message });
            continue;
          }
          const reason = problem ?? (promptFile.length !== 1 ? `prompt "${parsed.data.prompt}" must name exactly one file in the pack` : null);
          if (reason) {
            invalid.push({ packId: id, what: `role ${parsed.data.id}`, reason });
            continue;
          }
          roles.push({ ...parsed.data, packId: id, promptText: (promptFile[0] as { text: string }).text });
        }
      }
      layer.judgmentPrompts.push(...prompts);
      if (personaPart) layer.persona.push(personaPart);
      layer.roles.push(...roles);
      layer.invalid.push(...invalid);
      layer.schedules.push(...mine);
      layer.commands.push(...commands);
      layer.profiles.push(...profiles);
      layer.templates.push(...templates);
      for (const [k, v] of Object.entries(messages)) layer.messages[k] = v;
      for (const p of pack.manifest.provides.plugins) for (const dir of expandGlob(pack.dir, p)) layer.pluginDirs.push(dir);
      for (const k of pack.unknownProvides) layer.warnings.push(`pack ${id}: unknown "provides.${k}" is ignored`);
      layer.applied.push({ id, version: pack.version, dir: pack.dir });
    } catch (e) {
      layer.failures.push({ packId: id, problems: [{ file: pack.dir, field: '', reason: (e as Error).message }] });
    }
    void entry;
  }
  return layer;
}

const stem = (f: string): string => f.replace(/^.*[\\/]/, '').replace(/\.json$/, '');

function stripVersion(doc: unknown): unknown {
  if (doc && typeof doc === 'object' && !Array.isArray(doc)) {
    const { schemaVersion: _v, ...rest } = doc as Record<string, unknown>;
    return rest;
  }
  return doc;
}
