import type { Handlers, Storage, storageReadContract } from '@kimbiseo/contracts';

/**
 * Handlers for the `storage-read` contract over a storage this process owns. Mounting them lets other
 * processes read (never write) through a `storage-remote` plugin. The collections must already be defined here.
 */
export function storageReadHandlers(storage: Storage): Handlers<typeof storageReadContract> {
  const scoped = (namespace: string): Storage => (namespace ? storage.namespace(namespace) : storage);
  return {
    get: ({ namespace, collection, id }) => scoped(namespace).transaction((tx) => tx.get(collection, id)),
    find: ({ namespace, collection, where, orderBy, limit }) =>
      scoped(namespace).transaction((tx) =>
        tx.find(collection, { ...(where ? { where } : {}), ...(orderBy ? { orderBy } : {}), ...(limit !== undefined ? { limit } : {}) }),
      ),
    read: ({ namespace, log, afterSeq, limit }) => scoped(namespace).transaction((tx) => tx.read(log, afterSeq, limit)),
  };
}
