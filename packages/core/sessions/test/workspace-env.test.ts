import { describe, expect, it } from 'vitest';
import { confinementEnv, confinementUnset } from '@kimbiseo/sessions';

describe('confinementEnv', () => {
  it('keeps only the git location variables a workspace may pin, and drops everything else', () => {
    expect(confinementEnv({ GIT_CEILING_DIRECTORIES: '/w/wt', API_TOKEN: 'secret', PATH: '/x', GIT_DIR: '/elsewhere' })).toEqual({ GIT_CEILING_DIRECTORIES: '/w/wt' });
    expect(confinementEnv(undefined)).toEqual({});
    expect(confinementEnv({ GIT_CEILING_DIRECTORIES: '' })).toEqual({});
  });
});

describe('confinementUnset', () => {
  it('keeps variable names and prefixes ending in *, and drops anything else', () => {
    expect(confinementUnset(['GIT_*', 'GH_TOKEN', 'GH_TOKEN', 'bad name', '*', 'A=B', 3])).toEqual(['GIT_*', 'GH_TOKEN']);
    expect(confinementUnset(undefined)).toEqual([]);
  });
});
