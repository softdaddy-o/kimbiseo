import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';

// Unit tests of the p4 submit-readiness script. Only injected fakes are used: no process is started.

const root = fileURLToPath(new URL('../../packs/', import.meta.url));

interface Item { code: string; detail: string; files: string[] }
interface Doc {
  schema: string;
  change: string;
  client: string;
  host: string | null;
  remote: boolean;
  verdict: 'ready' | 'not-ready' | 'undecidable';
  reasons: Item[];
  warnings: Item[];
  content: { ran: boolean; source: string | null; basis: string | null; findings: Array<Record<string, unknown>> };
  submitted: string | null;
}
type P4Result = { stdout: string; status: number };
interface Mod {
  checkReady: (o: Record<string, unknown>) => Doc;
  parseTagged: (t: string) => Array<Record<string, string>>;
  exitCode: (d: { verdict: string }) => number;
  ALLOWED_COMMANDS: string[];
  readOnly: (p4: (a: string[]) => unknown) => (a: string[]) => unknown;
  formatText: (d: Doc) => string;
  p4Why: (r: P4Result) => string;
}
const mod = () => import(pathToFileURL(join(root, 'p4', 'scripts', 'submit-ready.mjs')).href) as Promise<Mod>;

// p4 prints the array fields of fstat (otherOpen0, otherLock0, ...) with a double marker.
const tag = (rec: Record<string, string>) => Object.entries(rec).map(([k, v]) => `${/^other.*\d$/.test(k) ? '... ... ' : '... '}${k}${v === '' ? '' : ` ${v}`}`).join('\n');
const tags = (recs: Array<Record<string, string>>) => recs.map(tag).join('\n') + (recs.length ? '\n' : '');
const A = '//depot/main/a.cpp';
const B = '//depot/main/b.cpp';

interface World {
  spec?: Record<string, string> | null;
  describe?: Record<string, string>;
  client?: Record<string, string> | null;
  open?: Array<Record<string, string>>;
  shelved?: Array<Record<string, string>>;
  unresolved?: Array<Record<string, string>>;
}

function fakeP4(w: World) {
  const calls: string[][] = [];
  const p4 = (args: string[]): P4Result => {
    calls.push(args);
    const i = args.findIndex((a) => ['change', 'client', 'describe', 'fstat'].includes(a));
    const cmd = args[i];
    if (cmd === 'change') return w.spec === null ? { stdout: '', status: 1 } : { stdout: tag(w.spec ?? { Change: '42', Status: 'pending', Client: 'ws-a', User: 'u1', Description: 'x' }), status: 0 };
    if (cmd === 'describe' && args.includes('-S')) {
      const rec: Record<string, string> = { change: '42', status: 'pending' };
      (w.shelved ?? []).forEach((r, n) => { rec[`depotFile${n}`] = r.depotFile!; rec[`action${n}`] = 'edit'; rec[`fileSize${n}`] = '196'; if (r.digest) rec[`digest${n}`] = r.digest; });
      return { stdout: tag(rec), status: 0 };
    }
    if (cmd === 'describe') return { stdout: tag(w.describe ?? { change: '57' }), status: 0 };
    if (cmd === 'client') return w.client === null ? { stdout: '', status: 1 } : { stdout: tag(w.client ?? { Client: 'ws-a', Host: '' }), status: 0 };
    const flag = args[i + 1];
    const recs = flag === '-Ro' ? w.open : flag === '-Rs' ? w.shelved : w.unresolved;
    return { stdout: tags(recs ?? []), status: 0 };
  };
  return { p4, calls };
}

const edit = (depotFile: string, extra: Record<string, string> = {}) => ({ depotFile, clientFile: `/work/${depotFile.split('/').pop()}`, action: 'edit', haveRev: '3', headRev: '3', ...extra });
const noFindings = () => ({ findings: [] });

