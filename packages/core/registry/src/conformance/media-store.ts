// The `media-store` suite (docs/architecture/media.md 7): every plugin of the slot passes it.
import { createHash } from 'node:crypto';
import type { MediaStore } from '@kimbiseo/contracts';
import type { ConformanceCase } from './types.js';

/** A fresh, empty store for each case. */
export type MakeMediaStore = () => Promise<MediaStore>;

function check(ok: boolean, message: string): void {
  if (!ok) throw new Error(message);
}

const bytes = (n: number, seed = 1): Buffer => Buffer.from(Array.from({ length: n }, (_, i) => (i * 31 + seed) % 256));
const sha = (b: Uint8Array): string => createHash('sha256').update(b).digest('hex');
async function* chunks(b: Buffer, size = 7): AsyncGenerator<Uint8Array> {
  for (let i = 0; i < b.length; i += size) yield b.subarray(i, i + size);
}
async function read(body: AsyncIterable<Uint8Array>): Promise<Buffer> {
  const parts: Uint8Array[] = [];
  for await (const c of body) parts.push(c);
  return Buffer.concat(parts);
}
async function refused(p: Promise<unknown>): Promise<string | null> {
  try {
    await p;
    return null;
  } catch (e) {
    return String((e as { code?: unknown }).code ?? (e as Error).message);
  }
}
const info = (b: Buffer) => ({ bytes: b.length, mime: 'video/mp4' });
const KEY = '1/0123456789abcdef-clip.mp4';

export const mediaStoreCases: ConformanceCase<MakeMediaStore>[] = [
  {
    name: 'put answers the size and hash it saw, and the object reads back',
    async run(make) {
      const s = await make();
      const data = bytes(1000);
      const put = await s.put(KEY, chunks(data), info(data));
      check(put.bytes === data.length && put.hash === sha(data), 'put answered another size or hash');
      check((await s.stat(KEY))?.bytes === data.length, 'stat does not report the object');
      const got = await s.open(KEY);
      check(got.bytes === data.length && (await read(got.body)).equals(data), 'the object read back differs');
    },
  },
  {
    name: 'a body shorter than announced shows in the answer; a longer one is refused with no object',
    async run(make) {
      const s = await make();
      const data = bytes(100);
      const put = await s.put(KEY, chunks(data), { bytes: 200, mime: 'video/mp4' });
      check(put.bytes === 100 && put.hash === sha(data), 'the short body is not reported');
      const other = '1/fedcba9876543210-long.mp4';
      check((await refused(s.put(other, chunks(data), { bytes: 50, mime: 'video/mp4' }))) !== null, 'a body over the announced size was taken');
      check((await s.stat(other)) === null, 'an object was left under the key');
    },
  },
  {
    name: 'an interrupted put leaves no object under the key and nothing that counts',
    async run(make) {
      const s = await make();
      async function* broken(): AsyncGenerator<Uint8Array> {
        yield bytes(10);
        throw new Error('the client went away');
      }
      check((await refused(s.put(KEY, broken(), { bytes: 100, mime: 'video/mp4' }))) !== null, 'the interrupted put succeeded');
      await s.put('2/0000000000000000-ok.mp4', chunks(bytes(5)), { bytes: 5, mime: 'video/mp4' });
      check((await s.stat(KEY)) === null, 'an object is under the key');
      await s.sweepTemp(0);
      check((await s.usage()).bytes === 5, 'a temporary part is counted');
    },
  },
  {
    name: 'delete is idempotent',
    async run(make) {
      const s = await make();
      const data = bytes(10);
      await s.put(KEY, chunks(data), info(data));
      check((await s.delete(KEY)) === true && (await s.delete(KEY)) === true, 'delete did not answer true twice');
      check((await s.stat(KEY)) === null, 'the object is still there');
    },
  },
  {
    name: 'a range reads that part only',
    async run(make) {
      const s = await make();
      if (!s.capabilities.range) return;
      const data = bytes(300);
      await s.put(KEY, chunks(data), info(data));
      const got = await s.open(KEY, { start: 10, end: 19 });
      check(got.bytes === 10 && (await read(got.body)).equals(data.subarray(10, 20)), 'the range is wrong');
      check((await refused(s.open(KEY, { start: 0, end: 300 }))) !== null, 'a range past the end was taken');
    },
  },
  {
    name: 'usage counts the committed objects',
    async run(make) {
      const s = await make();
      check((await s.usage()).bytes === 0, 'a new store is not empty');
      await s.put(KEY, chunks(bytes(10)), { bytes: 10, mime: 'video/mp4' });
      await s.put('2/0000000000000000-b.mp4', chunks(bytes(30)), { bytes: 30, mime: 'video/mp4' });
      check((await s.usage()).bytes === 40, 'usage is wrong');
    },
  },
  {
    name: 'a key that leaves the store is refused',
    async run(make) {
      const s = await make();
      for (const key of ['../x.mp4', '1/../../x.mp4', '/x.mp4', ['C:', 'x.mp4'].join('/'), '1\\x.mp4', '1//x.mp4', '']) {
        check((await refused(s.put(key, chunks(bytes(1)), { bytes: 1, mime: 'video/mp4' }))) === 'unsafe-path', `put took the key ${JSON.stringify(key)}`);
        check((await refused(s.open(key))) === 'unsafe-path', `open took the key ${JSON.stringify(key)}`);
        check((await refused(s.delete(key))) === 'unsafe-path', `delete took the key ${JSON.stringify(key)}`);
      }
    },
  },
  {
    name: 'signedUrl is there exactly when the capability says so',
    async run(make) {
      const s = await make();
      check(s.capabilities.signedUrl === (typeof s.signedUrl === 'function'), 'signedUrl differs from the capability');
    },
  },
];
