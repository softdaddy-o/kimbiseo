import { existsSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { z } from 'zod';
import { ConfigError, FORMAT_VERSIONS, client as contractClient, parseHttpListen, parseJsonFile, upgradeConfigDoc, zodProblems } from '@kimbiseo/contracts';
import type { ConfigProblem, ContractDef, Logger, ModuleContext, ModulePlugin, RemoteTransport, Storage, StreamIo, Transport, Clock } from '@kimbiseo/contracts';
import type { ChildTarget } from '@kimbiseo/contracts';
import type { Registry } from '@kimbiseo/registry';

export const ModuleEntrySchema = z
  .object({
    /** npm package (resolved from the host) or folder (relative to the topology file) that exports `module`. */
    package: z.string().min(1).optional(),
    path: z.string().min(1).optional(),
    /** Id of the storage plugin this module writes to. */
    storage: z.string().min(1).optional(),
    options: z.record(z.string(), z.unknown()).default({}),
  })
  .strict()
  .refine((m) => !(m.package && m.path), { message: 'give package or path, not both' });

export const TopologySchema = z
  .object({
    /** Format version of this file (09 4.18). */
    schemaVersion: z.literal(FORMAT_VERSIONS.config),
    hosts: z.record(
      z.string().min(1),
      z
        .object({
          modules: z.array(z.string().min(1)).min(1),
          /**
           * `socket` is reserved. `http` turns the optional http transport on for this host: "<ip>:<port>", one loopback or
           * private-network literal address (a wildcard is refused). `httpTokenEnv` names the environment variable that holds the
           * bearer token (default KIM_HTTP_TOKEN); a token value is never written in this file. `httpHostNames` lists DNS names of this
           * machine (for example its private-network name) that a browser may use in the Host header besides the address; the request
           * must still arrive on the bound address, and any other name is refused as DNS rebinding.
           */
          listen: z.object({ socket: z.string().optional(), http: z.string().optional(), httpTokenEnv: z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/, "must be an environment variable name").optional(), httpHostNames: z.array(z.string().regex(/^(?=.{1,253}$)[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)*$/, 'must be a lower-case DNS name')).max(8).optional() }).strict().optional(),
        })
        .strict(),
    ),
    modules: z.record(z.string().min(1), ModuleEntrySchema).default({}),
    transport: z
      .object({ sameProcess: z.string().min(1).default('inproc'), crossProcess: z.string().min(1).default('stdio') })
      .strict()
      .default({ sameProcess: 'inproc', crossProcess: 'stdio' }),
  })
  .strict();
export type Topology = z.infer<typeof TopologySchema>;

export const DEFAULT_MODULE_STORAGE = 'main-db';

/**
 * Reads a topology file and checks its structure: every module appears on exactly one host, every
 * module on a host has an implementation, and a module entry names something that is hosted.
 * `builtin` lists the modules that need no entry because the host ships them.
 */
export function loadTopologyFile(file: string, builtin: readonly string[] = []): Topology {
  const problems: ConfigProblem[] = [];
  const raw = parseJsonFile(file, readFileSync(file, 'utf8'));
  const parsed = TopologySchema.safeParse(upgradeConfigDoc(file, raw).doc);
  if (!parsed.success) throw new ConfigError(zodProblems(file, parsed.error));
  const t = parsed.data;
  const owner = new Map<string, string>();
  for (const [host, h] of Object.entries(t.hosts)) {
    for (const m of h.modules) {
      const other = owner.get(m);
      if (other !== undefined) {
        problems.push({ file, field: `hosts.${host}.modules`, reason: `module "${m}" is also listed on host "${other}"; each module runs on exactly one host` });
      }
      owner.set(m, host);
      const entry = t.modules[m];
      if (!entry && !builtin.includes(m)) problems.push({ file, field: `modules.${m}`, reason: `module "${m}" is listed on host "${host}" but has no "package" or "path"` });
      if (entry && !entry.package && !entry.path && !builtin.includes(m)) problems.push({ file, field: `modules.${m}`, reason: 'needs "package" or "path"' });
    }
    if (h.listen?.socket) {
      problems.push({ file, field: `hosts.${host}.listen.socket`, reason: 'a listening socket is not set here in this version; remove "socket"' });
    }
    if (h.listen?.httpHostNames && !h.listen.http) problems.push({ file, field: `hosts.${host}.listen.httpHostNames`, reason: 'needs "http"' });
    if (h.listen?.httpTokenEnv && !h.listen.http) problems.push({ file, field: `hosts.${host}.listen.httpTokenEnv`, reason: 'needs "http"' });
    if (h.listen?.http) {
      const parsed = parseHttpListen(h.listen.http);
      if (!parsed.ok) problems.push({ file, field: `hosts.${host}.listen.http`, reason: parsed.problem });
    }
  }
  for (const m of Object.keys(t.modules)) {
    if (!owner.has(m)) problems.push({ file, field: `modules.${m}`, reason: `module "${m}" is not listed on any host` });
  }
  if (problems.length) throw new ConfigError(problems);
  return t;
}

