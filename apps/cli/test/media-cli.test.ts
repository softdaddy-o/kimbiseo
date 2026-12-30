import { spawn } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { USER } from '@kimbiseo/contracts';
import { openCredentialStore } from '@kimbiseo/host';
import { kim, makeHome, openAsHost, seedTask } from './helpers.js';
import type { TestHome } from './helpers.js';

// `kim media ...` and `kim submit --media` without a server (docs/architecture/media.md section 5).

const serverBin = join(resolve(fileURLToPath(new URL('../../..', import.meta.url))), 'apps', 'server', 'dist', 'bin.js');
const homes: TestHome[] = [];
const servers: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const stop of servers.splice(0)) await stop();
  for (const h of homes.splice(0)) await h.cleanup();
});

/** A server process of this state folder, stopped by its own handle after the test. */
async function startServerProc(h: TestHome): Promise<void> {
  const child = spawn(process.execPath, [serverBin, '--home', h.home], { env: h.env, windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] });
  let err = '';
  child.stderr.on('data', (d) => (err += d));
  const exited = new Promise<void>((r) => child.once('exit', () => r()));
  servers.push(async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill();
    await exited;
  });
  const end = Date.now() + 90_000;
  for (;;) {
    const r = await kim(h, ['status', '--json', '--server']);
    if (r.code === 0 && JSON.parse(r.stdout).mode === 'server') return;
    if (Date.now() > end) throw new Error('server did not come up: ' + err);
    await new Promise((res) => setTimeout(res, 300));
  }
}

const png = (n: number) => Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(64, n)]);

