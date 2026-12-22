import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { runActivity } from '../src/activity.js';

describe('runActivity', () => {
  const dirs: string[] = [];
  afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });
  const record = (lines: unknown[]) => {
    const d = mkdtempSync(join(tmpdir(), 'kba-'));
    dirs.push(d);
    writeFileSync(join(d, 'stdout.jsonl'), ['not json', ...lines.map((l) => JSON.stringify(l))].join('\n'));
    return d;
  };

  it('reads the session, the commands and the written files of both event shapes, and not the files only read', () => {
    const d = record([
      { type: 'assistant', session_id: 's-1', message: { content: [{ type: 'tool_use', name: 'Bash', input: { command: 'p4 opened' } }, { type: 'tool_use', name: 'Edit', input: { file_path: 'a.ts' } }, { type: 'tool_use', name: 'Read', input: { file_path: 'b.ts' } }] } },
      { type: 'thread.started', thread_id: 't-1' },
      { type: 'item.completed', item: { type: 'command_execution', command: 'p4 diff' } },
      { type: 'item.completed', item: { type: 'file_change', changes: [{ path: 'c.ts' }] } },
    ]);
    expect(runActivity(d)).toEqual({ sessions: ['s-1', 't-1'], commands: ['p4 opened', 'p4 diff'], edited: ['a.ts', 'c.ts'] });
  });

  it('is null without a record or without a session id', () => {
    expect(runActivity(join(tmpdir(), 'kba-none'))).toBeNull();
    expect(runActivity(record([{ type: 'x' }]))).toBeNull();
  });
});
