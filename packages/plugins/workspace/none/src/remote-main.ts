// The script that runs on a linked machine (bundled into one file by tools/build-bundles.mjs): `node remote-main.cjs <values.json>`. It prepares the one
// shared folder of workspace-none under the machine's own work folder and prints `{ ok, value | error }` between the two sentinel lines.
import { mkdirSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';

// The same two strings as `LINK_RESULT_BEGIN` and `LINK_RESULT_END` of the contracts (a test keeps them equal); this file imports no package.
const BEGIN = '@@KB-RESULT-BEGIN@@';
const END = '@@KB-RESULT-END@@';

interface Values {
  op: string;
  options: { dir?: string };
}

/** The folder is relative to the working folder of the script, which the link sets to the machine's work folder. */
export const DEFAULT_REMOTE_DIR = 'workspace';

function main(): unknown {
  const v = JSON.parse(readFileSync(process.argv[2] as string, 'utf8')) as Values;
  const dir = resolve(v.options?.dir ?? DEFAULT_REMOTE_DIR);
  switch (v.op) {
    case 'prepare':
      mkdirSync(dir, { recursive: true });
      return { cwd: dir, ref: { dir } };
    case 'finalize':
      return { kept: true };
    case 'classify':
      return [];
    default:
      throw new Error(`unknown operation ${String(v.op)}`);
  }
}

try {
  process.stdout.write(`\n${BEGIN}\n${JSON.stringify({ ok: true, value: main() })}\n${END}\n`);
} catch (e) {
  process.stdout.write(`\n${BEGIN}\n${JSON.stringify({ ok: false, error: (e as Error).message })}\n${END}\n`);
}
