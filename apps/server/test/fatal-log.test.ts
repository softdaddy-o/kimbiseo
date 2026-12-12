import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { FATAL_LOG, recordServerExit } from '../src/fatal-log.js';

describe('server exit log', () => {
  it('appends one line per event and never throws', () => {
    const home = mkdtempSync(join(tmpdir(), 'kb-fatal-'));
    try {
      recordServerExit(home, 'exit code=0', Date.parse('2026-12-12T04:52:47Z'));
      recordServerExit(home, 'start failed: a\nb', Date.parse('2026-12-12T04:52:48Z'));
      const lines = readFileSync(join(home, 'logs', FATAL_LOG), 'utf8').trim().split('\n');
      expect(lines).toHaveLength(2);
      expect(lines[0]).toContain('2026-12-12T04:52:47.000Z');
      expect(lines[1]).toContain('start failed: a | b');
      expect(() => recordServerExit(join(home, 'logs', FATAL_LOG, 'x'), 'unwritable')).not.toThrow();
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it('the server program records its start and its exit, also when it cannot start (bad config)', () => {
    const home = mkdtempSync(join(tmpdir(), 'kb-fatal-'));
    try {
      mkdirSync(join(home, 'config'), { recursive: true });
      writeFileSync(join(home, 'config', 'plugins.json'), '{ not json');
      const bin = fileURLToPath(new URL('../dist/bin.js', import.meta.url));
      const r = spawnSync(process.execPath, [bin, '--home', home], { env: { ...process.env, KIMBISEO_HOME: home }, encoding: 'utf8', timeout: 60_000 });
      const text = readFileSync(join(home, 'logs', FATAL_LOG), 'utf8');
      expect(text).toMatch(/start home=/);
      expect(text).toMatch(new RegExp(`exit code=${r.status}`));
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});