/** Checks the topology against what is loaded: transports exist, storages exist, and no exclusive storage is shared by two hosts. */
export function checkTopologyPlugins(t: Topology, registry: Registry, file = 'topology'): void {
  const problems: ConfigProblem[] = [];
  const manifest = (id: string) => registry.manifestOf(id);
  const sameKit = manifest(t.transport.sameProcess);
  if (sameKit?.slot !== 'transport') problems.push({ file, field: 'transport.sameProcess', reason: `no loaded transport plugin "${t.transport.sameProcess}"` });
  const crossKit = manifest(t.transport.crossProcess);
  if (crossKit?.slot !== 'transport') problems.push({ file, field: 'transport.crossProcess', reason: `no loaded transport plugin "${t.transport.crossProcess}"` });
  else if (!crossKit.capabilities.crossProcess) problems.push({ file, field: 'transport.crossProcess', reason: `transport "${t.transport.crossProcess}" cannot cross processes` });

  const hostsUsing = new Map<string, Set<string>>();
  for (const [host, h] of Object.entries(t.hosts)) {
    for (const m of h.modules) {
      const id = t.modules[m]?.storage ?? DEFAULT_MODULE_STORAGE;
      hostsUsing.set(id, (hostsUsing.get(id) ?? new Set()).add(host));
    }
  }
  for (const [id, hosts] of hostsUsing) {
    const mf = manifest(id);
    if (mf?.slot !== 'storage') {
      problems.push({ file, field: 'modules', reason: `no loaded storage plugin "${id}"` });
      continue;
    }
    if (hosts.size > 1 && mf.capabilities.exclusiveLock) {
      problems.push({
        file,
        field: 'modules',
        reason: `storage "${id}" holds an exclusive lock but hosts ${[...hosts].map((h) => `"${h}"`).join(' and ')} both use it; give each host its own storage plugin id`,
      });
    }
  }
  if (problems.length) throw new ConfigError(problems);
}

/** Imports a module package or file and checks that it exports a usable `module`. */
export async function importModule(entry: z.infer<typeof ModuleEntrySchema>, baseDir: string, resolveFrom: string): Promise<ModulePlugin> {
  if (!entry.package && !entry.path) throw new Error('a module needs a package or a path');
  let url: string;
  if (entry.path) url = pathToFileURL(resolve(baseDir, entry.path)).href;
  else {
    const req = createRequire(pathToFileURL(resolve(resolveFrom, 'noop.js')).href);
    url = pathToFileURL(req.resolve(entry.package as string)).href;
  }
  const mod = (await import(url)) as { module?: ModulePlugin };
  const m = mod.module;
  if (!m || typeof m.create !== 'function' || !m.contract || typeof m.contract.module !== 'string') {
    throw new Error(`${entry.package ?? entry.path} does not export a "module" with a contract and create()`);
  }
  return m;
}

export async function loadModulePlugin(name: string, entry: z.infer<typeof ModuleEntrySchema> | undefined, baseDir: string, resolveFrom: string): Promise<ModulePlugin> {
  if (!entry) throw new Error(`module ${name} has no package or path`);
  const m = await importModule(entry, baseDir, resolveFrom).catch((e: Error) => {
    throw new Error(`module ${name}: ${e.message}`);
  });
  if (m.contract.module !== name) throw new Error(`module ${name}: the package implements the contract "${m.contract.module}"`);
  return m;
}

