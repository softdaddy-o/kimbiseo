import { isIP } from 'node:net';

// One rule for "where may the http entrance listen", used by the placement file check (host) and by the http transport,
// so the same mistake is refused in the same words at the first place it can be seen.

/** A shorter bearer token is refused: it would be guessable. */
export const MIN_HTTP_TOKEN_LENGTH = 16;

function privateV4(addr: string): boolean {
  const [a, b] = addr.split('.').map(Number) as [number, number];
  return a === 127 || a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127);
}

/**
 * Loopback or private-network (RFC 1918, the shared carrier-grade NAT block that overlay networks use, IPv6 loopback and
 * unique-local) address. Expects the canonical form from `checkBindAddress`.
 */
export function isPrivateBindAddress(addr: string): boolean {
  const kind = isIP(addr);
  if (kind === 4) return privateV4(addr);
  if (kind === 6) return addr === '::1' || /^f[cd][0-9a-f]{2}:/.test(addr);
  return false;
}

export type BindCheck = { ok: true; addr: string } | { ok: false; problem: string };

/**
 * Accepts a literal loopback or private-network address and returns it in canonical form (an IPv6 address is compared as the
 * socket reports it). Refuses a wildcard, a host name (it could resolve to anything), a public or link-local address, an
 * IPv4-mapped IPv6 address and an address with a zone.
 */
export function checkBindAddress(raw: string): BindCheck {
  if (typeof raw !== 'string' || raw === '') return { ok: false, problem: 'the http transport needs a bind address' };
  if (isIP(raw) === 0) return { ok: false, problem: `the http transport binds only to a literal IP address; "${raw}" is not one (a host name or a short form such as "0" could mean a wildcard)` };
  let addr = raw.toLowerCase();
  if (isIP(raw) === 6) {
    try {
      addr = new URL(`http://[${raw}]/`).hostname.slice(1, -1);
    } catch {
      return { ok: false, problem: `"${raw}" is not an address the http transport can bind (an address with a zone is refused)` };
    }
  }
  if (addr === '0.0.0.0' || addr === '::') return { ok: false, problem: `the http transport refuses the wildcard address ${raw}: set 127.0.0.1 or one private-network address` };
  if (!isPrivateBindAddress(addr)) return { ok: false, problem: `the http transport binds only to a loopback or private-network address; ${raw} is neither` };
  return { ok: true, addr };
}

export type HttpListen = { ok: true; bind: string; port: number } | { ok: false; problem: string };

/** Parses "127.0.0.1:8787" or "[::1]:8787" (the form of `hosts.<host>.listen.http` in the placement file). */
export function parseHttpListen(spec: string): HttpListen {
  const m = /^\[([^\]]+)\]:(\d{1,5})$/.exec(spec) ?? /^([^:]+):(\d{1,5})$/.exec(spec);
  if (!m) return { ok: false, problem: `"${spec}" is not an http listen address; write 127.0.0.1:8787 or [::1]:8787` };
  const port = Number(m[2]);
  if (port > 65535) return { ok: false, problem: `port ${port} is out of range` };
  const c = checkBindAddress(m[1] as string);
  return c.ok ? { ok: true, bind: c.addr, port } : c;
}

/** Why a token (the value read from the environment) is not usable, or null. */
export function httpTokenProblem(token: string | undefined, where: string): string | null {
  if (token === undefined || token === '') return `the http transport will not listen without a token: ${where} is not set (there is no unauthenticated mode)`;
  if (token.length < MIN_HTTP_TOKEN_LENGTH) return `the http transport token is shorter than ${MIN_HTTP_TOKEN_LENGTH} characters`;
  return null;
}
