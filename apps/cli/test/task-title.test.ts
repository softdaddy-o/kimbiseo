import { afterEach, describe, expect, it } from 'vitest';
import { kim, makeHome, seedTask } from './helpers.js';
import type { TestHome } from './helpers.js';

// `kim task title <id> <title...> [--reason "<text>"]` (ledger V36): renames, prints old -> new, and a refusal prints its name and exits 2.

const homes: TestHome[] = [];
afterEach(async () => {
  for (const h of homes.splice(0)) await h.cleanup();
});

describe('kim task title', () => {
  it('renames, prints old -> new, leaves a note on the thread, takes #<number> and joins the words; the list and the search see the new title', async () => {
    const h = makeHome();
    homes.push(h);
    const id = await seedTask(h, 'old name');
    const r = await kim(h, ['task', 'title', id, 'Bake', 'the', 'HLOD', '--reason', 'clearer']);
    expect(r.code).toBe(0);
    expect(r.stdout.trim()).toBe(`title of #${id}: "old name" -> "Bake the HLOD"`);
    const short = await kim(h, ['task', 'title', `#${id}`, 'Bake the HLOD again', '--json']);
    expect(short.code).toBe(0);
    expect(JSON.parse(short.stdout)).toMatchObject({ ok: true, taskId: id, title: { from: 'Bake the HLOD', to: 'Bake the HLOD again' } });
    const body = JSON.parse((await kim(h, ['show', id, '--json'])).stdout) as { task: { title: string }; thread: Array<{ text: string }> };
    expect(body.task.title).toBe('Bake the HLOD again');
    expect(body.thread.map((e) => e.text)).toEqual(['title "old name" -> "Bake the HLOD": clearer', 'title "Bake the HLOD" -> "Bake the HLOD again"']);
    const found = await kim(h, ['task', 'list', '--search', 'hlod again', '--json']);
    expect(found.code).toBe(0);
    expect(found.stdout).toContain('Bake the HLOD again');
    const same = await kim(h, ['task', 'title', id, 'Bake the HLOD again']);
    expect(same.code).toBe(0);
    expect(same.stdout.trim()).toBe(`title of #${id} unchanged: "Bake the HLOD again"`);
  });

  it('a refusal prints its name and exits 2; an empty or long title or a long reason exits 2 before anything is sent', async () => {
    const h = makeHome();
    homes.push(h);
    const id = await seedTask(h, 'keep me');
    const none = await kim(h, ['task', 'title', 'no-such-task', 'x']);
    expect(none.code).toBe(2);
    expect(none.stderr).toMatch(/refused: no-such-task/);
    for (const args of [[id, '   '], [id, 'x'.repeat(201)], [id, 'ok', '--reason', 'r'.repeat(501)]]) {
      const bad = await kim(h, ['task', 'title', ...args]);
      expect(bad.code, args.join(' ').slice(0, 20)).toBe(2);
    }
    expect(JSON.parse((await kim(h, ['show', id, '--json'])).stdout).task.title).toBe('keep me');
  });

  it('with --http it needs the owner token and never prints it', async () => {
    const h = makeHome();
    homes.push(h);
    const secret = 'owner-token-that-must-not-appear-0123456789';
    delete h.env.KIM_HTTP_TOKEN;
    const missing = await kim(h, ['task', 'title', 'x', 'y', '--http', 'http://127.0.0.1:9']);
    expect(missing.code).not.toBe(0);
    expect(missing.stderr).toMatch(/KIM_HTTP_TOKEN/);
    h.env.KIM_HTTP_TOKEN = secret;
    try {
      const down = await kim(h, ['task', 'title', 'x', 'y', '--http', 'http://127.0.0.1:9']);
      expect(down.code).not.toBe(0);
      expect(down.stdout + down.stderr).not.toContain(secret);
    } finally {
      delete h.env.KIM_HTTP_TOKEN;
    }
  });
});
