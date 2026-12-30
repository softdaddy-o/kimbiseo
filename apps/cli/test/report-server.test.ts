import { spawn } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { openBackend } from '../src/backend.js';
import { openAsHost, kim, makeHome, seedTask } from './helpers.js';
import type { TestHome } from './helpers.js';

// The hard gate of the web report page (#1969 C): the document that `kim report ... --json` prints and the document that the server answers to
// `server.reportProgress` / `server.reportAway` are the same document. Both are built by @kimbiseo/reports; this proves the wiring end to end.

const root = resolve(fileURLToPath(new URL('../../..', import.meta.url)));
const serverBin = join(root, 'apps', 'server', 'dist', 'bin.js');

const homes: TestHome[] = [];
const servers: Array<{ stop(): Promise<void> }> = [];
afterEach(async () => {
  for (const s of servers.splice(0)) await s.stop();
  for (const h of homes.splice(0)) h.cleanup();
});

async function startServerProc(home: TestHome): Promise<void> {
  const child = spawn(process.execPath, [serverBin, '--home', home.home], { env: home.env, windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] });
  let err = '';
  child.stderr.on('data', (d) => (err += d));
  const exited = new Promise<void>((r) => child.once('exit', () => r()));
  servers.push({
    async stop() {
      if (child.exitCode === null && child.signalCode === null) child.kill();
      await exited;
    },
  });
  const end = Date.now() + 90_000;
  for (;;) {
    const r = await kim(home, ['status', '--json', '--server']);
    if (r.code === 0 && JSON.parse(r.stdout).mode === 'server') return;
    if (Date.now() > end) throw new Error('server did not come up: ' + err);
    await new Promise((res) => setTimeout(res, 300));
  }
}

