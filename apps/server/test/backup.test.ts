import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { startServer } from '@kimbiseo/server';
import type { RunningServer } from '@kimbiseo/server';
import { makeHome } from './helpers.js';
import type { TestHome } from './helpers.js';

const homes: TestHome[] = [];
const servers: RunningServer[] = [];
afterEach(async () => {
  for (const s of servers.splice(0)) await s.stop().catch(() => undefined);
  for (const h of homes.splice(0)) h.cleanup();
});

const logLines = (home: string, event: string): Array<Record<string, unknown>> => {
  const file = join(home, 'logs', 'kim.log');
  if (!existsSync(file)) return [];
  return readFileSync(file, 'utf8')
    .split(/\r?\n/)
    .filter((l) => l.includes(event))
    .map((l) => {
      try {
        return JSON.parse(l) as Record<string, unknown>;
      } catch {
        return { raw: l };
      }
    });
};

describe('the server backup duty', { timeout: 240_000 }, () => {
  it('writes a backup through its own database, then a restore test of it passes and is recorded', async () => {
    const home = makeHome();
    homes.push(home);
    const s = await startServer({ home: home.home, env: home.env, idleTickMs: 60_000, minRoundGapMs: 20, backup: { firstDelayMs: 0, everyMs: 3_600_000, restoreTestEveryMs: 1 } });
    servers.push(s);
    await s.roundNow();
    const dir = join(home.home, 'backups');
    const made = readdirSync(dir).filter((n) => n.startsWith('kimbiseo-'));
    expect(made).toHaveLength(1);
    expect(logLines(home.home, 'server.backup.written').length).toBeGreaterThanOrEqual(1);
    expect(readdirSync(join(dir, 'config')).filter((n) => n.startsWith('config-'))).toHaveLength(1);
    await s.roundNow();
    await s.backupJob.idle();
    const rec = JSON.parse(readFileSync(join(dir, 'restore-test.json'), 'utf8'));
    expect(rec).toMatchObject({ formatVersion: 1, ok: true, backup: made[0] });
    // not due again within the hour
    await s.roundNow();
    expect(readdirSync(dir).filter((n) => n.startsWith('kimbiseo-'))).toHaveLength(1);
  });

  it('a backup that cannot be restored is reported as a failed restore test and the server keeps running', async () => {
    const home = makeHome();
    homes.push(home);
    const s = await startServer({ home: home.home, env: home.env, idleTickMs: 60_000, minRoundGapMs: 20, backup: { firstDelayMs: 0, everyMs: 3_600_000, restoreTestEveryMs: 1 } });
    servers.push(s);
    await s.roundNow();
    await s.backupJob.idle(); // the first restore test (of the good backup) must end before the file is damaged
    const dir = join(home.home, 'backups');
    const name = readdirSync(dir).find((n) => n.startsWith('kimbiseo-')) as string;
    writeFileSync(join(dir, name, 'db.tar.gz'), 'broken');
    await s.roundNow();
    await s.backupJob.idle();
    const rec = JSON.parse(readFileSync(join(dir, 'restore-test.json'), 'utf8'));
    expect(rec.ok).toBe(false);
    expect(rec.reason).toMatch(/checksum/);
    expect(logLines(home.home, 'server.backup.restore_test').some((l) => JSON.stringify(l).includes('FAILED'))).toBe(true);
    await s.roundNow(); // still serving rounds
  });
});
