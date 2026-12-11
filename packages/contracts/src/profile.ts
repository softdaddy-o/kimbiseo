import { z } from 'zod';
import type { ProviderCapabilities } from './provider.js';

// Run profiles as data (core 4.2). A profile names a model, the guards that must hold, the instructions a run
// carries and the start context. Which provider can serve a profile is decided from these values and the provider
// capabilities only; no code branches on a provider name.

/** The start-context items a provider may be able to change. A provider lists the ones it can convert in `capabilities.context`. */
export const CONTEXT_ITEMS = ['settings', 'tools', 'mcp', 'skills', 'systemAppend', 'instructions', 'bare'] as const;
export type ContextItem = (typeof CONTEXT_ITEMS)[number];

export const InstructionsSchema = z.union([z.literal('inherit'), z.literal('none'), z.array(z.string().min(1))]);
export type Instructions = z.infer<typeof InstructionsSchema>;

export const ProfileContextSchema = z
  .object({
    /** Settings sources the run may read (provider words are mapped by the plugin; an empty list means none). */
    settings: z.array(z.string()).optional(),
    /** Allowed tools. An empty list means no tools. */
    tools: z.array(z.string()).optional(),
    /** MCP settings file; `none` means no MCP servers. */
    mcp: z.string().optional(),
    skills: z.union([z.literal('none'), z.array(z.string())]).optional(),
    /** A file whose text is appended to the system prompt. */
    systemAppend: z.string().optional(),
    /** Files the run must read first. They count in the start-context record. */
    mandatoryReads: z.array(z.string()).optional(),
    /** Read none of the user's settings, hooks, skills, MCP or project instructions. Refused when the profile has a hook guard. */
    bare: z.boolean().optional(),
  })
  .strict();
export type ProfileContext = z.infer<typeof ProfileContextSchema>;

export const GuardsSchema = z
  .object({
    hooks: z.array(z.string()).default([]),
    allowTools: z.array(z.string()).default([]),
    denyCommands: z.array(z.string()).default([]),
    allowModels: z.array(z.string()).default([]),
  })
  .strict();
export type GuardsInput = z.input<typeof GuardsSchema>;

/** What a profile is, without its file's version. */
export const ProfileBodySchema = z
  .object({
    model: z.string().min(1),
    /** Model names differ per provider: an entry here (keyed by plugin id) replaces `model` for that provider. `default` means the provider's own default model. */
    models: z.record(z.string(), z.string().min(1)).optional(),
    effort: z.string().min(1).optional(),
    timeoutSec: z.number().int().min(1),
    prefer: z.array(z.string().min(1)),
    requires: z.object({ structuredOutput: z.array(z.string()).optional() }).strict().optional(),
    estimateTokens: z.number().int().optional(),
    /** Guards that must hold for this profile. The content comes from the adapter policy file; the default is none. */
    guards: GuardsSchema.optional(),
    instructions: InstructionsSchema.optional(),
    context: ProfileContextSchema.optional(),
    /** Start-context budget in tokens. Exceeding it never blocks a run (fail-open); it is reported. */
    startBudget: z.number().int().min(1).optional(),
    /** Core role of the profile: `judgment` runs are read-only. */
    role: z.enum(['worker', 'judgment']).optional(),
    /** Where the runs of this profile may go (machine-transport.md, 5). `local` (the default) keeps them on this machine; `any` also lets the dispatcher use a linked machine. */
    placement: z.enum(['local', 'any']).optional(),
  })
  .strict();
export type ProfileBody = z.infer<typeof ProfileBodySchema>;

const GUARD_KINDS = ['hooks', 'denyCommands', 'allowTools', 'allowModels'] as const;

/** The context items a profile asks to change (the keys it sets). */
export function requiredContextItems(profile: Pick<ProfileBody, 'context' | 'instructions'>): ContextItem[] {
  const out = new Set<ContextItem>();
  for (const k of Object.keys(profile.context ?? {})) {
    if ((CONTEXT_ITEMS as readonly string[]).includes(k)) out.add(k as ContextItem);
  }
  if (profile.instructions !== undefined && profile.instructions !== 'inherit') out.add('instructions');
  return [...out].sort();
}

/** The guard kinds a profile needs enforced (the lists it fills). */
export function requiredGuards(profile: Pick<ProfileBody, 'guards'>): Array<keyof ProviderCapabilities['enforces']> {
  const g = profile.guards;
  if (!g) return [];
  return GUARD_KINDS.filter((k) => (g[k]?.length ?? 0) > 0);
}

export interface FitResult {
  ok: boolean;
  /** Reason codes, one per missing ability (`structured-output`, `guard:<kind>`, `context:<item>`). */
  reasons: string[];
}

/** Whether a provider's declared abilities cover what a profile needs. Pure data in, data out. */
export function providerFits(caps: ProviderCapabilities, profile: ProfileBody): FitResult {
  const reasons: string[] = [];
  const so = profile.requires?.structuredOutput;
  if (so && !so.includes(caps.structuredOutput)) reasons.push('structured-output');
  for (const k of requiredGuards(profile)) if (!caps.enforces[k]) reasons.push(`guard:${k}`);
  for (const item of requiredContextItems(profile)) if (!caps.context.includes(item)) reasons.push(`context:${item}`);
  return { ok: reasons.length === 0, reasons };
}

/** A model is allowed when it equals an allowed entry or contains it (aliases such as `haiku` match full names). */
export function modelAllowed(model: string, allow: readonly string[]): boolean {
  if (allow.length === 0) return true;
  return allow.some((a) => model === a || model.includes(a));
}
