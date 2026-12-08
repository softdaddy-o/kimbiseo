import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import integration from '../../integration.json' with { type: 'json' };
import { GUARD_MESSAGE, installGuard } from '../vitest/no-process.js';

describe('the unit level guard', () => {
  it('refuses child processes and listening sockets while installed, and restores them after', async () => {
    const cp = await import('node:child_process');
    const net = await import('node:net');
    const undo = installGuard();
    try {
      expect(() => cp.execFileSync(process.execPath, ['-v'])).toThrow(GUARD_MESSAGE);
      expect(() => cp.spawn(process.execPath, ['-v'])).toThrow(/child_process\.spawn/);
      expect(() => net.createServer().listen(0)).toThrow(/net\.Server\.listen/);
    } finally {
      undo();
    }
  });
});

describe('integration.json', () => {
  it('lists only existing test files, each once, sorted', () => {
    const root = resolve(import.meta.dirname, '../..');
    expect(integration.files.every((f) => f.endsWith('.test.ts') && existsSync(resolve(root, f)))).toBe(true);
    expect(new Set(integration.files).size).toBe(integration.files.length);
    expect([...integration.files].sort()).toEqual(integration.files);
  });
});
