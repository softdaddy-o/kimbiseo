// The operations of `link-ssh` on the target machine (machine-transport.md, 4.2). One CommonJS bundle of this file is copied to the target and run by
// the target's own `node` as `node <file> <values.json>`: `link-local`'s code then does the work on the target's own folders, in the layout of a remote
// machine. The values file is deleted as soon as it is read. The answer is printed between two sentinel lines; the code never prints a value it was given.
import { mkdirSync, readFileSync, unlinkSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { LINK_RESULT_BEGIN, LINK_RESULT_END, LinkError, checkRemoteRel } from '@kimbiseo/contracts';
import type { LinkProbeOptions, LinkStatusOptions, PluginContext, SpawnInput, StopHint } from '@kimbiseo/contracts';
import { create } from './index.js';

interface Values {
  op: string;
  /** The work folder relative to the home of the user (`^[A-Za-z0-9._-]+(/...)*$`). */
  workRoot: string;
  detach?: 'node' | 'wmi';
  [key: string]: unknown;
}

function answer(body: unknown): void {
  process.stdout.write(`\n${LINK_RESULT_BEGIN}\n${JSON.stringify(body)}\n${LINK_RESULT_END}\n`);
}

async function run(values: Values): Promise<unknown> {
  const rel = checkRemoteRel(values.workRoot);
  const workRoot = join(homedir(), ...rel.split('/'));
  mkdirSync(workRoot, { recursive: true, mode: 0o700 });
  const link = create({ options: { workRoot, layout: 'runs', detach: values.detach === 'wmi' ? 'wmi' : 'node' } } as unknown as PluginContext);
  switch (values.op) {
    case 'echo':
      return values.values;
    case 'mkdir':
      mkdirSync(join(workRoot, ...checkRemoteRel(String(values.rel)).split('/')), { recursive: true, mode: 0o700 });
      return { ok: true };
    case 'probe':
      return link.probe(values.options as LinkProbeOptions | undefined);
    case 'status':
      return link.status(values.runs as Array<{ runId: string }>, values.options as LinkStatusOptions | undefined);
    case 'spawn':
      return link.spawnDetached(values.input as SpawnInput);
    case 'stop':
      return link.stop(String(values.runId), values.hint as StopHint | undefined);
    case 'remove':
      await link.removeRun(String(values.runId));
      return { ok: true };
    case 'script':
      return link.exec(String(values.name), (values.values ?? {}) as Record<string, unknown>, { timeoutSec: Number(values.timeoutSec), script: { name: String(values.name), node: String(values.node) } });
    default:
      throw new LinkError('failed', `the target has no operation "${String(values.op).slice(0, 40)}"`);
  }
}

async function main(): Promise<void> {
  const file = process.argv[2];
  let values: Values;
  try {
    values = JSON.parse(readFileSync(file as string, 'utf8')) as Values;
  } catch (e) {
    answer({ ok: false, error: { kind: 'failed', message: `the values file could not be read: ${(e as Error).message}` } });
    return;
  }
  try {
    unlinkSync(file as string);
  } catch {
    // already gone
  }
  try {
    answer({ ok: true, value: await run(values) });
  } catch (e) {
    if (e instanceof LinkError) answer({ ok: false, error: { kind: e.kind, message: e.message, ...(e.code ? { code: e.code } : {}), ...(e.excerpt ? { excerpt: e.excerpt } : {}) } });
    else answer({ ok: false, error: { kind: 'failed', message: (e as Error).message } });
  }
}

void main();
