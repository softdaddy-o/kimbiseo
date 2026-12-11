import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

// The guard hook as Claude Code runs it: a process that reads the tool call on stdin and exits 2 to refuse.
const script = fileURLToPath(new URL('../dist/guard-main.js', import.meta.url));
const DRIVE = ['X', ':'].join('');
const ROOT = process.platform === 'win32' ? `${DRIVE}/w/repo/.worktrees/t1-r1` : '/home/user/repo-worktrees/r1';

function hook(input: unknown, roots: string[] = [ROOT]) {
  const r = spawnSync(process.execPath, [script], { input: typeof input === 'string' ? input : JSON.stringify(input), encoding: 'utf8', env: { ...process.env, KIM_GUARD_ROOTS: JSON.stringify(roots) }, windowsHide: true });
  return { code: r.status, stderr: r.stderr };
}
const bash = (command: string, cwd = ROOT) => ({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command }, cwd });

describe('provider-claude guard hook', () => {
  it('refuses the removed-worktree clean command and a move out of the worktree, with a reason on stderr', () => {
    const r = hook(bash('cd ../gone && npm test; git clean -fdXq'));
    expect(r.code).toBe(2);
    expect(r.stderr).toMatch(/KimBiseo guard refused/);
    expect(hook(bash('cd ../.. && git status')).code).toBe(2);
    expect(hook(bash('git status', process.platform === 'win32' ? `${DRIVE}/w/repo` : '/home/user'))).toMatchObject({ code: 2 });
  });

  it('allows ordinary work inside the worktree and other tools', () => {
    expect(hook(bash('git add -A && git commit -m "change"')).code).toBe(0);
    expect(hook({ tool_name: 'Read', tool_input: { file_path: '/etc/passwd' } }).code).toBe(0);
  });

  it('is advisory: a shell call it cannot check passes (the workspace is the boundary, not this hook)', () => {
    expect(hook('{"tool_name":"Bash","tool_input":{"command":"git clean -fd"').code).toBe(0);
    expect(hook('not json').code).toBe(0);
    expect(hook({ tool_name: 'Bash', tool_input: {} }).code).toBe(0);
    expect(hook(bash('git status'), []).code).toBe(0);
    // A tool that is not a shell passes whatever the roots say.
    expect(hook({ tool_name: 'Read', tool_input: { file_path: 'a' } }, []).code).toBe(0);
  });
});
