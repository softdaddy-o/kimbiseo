#!/usr/bin/env node
// Regenerates the golden contract fixtures from the current implementation (`npm run golden`).
// Review the diff before committing: a changed golden file means a changed contract.
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { AccountConfig, ledgerContract, nullLogger, systemClock, tokensContract } from '@kimbiseo/contracts';
import { createInprocTransport, createTestStorage, fixedClock, sequentialIds } from '@kimbiseo/sdk/testing';
import { createLedger } from '@kimbiseo/ledger';
import { createTokens } from '@kimbiseo/tokens';

const root = fileURLToPath(new URL('..', import.meta.url));

async function generate(module, contract, build, steps, description) {
  const storage = await createTestStorage({ id: 's', options: {}, clock: systemClock, logger: nullLogger });
  const mod = await build(storage.namespace(module));
  const t = createInprocTransport({ validateResponses: true });
  t.mount(contract, mod.handlers);
  const out = [];
  for (const s of steps) {
    const res = JSON.parse(JSON.stringify(await t.call(module, s.op, s.req)));
    out.push({ op: s.op, req: s.req, res });
  }
  await storage.close();
  const dir = join(root, 'packages', 'core', module, 'test', 'fixtures');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'lifecycle.json'), JSON.stringify({ module, description, steps: out }, null, 2) + '\n');
  console.log(`wrote ${module} golden (${out.length} steps)`);
}

const clock = () => fixedClock('2030-01-01T00:00:00.000Z', 0);
const dispatcher = 'dispatcher';

await generate(
  'ledger',
  ledgerContract,
  (storage) => createLedger({ storage, clock: clock(), ids: sequentialIds('task'), retry: { baseMs: 300000, capMs: 3600000, maxAttempts: 3 } }),
  [
    { op: 'create', req: { commandId: 'c1', title: 'say hello', body: { prompt: 'say hello' }, lane: 'fast', actor: 'user', ack: 'auto' } },
    { op: 'create', req: { commandId: 'c1', title: 'say hello', body: { prompt: 'say hello' }, lane: 'fast', actor: 'user', ack: 'auto' } },
    { op: 'create', req: { commandId: 'c2', title: 'sneaky', lane: 'fast', actor: dispatcher } },
    { op: 'get', req: { id: 'task-0001' } },
    { op: 'transition', req: { commandId: 't1', taskId: 'task-0001', event: 'run-start', rev: 1, actor: dispatcher, evidence: { runId: 'run-1' } } },
    { op: 'transition', req: { commandId: 't2', taskId: 'task-0001', event: 'run-start', rev: 1, actor: dispatcher, evidence: { runId: 'run-2' } } },
    { op: 'transition', req: { commandId: 't3', taskId: 'task-0001', event: 'run-end:fail', rev: 2, actor: dispatcher, evidence: { runId: 'run-1', attempt: 1, retryable: true } } },
    { op: 'get', req: { id: 'task-0001' } },
    { op: 'transition', req: { commandId: 't4', taskId: 'task-0001', event: 'run-start', rev: 3, actor: dispatcher, evidence: { runId: 'run-3' } } },
    { op: 'registerArtifact', req: { commandId: 'a1', taskId: 'task-0001', kind: 'result', path: 'out/result.md' } },
    { op: 'transition', req: { commandId: 't5', taskId: 'task-0001', event: 'run-end:result', rev: 4, actor: dispatcher, evidence: { runId: 'run-3', artifactId: 'task-0002', summary: 'hello' } } },
    { op: 'transitions', req: { taskId: 'task-0001' } },
    { op: 'find', req: { states: ['done'] } },
  ],
  'create, replay, reject, start, retry, finish',
);

await generate(
  'tokens',
  tokensContract,
  (storage) =>
    createTokens({
      storage,
      clock: clock(),
      ids: sequentialIds('tok'),
      accounts: [AccountConfig.parse({ id: 'main', provider: 'p', windows: { '5h': { capacityTokens: 1000 } } })],
    }),
  [
    { op: 'reserve', req: { commandId: 'r1', runKey: 'task-0001:1:0', taskId: 'task-0001', provider: 'p', tier: 'small', estimate: 100 } },
    { op: 'reserve', req: { commandId: 'r1', runKey: 'task-0001:1:0', taskId: 'task-0001', provider: 'p', tier: 'small', estimate: 100 } },
    { op: 'observe', req: { account: 'main', kind: '5h', usedPct: 50, resetAt: '2030-01-01T05:00:00Z', source: 'manual', at: '2030-01-01T00:00:00.000Z' } },
    { op: 'observe', req: { account: 'main', kind: '5h', usedPct: 60, resetAt: '2030-01-01T05:00:00Z', source: 'manual', at: '2030-01-01T00:00:00.000Z' } },
    { op: 'observe', req: { account: 'nobody', kind: '5h', usedPct: 10, source: 'manual' } },
    { op: 'reserve', req: { commandId: 'r2', runKey: 'task-0002:1:0', taskId: 'task-0002', provider: 'p', tier: 'small', estimate: 400 } },
    { op: 'reserve', req: { commandId: 'r3', runKey: 'task-0003:1:0', taskId: 'task-0003', provider: 'p', tier: 'small', estimate: 1 } },
    { op: 'reserve', req: { commandId: 'r4', runKey: 'task-0004:1:0', taskId: 'task-0004', provider: 'p', tier: 'small', estimate: 1, model: 'big', allowModels: [{ model: 'small' }] } },
    { op: 'status', req: {} },
    { op: 'checkModels', req: { models: ['small', 'big'], allowModels: [{ model: 'small', to: '2029-01-01T00:00:00Z' }, { model: 'big', from: '2031-01-01T00:00:00Z' }] } },
    { op: 'record', req: { commandId: 'u1', runId: 'run-1', taskId: 'task-0001', reservationId: 'tok-0001', provider: 'p', model: 'm', usage: { input: 12, cachedInput: 5, output: 3, costUsd: 0.5 } } },
    { op: 'record', req: { commandId: 'u1', runId: 'run-1', taskId: 'task-0001', reservationId: 'tok-0001', provider: 'p', model: 'm', usage: { input: 12, cachedInput: 5, output: 3, costUsd: 0.5 } } },
    { op: 'usage', req: { taskId: 'task-0001' } },
  ],
  'unmeasured permit, observe and its merge rule, budget permit and refusal, model refusal, status, post-run model check, record once',
);
