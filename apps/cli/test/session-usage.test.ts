import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parseUsageFlag, readClaudeUsage, readCodexUsage, fileLines, readTranscript } from '../src/session-usage.js';

// The usage a worker reports for a claim (dual-execution.md 13.9): numbers as given, or read from its own transcript once; unreadable is null, never zero.

const T = (min: number) => new Date(Date.parse('2030-01-01T00:00:00.000Z') + min * 60_000).toISOString();
const SINCE = Date.parse(T(10));

describe('--usage', () => {
  it('takes three whole numbers and ignores a cost', () => {
    expect(parseUsageFlag('100,50,20')).toEqual({ input: 100, cachedInput: 50, output: 20 });
    expect(parseUsageFlag('100,50,20,0.31')).toEqual({ input: 100, cachedInput: 50, output: 20 });
    expect(parseUsageFlag('100,50')).toBeNull();
    expect(parseUsageFlag('a,b,c')).toBeNull();
    expect(parseUsageFlag('1.5,2,3')).toBeNull();
  });
});

describe('claude transcript', () => {
  const line = (id: string, min: number, u: Record<string, number>) => JSON.stringify({ timestamp: T(min), message: { id, role: 'assistant', usage: u } });
  it('counts each message once with its last usage, only from the claim on, and adds cache writes to the input', () => {
    const text = [
      line('m0', 1, { input_tokens: 999, output_tokens: 999 }),
      line('m1', 11, { input_tokens: 2, cache_creation_input_tokens: 100, cache_read_input_tokens: 10, output_tokens: 5 }),
      line('m1', 11, { input_tokens: 2, cache_creation_input_tokens: 100, cache_read_input_tokens: 10, output_tokens: 40 }),
      line('m2', 12, { input_tokens: 3, cache_read_input_tokens: 200, output_tokens: 7 }),
      'not json "usage"',
    ].join('\n');
    expect(readClaudeUsage(text, SINCE)).toEqual({ input: 105, cachedInput: 210, output: 47 });
  });
  it('gives null when no line falls in the window', () => {
    expect(readClaudeUsage(line('m0', 1, { input_tokens: 5 }), SINCE)).toBeNull();
    expect(readClaudeUsage('', SINCE)).toBeNull();
  });
});

describe('codex rollout', () => {
  const ev = (min: number, input: number, cached: number, output: number) => JSON.stringify({ timestamp: T(min), payload: { type: 'token_count', info: { total_token_usage: { input_tokens: input, cached_input_tokens: cached, output_tokens: output } } } });
  it('is the last running total minus the last total before the claim, with the cached part split out', () => {
    const text = [ev(1, 1000, 400, 100), ev(9, 2000, 900, 300), ev(12, 3000, 1500, 450)].join('\n');
    expect(readCodexUsage(text, SINCE)).toEqual({ input: 400, cachedInput: 600, output: 150 });
  });
  it('events only before the claim are unmeasured, not zero', () => {
    expect(readCodexUsage([ev(1, 1000, 400, 100), ev(9, 2000, 900, 300)].join('\n'), SINCE)).toBeNull();
  });
  it('a file with no token count is null', () => {
    expect(readCodexUsage('{"a":1}', SINCE)).toBeNull();
  });
});

describe('readTranscript', () => {
  it('warns and gives null for an unreadable file or a wrong kind', () => {
    const dir = mkdtempSync(join(tmpdir(), 'kb-su-'));
    expect(readTranscript('claude:' + join(dir, 'missing.jsonl'), 0)).toMatchObject({ usage: null, warning: expect.stringContaining('cannot read') });
    expect(readTranscript('other:x', 0)).toMatchObject({ usage: null });
    const f = join(dir, 't.jsonl');
    writeFileSync(f, JSON.stringify({ timestamp: T(11), message: { id: 'a', usage: { input_tokens: 1, output_tokens: 2 } } }));
    expect(readTranscript('claude:' + f, SINCE)).toEqual({ usage: { input: 1, cachedInput: 0, output: 2 }, warning: null });
  });
});

describe('usage flag and chunked lines', () => {
  it('a fourth value must be a number', () => {
    expect(parseUsageFlag('1,2,3,0.5')).toEqual({ input: 1, cachedInput: 2, output: 3 });
    expect(parseUsageFlag('1,2,3,xyz')).toBeNull();
  });
  it('a character split by a chunk edge and a last line without a newline come out whole', () => {
    const dir = mkdtempSync(join(tmpdir(), 'kb-su-'));
    const f = join(dir, 'u.txt');
    writeFileSync(f, 'a\u00e9\u4e2d\nbb\r\n\u4e2dend', 'utf8');
    for (const size of [1, 2, 3, 5, 64]) expect([...fileLines(f, size)]).toEqual(['a\u00e9\u4e2d', 'bb\r', '\u4e2dend']);
  });
});
