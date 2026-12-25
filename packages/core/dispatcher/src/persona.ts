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
  /** Site prompts from packs (layer 3) that replace the built-in ones. Settings values never change a site prompt. */
  sitePrompts?: Partial<Record<string, string>>;
}

const DEFAULT_NAME = 'KimBiseo';
const DEFAULT_TONE = 'conclusion first, short declarative sentences, plain words';

/** The persona for one site, with layers 1 and 3 applied (core-extensions 4.17.3). A pack's site prompt replaces the built-in one. */
export function resolvePersona(site: 'inbox' | 'thread' | 'wait' | 'spec' | 'brief' | 'audit', settings: PersonaSettings = {}): ResolvedPersona {
  const name = settings.name?.trim() || DEFAULT_NAME;
  const tone = settings.tone?.trim().replace(/\.$/, '') || DEFAULT_TONE;
  const identity = read('identity.md').replaceAll(DEFAULT_NAME, name);
  return {
    name,
    tone,
    // The tone fills the one tone line of identity.md: a layer's tone replaces the built-in one, it is never added next to it.
    identity: identity.replaceAll('{{tone}}', tone),
    rules: read('rules.md'),
    appended: [...(settings.appended ?? [])],
    sitePrompt: settings.sitePrompts?.[site] ?? read(`sites/${site}.md`),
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