describe('the report documents: the command and the server say the same', { timeout: 240_000 }, () => {
  it('kim report progress --json equals server.reportProgress, and kim report away --since --json equals server.reportAway, for the same time', async () => {
    const home = makeHome();
    homes.push(home);
    const file = join(home.home, 'config', 'plugins.json');
    const plugins = JSON.parse(readFileSync(file, 'utf8')) as { plugins: Array<Record<string, unknown>> };
    plugins.plugins.push({ id: 'judgment-llm', enabled: false });
    writeFileSync(file, JSON.stringify(plugins));
    // a project, a task that waits on the owner with a question, so that the documents have rows
    const seed = { backend: await openAsHost(home) };
    try {
      const be = seed.backend;
      await be.ledger.putProject({ commandId: 'rp-p', id: 'P-rep', title: 'Report project', status: 'active' });
      const created = await be.ledger.create({ commandId: 'rp-t', title: 'a task with a question', body: { prompt: 'x' }, lane: 'fast', actor: 'user', ack: 'auto', project: 'P-rep' });
      if (!created.ok) throw new Error('seed refused');
      const started = await be.ledger.transition({ commandId: 'rp-s', taskId: created.id, event: 'run-start', rev: 1, actor: 'dispatcher', evidence: { runId: 'run-rp' } });
      if (!started.ok) throw new Error(`seed start refused: ${started.reason}`);
      const t = await be.ledger.get({ id: created.id });
      const asked = await be.ledger.transition({ commandId: 'rp-a', taskId: created.id, event: 'run-end:ask', rev: t!.rev, actor: 'dispatcher', evidence: { runId: 'run-rp', ask: { kind: 'direction', subject: 'which', question: 'Which way?', options: ['a', 'b'] } } });
      if (!asked.ok) throw new Error(`seed ask refused: ${asked.reason}`);
    } finally {
      await seed.backend.close();
    }
    await startServerProc(home);

    const cli = await kim(home, ['report', 'progress', '--json']);
    expect(cli.code, cli.stderr).toBe(0);
    const cliDoc = JSON.parse(cli.stdout);
    const cliAway = await kim(home, ['report', 'away', '--since', '2020-01-01T00:00:00Z', '--json']);
    expect([0, 2], cliAway.stderr).toContain(cliAway.code);
    const awayDoc = JSON.parse(cliAway.stdout);

    const opened = await openBackend({ home: home.home, env: home.env, graceMs: 3000 });
    if (!opened.ok) throw new Error(opened.reason);
    try {
      const server = opened.backend.server;
      if (!server) throw new Error('no server');
      const viaServer = await server.reportProgress({ at: cliDoc.at });
      expect(viaServer).toEqual(cliDoc);
      expect(viaServer.projects.rows.map((p: { id: string }) => p.id)).toContain('P-rep');
      expect(viaServer.projectProgress.rows.map((p: { id: string }) => p.id)).toContain('P-rep');
      const awayServer = (await server.reportAway({ at: awayDoc.at, since: '2020-01-01T00:00:00Z' })) as Record<string, unknown>;
      // the health signals are measured at the moment of each call; every other field must be equal
      const strip = (d: Record<string, unknown>) => ({ ...d, problems: ((d.problems as { rows: Array<{ id: string; level: string }> } | null | undefined)?.rows ?? []).map((p) => `${p.id}:${p.level}`) });
      expect(strip(awayServer)).toEqual(strip(awayDoc));
      expect(awayServer.schema).toBe('kim.report.away/1');

      // the overview: one document for the command and the server, also with company work only, whose group is read at each call
      const overview = async (...args: string[]) => {
        const r = await kim(home, ['overview', ...args, '--json']);
        return { code: r.code, doc: JSON.parse(r.stdout) as Record<string, unknown> & { at: string } };
      };
      const whole = await overview();
      expect(whole.code).toBe(0);
      expect(await server.overview({ at: whole.doc.at })).toEqual(whole.doc);
      expect(whole.doc).toMatchObject({ decide: [{ title: 'a task with a question', project: { id: 'P-rep' } }], roadmaps: [{ id: 'P-rep' }], rowsLeftOut: false });
      const unset = await overview('--company');
      expect([unset.code, unset.doc.ready, unset.doc.decide]).toEqual([2, false, null]);
      const settings = join(home.home, 'config', 'overview.json');
      writeFileSync(settings, JSON.stringify({ companyGroups: ['Work'] }));
      const other = await overview('--company');
      expect([other.code, other.doc.decide, other.doc.roadmaps, other.doc.rowsLeftOut]).toEqual([0, [], [], true]);
      expect(await server.overview({ at: other.doc.at, company: true })).toEqual(other.doc);
      const listed = (await opened.backend.ledger.projects({})).find((p) => p.id === 'P-rep')!;
      await opened.backend.ledger.putProject({ commandId: 'rp-p2', id: 'P-rep', title: listed.title, status: 'active', goal: { group: 'Work' } });
      const mine = await overview('--company');
      expect(mine.doc).toMatchObject({ ready: true, decide: [{ title: 'a task with a question' }], roadmaps: [{ id: 'P-rep' }], rowsLeftOut: false });
      expect(await server.overview({ at: mine.doc.at, company: true })).toEqual(mine.doc);
      writeFileSync(settings, '{ broken');
      expect((await overview('--company')).doc.ready).toBe(false);
    } finally {
      await opened.backend.close();
    }
  });

  it('an attached report goes through the server: kim report attach stores it, the thread notes it, server.reportDocument reads it, and an unknown artifact is refused', async () => {
    const home = makeHome();
    homes.push(home);
    const file = join(home.home, 'config', 'plugins.json');
    const plugins = JSON.parse(readFileSync(file, 'utf8')) as { plugins: Array<Record<string, unknown>> };
    plugins.plugins.push({ id: 'judgment-llm', enabled: false });
    writeFileSync(file, JSON.stringify(plugins));
    const id = await seedTask(home, 'a task that gets a report');
    await startServerProc(home);
    const doc = join(home.home, 'design.md');
    writeFileSync(doc, '# Design\n\nbody\n');
    const r = await kim(home, ['report', 'attach', id, doc, '--json']);
    expect(r.code, r.stderr).toBe(0);
    const attached = JSON.parse(r.stdout).attached[0].result as { artifactId: string; duplicate: boolean };
    expect(attached.duplicate).toBe(false);
    const again = JSON.parse((await kim(home, ['report', 'attach', id, doc, '--json'])).stdout).attached[0].result;
    expect(again).toMatchObject({ duplicate: true, artifactId: attached.artifactId });

    const opened = await openBackend({ home: home.home, env: home.env, graceMs: 3000 });
    if (!opened.ok) throw new Error(opened.reason);
    try {
      const server = opened.backend.server;
      if (!server) throw new Error('no server');
      expect(await server.reportDocument({ taskId: id, artifactId: attached.artifactId })).toMatchObject({ ok: true, title: 'Design', format: 'md', hashOk: true, text: '# Design\n\nbody\n' });
      expect(await server.reportDocument({ taskId: id, artifactId: 'nope' })).toEqual({ ok: false, reason: 'not-found' });
      expect(await server.reportAttach({ commandId: 'bad-1', taskId: id, name: '../x.md', content: 'x', runId: null })).toEqual({ ok: false, reason: 'bad-name' });
      const thread = await opened.backend.ledger.thread({ taskId: id, limit: 20 });
      expect(thread.filter((e) => e.text.startsWith('Report attached: Design'))).toHaveLength(1);
    } finally {
      await opened.backend.close();
    }
  });
});
