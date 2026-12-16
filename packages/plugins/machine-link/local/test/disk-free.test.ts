import { describe, expect, it } from 'vitest';
import { LinkError } from '@kimbiseo/contracts';
import { mountDrive, parseDf, parseWindowsDisks, readDiskFree } from '../src/disk-free.js';

// The stopgap op `disk-free` (see disk-free.ts): the parsing of what the machine answers, and the two ways of asking.

describe('disk-free parsing', () => {
  it('reads the CIM answer of several drives and of one (ConvertTo-Json prints one object, not a list)', () => {
    const many = JSON.stringify([{ DeviceID: 'C:', FreeSpace: 1000, Size: 4000 }, { DeviceID: 'd:', FreeSpace: '2000', Size: 8000 }, { DeviceID: 'E:', FreeSpace: null, Size: 5 }, { DeviceID: 'weird', FreeSpace: 1, Size: 1 }]);
    expect(parseWindowsDisks(many)).toEqual([{ drive: 'C', freeBytes: 1000, totalBytes: 4000 }, { drive: 'D', freeBytes: 2000, totalBytes: 8000 }]);
    expect(parseWindowsDisks(JSON.stringify({ DeviceID: 'F:', FreeSpace: 7, Size: 9 }))).toEqual([{ drive: 'F', freeBytes: 7, totalBytes: 9 }]);
    expect(parseWindowsDisks('')).toEqual([]);
  });

  it('reads df -kP: real devices only, the last part of the mount point as the drive, root for /', () => {
    const df = [
      'Filesystem     1024-blocks      Used Available Capacity Mounted on',
      '/dev/sda1        100000000  60000000  40000000      60% /',
      'tmpfs              1000000         0   1000000       0% /run',
      '/dev/sdb1        200000000 100000000  90000000      53% /mnt/data disk',
      '/dev/sdc1          5000000   1000000   4000000      20% /srv/backup',
    ].join('\n');
    expect(parseDf(df)).toEqual([
      { drive: 'root', freeBytes: 40_000_000 * 1024, totalBytes: 100_000_000 * 1024 },
      { drive: 'data_disk_44de', freeBytes: 90_000_000 * 1024, totalBytes: 200_000_000 * 1024 },
      { drive: 'backup_1fb5', freeBytes: 4_000_000 * 1024, totalBytes: 5_000_000 * 1024 },
    ]);
  });
});

describe('parseDf names', () => {
  const head = 'Filesystem 1024-blocks Used Available Capacity Mounted on';
  const lines = ['/dev/sdb1 200 100 90 53% /mnt/data', '/dev/sdc1 300 100 80 53% /srv/data', '/dev/sdd1 400 100 70 53% /opt/other'];
  const by = (ls: string[]) => Object.fromEntries(parseDf([head, ...ls].join('\n')).map((d) => [d.totalBytes, d.drive]));

  it('every mount except / is named <last part>_<tag of the full path>; the literals are the ones the pack machine-health produces too', () => {
    expect(mountDrive('/mnt/data')).toBe('data_7c83');
    expect(mountDrive('/srv/data')).toBe('data_1b6d');
    expect(mountDrive('/opt/other')).toBe('other_30a6');
    expect(mountDrive('/')).toBe('root');
  });

  it('a name never changes when another mount appears, goes away or comes in another order: / stays root even beside a mount that ends in /root', () => {
    const alone = by([lines[0] as string]);
    expect(by(lines)[200 * 1024]).toBe(alone[200 * 1024]);
    expect(by([...lines].reverse())).toEqual(by(lines));
    const withRoot = by(['/dev/sda1 100 50 40 55% /', '/dev/sdx1 500 1 1 1% /root', ...lines]);
    expect(withRoot[100 * 1024]).toBe('root');
    expect(withRoot[500 * 1024]).toBe('root_bd81');
    expect(by(['/dev/sda1 100 50 40 55% /'])[100 * 1024]).toBe('root');
  });

  it('every name fits the 16-character drive limit', () => {
    expect(Object.values(by([...lines, '/dev/sde1 9 1 1 1% /mnt/a-very-long-mount-name'])).every((n) => n.length <= 16)).toBe(true);
  });
});

describe('readDiskFree', () => {
  it('asks Windows PowerShell for the fixed drives with no shell, only a read query', async () => {
    process.env.SystemRoot ??= 'C:\\Windows';
    const calls: Array<{ file: string; args: string[] }> = [];
    const out = await readDiskFree(30, 'win32', async (file, args) => {
      calls.push({ file, args });
      return { code: 0, stdout: JSON.stringify([{ DeviceID: 'D:', FreeSpace: 5, Size: 10 }]), stderr: '' };
    });
    expect(out).toEqual({ drives: [{ drive: 'D', freeBytes: 5, totalBytes: 10 }] });
    expect(calls[0]!.file).toMatch(/powershell\.exe$/i);
    expect(calls[0]!.args.join(' ')).toContain('Win32_LogicalDisk');
    expect(calls[0]!.args.join(' ')).toContain('DriveType=3');
    expect(calls[0]!.args.join(' ')).not.toMatch(/Remove|Set-|Stop-|New-|Out-File/);
  });

  it('asks df on mac and linux', async () => {
    const calls: string[] = [];
    const out = await readDiskFree(30, 'linux', async (file, args) => {
      calls.push(`${file} ${args.join(' ')}`);
      return { code: 0, stdout: 'Filesystem 1024-blocks Used Available Capacity Mounted on\n/dev/a 10 4 6 40% /\n', stderr: '' };
    });
    expect(calls).toEqual(['df -kP']);
    expect(out.drives).toEqual([{ drive: 'root', freeBytes: 6144, totalBytes: 10240 }]);
  });

  it('a query that fails is a failed link operation, not an empty answer', async () => {
    await expect(readDiskFree(30, 'linux', async () => ({ code: 1, stdout: '', stderr: 'boom' }))).rejects.toBeInstanceOf(LinkError);
    await expect(readDiskFree(30, 'win32', async () => ({ code: 0, stdout: '{not json', stderr: '' }))).rejects.toMatchObject({ kind: 'failed' });
  });
});