describe('p4Why', () => {
  it('names the error p4 printed and ignores tagged fields', async () => {
    const { p4Why } = await mod();
    expect(p4Why({ stdout: '... change 1\nChange 42 unknown.\n', status: 1 })).toBe(' (p4: Change 42 unknown.)');
    expect(p4Why({ stdout: '... change 1\n', status: 1 })).toBe('');
  });
});

describe('parseTagged', () => {
  it('splits records at depotFile or a repeated key', async () => {
    const { parseTagged } = await mod();
    const rows = parseTagged(`... depotFile ${A}\n... action edit\n... depotFile ${B}\n... action add\n... otherLock\n... otherLock0 u2@ws-b\n`);
    expect(rows).toEqual([{ depotFile: A, action: 'edit' }, { depotFile: B, action: 'add', otherLock: '', otherLock0: 'u2@ws-b' }]);
    const real = parseTagged(`... depotFile ${A}\n... ... otherOpen0 someone@ws-x\n... ... otherAction0 edit\n... ... otherChange0 1234\n... ... otherOpen 1\n... action edit\n`);
    expect(real).toEqual([{ depotFile: A, otherOpen0: 'someone@ws-x', otherAction0: 'edit', otherChange0: '1234', otherOpen: '1', action: 'edit' }]);
    expect(parseTagged('... Status pending\n... Client ws-a\n... Status again\n')).toHaveLength(2);
    expect(parseTagged('')).toEqual([]);
  });
});

