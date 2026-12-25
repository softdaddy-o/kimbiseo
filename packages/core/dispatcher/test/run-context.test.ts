import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { RunView, Storage, TaskView } from '@kimbiseo/contracts';
import { CAPABILITY_PROTOCOL, OUTCOME_PROTOCOL, RESULT_PROTOCOL, nullLogger, systemClock } from '@kimbiseo/contracts';
import { createTestStorage } from '@kimbiseo/sdk/testing';
import { buildTaskContext, contextCap, createDispatcher } from '@kimbiseo/dispatcher';

const NOW = '2030-01-01T00:00:00.000Z';
type Row = { at: string; by: string; kind: string; text: string };
const entry = (i: number, text = `entry ${i}`, kind = 'comment'): Row => ({ at: new Date(Date.UTC(2029, 5, 1, 9, i)).toISOString(), by: i % 2 ? 'worker' : 'user', kind, text });
const wide = String.fromCodePoint(44032); // a three-byte character
const file = (kind: string, path: string, hash = '') => ({ kind, path, hash });
const build = (thread: Row[], artifacts: ReturnType<typeof file>[], maxEntries = 20, startBudget?: number) =>
  buildTaskContext({ thread: thread as never, artifacts: artifacts as never, maxEntries, ...(startBudget !== undefined ? { startBudget } : {}) });

describe('buildTaskContext', () => {
  it('is empty for a task with no thread entry and no file', () => {
    expect(build([], [])).toMatchObject({ text: '', meta: { entries: 0, artifacts: 0, bytes: 0, truncated: false } });
  });

  it('lists the entries oldest first with role, kind and time, then the files with their paths', () => {
    const r = build([entry(0), entry(1, 'second', 'decision')], [file('report', 'reports/L-1/summary.md', 'sha256:aa')]);
    const lines = r.text.split('\n');
    expect(lines.findIndex((l) => l.includes('entry 0'))).toBeLessThan(lines.findIndex((l) => l.includes('second')));
    expect(r.text).toContain('[2029-06-01T09:01:00.000Z worker decision] second');
    expect(r.text).toContain('- report: reports/L-1/summary.md (sha256:aa)');
    expect(r.meta).toMatchObject({ entries: 2, artifacts: 1, truncated: false, bytes: Buffer.byteLength(r.text) });
  });

  it('keeps the newest entries when there are more than the limit, and says earlier ones exist', () => {
    const r = build(Array.from({ length: 21 }, (_, i) => entry(i)), []);
    expect(r.meta).toMatchObject({ entries: 20, truncated: true });
    expect(r.text).not.toContain('entry 0\n');
    expect(r.text).toContain('entry 20');
    expect(r.text).toContain('earlier entries are not shown');
  });

  it('stays within the cap that follows the profile startBudget, dropping the oldest entries first', () => {
    const thread = Array.from({ length: 20 }, (_, i) => entry(i, `${'x'.repeat(200)} #${i}`));
    for (const budget of [400, 1000, 4000]) {
      const r = build(thread, [file('result', 'r/result.md')], 20, budget);
      expect(r.meta.cap).toBe(contextCap(budget));
      expect(r.meta.bytes).toBeLessThanOrEqual(r.meta.cap);
      expect(Buffer.byteLength(r.text)).toBe(r.meta.bytes);
      expect(r.meta.truncated).toBe(true);
      if (budget >= 1000) expect(r.text).toContain('#19');
    }
  });

  it('cuts an oversized newest entry by bytes instead of leaving an empty block, and never splits an emoji', () => {
    const korean = build([entry(0, wide.repeat(1500))], [], 20, 2000);
    expect(korean.meta.entries).toBe(1);
    expect(korean.meta.bytes).toBeLessThanOrEqual(2000);
    expect(korean.text).toContain(wide);
    const emoji = build([entry(0, `a${'😀'.repeat(1000)}`)], []);
    expect(emoji.text).not.toContain('�');
    expect(Buffer.from(emoji.text, 'utf8').toString('utf8')).toBe(emoji.text);
  });

  it('leaves the block out when not even a cut entry fits', () => {
    const r = build([entry(0, 'q'.repeat(50))], [], 20, 256);
    expect(r.meta.cap).toBe(256);
    const tiny = buildTaskContext({ thread: [{ ...entry(0, 'q'.repeat(50)), by: 'b'.repeat(400) } as never], artifacts: [], maxEntries: 20, startBudget: 256 });
    expect(tiny).toMatchObject({ text: '', meta: { entries: 0, artifacts: 0, bytes: 0, truncated: true } });
    expect(r.text).not.toBe('');
  });

  it('drops older entries before it drops files', () => {
    const thread = [entry(0, 'a'.repeat(300)), entry(1, 'b'.repeat(300)), entry(2, 'c'.repeat(300))];
    const r = build(thread, [file('report', 'r/keep.md')], 20, 560);
    expect(r.meta.entries).toBeLessThan(3);
    expect(r.text).toContain('r/keep.md');
    expect(r.text).toContain('ccc');
  });

  it('clips one very long entry instead of dropping all of them', () => {
    const r = build([entry(0, 'y'.repeat(50_000))], []);
    expect(r.meta).toMatchObject({ entries: 1, truncated: true });
    expect(r.meta.bytes).toBeLessThanOrEqual(r.meta.cap);
  });
});

