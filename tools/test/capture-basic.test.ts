import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

// The optional capture pack (docs/architecture/media.md section 3): what it runs, and that without ffmpeg it records and attaches nothing.

const root = fileURLToPath(new URL('../../packs/capture-basic/', import.meta.url));
type Deps = { run: (file: string, args: string[]) => { status: number | null }; platform: string; env: Record<string, string>; out: (l: string) => void; err: (l: string) => void };
const load = () =>
  import(pathToFileURL(join(root, 'scripts', 'record.mjs')).href) as Promise<{
    main(argv: string[], deps: Deps): number;
    captureInput(o: { platform: string; window: string | null; env: Record<string, string> }): { args?: string[]; reason?: string };
  }>;

function fake(o: { ffmpeg?: boolean; attach?: number } = {}) {
  const calls: Array<{ file: string; args: string[] }> = [];
  const lines: string[] = [];
  const deps: Deps = {
    platform: 'win32',
    env: { KIM_CLI: 'kim.js' },
    out: (l) => lines.push(l),
    err: (l) => lines.push(l),
    run: (file, args) => {
      calls.push({ file, args });
      if (args[0] === '-version') return { status: o.ffmpeg === false ? null : 0 };
      if (file === process.execPath) return { status: o.attach ?? 0 };
      writeFileSync(args.at(-1)!, 'clip');
      return { status: 0 };
    },
  };
  return { calls, lines, deps };
}

describe('capture-basic record', () => {
  it('records H.264 MP4 and attaches it with its name as the capturer, then removes the file', async () => {
    const { main } = await load();
    const f = fake();
    expect(main(['12', '--seconds', '3', '--title', 'the bug'], f.deps)).toBe(0);
    const [, record, attach] = f.calls;
    expect(record!.args).toEqual(expect.arrayContaining(['gdigrab', 'desktop', '-t', '3', 'libx264', 'yuv420p']));
    const file = record!.args.at(-1)!;
    expect(file.endsWith('.mp4')).toBe(true);
    expect(attach!.args).toEqual(['kim.js', 'media', 'attach', '12', file, '--by', 'capture-basic', '--title', 'the bug']);
    expect(existsSync(file)).toBe(false);
  });

  it('keeps the recording when it could not be attached', async () => {
    const { main } = await load();
    const f = fake({ attach: 2 });
    expect(main(['12'], f.deps)).toBe(2);
    expect(existsSync(f.calls[1]!.args.at(-1)!)).toBe(true);
    expect(f.lines.join('\n')).toContain('is kept at');
  });

  it('stops before recording without ffmpeg', async () => {
    const { main } = await load();
    const f = fake({ ffmpeg: false });
    expect(main(['12'], f.deps)).toBe(2);
    expect(f.calls).toHaveLength(1);
    expect(f.lines.join('\n')).toMatch(/^ffmpeg-missing: .*winget install/);
  });

  it('names what a system cannot record, and refuses a bad length', async () => {
    const { main, captureInput } = await load();
    expect(captureInput({ platform: 'win32', window: 'Notes', env: {} }).args).toContain('title=Notes');
    expect(captureInput({ platform: 'darwin', window: 'Notes', env: {} }).reason).toBe('window-unsupported');
    expect(captureInput({ platform: 'linux', window: null, env: {} }).reason).toBe('no-display');
    expect(captureInput({ platform: 'linux', window: null, env: { DISPLAY: ':0' } }).args).toContain('x11grab');
    expect(main(['12', '--seconds', '0'], fake().deps)).toBe(2);
  });

  it('declares the script its command starts', () => {
    const command = JSON.parse(readFileSync(join(root, 'commands', 'record.json'), 'utf8')) as { entry: string };
    expect(existsSync(join(root, command.entry))).toBe(true);
  });
});