describe('checkReady', () => {
  it('is ready when nothing blocks', async () => {
    const { checkReady } = await mod();
    const { p4 } = fakeP4({ open: [edit(A), edit(B)] });
    const doc = checkReady({ change: '42', p4, hostname: 'host-b', contentCheck: noFindings });
    expect(doc).toMatchObject({ schema: 'kim.p4.submit-ready/1', change: '42', client: 'ws-a', host: null, remote: false, verdict: 'ready', reasons: [], warnings: [], submitted: null });
    expect(doc.content).toEqual({ ran: true, source: 'local', basis: null, findings: [] });
  });

  it('reports an already submitted change list with its submitted number', async () => {
    const { checkReady } = await mod();
    const { p4 } = fakeP4({ spec: { Change: '42', Status: 'submitted', Client: 'ws-a' }, describe: { change: '57' }, open: [edit(A)] });
    const doc = checkReady({ change: '42', p4, hostname: 'host-b' });
    expect(doc.verdict).toBe('not-ready');
    expect(doc.reasons.map((r) => r.code)).toEqual(['already-submitted']);
    expect(doc.reasons[0]!.detail).toContain('57');
    expect(doc.submitted).toBe('57');
  });

  it('gives undecidable for an unknown change list', async () => {
    const { checkReady, exitCode } = await mod();
    const { p4 } = fakeP4({ spec: null });
    const doc = checkReady({ change: '999', p4, hostname: 'host-b' });
    expect(doc.verdict).toBe('undecidable');
    expect(exitCode(doc)).toBe(2);
  });

  it('gives no-open-files, shelved-files and needs-resolve', async () => {
    const { checkReady } = await mod();
    expect(checkReady({ change: '42', p4: fakeP4({ open: [] }).p4, hostname: 'host-b' }).reasons.map((r) => r.code)).toEqual(['no-open-files']);
    const shelved = checkReady({ change: '42', p4: fakeP4({ open: [edit(A)], shelved: [{ depotFile: A }] }).p4, hostname: 'host-b' });
    expect(shelved.reasons).toMatchObject([{ code: 'shelved-files', files: [A] }]);
    const resolve = checkReady({ change: '42', p4: fakeP4({ open: [edit(A)], unresolved: [{ depotFile: B }] }).p4, hostname: 'host-b' });
    expect(resolve.reasons).toMatchObject([{ code: 'needs-resolve', files: [B] }]);
    expect(resolve.verdict).toBe('not-ready');
  });

  it('gives not-at-head only for files that are not add or branch', async () => {
    const { checkReady } = await mod();
    const open = [edit(A, { haveRev: '2', headRev: '5' }), { depotFile: B, clientFile: '/w/b', action: 'add', haveRev: '0', headRev: '4' }, { depotFile: '//depot/main/c.cpp', clientFile: '/w/c', action: 'branch', haveRev: '1', headRev: '9' }, { depotFile: '//depot/main/d.cpp', clientFile: '/w/d', action: 'move/add', haveRev: '0', headRev: '3' }];
    const doc = checkReady({ change: '42', p4: fakeP4({ open }).p4, hostname: 'host-b' });
    expect(doc.reasons).toMatchObject([{ code: 'not-at-head', files: [A] }]);
  });

  it('gives locked-by-other, and otherOpen is only a warning', async () => {
    const { checkReady } = await mod();
    const locked = checkReady({ change: '42', p4: fakeP4({ open: [edit(A, { otherLock: '', otherLock0: 'u2@ws-b' })] }).p4, hostname: 'host-b' });
    expect(locked.reasons).toMatchObject([{ code: 'locked-by-other', files: [A] }]);
    const others = checkReady({ change: '42', p4: fakeP4({ open: [edit(A, { otherOpen: '1', otherOpen0: 'u2@ws-b' })] }).p4, hostname: 'host-b' });
    expect(others.verdict).toBe('ready');
    expect(others.warnings.map((w) => w.code)).toEqual(['other-open']);
  });

  it('gives content-check-failed on an error finding, but not on a warning finding', async () => {
    const { checkReady } = await mod();
    const open = [edit(A), edit(B)];
    const bad = checkReady({ change: '42', p4: fakeP4({ open }).p4, hostname: 'host-b', contentCheck: () => ({ findings: [{ file: A, line: 1, rule: 'r1', severity: 'error', message: 'm' }, { file: B, line: 2, rule: 'r2', severity: 'warning', message: 'm' }] }) });
    expect(bad.verdict).toBe('not-ready');
    expect(bad.reasons).toMatchObject([{ code: 'content-check-failed', files: [A] }]);
    expect(bad.content.findings).toHaveLength(2);
    const warn = checkReady({ change: '42', p4: fakeP4({ open }).p4, hostname: 'host-b', contentCheck: () => ({ findings: [{ file: B, line: 2, rule: 'r2', severity: 'warning', message: 'm' }] }) });
    expect(warn.verdict).toBe('ready');
    expect(warn.content.findings).toHaveLength(1);
  });

  it('a content check that throws or prints no findings gives a warning only', async () => {
    const { checkReady } = await mod();
    const open = [edit(A)];
    const thrown = checkReady({ change: '42', p4: fakeP4({ open }).p4, hostname: 'host-b', contentCheck: () => { throw new Error('boom'); } });
    expect(thrown.verdict).toBe('ready');
    expect(thrown.warnings.map((w) => w.code)).toEqual(['content-check-undecidable']);
    const odd = checkReady({ change: '42', p4: fakeP4({ open }).p4, hostname: 'host-b', contentCheck: () => ({}) });
    expect(odd.warnings.map((w) => w.code)).toEqual(['content-check-undecidable']);
  });

  it('does not send delete files to the content check', async () => {
    const { checkReady } = await mod();
    const seen: Array<{ files: Array<{ depotFile: string; path: string; action: string }> }> = [];
    const open = [edit(A), { depotFile: B, clientFile: '/w/b', action: 'delete', haveRev: '1', headRev: '1' }];
    const doc = checkReady({ change: '42', p4: fakeP4({ open }).p4, hostname: 'host-b', contentCheck: (i: (typeof seen)[number]) => { seen.push(i); return noFindings(); } });
    expect(doc.verdict).toBe('ready');
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({ change: '42' });
    expect(seen[0]!.files).toEqual([{ depotFile: A, path: '/work/a.cpp', action: 'edit' }]);
  });

  it('does not run a content check when none is given or only delete files are open', async () => {
    const { checkReady } = await mod();
    const none = checkReady({ change: '42', p4: fakeP4({ open: [edit(A)] }).p4, hostname: 'host-b' });
    expect(none.content).toEqual({ ran: false, source: null, basis: null, findings: [] });
    let called = false;
    const del = checkReady({ change: '42', p4: fakeP4({ open: [{ depotFile: A, clientFile: '/w/a', action: 'delete', haveRev: '1', headRev: '1' }] }).p4, hostname: 'host-b', contentCheck: () => { called = true; return noFindings(); } });
    expect(called).toBe(false);
    expect(del.content.ran).toBe(false);
  });

  it('caps the files lists at 8 and says the count', async () => {
    const { checkReady } = await mod();
    const unresolved = Array.from({ length: 11 }, (_, i) => ({ depotFile: `//depot/main/f${i}.cpp` }));
    const doc = checkReady({ change: '42', p4: fakeP4({ open: [edit(A)], unresolved }).p4, hostname: 'host-b' });
    expect(doc.reasons[0]!.files).toHaveLength(8);
    expect(doc.reasons[0]!.detail).toContain('11');
  });

  it('asks for the client of the change on a local change list, without -H', async () => {
    const { checkReady } = await mod();
    const { p4, calls } = fakeP4({ open: [edit(A)] });
    checkReady({ change: '42', p4, hostname: 'host-b' });
    const fstats = calls.filter((c) => c.includes('fstat'));
    expect(fstats).toHaveLength(3);
    for (const c of fstats) {
      expect(c.join(' ')).toContain('-c ws-a');
      expect(c).not.toContain('-H');
    }
  });

  it('reads a "no such file" exit as an empty result, and another failure as undecidable', async () => {
    const { checkReady } = await mod();
    const base = fakeP4({ open: [edit(A)] }).p4;
    const emptyShelf = (args: string[]): P4Result => (args.includes('-Rs') ? { stdout: '//... - no such file(s).\n', status: 1 } : base(args));
    expect(checkReady({ change: '42', p4: emptyShelf, hostname: 'host-b' }).verdict).toBe('ready');
    const broken = (args: string[]): P4Result => (args.includes('-Ru') ? { stdout: 'connect failed', status: 1 } : base(args));
    const doc = checkReady({ change: '42', p4: broken, hostname: 'host-b' });
    expect(doc.verdict).toBe('undecidable');
    expect(doc.reasons[0]!.code).toBe('p4-failed');
  });

  it('does not list an empty file name for an error finding without file', async () => {
    const { checkReady } = await mod();
    const doc = checkReady({ change: '42', p4: fakeP4({ open: [edit(A)] }).p4, hostname: 'host-b', contentCheck: () => ({ findings: [{ severity: 'error', rule: 'r', message: 'm' }] }) });
    expect(doc.reasons).toMatchObject([{ code: 'content-check-failed', files: [] }]);
  });

  it('maps the verdict to an exit code', async () => {
    const { exitCode } = await mod();
    expect([exitCode({ verdict: 'ready' }), exitCode({ verdict: 'not-ready' }), exitCode({ verdict: 'undecidable' })]).toEqual([0, 1, 2]);
  });
});

