import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

// workflow-config.md 5.6: the owner's message is rendered from properties (decision, conclusion, options). The `question` column keeps only
// the producer's own detail, written by `questionText` of the contracts package. No ledger source may store a literal sentence; the list of exceptions is empty. A new writer
// that passes a literal sentence fails here and must give the question a decision and render it (attentionText) instead.
const SENTENCE_WRITERS: Record<string, number> = {};

describe('question writers', () => {
  it('no ledger source stores a new literal sentence as a question', () => {
    const dir = join(__dirname, '..', 'src');
    const found: Record<string, number> = {};
    for (const f of readdirSync(dir).filter((x) => x.endsWith('.ts'))) {
      const n = (readFileSync(join(dir, f), 'utf8').match(/\bquestion:\s*[`'"]/g) ?? []).length;
      if (n > 0) found[f] = n;
    }
    for (const [f, n] of Object.entries(found)) expect(n, f).toBeLessThanOrEqual(SENTENCE_WRITERS[f] ?? 0);
  });

  // The same for the lines the engine writes into the thread and the next step it hands a run (5.6): by call site, not by string heuristics.
  it('no ledger source writes a literal sentence as a thread line or a next-step default', () => {
    const dir = join(__dirname, '..', 'src');
    const bad: string[] = [];
    for (const f of readdirSync(dir).filter((x) => x.endsWith('.ts'))) {
      const src = readFileSync(join(dir, f), 'utf8');
      for (const m of src.matchAll(/thread\.push\(\{[^}]*?\btext:\s*[`'"]/g)) bad.push(`${f}: ${m[0].slice(0, 80)}`);
      for (const m of src.matchAll(/\blabel:\s*[`'"][A-Za-z]/g)) bad.push(`${f}: ${m[0]}`);
      for (const m of src.matchAll(/\?\? '[A-Z]|\? [a-z.]+ : '[A-Z]/g)) bad.push(`${f}: ${m[0]}`);
    }
    expect(bad).toEqual([]);
  });
});
