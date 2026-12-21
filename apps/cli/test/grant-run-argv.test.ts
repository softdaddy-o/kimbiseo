import { describe, expect, it } from 'vitest';
import { grantRunArgv } from '../src/grant-run-argv.js';

describe('grantRunArgv: the command of `kim grant run` is passed on untouched', () => {
  const ue = ['UnrealEditor-Cmd.exe', 'proj.uproject', '-ExecutePythonScript=/x/a.py', '-unattended', '--json', '-h'];
  it('puts a -- before the command when none was written, whatever its arguments look like', () => {
    expect(grantRunArgv(['grant', 'run', 'ka', '--session', 's', '--keep', ...ue])).toEqual(['grant', 'run', 'ka', '--session', 's', '--keep', '--', ...ue]);
    expect(grantRunArgv(['grant', 'run', '--session=s', 'ka', ...ue])).toEqual(['grant', 'run', '--session=s', 'ka', '--', ...ue]);
  });
  it('leaves an argv alone that has its own --, other commands, and a help request', () => {
    const own = ['grant', 'run', 'ka', '--session', 's', '--', ...ue];
    expect(grantRunArgv(own)).toEqual(own);
    expect(grantRunArgv(['grant', 'list', '--json'])).toEqual(['grant', 'list', '--json']);
    expect(grantRunArgv(['grant', 'run', '--help'])).toEqual(['grant', 'run', '--help']);
    expect(grantRunArgv(['grant', 'run', 'ka'])).toEqual(['grant', 'run', 'ka']);
  });
});
