import { client, contractMajors, dispatcherContract, healthContract, ledgerContract, resourcesContract, sessionsContract } from '@kimbiseo/contracts';
import type { Transport } from '@kimbiseo/contracts';
import type { ReportSource } from '@kimbiseo/reports';
import type { Backend } from './backend.js';

// `kim report` documents are built by @kimbiseo/reports (the same code the server runs for the web page); this file only makes the source of the queries.

/** The queries of a backend (a running server over its socket, or a host started in this process). */
export function sourceFromBackend(b: Pick<Backend, 'ledger' | 'resources' | 'dispatcher' | 'sessions'>, health?: ReportSource['health']): ReportSource {
  return { ledger: b.ledger, sessions: b.sessions, resources: b.resources, dispatcher: b.dispatcher, ...(health ? { health } : {}) };
}

/** A transport for the web entrance: POST /api/<module>/v<major>/<op> with the owner token. */
function httpTransport(url: string, token: string): Transport {
  const majors = contractMajors([ledgerContract, resourcesContract, dispatcherContract, healthContract, sessionsContract]);
  return {
    async call(module, op, req) {
      const major = majors(module);
      if (major === undefined) throw new Error(`no contract for module ${module}`);
      const res = await fetch(new URL(`/api/${encodeURIComponent(module)}/v${major}/${encodeURIComponent(op)}`, url), {
        method: 'POST',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: JSON.stringify(req ?? {}),
        signal: AbortSignal.timeout(15_000),
      });
      const body = (await res.json().catch(() => null)) as { ok?: boolean; res?: unknown; error?: { message?: string } } | null;
      if (!res.ok || body === null || body.ok === false || !('res' in body)) throw new Error(body?.error?.message ?? `the call failed with HTTP ${res.status}`);
      return body.res;
    },
  };
}

/** The queries through the web entrance (`--http <url>`, the owner token in KIM_HTTP_TOKEN). The health report is read there too. */
export function sourceFromHttp(url: string, token: string): ReportSource {
  const t = httpTransport(url, token);
  return {
    ledger: client(ledgerContract, t),
    sessions: client(sessionsContract, t),
    resources: client(resourcesContract, t),
    dispatcher: client(dispatcherContract, t),
    health: client(healthContract, t),
  };
}
