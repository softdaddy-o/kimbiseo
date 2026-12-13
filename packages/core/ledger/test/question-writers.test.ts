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
});