describe('checkReady with a remote client', () => {
  const remote = { client: { Client: 'ws-a', Host: 'host-a' } };

  it('adds -c and -H to the queries of steps 3 to 6 only', async () => {
    const { checkReady } = await mod();
    const { p4, calls } = fakeP4({ ...remote, open: [edit(A)] });
    const doc = checkReady({ change: '42', p4, hostname: 'host-b' });
    expect(doc).toMatchObject({ remote: true, host: 'host-a', verdict: 'ready' });
    const fstats = calls.filter((c) => c.includes('fstat'));
    expect(fstats).toHaveLength(3);
    for (const c of fstats) expect(c.join(' ')).toContain('-c ws-a -H host-a');
    for (const c of calls.filter((x) => !x.includes('fstat'))) expect(c).not.toContain('-H');
  });

  it('reads the content from the shelf and never from the client file', async () => {
    const { checkReady } = await mod();
    const printed: string[][] = [];
    const seen: Array<{ files: Array<{ depotFile: string; path: string }> }> = [];
    const doc = checkReady({
      change: '42',
      p4: fakeP4({ ...remote, open: [edit(A)], shelved: [{ depotFile: A }] }).p4,
      hostname: 'host-b',
      tempDir: '/tmp/x',
      printShelved: (d: string, c: string, o: string) => { printed.push([d, c, o]); },
      contentCheck: (i: (typeof seen)[number]) => { seen.push(i); return noFindings(); },
    });
    expect(printed).toHaveLength(1);
    expect(printed[0]!.slice(0, 2)).toEqual([A, '42']);
    expect(seen[0]!.files[0]!.path).toBe(printed[0]![2]);
    expect(seen[0]!.files[0]!.path).not.toBe('/work/a.cpp');
    expect(doc.content.source).toBe('shelf');
    expect(doc.content.basis).toBe('shelf');
    expect(doc.reasons.map((r) => r.code)).toEqual(['shelved-files']);
  });

  it('warns for a file with no shelved revision and the verdict is unaffected', async () => {
    const { checkReady } = await mod();
    const seen: Array<{ files: Array<{ depotFile: string }> }> = [];
    const doc = checkReady({
      change: '42',
      p4: fakeP4({ ...remote, open: [edit(A), edit(B)], shelved: [] }).p4,
      hostname: 'host-b',
      printShelved: () => { throw new Error('no shelved revision'); },
      contentCheck: (i: (typeof seen)[number]) => { seen.push(i); return noFindings(); },
    });
    expect(doc.verdict).toBe('ready');
    expect(doc.warnings).toMatchObject([{ code: 'content-not-readable-here', files: [A, B] }]);
    expect(seen).toHaveLength(0);
  });

  it('treats an empty Host, or a Host equal to this machine in any case, as local', async () => {
    const { checkReady } = await mod();
    for (const host of ['', 'HOST-B', 'Host-B']) {
      const { p4, calls } = fakeP4({ client: { Client: 'ws-a', Host: host }, open: [edit(A)] });
      const doc = checkReady({ change: '42', p4, hostname: 'host-b', contentCheck: noFindings });
      expect(doc.remote).toBe(false);
      expect(doc.content.source).toBe('local');
      expect(calls.some((c) => c.includes('-H'))).toBe(false);
    }
  });
});

