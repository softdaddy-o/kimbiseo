import { mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { runProgramSync } from '@kimbiseo/contracts';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { aclEntries, readServerInfo, restrictToCurrentUser, serverFilePath, writeServerInfo } from '@kimbiseo/host';

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});
const info = { pid: 1, endpoint: 'x', token: 'a'.repeat(48), version: '0.0.0', startedAt: 'now', home: 'h' };

describe('server.json protection', () => {
  it('is readable by the current user only, and the result says so', () => {
    const home = mkdtempSync(join(tmpdir(), 'kb-sf-'));
    dirs.push(home);
    const p = writeServerInfo(home, info);
    expect(p).toEqual({ ok: true });
    expect(readServerInfo(home).status).toBe('ok');
    if (process.platform === 'win32') {
      // Read back with icacls: one entry only, so Users, Everyone and the sandbox groups of the profile folder are gone.
      expect(aclEntries(serverFilePath(home))).toHaveLength(1);
    } else {
      expect(statSync(serverFilePath(home)).mode & 0o777).toBe(0o600);
    }
  });

  it('entries that the file already has of its own (SYSTEM, Administrators: what a file made by an elevated process carries) are removed too', () => {
    if (process.platform !== 'win32') return;
    const dir = mkdtempSync(join(tmpdir(), 'kb-sf-'));
    dirs.push(dir);
    const file = join(dir, 'x.json');
    writeFileSync(file, '{}');
    const icacls = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'icacls.exe');
    // Own (not inherited) entries for two more accounts, as on a CI runner.
    runProgramSync(icacls, [file, '/inheritance:r']);
    runProgramSync(icacls, [file, '/grant', '*S-1-5-18:(F)', '/grant', '*S-1-5-32-544:(F)']);
    expect((aclEntries(file) ?? []).length).toBeGreaterThan(1);
    expect(restrictToCurrentUser(file)).toEqual({ ok: true });
    expect(aclEntries(file)).toHaveLength(1);
  });

  it('a file that cannot be restricted gives a reason instead of passing silently', () => {
    if (process.platform !== 'win32') return;
    const r = restrictToCurrentUser(join(tmpdir(), 'kb-no-such-file-' + Date.now()));
    expect(r.ok).toBe(false);
    expect(r.reason).toMatch(/icacls failed/);
  });
});
