// The script that runs on a linked machine (bundled into one file by tools/build-bundles.mjs): `node remote-main.cjs <values.json>`. It runs one
// operation of workspace-git-worktree with the same code the local plugin uses, and prints `{ ok, value | error }` between the two sentinel lines.
import { readFileSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import { classifyOp, finalizeOp, prepareOp, resolveOptions, verifyOp } from './ops.js';
import type { GitWorktreeOptions, Outcome } from './ops.js';

// The same two strings as `LINK_RESULT_BEGIN` and `LINK_RESULT_END` of the contracts (a test keeps them equal); this file imports no package.
const BEGIN = '@@KB-RESULT-BEGIN@@';
const END = '@@KB-RESULT-END@@';

interface Values {
  op: string;
  options: GitWorktreeOptions;
  task?: { id: string | null; project: string | null };
  run?: { id: string };
  ref?: { dir: string; name: string };
  outcome?: Outcome;
}

async function main(): Promise<unknown> {
  const v = JSON.parse(readFileSync(process.argv[2] as string, 'utf8')) as Values;
  // A relative repository on a target would depend on the folder the script happens to run in.
  if (typeof v.options?.repo !== 'string' || !(isAbsolute(v.options.repo) || /^[A-Za-z]:[\\/]/.test(v.options.repo))) throw new Error('the "repo" option must be an absolute path on the machine');
  const o = resolveOptions(v.options);
  switch (v.op) {
    case 'prepare':
      return prepareOp(o, v.task ?? { id: null, project: null }, v.run as { id: string });
    case 'verify':
      return verifyOp(o, v.ref as { dir: string; name: string });
    case 'finalize':
      return finalizeOp(o, v.ref as { dir: string; name: string }, v.outcome as Outcome);
    case 'classify':
      return classifyOp(o);
    default:
      throw new Error(`unknown operation ${String(v.op)}`);
  }
}

main().then(
  (value) => process.stdout.write(`\n${BEGIN}\n${JSON.stringify({ ok: true, value })}\n${END}\n`),
  (e: unknown) => process.stdout.write(`\n${BEGIN}\n${JSON.stringify({ ok: false, error: (e as Error).message })}\n${END}\n`),
);