describe('read-only guard', () => {
  it('lists exactly the allowed commands', async () => {
    const { ALLOWED_COMMANDS } = await mod();
    expect([...ALLOWED_COMMANDS].sort()).toEqual(['change', 'changes', 'client', 'describe', 'fstat', 'opened', 'print', 'resolve']);
  });

  it('refuses other commands before the runner is called, and passes the allowed ones', async () => {
    const { readOnly } = await mod();
    let calls = 0;
    const run = readOnly(() => { calls++; return { stdout: '', status: 0 }; });
    for (const bad of [['sync'], ['edit', A], ['shelve', '-c', '1'], ['revert', A], ['resolve', A], ['resolve', '-am'], ['change', '-i'], ['change', '42'], ['client', '-i'], ['-ztag', '-c', 'ws-a', '-H', 'host-a', 'sync'], []]) {
      expect(() => run(bad)).toThrow();
    }
    expect(calls).toBe(0);
    for (const ok of [['-ztag', 'change', '-o', '42'], ['client', '-o', 'ws-a'], ['resolve', '-n'], ['-ztag', '-c', 'ws-a', '-H', 'host-a', 'fstat', '-Ro', '//...'], ['describe', '-s', '1'], ['-ztag', 'describe', '-S', '-s', '1'], ['opened'], ['changes', '-m', '1'], ['print', '-o', 'x', A]]) run(ok);
    expect(calls).toBe(9);
  });

  it('turns a refused call into undecidable', async () => {
    const { checkReady } = await mod();
    const doc = checkReady({ change: '42', p4: () => { throw new Error('x'); }, hostname: 'host-b' });
    expect(doc.verdict).toBe('undecidable');
  });
});

