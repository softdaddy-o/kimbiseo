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

  // The same for the lines the engine writes into the thread and the next step it hands a run (5.6): by the writers' argument positions (a text, note, label or question property or assignment, system(), nextStepAfter, judgmentWait, a `??` default), not by guessing at strings.
  it('no ledger source writes a literal sentence as a thread line or a next-step default', () => {
    const dir = join(__dirname, '..', 'src');
    const bad: string[] = [];
    for (const f of readdirSync(dir).filter((x) => x.endsWith('.ts'))) {
      const src = readFileSync(join(dir, f), 'utf8');
      // Every way the engine hands a sentence to a writer: a text or note or label argument, the system() helper, the next step and judgment wait writers, a `?? 'Sentence'` default.
      // A sentence starts with a capital or an interpolation, or has a space in it; an identifier like 'done' or 'keep-waiting' is data.
      const lit = "[`'\"](?:[A-Z]|\\$\\{|[^'\"`\\n]* )";
      const patterns = [`\\btext:\\s*${lit}`, `\\bnote:\\s*${lit}`, `\\b(?:text|note|label|question)\\s*=\\s*${lit}`, `\\blabel:\\s*${lit}`, `\\blabel:[^,}]*\\? ${lit}`, `\\bsystem\\(${lit}`, `nextStepAfter\\([^,]+,\\s*${lit}`, `judgmentWait\\([^,]+,[^,]+,[^,]+,\\s*${lit}`, `\\?\\? ${lit}`, `\\? [A-Za-z.]+ : ${lit}`];
      for (const re of patterns) for (const m of src.matchAll(new RegExp(re, 'g'))) bad.push(`${f}: ${m[0].slice(0, 80)}`);
    }
    expect(bad).toEqual([]);
  });
});
