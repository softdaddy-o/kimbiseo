import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { nullLogger, systemClock } from '@kimbiseo/contracts';
import type { RunSpec } from '@kimbiseo/contracts';
import { classify, create } from '@kimbiseo/provider-anthropic-api';

const spec: RunSpec = {
  prompt: 'say hello',
  cwd: process.cwd(),
  model: 'claude-test',
  profile: 'worker-small',
  guards: { hooks: [], allowTools: [], denyCommands: [], allowModels: [] },
  timeoutSec: 30,
  runId: 'r1',
};
const SECRET = 'sk-e2e-secret-value';

afterEach(() => vi.unstubAllEnvs());

// The bundled runner as a real child process against a fake proxy on this machine: command, request, parse, classify.
async function withProxy<T>(status: number, fn: (base: string, seen: { auth?: string; body?: string }) => T): Promise<T> {
  const seen: { auth?: string; body?: string } = {};
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      seen.auth = String(req.headers['x-api-key']);
      seen.body = body;
      if (status !== 200) {
        res.writeHead(status, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { type: 'rate_limit_error', message: 'slow down' } }));
        return;
      }
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      const ev = [
        { type: 'message_start', message: { model: 'proxy-model', usage: { input_tokens: 5, output_tokens: 1 } } },
        { type: 'content_block_delta', delta: { type: 'text_delta', text: '{"ok":true}' } },
        { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 4 } },
        { type: 'message_stop' },
      ];
      res.end(ev.map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join(''));
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const port = (server.address() as { port: number }).port;
  try {
    return await fn(`http://127.0.0.1:${port}`, seen);
  } finally {
    server.close();
  }
}

const runCommand = async (base: string) => {
  vi.stubEnv('E2E_KEY', SECRET);
  const provider = create({ id: 'x', options: { baseUrl: base, keyEnv: 'E2E_KEY' }, clock: systemClock, logger: nullLogger });
  const cmd = provider.command(spec);
  // Asynchronous: the fake proxy runs in this process and must keep answering while the runner waits.
  const r = await new Promise<{ status: number; stdout: string; stderr: string }>((resolve) => {
    const child = spawn(cmd.file, cmd.args, { env: process.env, windowsHide: true });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => (stdout += d));
    child.stderr.on('data', (d) => (stderr += d));
    child.on('close', (code) => resolve({ status: code ?? 1, stdout, stderr }));
    child.stdin.end(cmd.stdin);
  });
  return { provider, cmd, r };
};

describe('provider-anthropic-api: runner process against a fake proxy', () => {
  it('returns text, structured result, reported model and usage; the key reaches the proxy only as a header', async () => {
    await withProxy(200, async (base, seen) => {
      const { provider, cmd, r } = await runCommand(base);
      expect(r.status).toBe(0);
      const p = provider.parse(r.stdout, r.stderr, r.status);
      expect(p).toMatchObject({ text: '{"ok":true}', structured: { ok: true }, modelsUsed: ['proxy-model'], usage: { input: 5, output: 4 } });
      expect(seen.auth).toBe(SECRET);
      expect(JSON.stringify(cmd)).not.toContain(SECRET);
      expect(r.stdout + r.stderr).not.toContain(SECRET);
    });
  });

  it('classifies a 429 from the proxy as rate', async () => {
    await withProxy(429, async (base) => {
      const { provider, r } = await runCommand(base);
      expect(r.status).toBe(1);
      const p = provider.parse(r.stdout, r.stderr, r.status);
      expect(classify(p, r.status).class).toBe('rate');
    });
  });
});