describe('shelf basis and staleness', () => {
  const md5 = (b: Buffer) => createHash('md5').update(b).digest('hex').toUpperCase();
  const lf = Buffer.from('a\nb\n');
  const crlf = Buffer.from('a\r\nb\r\n');
  const run = (open: Array<Record<string, string>>, shelved: Array<Record<string, string>>, files: Record<string, Buffer>) =>
    mod().then(({ checkReady }) => checkReady({ change: '42', p4: fakeP4({ open, shelved }).p4, hostname: 'host-b', readLocal: (f: string) => { const b = files[f]; if (!b) throw new Error('missing'); return b; } }));

  it('parses the describe fixture shape', async () => {
    const { parseTagged } = await mod();
    const rec = parseTagged('... depotFile0 //depot/main/a.py\n... action0 add\n... fileSize0 196\n... digest0 0FE101931A53AF159F85A779D75EAD29\n')[0];
    expect(rec).toEqual({ depotFile0: '//depot/main/a.py', action0: 'add', fileSize0: '196', digest0: '0FE101931A53AF159F85A779D75EAD29' });
  });

  it('matches a CRLF text file against the LF digest', async () => {
    const doc = await run([edit(A, { type: 'text' })], [{ depotFile: A, digest: md5(lf) }], { '/work/a.cpp': crlf });
    expect(doc.reasons.map((r) => r.code)).toEqual(['shelved-files']);
    expect(doc.warnings).toEqual([]);
  });

  it('gives shelf-stale for a binary file that differs, and for a changed text file', async () => {
    const doc = await run([edit(A, { type: 'binary' }), edit(B, { type: 'text' })], [{ depotFile: A, digest: md5(lf) }, { depotFile: B, digest: md5(lf) }], { '/work/a.cpp': crlf, '/work/b.cpp': Buffer.from('other\n') });
    expect(doc.reasons.map((r) => r.code)).toEqual(['shelved-files', 'shelf-stale']);
    expect(doc.reasons[1]!.files).toEqual([A, B]);
    expect(doc.verdict).toBe('not-ready');
  });

  it('gives the warning, not shelf-stale, for utf16 and keyword-expanded files', async () => {
    const doc = await run([edit(A, { type: 'utf16' }), edit(B, { type: 'text+k' })], [{ depotFile: A, digest: 'AAAA' }, { depotFile: B, digest: 'BBBB' }], { '/work/a.cpp': lf, '/work/b.cpp': lf });
    expect(doc.reasons.map((r) => r.code)).toEqual(['shelved-files']);
    expect(doc.warnings).toMatchObject([{ code: 'shelf-match-unknown', files: [A, B] }]);
  });

  it('warns shelf-match-unknown for a remote client and says the basis in the text', async () => {
    const { checkReady, formatText } = await mod();
    const doc = checkReady({
      change: '42',
      p4: fakeP4({ client: { Client: 'ws-a', Host: 'host-a' }, open: [edit(A)], shelved: [{ depotFile: A, digest: 'AAAA' }] }).p4,
      hostname: 'host-b',
      readLocal: () => Buffer.from('zzz'),
      printShelved: () => undefined,
      contentCheck: noFindings,
    });
    expect(doc.warnings.map((w) => w.code)).toContain('shelf-match-unknown');
    expect(doc.reasons.map((r) => r.code)).toEqual(['shelved-files']);
    expect(doc.content.basis).toBe('shelf');
    expect(formatText(doc)).toContain('content checked against the shelved revisions');
  });
});
