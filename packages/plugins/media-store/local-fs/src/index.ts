// The `local-fs` media store (docs/architecture/media.md 2.2): objects under `<dir>/<installation id>/`. Nothing outside that
// prefix is read, written or counted, and no link is followed.
import { createHash, randomBytes } from 'node:crypto';
import { constants, createReadStream } from 'node:fs';
import type { Stats } from 'node:fs';
import { access, lstat, mkdir, open, readdir, realpath, rename, stat as statPath, unlink } from 'node:fs/promises';
import { join, resolve, sep } from 'node:path';
import { MediaStoreError, isMediaTempName, isSafeMediaKey } from '@kimbiseo/contracts';
import type { MediaStore, MediaStorePlugin, PluginContext } from '@kimbiseo/contracts';

export const manifest: MediaStorePlugin['manifest'] = { slot: 'media-store', apiVersion: '1.0.0', capabilities: { range: true, signedUrl: false, maxObjectBytes: null } };

const windows = process.platform === 'win32';
const samePath = (a: string, b: string): boolean => (windows ? a.toLowerCase() === b.toLowerCase() : a === b);
const codeOf = (e: unknown): string | undefined => (e as NodeJS.ErrnoException)?.code;
const unsafe = (key: string, why: string): MediaStoreError => new MediaStoreError('unsafe-path', `unsafe path ${key}: ${why}`);

async function lstatOrNull(path: string): Promise<Stats | null> {
  try {
    return await lstat(path);
  } catch (e) {
    if (codeOf(e) === 'ENOENT') return null;
    throw new MediaStoreError('store-unavailable', (e as Error).message);
  }
}

/** A file system failure that is not a refusal of ours is the store not answering. */
const asStoreError = (e: unknown): MediaStoreError => (e instanceof MediaStoreError ? e : new MediaStoreError('store-unavailable', (e as Error).message));

