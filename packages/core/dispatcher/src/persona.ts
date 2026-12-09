import { readFileSync } from 'node:fs';
import { judgmentSiteOps } from '@kimbiseo/contracts';
import type { ResolvedPersona } from '@kimbiseo/contracts';

// ---- The built-in persona (core-extensions 4.17.2): data files, read when a site is asked --------------------------

const DIR = new URL('../persona/kimbiseo/', import.meta.url);
const read = (rel: string): string => readFileSync(new URL(rel, DIR), 'utf8').trim();

/** The settings values of layer 1 (`persona.json`): the display name, the tone and files appended to the common rules. */
export interface PersonaSettings {
  name?: string;
  tone?: string;
  /** The text of the appended instruction files, in order. */
  appended?: string[];
  /** How many recent exchanges of the author J1 reads (0 to 50; default 12). */
  recentCount?: number;
}

const DEFAULT_NAME = 'KimBiseo';

/** The persona for one site, with the settings applied. The wait site (J3) and roles of packs are not built yet. */
export function resolvePersona(site: 'inbox' | 'thread' | 'spec', settings: PersonaSettings = {}): ResolvedPersona {
  const name = settings.name?.trim() || DEFAULT_NAME;
  const identity = read('identity.md').replaceAll(DEFAULT_NAME, name);
  return {
    name,
    tone: settings.tone ?? 'conclusion first, short declarative sentences',
    identity: settings.tone ? `${identity}\nTone: ${settings.tone}` : identity,
    rules: read('rules.md'),
    appended: [...(settings.appended ?? [])],
    sitePrompt: read(`sites/${site}.md`),
    allowedOps: [...judgmentSiteOps(site)],
  };
}

/**
 * A rough, on the high side, size in tokens: four ASCII characters to a token, and one token for every other character (Korean and
 * other scripts take about one token a character). Used only to compare with budgets, never to cut text.
 */
export function estimateTokens(text: string): number {
  let ascii = 0;
  let other = 0;
  for (const ch of text) {
    if ((ch.codePointAt(0) as number) < 128) ascii += 1;
    else other += 1;
  }
  return Math.ceil(ascii / 4) + other;
}
