import { z } from 'zod';

// The thin HTTP layer of the Jira plugin. Credentials are never settings values: `auth` names environment variables, and the
// values are read at the moment of a request and never logged or put in an error message.

export const AuthSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('none') }),
  /** Jira Cloud: the account e-mail and an API token, both in environment variables. */
  z.object({ type: z.literal('basic'), userEnv: z.string().min(1), tokenEnv: z.string().min(1) }),
  /** A personal access token (data center) in an environment variable. */
  z.object({ type: z.literal('bearer'), tokenEnv: z.string().min(1) }),
]);
export type Auth = z.infer<typeof AuthSchema>;

export class JiraHttpError extends Error {
  override name = 'JiraHttpError';
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

export interface ClientOptions {
  baseUrl: string;
  auth: Auth;
  timeoutMs: number;
  /** Where credentials are read from (the process environment unless a test says otherwise). */
  env?: Record<string, string | undefined>;
}

export interface Client {
  readonly baseUrl: string;
  /** Resolves to `null` for a 404. Any other failure throws `JiraHttpError`. */
  request(method: 'GET' | 'POST' | 'PUT' | 'DELETE', path: string, opts?: { query?: Record<string, string | number | undefined>; body?: unknown }): Promise<unknown | null>;
}

function header(auth: Auth, env: Record<string, string | undefined>): string | null {
  const need = (name: string): string => {
    const v = env[name];
    if (!v) throw new Error(`the environment variable ${name} is not set`);
    return v;
  };
  if (auth.type === 'none') return null;
  if (auth.type === 'bearer') return `Bearer ${need(auth.tokenEnv)}`;
  return `Basic ${Buffer.from(`${need(auth.userEnv)}:${need(auth.tokenEnv)}`).toString('base64')}`;
}

/** The few error texts Jira sends, shortened. The request itself (with its credentials) is never part of it. */
function reason(body: unknown): string {
  if (!body || typeof body !== 'object') return '';
  const b = body as { errorMessages?: unknown; errors?: unknown; message?: unknown };
  const parts: string[] = [];
  if (Array.isArray(b.errorMessages)) parts.push(...b.errorMessages.filter((m): m is string => typeof m === 'string'));
  if (b.errors && typeof b.errors === 'object') parts.push(...Object.values(b.errors as Record<string, unknown>).filter((m): m is string => typeof m === 'string'));
  if (typeof b.message === 'string') parts.push(b.message);
  return parts.join('; ').slice(0, 200);
}

export function createClient(o: ClientOptions): Client {
  const base = o.baseUrl.replace(/\/+$/, '');
  return {
    baseUrl: base,
    async request(method, path, opts = {}) {
      const url = new URL(base + path);
      for (const [k, v] of Object.entries(opts.query ?? {})) if (v !== undefined) url.searchParams.set(k, String(v));
      const headers: Record<string, string> = { Accept: 'application/json' };
      const auth = header(o.auth, o.env ?? process.env);
      if (auth) headers.Authorization = auth;
      let body: string | undefined;
      if (opts.body !== undefined) {
        headers['Content-Type'] = 'application/json';
        body = JSON.stringify(opts.body);
      }
      const res = await fetch(url, { method, headers, ...(body !== undefined ? { body } : {}), redirect: 'error', signal: AbortSignal.timeout(o.timeoutMs) });
      if (res.status === 404) return null;
      const text = await res.text();
      let json: unknown = null;
      if (text.length) {
        try {
          json = JSON.parse(text);
        } catch {
          json = null;
        }
      }
      if (!res.ok) {
        const retry = res.status === 429 ? ` (retry after ${res.headers.get('retry-after') ?? 'an unknown time'} s)` : '';
        const why = reason(json);
        throw new JiraHttpError(res.status, `Jira answered ${res.status} to ${method} ${path}${retry}${why ? `: ${why}` : ''}`);
      }
      return json ?? {};
    },
  };
}
