import { mkdirSync, mkdtempSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parseSecrets, readSecrets, secretsAsEnv, secretsPath, storeSecrets } from '@kimbiseo/host';

const home = () => mkdtempSync(join(tmpdir(), 'kb-sec-'));
const put = (h: string, text: string) => {
  mkdirSync(dirname(secretsPath(h)), { recursive: true });
  writeFileSync(secretsPath(h), text);
};

describe('server secrets file', () => {
  it('reads NAME=value lines, skips comments and blanks, keeps = inside a value', () => {
    expect(parseSecrets('\uFEFF# c\n\nA=1\n B = x=y \r\n')).toEqual({ A: '1', B: 'x=y' });
  });

  it('a bad line is an error that names the line, never its text', () => {
    expect(() => parseSecrets('A=1\nsecret-value-here\n')).toThrow('secrets file line 2 is not NAME=value');
    expect(() => parseSecrets('A=1\nsecret-value-here\n')).not.toThrow(/secret-value/);
  });

  it('the file wins over the environment, a missing name falls back to it, and an unreadable file falls back entirely', () => {
    const h = home();
    expect(readSecrets(h, { T: 'env' }).get('T')).toBe('env');
    put(h, 'T=file\n');
    const r = readSecrets(h, { T: 'env', U: 'env-u' });
    expect([r.get('T'), r.get('U'), r.names]).toEqual(['file', 'env-u', ['T']]);
    put(h, 'broken line\n');
    const bad = readSecrets(h, { T: 'env' });
    expect([bad.get('T'), bad.problem]).toEqual(['env', 'secrets file line 1 is not NAME=value']);
  });

  it('the view the host gives the secrets-env plugin (which reads env[name]) asks the same reader: file first, then the environment', () => {
    const h = home();
    put(h, 'HOOK_URL=file\n');
    const env = secretsAsEnv(readSecrets(h, { OTHER: 'env' }));
    expect([env.HOOK_URL, env.OTHER, env.MISSING, Object.keys(env)]).toEqual(['file', 'env', undefined, []]);
  });
  describe('storeSecrets', () => {
    const ok = () => ({ ok: true });
    const leftovers = (h: string) => readdirSync(dirname(secretsPath(h))).filter((f) => f.endsWith('.partial'));

    it('adds and replaces the named secrets, keeps the others, and the file reads back through readSecrets', () => {
      const h = home();
      put(h, 'KEEP=kept-value\nT=old\n');
      const r = storeSecrets(h, ['T', 'N'], { T: 'new-t', N: 'a=b c' }, ok);
      expect(r).toEqual({ written: ['T', 'N'], missing: [], rejected: [], protection: { ok: true } });
      const back = readSecrets(h, {});
      expect([back.get('KEEP'), back.get('T'), back.get('N'), [...back.names].sort()]).toEqual(['kept-value', 'new-t', 'a=b c', ['KEEP', 'N', 'T']]);
      expect(leftovers(h)).toEqual([]);
    });

    it('a missing or empty name is reported as missing and nothing is stored for it', () => {
      const h = home();
      const r = storeSecrets(h, ['A', 'B', 'C'], { A: 'a-val', B: '' }, ok);
      expect([r.written, r.missing, readSecrets(h, {}).names]).toEqual([['A'], ['B', 'C'], ['A']]);
    });

    it('a value with a line break is rejected by name and the others are written; the file is not corrupted', () => {
      const h = home();
      const r = storeSecrets(h, ['GOOD', 'CR', 'LF', 'CRLF'], { GOOD: 'fine', CR: 'x\ry-secret', LF: 'x\ny-secret', CRLF: 'x\r\ny-secret' }, ok);
      expect([r.written, r.rejected, r.missing]).toEqual([['GOOD'], ['CR', 'LF', 'CRLF'], []]);
      expect(readSecrets(h, {}).names).toEqual(['GOOD']);
      expect(readFileSync(secretsPath(h), 'utf8')).not.toContain('secret');
    });

    it('no value appears in a returned field or in an error message, in any outcome', () => {
      const h = home();
      const env = { A: 'value-one-9f3', BAD: 'line\nvalue-two-9f3' };
      const done = storeSecrets(h, ['A', 'BAD', 'NONE'], env, ok);
      const denied = storeSecrets(home(), ['A'], env, () => ({ ok: false, reason: 'icacls failed' }));
      const thrown = (() => {
        try {
          storeSecrets(home(), ['not a name'], env, ok);
        } catch (e) {
          return (e as Error).message;
        }
        return '';
      })();
      const broken = (() => {
        const bad = home();
        put(bad, 'A=1\nvalue-three-9f3\n');
        try {
          storeSecrets(bad, ['A'], env, ok);
        } catch (e) {
          return (e as Error).message;
        }
        return '';
      })();
      for (const text of [JSON.stringify(done), JSON.stringify(denied), thrown, broken]) expect(text).not.toContain('9f3');
      expect(thrown).toContain('not a name');
    });

    it('the file is restricted while it is still empty: the values are never in an unrestricted file', () => {
      const h = home();
      const seen: Array<{ file: string; content: string }> = [];
      storeSecrets(h, ['A'], { A: 'value' }, (f) => {
        seen.push({ file: f, content: readFileSync(f, 'utf8') });
        return { ok: true };
      });
      expect(seen).toHaveLength(1);
      expect(seen[0]!.content).toBe('');
      expect(seen[0]!.file.endsWith('.partial')).toBe(true);
      expect(readFileSync(secretsPath(h), 'utf8')).toContain('A=value');
    });

    it('when the restriction fails nothing is written, the old file is unchanged and no temporary file is left (a failure and a throw alike)', () => {
      const h = home();
      put(h, 'OLD=old-value\n');
      const failed = storeSecrets(h, ['A'], { A: 'value' }, () => ({ ok: false, reason: 'icacls failed (exit 5)' }));
      expect(failed).toEqual({ written: [], missing: [], rejected: [], protection: { ok: false, reason: 'icacls failed (exit 5)' } });
      const thrown = storeSecrets(h, ['A'], { A: 'value' }, () => {
        throw new Error('chmod failed');
      });
      expect(thrown).toMatchObject({ written: [], protection: { ok: false, reason: 'chmod failed' } });
      expect(readFileSync(secretsPath(h), 'utf8')).toBe('OLD=old-value\n');
      expect(leftovers(h)).toEqual([]);
    });

    it('a failing rename removes the temporary file and throws, without the value in the error', () => {
      const h = home();
      // The restriction succeeds and then a directory takes the target's place, so the values are written and the rename itself fails.
      const blockTarget = () => {
        mkdirSync(secretsPath(h), { recursive: true });
        return ok();
      };
      let thrown: unknown = null;
      try {
        storeSecrets(h, ['A'], { A: 'value-9f3' }, blockTarget);
      } catch (e) {
        thrown = e;
      }
      expect(thrown).toBeInstanceOf(Error);
      expect(String((thrown as Error).message)).not.toContain('value-9f3');
      expect(statSync(secretsPath(h)).isDirectory()).toBe(true);
      expect(leftovers(h)).toEqual([]);
    });
  });
});
