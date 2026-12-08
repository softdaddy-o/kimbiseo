import { ContractError, checkBindAddress as check, isPrivateBindAddress, parseHttpListen } from '@kimbiseo/contracts';

export { isPrivateBindAddress };

/** The shared bind rule (contracts) as a thrown error. Returns the canonical address. */
export function checkBindAddress(addr: string): string {
  const c = check(addr);
  if (!c.ok) throw new ContractError(c.problem);
  return c.addr;
}

/** Parses "127.0.0.1:8787" or "[::1]:8787". */
export function parseHttpAddress(spec: string): { bind: string; port: number } {
  const p = parseHttpListen(spec);
  if (!p.ok) throw new ContractError(p.problem);
  return { bind: p.bind, port: p.port };
}
