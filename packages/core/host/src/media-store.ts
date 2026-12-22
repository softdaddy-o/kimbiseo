import { mkdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import type { MediaConfig, MediaStore, MediaStoreLookup } from '@kimbiseo/contracts';
import { installationId } from './installation.js';

/**
 * Opens the store of `config/media.json`. The default folder `<home>/media` is made here; a configured `dir` must exist
 * (a relative one is taken from the home).
 */
export async function openMediaStore(home: string, stores: MediaStoreLookup, config: MediaConfig): Promise<MediaStore> {
  const given = config.store.options.dir;
  const dir = typeof given === 'string' ? resolve(home, given) : join(home, 'media');
  if (typeof given !== 'string') mkdirSync(dir, { recursive: true, mode: 0o700 });
  const store = await stores.open(config.store.plugin, { id: config.store.id, options: { ...config.store.options, dir, installationId: installationId(home) } });
  if (!store) throw new Error(`the media-store plugin "${config.store.plugin}" of media.json is not loaded`);
  return store;
}
