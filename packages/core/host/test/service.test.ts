import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { FORMAT_VERSIONS } from '@kimbiseo/contracts';
import { buildWrapper, installService, migrateConfigFiles, planInstall, serviceStatus, taskName, uninstallService, loadingSignOf, serviceTaskRunning, upgradeService, waitForServing } from '@kimbiseo/host';
import type { Exec, UpgradeSteps } from '@kimbiseo/host';

const dirs: string[] = [];
const tmp = (): string => {
  const d = mkdtempSync(join(tmpdir(), 'kb-svc-'));
  dirs.push(d);
  return d;
};
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});

function fakeExec(code = 0): { exec: Exec; calls: string[] } {
  const calls: string[] = [];
  return {
    calls,
    exec: async (file, args) => {
      calls.push([file, ...args].join(' '));
      return { code, stdout: 'ok', stderr: code ? 'access denied' : '' };
    },
  };
}

describe('migrateConfigFiles', () => {
  it('backs the files up, then writes the current schemaVersion; pack files and current files stay as they are', () => {
    const home = tmp();
    const dir = join(home, 'config');
    mkdirSync(join(dir, 'profiles'), { recursive: true });
    writeFileSync(join(dir, 'kimbiseo.json'), JSON.stringify({ logLevel: 'info' }));
    writeFileSync(join(dir, 'profiles', 'a.json'), JSON.stringify({ schemaVersion: FORMAT_VERSIONS.config, model: 'm' }));
    writeFileSync(join(dir, 'packs.json'), JSON.stringify({ packs: [] }));
    const dry = migrateConfigFiles({ home, dryRun: true });
    expect(dry.migrated).toEqual([join(dir, 'kimbiseo.json')]);
    expect(JSON.parse(readFileSync(join(dir, 'kimbiseo.json'), 'utf8')).schemaVersion).toBeUndefined();

    const r = migrateConfigFiles({ home, now: () => new Date('2030-01-01T00:00:00Z') });
    expect(r.migrated).toHaveLength(1);
    expect(r.current).toBe(1);
    expect(JSON.parse(readFileSync(join(dir, 'kimbiseo.json'), 'utf8'))).toEqual({ schemaVersion: FORMAT_VERSIONS.config, logLevel: 'info' });
    expect(JSON.parse(readFileSync(join(r.backupDir as string, 'kimbiseo.json'), 'utf8'))).toEqual({ logLevel: 'info' });
    expect(JSON.parse(readFileSync(join(dir, 'packs.json'), 'utf8'))).toEqual({ packs: [] });
    expect(migrateConfigFiles({ home }).migrated).toEqual([]);
  });

  it('changes nothing when one file is newer than this program', () => {
    const home = tmp();
    const dir = join(home, 'config');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'a.json'), JSON.stringify({ x: 1 }));
    writeFileSync(join(dir, 'b.json'), JSON.stringify({ schemaVersion: 99 }));
    const r = migrateConfigFiles({ home });
    expect(r.problems.map((p) => p.file)).toEqual([join(dir, 'b.json')]);
    expect(JSON.parse(readFileSync(join(dir, 'a.json'), 'utf8')).schemaVersion).toBeUndefined();
    expect(existsSync(join(home, 'config-backups'))).toBe(false);
  });
});