export interface TopologyHostOptions {
  topology: Topology;
  /** Folder that relative module paths are taken from (the topology file's folder). */
  baseDir: string;
  /** Name of the host this process is. */
  host: string;
  registry: Registry;
  clock: Clock;
  logger: Logger;
  /** How to start another host as a child process serving over the cross-process transport. */
  launch: (host: string) => ChildTarget;
  /** Options for the storage plugin of a host's module (data folders and the like). */
  storageOptions?: (storageId: string, host: string) => Record<string, unknown>;
  /**
   * Start the other hosts of the layout as children (default). A host that was itself started as a child
   * passes false: it serves its own modules and does not start anything.
   */
  startOthers?: boolean;
  validateResponses?: boolean;
  resolveFrom: string;
}

export interface TopologyHost {
  /** Reaches every module of the layout, local or in a child host, without the caller knowing which. */
  transport: Transport;
  /** Modules this process runs. */
  local: string[];
  /** Hosts started as children. */
  children: string[];
  /** Serves `transport` to the process that started this one. */
  serve(io: StreamIo): Promise<void>;
  close(): Promise<void>;
}

export async function startTopologyHost(o: TopologyHostOptions): Promise<TopologyHost> {
  const me = o.topology.hosts[o.host];
  if (!me) throw new ConfigError([{ file: 'topology', field: `hosts.${o.host}`, reason: `no host named "${o.host}"` }]);
  checkTopologyPlugins(o.topology, o.registry);

  const sameKit = (await o.registry.openTransport(o.topology.transport.sameProcess)).kit;
  const crossKit = (await o.registry.openTransport(o.topology.transport.crossProcess)).kit;
  if (!sameKit.local) throw new Error(`transport "${o.topology.transport.sameProcess}" has no same-process mode`);
  const localTransport = sameKit.local(o.validateResponses ? { validateResponses: true } : {});

  const remotes = new Map<string, RemoteTransport>();
  const byModule = new Map<string, RemoteTransport>();
  const storages = new Map<string, Storage>();
  const closeAll = async () => {
    for (const r of remotes.values()) await r.close().catch(() => undefined);
    for (const s of storages.values()) await s.close().catch(() => undefined);
  };

  const router: Transport = {
    call(module, op, req, ctx) {
      const remote = byModule.get(module);
      return remote ? remote.call(module, op, req, ctx) : localTransport.call(module, op, req, ctx);
    },
  };

  try {
    if ((o.startOthers ?? true) && Object.keys(o.topology.hosts).length > 1) {
      if (!crossKit.connect) throw new Error(`transport "${o.topology.transport.crossProcess}" cannot start child hosts`);
      for (const [name, h] of Object.entries(o.topology.hosts)) {
        if (name === o.host) continue;
        const remote = await crossKit.connect(o.launch(name));
        remotes.set(name, remote);
        for (const m of h.modules) byModule.set(m, remote);
      }
    }

    for (const name of me.modules) {
      const entry = o.topology.modules[name];
      const plugin = await loadModulePlugin(name, entry, o.baseDir, o.resolveFrom);
      const storageId = entry?.storage ?? DEFAULT_MODULE_STORAGE;
      let storage = storages.get(storageId);
      if (!storage) {
        storage = (await o.registry.openStorage(storageId, o.storageOptions?.(storageId, o.host))).storage;
        storages.set(storageId, storage);
      }
      const ctx: ModuleContext = {
        storage: storage.namespace(name),
        call: (module, op, req) => router.call(module, op, req),
        clock: o.clock,
        logger: o.logger,
        options: entry?.options ?? {},
      };
      const made = await plugin.create(ctx);
      localTransport.mount(plugin.contract as ContractDef, made.handlers as never);
    }
  } catch (e) {
    await closeAll();
    throw e;
  }

  return {
    transport: router,
    local: [...me.modules],
    children: [...remotes.keys()],
    serve: async (io) => {
      if (!crossKit.serve) throw new Error(`transport "${o.topology.transport.crossProcess}" cannot serve`);
      await crossKit.serve(io, router);
    },
    close: closeAll,
  };
}

/** A typed client for one module of a running layout. */
export function moduleClient<C extends ContractDef>(host: TopologyHost, contract: C) {
  return contractClient(contract, host.transport);
}

export function topologyBaseDir(file: string): string {
  return dirname(resolve(file));
}

export function topologyExists(file: string): boolean {
  return existsSync(file);
}
