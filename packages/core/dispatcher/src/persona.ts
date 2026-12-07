import { readFileSync } from 'node:fs';
import type { JudgmentSiteName, ResolvedPersona } from '@kimbiseo/contracts';

// ---- The built-in persona (core-extensions 4.17.2): data files, read when a site is asked --------------------------

const DIR = new URL('../persona/kimbiseo/', import.meta.url);
const read = (rel: string): string => readFileSync(new URL(rel, DIR), 'utf8').trim();

/** Per site, the ops a run may request (`sites.json`). The ledger checks the same set again when it applies the actions. */
export function siteOps(site: JudgmentSiteName): string[] {
  const all = JSON.parse(read('sites.json')) as Record<string, string[]>;
  return [...(all[site] ?? [])];
}

/** The settings values of layer 1 (`persona.json`): the display name, the tone and files appended to the common rules. */
export interface PersonaSettings {
  name?: string;
  tone?: string;
  /** The text of the appended instruction files, in order. */
  appended?: string[];
}

const DEFAULT_NAME = 'KimBiseo';

/** The persona for one site, with the settings applied. The wait site (J3) and roles of packs are not built yet. */
export function resolvePersona(site: 'inbox' | 'thread', settings: PersonaSettings = {}): ResolvedPersona {
  const name = settings.name?.trim() || DEFAULT_NAME;
  const identity = read('identity.md').replaceAll(DEFAULT_NAME, name);
  return {
    name,
    tone: settings.tone ?? 'conclusion first, short declarative sentences',
    identity: settings.tone ? `${identity}\nTone: ${settings.tone}` : identity,
    rules: read('rules.md'),
    appended: [...(settings.appended ?? [])],
    sitePrompt: read(`sites/${site}.md`),
    allowedOps: siteOps(site),
  };
}

/** A rough size in tokens (four characters to a token). Used only to compare with budgets, never to cut text. */
export function estimateTokens(text: string): number {
  return Math.ceil(text.length / 4);
}
