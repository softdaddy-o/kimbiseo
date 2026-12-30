import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';

// `ledger.thread` gives at most 1000 entries, the oldest first, and does not say that it is cut: a call without a position or a direction loses the newest entries of a long
// thread and nobody sees it (#2155). So every call in the product names one of them; who shows a thread reads `threadPage`, which counts what it leaves out.

const root = fileURLToPath(new URL('../../..', import.meta.url));

function* sources(dir: string): Generator<string> {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    if (e.name === 'node_modules' || e.name === 'dist' || e.name === 'test' || e.name === 'fixtures') continue;
    const path = join(dir, e.name);
    if (e.isDirectory()) yield* sources(path);
    else if (/\.(ts|mjs|js)$/.test(e.name) && !/\.d\.ts$/.test(e.name)) yield path;
  }
}
/** The calls of the query in a text: through a client (`.thread({ ... })`) and through the page's own caller (`'thread', { ... }`). */
const callsIn = (text: string): string[] => [...text.matchAll(/(?:\.thread\(|call\((?:'ledger', )?'thread', )(\{[^}]*\}|[^)]*)/g)].map((m) => m[1]!);
const named = (call: string): boolean => /\bafterSeq\b/.test(call) || /order: 'desc'/.test(call);

it('every reader of a thread names its position or its direction', () => {
  const calls = ['apps', 'packages', 'packs', 'tools'].flatMap((d) => [...sources(join(root, d))].flatMap((path) => callsIn(readFileSync(path, 'utf8')).map((call) => ({ path: path.slice(root.length), call }))));
  expect(calls.length).toBeGreaterThan(1); // the search still finds calls
  expect(calls.filter((c) => !named(c.call))).toEqual([]);
  // the search sees both ways of calling, and the call that lost the entries
  expect(callsIn("b.ledger.thread({ taskId: id, limit: THREAD_SHOWN }); call('thread', { taskId: t })").filter((c) => !named(c))).toHaveLength(2);
});