describe('kim media', () => {
  it('attaches, lists, pins, reports the usage and deletes', async () => {
    const h = makeHome();
    homes.push(h);
    const id = await seedTask(h, 'with media', { state: 'ready' });
    const file = join(h.home, 'shot.png');
    writeFileSync(file, png(1));

    const a = await kim(h, ['media', 'attach', id, file, '--by', 'capture-basic', '--title', 'first shot']);
    expect(a.code).toBe(0);
    const artifact = /\[([^\]]+)\]/.exec(a.stdout)![1]!;
    const again = await kim(h, ['media', 'attach', id, file]);
    expect(again.code).toBe(0);
    expect(again.stdout).toContain('already attached');

    const listed = JSON.parse((await kim(h, ['media', 'list', id, '--json'])).stdout) as Array<Record<string, unknown>>;
    expect(listed).toMatchObject([{ artifactId: artifact, title: 'first shot', state: 'stored', capturedBy: 'capture-basic', pinned: false, bytes: 72 }]);
    expect((await kim(h, ['media', 'pin', artifact])).code).toBe(0);
    expect((await kim(h, ['media', 'list', id])).stdout).toContain('stored pinned');
    expect((await kim(h, ['media', 'unpin', artifact])).code).toBe(0);
    expect((await kim(h, ['media', 'usage'])).stdout).toContain('used 72 of');

    expect((await kim(h, ['media', 'delete', artifact])).code).toBe(0);
    expect((await kim(h, ['media', 'list', id])).stdout).toContain('deleted');
    const gone = await kim(h, ['media', 'pin', artifact]);
    expect(gone.code).toBe(2);
    expect(gone.stderr).toContain('not-stored');
  });

  it('without a server too, the file is recorded for its caller, and only the owner or a coordinator deletes', async () => {
    const h = makeHome();
    homes.push(h);
    const id = await seedTask(h, 'with media', { state: 'ready' });
    const guid = '0f8fad5b-d9cb-469f-a165-70867728950e';
    const store = openCredentialStore(h.home);
    const token = (r: ReturnType<typeof store.issue>) => ('token' in r ? r.token : Promise.reject(new Error(r.refusal)));
    const file = join(h.home, 'shot.png');
    writeFileSync(file, png(6));
    h.env.KIM_TOKEN = await token(store.issue(USER, 'user', { kind: 'session', subject: guid }));
    const a = await kim(h, ['media', 'attach', id, file]);
    expect(a.code).toBe(0);
    const artifact = /\[([^\]]+)\]/.exec(a.stdout)![1]!;
    for (const change of ['delete', 'pin']) {
      const refused = await kim(h, ['media', change, artifact]);
      expect([refused.code, refused.stderr]).toEqual([2, expect.stringContaining('not-owner')]);
    }
    const host = await openAsHost(h);
    try {
      expect((await host.ledger.artifactsGet({ id: artifact }))!.meta).toMatchObject({ by: `session:${guid}` });
      expect((await host.ledger.thread({ taskId: id })).filter((e) => e.text.startsWith('Attached media')).map((e) => e.by)).toEqual([`session:${guid}`]);
    } finally {
      await host.close();
    }
    h.env.KIM_TOKEN = await token(store.issue(USER, 'user', { kind: 'coordinator', subject: guid }));
    expect((await kim(h, ['media', 'delete', artifact])).code).toBe(0);
  });

  it('works through a running server: a file path is handed over, and delete needs a proven owner', { timeout: 240_000 }, async () => {
    const h = makeHome();
    homes.push(h);
    const id = await seedTask(h, 'with media', { state: 'ready' });
    const file = join(h.home, 'shot.png');
    // More than two chunks of the upload.
    const size = 1_200_000;
    writeFileSync(file, Buffer.concat([png(4), Buffer.alloc(size - png(4).length, 5)]));
    await startServerProc(h);

    const a = await kim(h, ['media', 'attach', id, file]);
    expect(a.code).toBe(0);
    const artifact = /\[([^\]]+)\]/.exec(a.stdout)![1]!;
    expect((await kim(h, ['media', 'attach', id, file])).stdout).toContain('already attached');
    expect((await kim(h, ['media', 'list', id])).stdout).toContain('stored');
    expect((await kim(h, ['media', 'usage'])).stdout).toContain(`used ${size} of`);
    const refused = await kim(h, ['media', 'delete', artifact]);
    expect(refused.code).toBe(2);
    expect(refused.stderr).toContain('not-owner');
    expect(refused.stderr).toContain('KIM_TOKEN');
  });

  it('refuses with the reason code and exit 2', async () => {
    const h = makeHome();
    homes.push(h);
    const id = await seedTask(h, 'with media', { state: 'ready' });
    const bad = join(h.home, 'note.txt');
    writeFileSync(bad, 'text');
    const r = await kim(h, ['media', 'attach', id, bad]);
    expect(r.code).toBe(2);
    expect(r.stderr).toContain('bad-type');
    const missing = await kim(h, ['media', 'attach', id, join(h.home, 'none.png')]);
    expect(missing.code).toBe(2);
    expect(missing.stderr).toContain('ENOENT');
  });

  it('submit --media attaches first, and submits nothing when a file cannot be attached', async () => {
    const h = makeHome();
    homes.push(h);
    const id = await seedTask(h, 'outside work', { state: 'ready' });
    expect((await kim(h, ['task', 'executor', id, 'external'])).code).toBe(0);
    expect((await kim(h, ['claim', id, '--for', 'person:min'])).code).toBe(0);
    const result = join(h.home, 'result.md');
    writeFileSync(result, 'what landed');
    const good = join(h.home, 'after.png');
    writeFileSync(good, png(2));
    const wrong = join(h.home, 'wrong.mp4');
    writeFileSync(wrong, png(3));
    const state = async () => (JSON.parse((await kim(h, ['show', id, '--json'])).stdout) as { task: { state: string } }).task.state;

    const refused = await kim(h, ['submit', id, '--result', result, '--kind', 'done', '--media', wrong]);
    expect(refused.code).toBe(2);
    expect(refused.stderr).toContain('type-mismatch');
    expect(refused.stderr).toContain('nothing was submitted');
    expect(await state()).toBe('running');

    expect((await kim(h, ['submit', id, '--result', result, '--kind', 'done', '--media', good])).code).toBe(0);
    expect(await state()).toBe('done');
    expect(JSON.parse((await kim(h, ['media', 'list', id, '--json'])).stdout)).toMatchObject([{ title: 'after.png', state: 'stored' }]);
  });
});
