import type { CollectionSchema, ContractClient, PluginContext, Query, Rec, Storage, StoragePlugin, Transport, Tx } from '@kimbiseo/contracts';
import { ReadOnlyStorageError, client, storageReadContract } from '@kimbiseo/contracts';

export const manifest: StoragePlugin['manifest'] = {
  slot: 'storage',
  apiVersion: '1.0.0',
  capabilities: { durable: true, exclusiveLock: false, readOnly: true },
};

export interface RemoteOptions {
  /** A transport that reaches the process owning the data (it serves the `storage-read` contract). */
  transport?: Transport;
}

const refuse = (what: string): never => {
  throw new ReadOnlyStorageError(`storage is read-only: ${what} refused`);
};

class RemoteStorage implements Storage {
  constructor(
    private readonly reader: ContractClient<typeof storageReadContract>,
    private readonly ns: string,
  ) {}

  namespace(name: string): Storage {
    if (!/^[A-Za-z][A-Za-z0-9_]*$/.test(name)) throw new Error(`invalid namespace: ${name}`);
    return new RemoteStorage(this.reader, this.ns ? `${this.ns}__${name}` : name);
  }

  async define(_schema: CollectionSchema[]): Promise<void> {
    refuse('define');
  }

  /** Reads only. Each read goes to the owner on its own, so a transaction here is not one snapshot. */
  async transaction<T>(fn: (tx: Tx) => Promise<T>): Promise<T> {
    const ns = this.ns;
    const reader = this.reader;
    const tx: Tx = {
      get: async (c, id) => (await reader.get({ namespace: ns, collection: c, id })) as Rec | null,
      find: async (c, q: Query = {}) =>
        (await reader.find({
          namespace: ns,
          collection: c,
          ...(q.where ? { where: q.where } : {}),
          ...(q.orderBy ? { orderBy: q.orderBy } : {}),
          ...(q.limit !== undefined ? { limit: q.limit } : {}),
        })) as Rec[],
      read: async (log, afterSeq, limit) => (await reader.read({ namespace: ns, log, afterSeq, limit })) as Rec[],
      insert: async () => refuse('insert'),
      update: async () => refuse('update'),
      append: async () => refuse('append'),
      trim: async () => refuse('trim'),
    };
    return fn(tx);
  }

  async close(): Promise<void> {}
}

export function create(ctx: PluginContext): Promise<Storage> {
  const { transport } = ctx.options as RemoteOptions;
  if (!transport || typeof transport.call !== 'function') {
    return Promise.reject(new Error(`storage-remote ${ctx.id}: option "transport" is required`));
  }
  return Promise.resolve(new RemoteStorage(client(storageReadContract, transport), ''));
}
