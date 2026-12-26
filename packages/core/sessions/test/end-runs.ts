import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { findNodeProcessesByCommandLine, pidExists, sleep } from '@kimbiseo/contracts';
import type { ContractClient, sessionsContract } from '@kimbiseo/contracts';
import { WAIT_LIMIT_MS } from '@kimbiseo/sdk/testing';

export interface ReservedRun {
  sessions: ContractClient<typeof sessionsContract>;
  id: string;
  runDir: string;
}

/** The processes of a run that still live, from its receipt; null: it has no receipt. */
function fromReceipt(runDir: string): number[] | null {
  const receipt = join(runDir, 'receipt.json');
  if (!existsSync(receipt)) return null;
  const { wrapperPid, childPid } = JSON.parse(readFileSync(receipt, 'utf8')) as { wrapperPid?: number; childPid?: number };
  return [wrapperPid, childPid].filter((p): p is number => typeof p === 'number' && pidExists(p));
}

/** What of a run is still there, in words; '' when it is gone. A wrapper without a receipt is found by its command line, which names the run folder. */
async function left(runDir: string): Promise<string> {
  if (!existsSync(runDir)) return ''; // never started
  let pids = fromReceipt(runDir);
  if (pids === null) {
    const found = await findNodeProcessesByCommandLine(runDir);
    if (found === null) return 'unknown, the process list was not readable';
    // The receipt may have been written while the list was read, and it also names the child.
    pids = fromReceipt(runDir) ?? found.map((p) => p.pid);
  }
  return pids.join(', ');
}

/**
 * Ends every run a test reserved, also when the test failed half way, and waits until its processes are gone. A run that waits for its test would otherwise live on
 * until its own time limit. Called before the storage is closed and the folders are removed (the wrapper reads its cancel marker from the run folder). The runs are
 * ended side by side within one limit; what could not be ended is reported together. A child whose wrapper died before it wrote a receipt cannot be found here: a long
 * run therefore uses [waitfile=...] of the scripted CLI, which ends by itself when its wrapper is gone.
 */
export async function endRuns(runs: ReservedRun[]): Promise<void> {
  const all = runs.splice(0);
  const failed: string[] = [];
  const note = (run: ReservedRun, e: unknown) => failed.push(`${run.id}: ${(e as Error).message}`);
  const end = Date.now() + WAIT_LIMIT_MS;
  // Side by side: a cancel that hangs keeps no other run from being cancelled and waited for, and is itself reported at the limit.
  const cancel = async (run: ReservedRun): Promise<void> => {
    let timer: NodeJS.Timeout | undefined;
    const late = new Promise<never>((_, reject) => (timer = setTimeout(() => reject(new Error('the cancel did not come back')), WAIT_LIMIT_MS)));
    await Promise.race([run.sessions.cancel({ commandId: `end-${run.id}`, runId: run.id, reason: 'the test is over' }), late]).finally(() => clearTimeout(timer));
  };
  const gone = async (run: ReservedRun): Promise<void> => {
    for (let rest = await left(run.runDir); rest !== ''; rest = await left(run.runDir)) {
      if (Date.now() > end) throw new Error(`processes left behind: ${rest}`);
      await sleep(50);
    }
  };
  await Promise.all(all.map((run) => cancel(run).catch((e: unknown) => note(run, e)).then(() => gone(run)).catch((e: unknown) => note(run, e))));
  if (failed.length > 0) throw new Error(`runs that did not end: ${failed.join('; ')}`);
}
