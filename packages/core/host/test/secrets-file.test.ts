import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parseSecrets, readSecrets, secretsAsEnv, secretsPath } from '@kimbiseo/host';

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
});
