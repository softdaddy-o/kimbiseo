import type { CallContext, ContractDef, Handlers, MountableTransport, PluginContext, TransportKit, TransportPlugin } from '@kimbiseo/contracts';
import { ContractError, SYSTEM_CONTEXT, deepFreeze } from '@kimbiseo/contracts';

export const manifest: TransportPlugin['manifest'] = {
  slot: 'transport',
  apiVersion: '1.0.0',
  capabilities: { crossProcess: false, events: true, zeroCopy: true },
};

export interface InprocOptions {
  /** Validate responses against the contract too (tests do; production validates the request only). */
  validateResponses?: boolean;
}

interface Mounted {
  contract: ContractDef;
  handlers: Record<string, (req: unknown, ctx: CallContext) => Promise<unknown>>;
}

/** Same-process transport: validates at the boundary and hands out frozen objects instead of copies. */
export function createInprocTransport(opts: InprocOptions = {}): MountableTransport {
  const mounted = new Map<string, Mounted>();
  return {
    mount<C extends ContractDef>(contract: C, handlers: Handlers<C>) {
      if (mounted.has(contract.module)) throw new ContractError(`module ${contract.module} is already mounted`);
      for (const op of [...Object.keys(contract.commands), ...Object.keys(contract.queries)]) {
        if (typeof (handlers as Record<string, unknown>)[op] !== 'function') {
          throw new ContractError(`module ${contract.module} does not implement ${op}`);
        }
      }
      mounted.set(contract.module, { contract, handlers: handlers as unknown as Mounted['handlers'] });
    },
    mounted: () => [...mounted.values()].map((m) => m.contract),
    async call(module, op, req, ctx) {
      // Every entrance (socket, http, stdio) ends in this call. A machine's runner credential is for the runner module only (resident-runner.md, section 3);
      // every other module would otherwise treat it as a proven caller it has no rule for.
      if (ctx?.principal.kind === 'runner' && module !== 'runner') throw new ContractError(`a runner credential may call only the runner module, not ${module}`);
      const m = mounted.get(module);
      if (!m) throw new ContractError(`module ${module} is not mounted`);
      const spec = m.contract.commands[op] ?? m.contract.queries[op];
      if (!spec) throw new ContractError(`${module}.${op} is not in the contract`);
      const parsed = spec.req.safeParse(req);
      if (!parsed.success) throw new ContractError(`${module}.${op} request invalid: ${parsed.error.message}`);
      const handler = m.handlers[op]!;
      const res = await handler(parsed.data, ctx ?? SYSTEM_CONTEXT);
      if (opts.validateResponses) {
        const checked = spec.res.safeParse(res);
        if (!checked.success) throw new ContractError(`${module}.${op} response invalid: ${checked.error.message}`);
        return deepFreeze(checked.data);
      }
      return deepFreeze(res);
    },
  };
}

export function create(_ctx: PluginContext): TransportKit {
  return { local: (opts) => createInprocTransport(opts) };
}