describe('service install', () => {
  const entry = (home: string): string => {
    const f = join(home, 'kim-server.js');
    writeFileSync(f, '');
    return f;
  };

  it('a dry run lists the steps and writes nothing', async () => {
    const home = tmp();
    const { exec, calls } = fakeExec();
    const plan = await installService({ home, platform: 'win32', exec, dryRun: true, serverEntry: entry(home) });
    expect(plan.steps[0]).toContain('/SC ONLOGON');
    expect(plan.steps[0]).toContain('wscript.exe //B //Nologo');
    expect(calls).toEqual([]);
    expect(existsSync(join(home, 'service'))).toBe(false);
  });

  it('registers a logon task that runs the hidden wrapper; uninstall removes both', async () => {
    const home = tmp();
    const { exec, calls } = fakeExec();
    const plan = await installService({ home, platform: 'win32', exec, serverEntry: entry(home) });
    expect(calls[0]).toContain('schtasks /Create /F /TN ' + taskName(home));
    expect(existsSync(plan.wrapperFile)).toBe(true);
    const text = readFileSync(plan.wrapperFile, 'utf8');
    expect(text).toContain(', 0, True)');
    expect(text).toContain('If code = 0 Or code = 2 Or code = 3 Then Exit Do');
    expect((await serviceStatus({ home, platform: 'win32', exec })).registered).toBe(true);
    const gone = await uninstallService({ home, platform: 'win32', exec });
    expect(gone).toEqual({ removedTask: true, removedWrapper: true });
    expect(existsSync(plan.wrapperFile)).toBe(false);
  });

  it('a refused registration leaves no wrapper behind and fails with the reason; a missing entry fails before anything is written', async () => {
    const home = tmp();
    await expect(installService({ home, platform: 'win32', exec: fakeExec(1).exec, serverEntry: entry(home) })).rejects.toThrow(/access denied/);
    expect(existsSync(planInstall({ home, platform: 'win32' }).wrapperFile)).toBe(false);
    const fresh = tmp();
    await expect(installService({ home: fresh, platform: 'win32', exec: fakeExec().exec, serverEntry: join(fresh, 'nope.js') })).rejects.toThrow(/server entry not found/);
    expect(existsSync(join(fresh, 'service'))).toBe(false);
  });

  it('is Windows only', () => {
    expect(() => planInstall({ platform: 'linux' })).toThrow(/only available on Windows/);
  });
});

describe('serviceTaskRunning', () => {
  const exec = (stdout: string, code = 0) => async () => ({ code, stdout, stderr: '' });
  it('is true only while the task status is Running', async () => {
    expect(await serviceTaskRunning({ platform: 'win32', home: '/h', exec: exec('HostName: X\r\nTaskName: \\K\r\nStatus:                               Running\r\n') })).toBe(true);
    expect(await serviceTaskRunning({ platform: 'win32', home: '/h', exec: exec('Status:                               Ready\r\n') })).toBe(false);
    expect(await serviceTaskRunning({ platform: 'win32', home: '/h', exec: exec('', 1) })).toBe(false);
    expect(await serviceTaskRunning({ platform: 'linux', home: '/h', exec: exec('Status: Running') })).toBe(false);
  });
});

