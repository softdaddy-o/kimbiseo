import type { GoldenFixture, Transport } from '@kimbiseo/contracts';

/** Replays a golden fixture through a transport and returns the differences (empty when it matches). */
export async function runGolden(transport: Transport, fixture: GoldenFixture): Promise<string[]> {
  const diffs: string[] = [];
  for (const [i, step] of fixture.steps.entries()) {
    const actual = JSON.parse(JSON.stringify(await transport.call(fixture.module, step.op, step.req)));
    if (JSON.stringify(sortKeys(actual)) !== JSON.stringify(sortKeys(step.res))) {
      diffs.push(`step ${i} (${step.op}): expected ${JSON.stringify(sortKeys(step.res))} got ${JSON.stringify(sortKeys(actual))}`);
    }
  }
  return diffs;
}

function sortKeys(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(sortKeys);
  if (v && typeof v === 'object') {
    return Object.fromEntries(
      Object.entries(v as Record<string, unknown>)
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([k, x]) => [k, sortKeys(x)]),
    );
  }
  return v;
}
