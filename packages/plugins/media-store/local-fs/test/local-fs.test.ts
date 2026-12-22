import { existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { createTestRegistry, runConformance } from '@kimbiseo/sdk/testing';

const registry = await createTestRegistry({ plugins: [{ id: 'fs', package: '@kimbiseo/media-store-local-fs' }] });
const made: string[] = [];
afterAll(() => made.forEach((f) => rmSync(f, { recursive: true, force: true })));
const temp = (): string => {
  const d = mkdtempSync(join(tmpdir(), 'kb-localfs-'));
  made.push(d);
  return d;
};
const open = async (dir: string) => (await registry.mediaStores.open('fs', { id: 'local', options: { dir, installationId: 'inst' } }))!;
async function* one(text: string) {
  yield Buffer.from(text);
}
const put = async (s: Awaited<ReturnType<typeof open>>, key: string, text: string) => s.put(key, one(text), { bytes: text.length, mime: 'video/mp4' });

describe('local-fs', () => {
  it('passes the media-store suite', async () => {
    const results = await runConformance(registry, 'fs');
    expect(results.length).toBeGreaterThan(5);
    expect(results.filter((r) => r.status !== 'pass')).toEqual([]);
  });

  it('needs an existing folder', async () => {
    await expect(open(join(temp(), 'nope'))).rejects.toMatchObject({ code: 'store-unavailable' });
  });

  it('counts and touches only its own prefix', async () => {
    const dir = temp();
    writeFileSync(join(dir, 'unrelated'), 'keep me');
    const s = await open(dir);
    await put(s, '1/a.mp4', 'abc');
    expect(readFileSync(join(dir, 'inst', '1', 'a.mp4'), 'utf8')).toBe('abc');
    expect(await s.usage()).toEqual({ bytes: 3 });
  });

  it('follows no link out of the folder: a linked directory or a second hard link is unsafe-path', async () => {
    const dir = temp();
    const outside = temp();
    writeFileSync(join(outside, 'secret'), 'secret');
    const s = await open(dir);
    await put(s, '1/a.mp4', 'abc');
    // A junction on Windows, a symlink elsewhere.
    symlinkSync(outside, join(dir, 'inst', '2'), 'junction');
    for (const p of [() => s.open('2/secret'), () => s.stat('2/secret'), () => s.delete('2/secret'), () => put(s, '2/new.mp4', 'x')]) await expect(p()).rejects.toMatchObject({ code: 'unsafe-path' });
    expect(existsSync(join(outside, 'new.mp4'))).toBe(false);
    expect(await s.usage()).toEqual({ bytes: 3 });
    linkSync(join(outside, 'secret'), join(dir, 'inst', '1', 'hard'));
    for (const p of [() => s.open('1/hard'), () => s.delete('1/hard')]) await expect(p()).rejects.toMatchObject({ code: 'unsafe-path' });
    expect(readFileSync(join(outside, 'secret'), 'utf8')).toBe('secret');
  });

  it('refuses a prefix that is a link', async () => {
    const dir = temp();
    symlinkSync(temp(), join(dir, 'inst'), 'junction');
    const s = await open(dir);
    await expect(put(s, '1/a.mp4', 'x')).rejects.toMatchObject({ code: 'unsafe-path' });
  });

  it('sweeps only old temporary parts', async () => {
    const dir = temp();
    const s = await open(dir);
    await put(s, '1/a.mp4', 'abc');
    mkdirSync(join(dir, 'inst', '2'), { recursive: true });
    const old = join(dir, 'inst', '2', 'b.mp4.part-dead');
    writeFileSync(old, 'x');
    utimesSync(old, new Date(0), new Date(0));
    writeFileSync(join(dir, 'inst', '2', 'c.mp4.part-new'), 'y');
    expect(await s.sweepTemp(3600)).toBe(1);
    expect(existsSync(old)).toBe(false);
    expect(await s.stat('1/a.mp4')).toEqual({ bytes: 3 });
  });
});