describe('upgrade steps (a row per outcome)', () => {
  const steps = (log: string[], over: Partial<UpgradeSteps> = {}, versions: Array<string | null> = ['1.0.0', '1.1.0']): UpgradeSteps => ({
    runningVersion: async () => versions.shift() ?? null,
    drain: async () => void log.push('drain'),
    stop: async () => void log.push('stop'),
    backup: async () => (log.push('backup'), '/b/1'),
    install: async () => void log.push('install'),
    start: async () => void log.push('start'),
    ...over,
  });

  it('drain, stop, backup, install, start, then checks the version', async () => {
    const log: string[] = [];
    const r = await upgradeService(steps(log), '1.1.0');
    expect(r).toMatchObject({ ok: true, from: '1.0.0', to: '1.1.0', backup: '/b/1' });
    expect(log).toEqual(['drain', 'stop', 'backup', 'install', 'start']);
  });

  it('a failed install stops there and says how to go back', async () => {
    const log: string[] = [];
    const r = await upgradeService(steps(log, { install: async () => Promise.reject(new Error('npm failed')) }), '1.1.0');
    expect(r.ok).toBe(false);
    expect(r.failed).toEqual({ step: 'install', reason: 'npm failed' });
    expect(r.rollback).toContain('1.0.0');
    expect(r.rollback).toContain('kim restore --from /b/1');
    expect(log).not.toContain('start');
  });

  it('a wrong version after the start is a failure', async () => {
    const r = await upgradeService(steps([], {}, ['1.0.0', '1.0.0']), '1.1.0');
    expect(r.ok).toBe(false);
    expect(r.failed?.reason).toMatch(/expected 1.1.0/);
  });

  it('an expected version given as a function is read after the install', async () => {
    const log: string[] = [];
    const r = await upgradeService(steps(log), () => (log.includes('install') ? '1.1.0' : 'too early'));
    expect(r.ok).toBe(true);
    const bad = await upgradeService(steps([]), () => {
      throw new Error('no package.json');
    });
    expect(bad.failed?.reason).toMatch(/could not be read: no package.json/);
    expect(bad.rollback).toBeDefined();
  });

  it('no server running: no drain or stop, the backup still happens', async () => {
    const log: string[] = [];
    const r = await upgradeService(steps(log, {}, [null, '1.1.0']), '1.1.0');
    expect(r.ok).toBe(true);
    expect(log).toEqual(['backup', 'install', 'start']);
  });

  it('a backup that fails stops before the program is replaced', async () => {
    const log: string[] = [];
    const r = await upgradeService(steps(log, { backup: async () => Promise.reject(new Error('disk full')) }), '1.1.0');
    expect(r.failed).toEqual({ step: 'backup', reason: 'disk full' });
    expect(log).toEqual(['drain', 'stop', 'start']);
    expect(r.rollback).toContain('started again');
  });

  it('a database held for a moment by another command is waited for, not a failed upgrade', async () => {
    const log: string[] = [];
    let held = 2;
    const r = await upgradeService(
      steps(log, {
        backup: async () => {
          if (held-- > 0) throw Object.assign(new Error('the database lock changed hands'), { name: 'StorageLockedError' });
          return '/b/1';
        },
        sleep: async () => void log.push('wait'),
      }),
      '1.1.0',
    );
    expect(r.ok).toBe(true);
    expect(log).toEqual(['drain', 'stop', 'wait', 'wait', 'install', 'start']);
  });
});

describe('waitForServing (a slow but healthy boot is not a failure)', () => {
  const clock = (answerAtMs: number | null, aliveUntilMs: number) => {
    let t = 0;
    return {
      version: async () => (answerAtMs !== null && t >= answerAtMs ? '1.1.0' : null),
      alive: () => t < aliveUntilMs,
      sleep: async (ms: number) => void (t += ms),
      now: () => t,
    };
  };
  it('waits 228 seconds for an answer while the process is alive (the 2026-12-12 boot)', async () => {
    const r = await waitForServing(clock(228_000, Infinity));
    expect(r).toMatchObject({ ok: true, version: '1.1.0' });
    expect(r.waitedMs).toBeGreaterThanOrEqual(228_000);
  });
  it('an upgrade whose first boot migrates for 150 s, with only the service task as a sign of life, succeeds (2026-12-12 04:51Z: failed after 30 s)', async () => {
    const log: string[] = [];
    const t = clock(150_000, 0);
    const probe = { ...t, alive: () => true };
    const versions: Array<string | null> = ['1.0.0'];
    const r = await upgradeService(
      {
        runningVersion: async () => (versions.length > 0 ? (versions.shift() as string | null) : await probe.version()),
        drain: async () => void log.push('drain'),
        stop: async () => void log.push('stop'),
        backup: async () => '/b/1',
        install: async () => void log.push('install'),
        start: async () => {
          const w = await waitForServing(probe);
          if (!w.ok) throw new Error(w.reason);
        },
      },
      '1.1.0',
    );
    expect(r).toMatchObject({ ok: true, to: '1.1.0' });
    expect(t.now()).toBeGreaterThanOrEqual(150_000);
  });
  it('an async sign of life is awaited: an async false ends the wait after the grace (a Promise is truthy)', async () => {
    const t = clock(null, 0);
    const r = await waitForServing({ ...t, alive: async () => false });
    expect(r.ok).toBe(false);
    expect(r.waitedMs).toBeLessThan(40_000);
  });
  it('the running service task keeps the wait going while node loads (no marker yet), 150 s, then the own sign takes over', async () => {
    const t = clock(150_000, 0);
    let ownAfter = 120_000;
    const alive = loadingSignOf({ taskRunning: async () => true, seenOwnSign: () => t.now() >= ownAfter, now: t.now });
    const r = await waitForServing({ ...t, alive });
    expect(r.ok).toBe(true);
  });
  it('a task that restarts a crashing server for ever does not keep the wait alive past the load window', async () => {
    const t = clock(null, 0);
    const alive = loadingSignOf({ taskRunning: async () => true, seenOwnSign: () => false, now: t.now, loadWindowMs: 120_000 });
    const r = await waitForServing({ ...t, alive });
    expect(r.ok).toBe(false);
    expect(r.waitedMs).toBeLessThan(160_000);
  });
  it('the task alone does not count again after the own sign was seen and is gone (the server died)', async () => {
    const t = clock(null, 0);
    const alive = loadingSignOf({ taskRunning: async () => true, seenOwnSign: () => t.now() < 20_000, now: t.now });
    const r = await waitForServing({ ...t, alive });
    expect(r.ok).toBe(false);
    expect(r.waitedMs).toBeLessThan(60_000);
  });
  it('ends early when no process shows up', async () => {
    const r = await waitForServing(clock(null, 0));
    expect(r.ok).toBe(false);
    expect(r.waitedMs).toBeLessThan(40_000);
    expect(r.reason).toMatch(/no server process/);
  });
  it('ends early when the process dies without answering', async () => {
    const r = await waitForServing(clock(null, 10_000));
    expect(r.ok).toBe(false);
    expect(r.waitedMs).toBeLessThan(50_000);
  });
  it('a process that stays alive but never answers ends at the maximum', async () => {
    const r = await waitForServing(clock(null, Infinity), { maxMs: 60_000 });
    expect(r.ok).toBe(false);
    expect(r.reason).toMatch(/alive but did not answer/);
  });
});

