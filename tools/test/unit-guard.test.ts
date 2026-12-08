import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import integration from '../../integration.json' with { type: 'json' };
import { GUARD_MESSAGE, installGuard, takeRefusals } from '../vitest/no-process.js';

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
    // The three refusals are recorded; clear them so this test's own afterEach does not fail it.
    expect(takeRefusals()).toEqual(['child_process.execFileSync', 'child_process.spawn', 'net.Server.listen']);
  });

  it('records a refusal that the caller swallowed', async () => {
    const cp = await import('node:child_process');
    // Installed here, as in the first test: the default configuration (what CI runs) has no guard, only the unit configuration does.
    const undo = installGuard();
    try {
      try {
        cp.execFileSync(process.execPath, ['-v']);
      } catch {
        // swallowed on purpose, like the conformance run for git
      }
    } finally {
      undo();
    }
    expect(takeRefusals()).toEqual(['child_process.execFileSync']);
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
