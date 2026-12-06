import type { ContractClient, ContractDef, Handlers, Transport } from '@kimbiseo/contracts';
import { ContractError, deepFreeze } from '@kimbiseo/contracts';

export function client<C extends ContractDef>(contract: C, transport: Transport): ContractClient<C> {
  const out: Record<string, (req: unknown) => Promise<unknown>> = {};
  for (const op of [...Object.keys(contract.commands), ...Object.keys(contract.queries)]) {
    out[op] = (req) => transport.call(contract.module, op, req);
  }
  return out as ContractClient<C>;
}

export interface InprocOptions {
  /** Validate responses against the contract too (tests do; production validates the request only). */
  validateResponses?: boolean;
}

interface Mounted {
  contract: ContractDef;
  handlers: Record<string, (req: unknown) => Promise<unknown>>;
}

/** Same-process transport: validates at the boundary and hands out frozen objects instead of copies. */
export function createInprocTransport(opts: InprocOptions = {}): Transport & {
  mount<C extends ContractDef>(contract: C, handlers: Handlers<C>): void;
} {
  const mounted = new Map<string, Mounted>();
  return {
    mount(contract, handlers) {
      if (mounted.has(contract.module)) throw new ContractError(`module ${contract.module} is already mounted`);
      for (const op of [...Object.keys(contract.commands), ...Object.keys(contract.queries)]) {
        if (typeof (handlers as Record<string, unknown>)[op] !== 'function') {
          throw new ContractError(`module ${contract.module} does not implement ${op}`);
        }
      }
      mounted.set(contract.module, { contract, handlers: handlers as Mounted['handlers'] });
    },
    async call(module, op, req) {
      const m = mounted.get(module);
      if (!m) throw new ContractError(`module ${module} is not mounted`);
      const spec = m.contract.commands[op] ?? m.contract.queries[op];
      if (!spec) throw new ContractError(`${module}.${op} is not in the contract`);
      const parsed = spec.req.safeParse(req);
      if (!parsed.success) throw new ContractError(`${module}.${op} request invalid: ${parsed.error.message}`);
      const handler = m.handlers[op]!;
      const res = await handler(parsed.data);
      if (opts.validateResponses) {
        const checked = spec.res.safeParse(res);
        if (!checked.success) throw new ContractError(`${module}.${op} response invalid: ${checked.error.message}`);
        return deepFreeze(checked.data);
      }
      return deepFreeze(res);
    },
  };
}