describe.skipIf(process.platform !== 'win32')('the wrapper shows no window (measured)', () => {
  it('runs the server through wscript with no visible window for any process of the tree', async () => {
    const home = tmp();
    const marker = 'kbfake' + Math.random().toString(36).slice(2, 8);
    const entry = join(home, marker + '.js');
    // The fake server stays alive for a few seconds, then exits with 0 so the wrapper ends too.
    writeFileSync(entry, 'setTimeout(() => process.exit(0), 6000);\n');
    const vbs = join(home, 'w.vbs');
    writeFileSync(vbs, buildWrapper(process.execPath, entry, home));
    const child = spawn('wscript.exe', ['//B', '//Nologo', vbs], { stdio: 'ignore', windowsHide: true });
    try {
      const ps =
        "$m='" + marker + "'; $end=(Get-Date).AddSeconds(5); $seen=0; $bad=@(); " +
        'while((Get-Date) -lt $end){ ' +
        "$procs = Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -like \"*$m*\" -or $_.Name -eq 'wscript.exe' -and $_.CommandLine -like \"*$m*\" }; " +
        'foreach($p in $procs){ $seen++; $g = Get-Process -Id $p.ProcessId -ErrorAction SilentlyContinue; if($g -and $g.MainWindowHandle -ne 0){ $bad += $p.Name } ' +
        '  $c = Get-CimInstance Win32_Process -Filter ("ParentProcessId=" + $p.ProcessId); foreach($x in $c){ if($x.Name -eq "conhost.exe"){ $cg = Get-Process -Id $x.ProcessId -ErrorAction SilentlyContinue; if($cg -and $cg.MainWindowHandle -ne 0){ $bad += "conhost" } } } } ' +
        'Start-Sleep -Milliseconds 300 } ' +
        "Write-Output (\"seen=\" + $seen + \" visible=\" + ($bad -join ','))";
      const out = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps], { encoding: 'utf8', windowsHide: true });
      const m = /seen=(\d+) visible=(.*)/.exec(out.stdout);
      expect(m, out.stdout + out.stderr).not.toBeNull();
      expect(Number(m?.[1])).toBeGreaterThan(0);
      expect((m?.[2] ?? '').trim()).toBe('');
    } finally {
      if (child.pid) spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true });
    }
    expect(readdirSync(home).length).toBeGreaterThan(0);
  }, 40_000);
});
