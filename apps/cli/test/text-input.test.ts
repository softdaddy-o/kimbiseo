import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Command } from 'commander';
import { describe, expect, it } from 'vitest';
import { addTextFileOptions, textFrom } from '../src/text-input.js';

// Free text without the shell: a file or standard input, so backticks and `$( )` in a record are never run by a shell.

const BAD = 'line one\n`jk run start ShippingCompileDaily` and $(whoami) and $HOME\nline three';

describe('textFrom', () => {
  it('keeps the argument as it is, reads `-` from standard input, and reads a file whole (one final line break dropped)', () => {
    expect(textFrom('hello', undefined)).toEqual({ ok: true, text: 'hello' });
    expect(textFrom(undefined, undefined)).toEqual({ ok: true, text: undefined });
    expect(textFrom('-', undefined, () => `${BAD}\n`)).toEqual({ ok: true, text: BAD });
    expect(textFrom(undefined, '-', () => `${BAD}\r\n`)).toEqual({ ok: true, text: BAD });
    const dir = mkdtempSync(join(tmpdir(), 'kim-text-'));
    writeFileSync(join(dir, 'a.txt'), `\uFEFF${BAD}\n`, 'utf8');
    expect(textFrom(undefined, join(dir, 'a.txt'))).toEqual({ ok: true, text: BAD });
  });

  it('refuses an argument together with a file, and a file that cannot be read', () => {
    expect(textFrom('x', 'f.txt')).toMatchObject({ ok: false });
    expect(textFrom('-', 'f.txt')).toMatchObject({ ok: false });
    expect(textFrom(undefined, 'no-such-dir/file.txt')).toMatchObject({ ok: false, reason: expect.stringMatching(/could not be read/) });
  });
});

describe('addTextFileOptions: one twin option for every free-text option of every command', () => {
  const build = (seen: Record<string, unknown>[], stdin = () => BAD) => {
    const program = new Command().exitOverride().configureOutput({ writeOut: () => {}, writeErr: () => {} });
    program.command('handback').option('--note <text>', 'why').option('--json').action((o) => void seen.push(o));
    program.command('defaulted').option('--reason <text>', 'why', '').action((o) => void seen.push(o));
    program.command('needed').requiredOption('--reason <text>', 'why').action((o) => void seen.push(o));
    program.command('other').option('--json').action((o) => void seen.push(o));
    const grp = program.command('task');
    grp.command('body').option('--reason <text>', 'why').action((o) => void seen.push(o));
    addTextFileOptions(program, stdin, (p) => (p === 'rec.txt' ? BAD : (() => { throw new Error('no file'); })()));
    return program;
  };

  it('--note-file and --note - give the text of a file or of standard input, also on a nested command', async () => {
    const seen: Record<string, unknown>[] = [];
    const p = build(seen);
    await p.parseAsync(['handback', '--note-file', 'rec.txt'], { from: 'user' });
    await p.parseAsync(['handback', '--note', '-'], { from: 'user' });
    await p.parseAsync(['task', 'body', '--reason-file', '-'], { from: 'user' });
    await p.parseAsync(['handback', '--note', 'plain'], { from: 'user' });
    expect(seen.map((o) => o.note ?? o.reason)).toEqual([BAD, BAD, BAD, 'plain']);
  });

  it('a default value does not conflict with the file, and a required option is satisfied by its file twin', async () => {
    const seen: Record<string, unknown>[] = [];
    const p = build(seen);
    await p.parseAsync(['defaulted', '--reason-file', 'rec.txt'], { from: 'user' });
    await p.parseAsync(['needed', '--reason-file', 'rec.txt'], { from: 'user' });
    await p.parseAsync(['needed', '--reason', 'typed'], { from: 'user' });
    expect(seen.map((o) => o.reason)).toEqual([BAD, BAD, 'typed']);
    await expect(p.parseAsync(['needed'], { from: 'user' })).rejects.toMatchObject({ exitCode: 2 });
    await expect(p.parseAsync(['needed', '--reason', 'x', '--reason-file', 'rec.txt'], { from: 'user' })).rejects.toMatchObject({ exitCode: 2 });
  });

  it('a command with no free-text option gets no twin, and an unreadable file is a usage error', async () => {
    const seen: Record<string, unknown>[] = [];
    const p = build(seen);
    await expect(p.parseAsync(['other', '--note-file', 'x'], { from: 'user' })).rejects.toMatchObject({ code: 'commander.unknownOption' });
    await expect(p.parseAsync(['handback', '--note-file', 'missing.txt'], { from: 'user' })).rejects.toMatchObject({ exitCode: 2 });
  });
});
