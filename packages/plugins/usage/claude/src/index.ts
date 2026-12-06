import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { PluginContext, UsageAccountRef, UsageReader, UsageReading } from '@kimbiseo/contracts';

/** The reader for Claude subscription accounts. It asks the usage endpoint with the login the Claude CLI already holds. */
export const manifest = {
  slot: 'usage' as const,
  apiVersion: '1.0.0',
  capabilities: {
    providers: ['claude'],
    windows: ['5h', 'weekly'],
  },
};

export const SOURCE = 'claude-oauth-usage';
const ENDPOINT = 'https://api.anthropic.com/api/oauth/usage';

/** The fields of the response that are read. Others are ignored. */
interface WindowBody {
  utilization?: unknown;
  resets_at?: unknown;
}

const KINDS: Array<[string, string]> = [
  ['five_hour', '5h'],
  ['seven_day', 'weekly'],
];

/** Turns the endpoint's JSON into readings. A window that is missing or has no number is left out. */
export function parseUsage(body: unknown, at: string): UsageReading[] {
  if (!body || typeof body !== 'object') return [];
  const out: UsageReading[] = [];
  for (const [field, kind] of KINDS) {
    const w = (body as Record<string, WindowBody | null | undefined>)[field];
    if (!w || typeof w.utilization !== 'number' || !Number.isFinite(w.utilization)) continue;
    const resetAt = typeof w.resets_at === 'string' && !Number.isNaN(Date.parse(w.resets_at)) ? new Date(w.resets_at).toISOString() : null;
    out.push({ kind, usedPct: Math.min(100, Math.max(0, w.utilization)), resetAt, source: SOURCE, at });
  }
  return out;
}

/**
 * Subscription types whose usage numbers were checked against the real account screen. Another type (a team or
 * enterprise plan, or a login that does not say) may report windows that mean something else, such as a pooled share,
 * so it is not read: the answer is "cannot measure" and a separate usage plugin is needed for it.
 */
export const VERIFIED_SUBSCRIPTIONS = ['pro', 'max'];

export interface ClaudeUsageOptions {
  /** Replaces `fetch` (tests). */
  fetch?: typeof fetch;
}

function credentialsPath(account: UsageAccountRef): string {
  const o = account.options;
  if (typeof o.credentialsFile === 'string') return o.credentialsFile;
  const dir = typeof o.configDir === 'string' ? o.configDir : (process.env.CLAUDE_CONFIG_DIR ?? join(homedir(), '.claude'));
  return join(dir, '.credentials.json');
}

async function accessToken(account: UsageAccountRef, now: number): Promise<string> {
  let raw: string;
  try {
    raw = await readFile(credentialsPath(account), 'utf8');
  } catch {
    throw new Error('no Claude login found for this account');
  }
  let oauth: { accessToken?: unknown; expiresAt?: unknown; subscriptionType?: unknown } | undefined;
  try {
    oauth = (JSON.parse(raw) as { claudeAiOauth?: { accessToken?: unknown; expiresAt?: unknown; subscriptionType?: unknown } }).claudeAiOauth;
  } catch {
    throw new Error('the Claude login file is not valid JSON');
  }
  if (!oauth || typeof oauth.accessToken !== 'string' || oauth.accessToken === '') throw new Error('the Claude login file has no access token');
  const kind = typeof oauth.subscriptionType === 'string' ? oauth.subscriptionType.toLowerCase() : '';
  if (!VERIFIED_SUBSCRIPTIONS.includes(kind)) {
    throw new Error(`unsupported-account: the subscription type ${kind === '' ? '(not stated)' : `"${kind}"`} is not verified for this plugin; a separate usage plugin is needed`);
  }
  if (typeof oauth.expiresAt === 'number' && oauth.expiresAt <= now) throw new Error('the Claude login has expired; start the Claude CLI once to refresh it');
  return oauth.accessToken;
}

export function create(ctx: PluginContext): UsageReader {
  const options = ctx.options as ClaudeUsageOptions;
  const doFetch: typeof fetch = options.fetch ?? fetch;
  return {
    id: ctx.id,
    async readUsage(account) {
      // The conformance suite must never reach a real account (core 4.15.16).
      if (account.options.conformance === true) return [];
      const now = ctx.clock.now().getTime();
      const token = await accessToken(account, now);
      const res = await doFetch(ENDPOINT, {
        headers: { authorization: `Bearer ${token}`, 'anthropic-beta': 'oauth-2025-04-20', accept: 'application/json' },
        signal: AbortSignal.timeout(10_000),
      });
      // Only the status is reported: the request carried a secret and nothing from it is repeated.
      if (!res.ok) throw new Error(`the usage endpoint answered ${res.status}`);
      return parseUsage(await res.json(), new Date(now).toISOString());
    },
  };
}
