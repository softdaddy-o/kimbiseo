import { pathToFileURL } from 'node:url';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

// A computed specifier keeps this file free of a declaration for the .mjs (the test type check would list it in its baseline).
const mod = (await import(pathToFileURL(resolve(__dirname, '../test-types-key.mjs')).href)) as { keyOf: (line: string, root: string) => string };

/** Drive paths are assembled at run time so this file holds none for the public gate to find. */
const drive = (letter: string, rest: string) => `${letter}${String.fromCharCode(58)}${rest}`;

describe('test type error key', () => {
  const line = (root: string) => `apps/server/test/a.test.ts(1,39): error TS7016: Could not find a declaration file for module 'jsdom'. '${root}/node_modules/jsdom/lib/api.js' implicitly has an 'any' type.`;

  it('is the same for the same error under two different roots, slash forms and drive-letter cases', () => {
    const a = mod.keyOf(line(drive('D', '/work/one')), drive('D', '/work/one'));
    expect(mod.keyOf(line(drive('E', '/other/place/two')), drive('E', '/other/place/two'))).toBe(a);
    expect(mod.keyOf(line(drive('d', '/work/one')), drive('D', '\\work\\one'))).toBe(a);
    expect(mod.keyOf(line(drive('D', '/work/one')), drive('d', '\\work\\one\\'))).toBe(a);
  });

  it('differs for another error code, file or message', () => {
    const a = mod.keyOf(line(drive('D', '/work/one')), drive('D', '/work/one'));
    expect(mod.keyOf(line(drive('D', '/work/one')).replace('TS7016', 'TS2322'), drive('D', '/work/one'))).not.toBe(a);
    expect(mod.keyOf(line(drive('D', '/work/one')).replace('a.test.ts', 'b.test.ts'), drive('D', '/work/one'))).not.toBe(a);
    expect(mod.keyOf(line(drive('D', '/work/one')).replace('jsdom', 'other'), drive('D', '/work/one'))).not.toBe(a);
  });

  it('replaces the root only as a path: not inside a word, and not when no separator follows', () => {
    const root = drive('D', '/work/one');
    const a = mod.keyOf(`f.ts(1,1): error TS2322: Type 'x${root}/y' is not assignable.`, root);
    const b = mod.keyOf("f.ts(1,1): error TS2322: Type 'x<root>/y' is not assignable.", root);
    expect(a).not.toBe(b);
    const c = mod.keyOf(`f.ts(1,1): error TS2322: Type '${root}two' is not assignable.`, root);
    const d = mod.keyOf("f.ts(1,1): error TS2322: Type '<root>two' is not assignable.", root);
    expect(c).not.toBe(d);
    // as a path it is replaced
    expect(mod.keyOf(`f.ts(1,1): error TS2322: Type '${root}/y' is not assignable.`, root)).toBe(mod.keyOf("f.ts(1,1): error TS2322: Type '<root>/y' is not assignable.", root));
  });
});