// Every worker run ends with the way to say a tool is missing (abilities.md); these tests are about the task text and its history, so the line is taken off.
const bare = (prompt: string | undefined): string => (prompt ?? '').replace(`\n\n${CAPABILITY_PROTOCOL}\n\n${RESULT_PROTOCOL}\n\n${OUTCOME_PROTOCOL}`, '');

describe('dispatcher run prompt', () => {
  let storage: Storage;
  beforeEach(async () => {
    storage = await createTestStorage({ id: 's', options: {}, clock: systemClock, logger: nullLogger });
  });
  afterEach(async () => {
    await storage.close();
  });

  const baseTask = { id: 't1', rev: 1, state: 'ready', title: 'job', body: { prompt: 'continue the export fix' }, lane: 'fast', tier: 'small', priority: 0, runId: null, nextRunAt: null, ack: 'auto', createdAt: NOW } as unknown as TaskView;

  async function start(opts: { answered?: Array<Record<string, unknown>>; body?: Record<string, unknown>; thread: Row[]; files: ReturnType<typeof file>[]; profile?: Record<string, unknown>; ledgerThrows?: boolean; extra?: Record<string, unknown>; project?: string }) {
    const named = opts.body ? ({ ...baseTask, body: opts.body } as unknown as TaskView) : baseTask;
    const task = opts.project ? { ...named, project: opts.project } : named;
    const reserved: Array<{ spec: { prompt: string; startBudget?: number; taskContext?: Record<string, unknown> } }> = [];
    const calls: Array<Record<string, unknown>> = [];
    const ledger = {
      get: async () => task,
      find: async () => [task],
      projects: async () => [],
      transitions: async () => [],
      asks: async () => opts.answered ?? [],
      registerArtifact: async () => ({ ok: true, id: 'a' }),
      transition: async () => ({ ok: true, state: 'running', rev: 2, rule: 'x', replayed: false }),
      thread: async (req: { limit: number; order: string }) => {
        if (opts.ledgerThrows) throw new Error('boom');
        calls.push(req);
        const rows = req.order === 'desc' ? [...opts.thread].reverse() : [...opts.thread];
        return rows.slice(0, req.limit);
      },
      artifactsList: async (req: { limit: number }) => opts.files.slice(0, req.limit),
    };
    const sessions = {
      active: async () => [],
      byTask: async () => [],
      get: async () => null,
      refresh: async () => ({ run: null }),
      start: async () => ({ ok: true, reason: null, run: { id: 'new-1', status: 'running' } as RunView }),
      cancel: async () => ({ run: null }),
      reserveRun: async (req: { spec: { prompt: string } }) => {
        reserved.push(req as never);
        return { run: { id: 'new-1', status: 'reserved', runKey: 'k', taskId: 't1', taskRev: 1, attempt: 1 } as unknown as RunView, created: true };
      },
    };
    const tokens = { record: async () => ({ ok: true, recorded: true }), reserve: async () => ({ allow: true, reservationId: 'res', account: null, reasonCode: 'ok' }), release: async () => ({ ok: true }) };
    const d = await createDispatcher({
      storage,
      ledger: ledger as never,
      sessions: sessions as never,
      tokens: tokens as never,
      providers: () => [{ id: 'fake', capabilities: { structuredOutput: 'none' } }] as never,
      profiles: { 'worker-small': { model: 'm', timeoutSec: 5, prefer: ['fake'], ...(opts.profile ?? {}) } },
      workDir: '/work',
      ...(opts.extra ?? {}),
    } as never);
    await d.tick();
    return { spec: reserved[0]?.spec, calls };
  }

  it('adds the thread tail and the report paths of a migrated ready task to the prompt, and records the sizes', async () => {
    const { spec, calls } = await start({ thread: [entry(0, 'user asked for the fix'), entry(1, 'worker found the cause', 'result')], files: [file('report', 'reports/L-100/summary.md', 'sha256:ab')] });
    expect(spec?.prompt.startsWith('continue the export fix\n\n')).toBe(true);
    expect(spec?.prompt).toContain('user asked for the fix');
    expect(spec?.prompt).toContain('worker found the cause');
    expect(spec?.prompt).toContain('reports/L-100/summary.md');
    expect(spec?.taskContext).toMatchObject({ entries: 2, artifacts: 1, truncated: false });
    expect(calls[0]).toMatchObject({ order: 'desc', limit: 21 });
  });

  it('puts a long thread in order: the newest 20 of 25 entries, oldest first, the newest last', async () => {
    const thread = Array.from({ length: 25 }, (_, i) => entry(i, `line-${String(i).padStart(2, '0')}`));
    const { spec } = await start({ thread, files: [] });
    const prompt = spec?.prompt ?? '';
    const at = (i: number) => prompt.indexOf(`line-${String(i).padStart(2, '0')}`);
    expect(at(4)).toBe(-1);
    expect(at(5)).toBeGreaterThan(-1);
    for (let i = 6; i < 25; i++) expect(at(i)).toBeGreaterThan(at(i - 1));
    expect(prompt).toContain('earlier entries are not shown');
  });

  it('tells the run the description that replaced the filed request', async () => {
    const { spec } = await start({ thread: [], files: [], body: { description: 'implement it now', replacedPrompt: 'do not implement yet' } });
    expect(bare(spec?.prompt)).toBe('job\n\nimplement it now');
  });

  it('gives the run the newest answer to a question whole, whatever the history leaves out', async () => {
    const words = `  ${'long words '.repeat(300)}END `;
    const thread = [entry(0, words.trim()), ...Array.from({ length: 30 }, (_, i) => entry(i + 1, `note ${i}`))];
    const answered = [
      { question: 'Which disk?', answeredAt: '2029-06-01T10:00:00.000Z', answer: { text: words } },
      { question: 'Older?', answeredAt: '2029-06-01T08:00:00.000Z', answer: { text: 'old words' } },
    ];
    const { spec } = await start({ thread, files: [], answered });
    expect(spec?.prompt).toContain(`Question: Which disk?\nAnswer: ${words}\n`);
    expect(spec?.prompt).not.toContain('old words');
    const off = await start({ thread: [], files: [], answered, extra: { contextEntries: 0 } });
    expect(off.spec?.prompt).toContain(words);
  });

  it('gives a task with no thread and no file the same prompt as before, with no context record', async () => {
    const { spec } = await start({ thread: [], files: [] });
    expect(bare(spec?.prompt)).toBe('continue the export fix');
    expect(spec?.taskContext).toBeUndefined();
  });

  it('keeps the block within the profile startBudget (measured)', async () => {
    const thread = Array.from({ length: 20 }, (_, i) => entry(i, `${'z'.repeat(300)} #${i}`));
    const { spec } = await start({ thread, files: [file('report', 'r/a.md')], profile: { startBudget: 800 } });
    const tc = spec?.taskContext as { bytes: number; cap: number };
    expect(tc.bytes).toBeLessThanOrEqual(tc.cap);
    expect(tc.cap).toBeLessThanOrEqual(800);
    expect(Buffer.byteLength(bare(spec?.prompt)) - Buffer.byteLength('continue the export fix\n\n')).toBe(tc.bytes);
  });

  it('uses the project profile `<tier profile>@<project>` only when that profile exists', async () => {
    const profiles = { 'worker-small': { model: 'plain', timeoutSec: 5, prefer: ['fake'] }, 'worker-small@docs-code': { model: 'code', timeoutSec: 5, prefer: ['fake'] } };
    expect(((await start({ thread: [], files: [], project: 'docs-code', extra: { profiles } })).spec as { model?: string }).model).toBe('code');
    expect(((await start({ thread: [], files: [], project: 'other', extra: { profiles } })).spec as { model?: string }).model).toBe('plain');
    expect(((await start({ thread: [], files: [], extra: { profiles } })).spec as { model?: string }).model).toBe('plain');
  });

  it('starts the run with the prompt alone when the history cannot be read', async () => {
    const { spec } = await start({ thread: [entry(0)], files: [], ledgerThrows: true });
    expect(bare(spec?.prompt)).toBe('continue the export fix');
  });

  it('turns the block off with contextEntries 0', async () => {
    const { spec } = await start({ thread: [entry(0)], files: [], extra: { contextEntries: 0 } });
    expect(bare(spec?.prompt)).toBe('continue the export fix');
  });
});