export async function create(ctx: Pick<PluginContext, 'id' | 'options'>): Promise<MediaStore> {
  const { dir, installationId } = ctx.options as { dir?: unknown; installationId?: unknown };
  if (typeof dir !== 'string' || dir === '') throw new MediaStoreError('store-unavailable', 'local-fs needs the option "dir"');
  if (typeof installationId !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(installationId)) throw new MediaStoreError('store-unavailable', 'local-fs needs the option "installationId"');
  let root: string;
  try {
    root = await realpath(resolve(dir));
    if (!(await statPath(root)).isDirectory()) throw new Error('not a directory');
    await access(root, constants.W_OK);
  } catch (e) {
    throw new MediaStoreError('store-unavailable', `the media folder ${dir} cannot be used: ${(e as Error).message}`);
  }
  const prefix = join(root, installationId);
  /** Temporary parts of the uploads this process is running: never swept. */
  const writing = new Set<string>();

  /** The prefix as a real folder of ours, or null when nothing was ever written (or it is gone). */
  async function prefixDir(): Promise<boolean> {
    const s = await lstatOrNull(prefix);
    if (!s) {
      // The configured folder itself missing means the store is unreachable, not empty.
      if (!(await lstatOrNull(root))) throw new MediaStoreError('store-unavailable', `the media folder ${root} is not there`);
      return false;
    }
    if (s.isSymbolicLink() || !s.isDirectory() || !samePath(await realpath(prefix), prefix)) throw unsafe(installationId as string, 'the prefix is a link');
    return true;
  }

  function pathOf(key: string): string {
    if (!isSafeMediaKey(key)) throw unsafe(key, 'not an allowed key');
    const path = resolve(prefix, ...key.split('/'));
    if (!path.startsWith(prefix + sep)) throw unsafe(key, 'it leaves the folder');
    return path;
  }

  /** Every component under the prefix is looked at without following it. Answers the file, or null when it is not there. */
  async function fileAt(key: string): Promise<Stats | null> {
    pathOf(key);
    const parts = key.split('/');
    let at = prefix;
    for (let i = 0; i < parts.length; i++) {
      at = join(at, parts[i]!);
      const s = await lstatOrNull(at);
      if (!s) return null;
      if (s.isSymbolicLink()) throw unsafe(key, 'a link');
      if (i < parts.length - 1 ? !s.isDirectory() : !s.isFile()) throw unsafe(key, 'not a regular file');
      if (i === parts.length - 1) {
        if (s.nlink > 1) throw unsafe(key, 'a file with more than one link');
        // A reparse point that is not reported as a link still shows here.
        if (!samePath(await realpath(at), at)) throw unsafe(key, 'its real path differs');
        return s;
      }
    }
    return null;
  }

  async function makeDirs(key: string): Promise<void> {
    // Not recursive for the configured folder: a folder that went away is not made again elsewhere.
    for (let at = prefix, rest = key.split('/').slice(0, -1); ; at = join(at, rest.shift()!)) {
      await mkdir(at, { mode: 0o700 }).catch((e: unknown) => {
        if (codeOf(e) !== 'EEXIST') throw e;
      });
      const s = await lstat(at);
      if (s.isSymbolicLink() || !s.isDirectory()) throw unsafe(key, 'a link in the way');
      if (rest.length === 0) break;
    }
  }

  /** The files under the prefix; links are not followed and not reported. */
  async function walk(at: string, out: Array<{ path: string; name: string; stats: Stats }> = []): Promise<typeof out> {
    for (const name of await readdir(at)) {
      const path = join(at, name);
      const s = await lstatOrNull(path);
      if (!s || s.isSymbolicLink()) continue;
      if (s.isDirectory()) await walk(path, out);
      else if (s.isFile()) out.push({ path, name, stats: s });
    }
    return out;
  }

  const guard = async <T>(fn: () => Promise<T>): Promise<T> => {
    try {
      return await fn();
    } catch (e) {
      throw asStoreError(e);
    }
  };

  return {
    id: ctx.id,
    capabilities: { ...manifest.capabilities },

    async put(key, body, info) {
      const target = pathOf(key);
      const part = `${target}.part-${randomBytes(8).toString('hex')}`;
      writing.add(part);
      let made = false;
      try {
        await guard(async () => {
          await prefixDir();
          await makeDirs(key);
          await fileAt(key);
        });
        const hash = createHash('sha256');
        let bytes = 0;
        const handle = await guard(() => open(part, 'wx', 0o600));
        made = true;
        try {
          for await (const chunk of body) {
            bytes += chunk.length;
            if (bytes > info.bytes) throw new MediaStoreError('too-large', 'more bytes than announced');
            hash.update(chunk);
            // `writeFile` on a handle writes the whole chunk at the current position.
            await guard(() => handle.writeFile(chunk));
          }
          await guard(() => handle.sync());
        } finally {
          await handle.close();
        }
        await guard(() => rename(part, target));
        made = false;
        return { bytes, hash: hash.digest('hex') };
      } finally {
        if (made) await unlink(part).catch(() => {});
        writing.delete(part);
      }
    },

    async open(key, range) {
      return guard(async () => {
        pathOf(key);
        if (!(await prefixDir()) || !(await fileAt(key))) throw new MediaStoreError('not-found', `no object ${key}`);
        const path = pathOf(key);
        const handle = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
        try {
          const s = await handle.stat();
          const real = await realpath(path);
          const onDisk = await lstat(path);
          if (!s.isFile() || s.nlink > 1 || !samePath(real, path) || onDisk.ino !== s.ino || onDisk.dev !== s.dev) throw unsafe(key, 'the opened file is not the object');
          if (range && !(Number.isInteger(range.start) && Number.isInteger(range.end) && range.start >= 0 && range.start <= range.end && range.end < s.size)) throw new MediaStoreError('bad-range', 'the range is outside the object');
          if (s.size === 0) {
            await handle.close();
            return { body: (async function* () {})(), bytes: 0 };
          }
          const body = createReadStream('', { fd: handle, ...(range ? { start: range.start, end: range.end } : {}) });
          return { body, bytes: range ? range.end - range.start + 1 : s.size };
        } catch (e) {
          await handle.close();
          throw e;
        }
      });
    },

    async stat(key) {
      return guard(async () => {
        pathOf(key);
        // A missing prefix is not proof that an object is gone: it is an unmounted or replaced folder.
        if (!(await prefixDir())) throw new MediaStoreError('store-unavailable', `the folder of this installation is not in ${root}`);
        const s = await fileAt(key);
        return s ? { bytes: s.size } : null;
      });
    },

    async delete(key) {
      return guard(async () => {
        pathOf(key);
        if (!(await prefixDir()) || !(await fileAt(key))) return true;
        await unlink(pathOf(key)).catch((e: unknown) => {
          if (codeOf(e) !== 'ENOENT') throw e;
        });
        return true;
      });
    },

    async usage() {
      return guard(async () => {
        if (!(await prefixDir())) return { bytes: 0 };
        return { bytes: (await walk(prefix)).filter((f) => !isMediaTempName(f.name)).reduce((n, f) => n + f.stats.size, 0) };
      });
    },

    async sweepTemp(olderThanSeconds) {
      return guard(async () => {
        if (!(await prefixDir())) return 0;
        const before = Date.now() - olderThanSeconds * 1000;
        let n = 0;
        for (const f of await walk(prefix)) {
          if (!isMediaTempName(f.name) || writing.has(f.path) || f.stats.mtimeMs > before) continue;
          await unlink(f.path);
          n++;
        }
        return n;
      });
    },
  };
}
