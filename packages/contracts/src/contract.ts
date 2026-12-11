import { z } from 'zod';
import type { CallContext } from './principal.js';

export interface OpSpec<Q extends z.ZodType = z.ZodType, S extends z.ZodType = z.ZodType> {
  req: Q;
  res: S;
  /**
   * Commands carry a caller-made `commandId` and are idempotent by it. A command may opt out only when
   * it converges derived state from external facts, so replaying it is harmless by construction.
   */
  naturallyIdempotent?: boolean;
}

export interface ContractDef {
  module: string;
  version: string;
  /** Writes. Each request has a `commandId` (see OpSpec.naturallyIdempotent). */
  commands: Record<string, OpSpec>;
  /** Reads. */
  queries: Record<string, OpSpec>;
}

export class ContractError extends Error {
  override name = 'ContractError';
}

export function defineContract<C extends ContractDef>(def: C): C {
  for (const key of Object.keys(def.commands)) {
    if (key in def.queries) throw new ContractError(`${def.module}.${key} is both a command and a query`);
    const spec = def.commands[key]!;
    if (!spec.naturallyIdempotent) {
      const shape = (spec.req as unknown as z.ZodObject).shape as Record<string, unknown> | undefined;
      if (!shape || !('commandId' in shape)) {
        throw new ContractError(`command ${def.module}.${key} must require commandId`);
      }
    }
  }
  return def;
}

type Cmd<C extends ContractDef> = C['commands'];
type Qry<C extends ContractDef> = C['queries'];

/** What a module implements: one function per command and query. */
export type Handlers<C extends ContractDef> = {
  [K in keyof Cmd<C> & string]: (req: z.output<Cmd<C>[K]['req']>, ctx: CallContext) => Promise<z.input<Cmd<C>[K]['res']>>;
} & {
  [K in keyof Qry<C> & string]: (req: z.output<Qry<C>[K]['req']>, ctx: CallContext) => Promise<z.input<Qry<C>[K]['res']>>;
};

/** What a caller sees. */
export type ContractClient<C extends ContractDef> = {
  [K in keyof Cmd<C> & string]: (req: z.input<Cmd<C>[K]['req']>) => Promise<z.output<Cmd<C>[K]['res']>>;
} & {
  [K in keyof Qry<C> & string]: (req: z.input<Qry<C>[K]['req']>) => Promise<z.output<Qry<C>[K]['res']>>;
};

export interface Transport {
  /** `ctx` names the caller; a transport that serves a connection passes the principal it computed, an in-process call without one runs as the host. */
  call(module: string, op: string, req: unknown, ctx?: CallContext): Promise<unknown>;
}

export interface GoldenFixture {
  module: string;
  description?: string;
  steps: Array<{ op: string; req: unknown; res: unknown }>;
}

/** A typed client over any transport. The caller does not know which transport it is. */
export function client<C extends ContractDef>(contract: C, transport: Transport): ContractClient<C> {
  const out: Record<string, (req: unknown) => Promise<unknown>> = {};
  for (const op of [...Object.keys(contract.commands), ...Object.keys(contract.queries)]) {
    out[op] = (req) => transport.call(contract.module, op, req);
  }
  return out as ContractClient<C>;
}

/**
 * Looks up the major version of a module's contract by module name (an http entrance puts it in the path, `/api/<module>/v<major>/<op>`).
 * Returns undefined for a module no listed contract names.
 */
export function contractMajors(contracts: readonly Pick<ContractDef, 'module' | 'version'>[]): (module: string) => number | undefined {
  const table = new Map(contracts.map((c) => [c.module, Number.parseInt(c.version.split('.')[0] ?? '', 10)]));
  return (module) => table.get(module);
}
