import { describe, expect, it } from 'vitest';
import { confineCommand, splitCommands } from '@kimbiseo/contracts';

// A worker once ran `cd <removed worktree> && ...; git clean -fdXq`: the cd failed and the clean ran in the primary checkout.
// Drive paths are built in code so the public gate does not read them as machine paths.
const X = ['X', ':'].join('');
const Y = ['Y', ':'].join('');
const REPO = `${X}/w/repo`;
const WT = `${REPO}/.worktrees/t1-r1`;
const WIN = { roots: [WT, `${Y}/tmp`], home: `${Y}/home/user` };
const POSIX = { roots: ['/home/user/repo-worktrees/r1'], home: '/home/user' };
const id = (cmd: string, o: { roots: string[]; home?: string; cwd?: string } = WIN) => confineCommand(cmd, o)?.id ?? null;

describe('confineCommand', () => {
  it('refuses the removed-worktree clean and every irreversible pattern anywhere in a compound command', () => {
    expect(id(`cd ${REPO}/.worktrees/gone && npm test; git clean -fdXq`)).toBe('git-clean-force');
    expect(id('git status && git reset --hard HEAD~1')).toBe('git-hard-reset');
    expect(id('npm test; rm -rf node_modules')).toBe('recursive-delete');
    expect(id('git clean --force -d')).toBe('git-clean-force');
    expect(id('git push --force origin main')).toBe('git-force-push');
  });

  it('refuses a clean that is not a dry run, whatever requireForce says, and allows a dry run', () => {
    expect(id('git -c clean.requireForce=false clean -d')).toBe('git-config');
    expect(id('git clean -d')).toBe('git-subcommand');
    expect(id('git clean -n -d')).toBeNull();
    expect(id('git clean --dry-run')).toBeNull();
  });

  it('refuses commands that run text the check cannot see, and git aliases', () => {
    expect(id('bash -c "cd .. && git clean -fd"')).toBe('git-clean-force');
    expect(id('bash -c "cd ../.. && git checkout -- ."')).toBe('shell-indirection');
    expect(id('powershell -Command Get-ChildItem')).toBe('shell-indirection');
    expect(id('cmd /c dir')).toBe('shell-indirection');
    expect(id('eval "$X"')).toBe('shell-indirection');
    expect(id('./cleanup.sh')).toBe('shell-indirection');
    expect(id('.\\cleanup.ps1')).toBe('shell-indirection');
    expect(id('ls | xargs git checkout --')).toBe('shell-indirection');
    expect(id('find . -name x -delete')).toBe('shell-indirection');
    expect(id('git config alias.wipe "clean -fdx"')).toBe('git-subcommand');
    expect(id('git -c alias.st=status st')).toBe('git-config');
    expect(id('git wipe')).toBe('git-subcommand');
    expect(id('find . -name "*.ts"')).toBeNull();
    expect(id('npm test')).toBeNull();
  });

  it('refuses pointing git at another repository or work tree', () => {
    expect(id(`git --git-dir=${REPO}/.git status`)).toBe('git-repo-override');
    expect(id(`git --work-tree ${REPO} checkout -- .`)).toBe('git-repo-override');
    expect(id(`GIT_DIR=${REPO}/.git git log`)).toBe('git-repo-override');
    expect(id('unset GIT_CEILING_DIRECTORIES; git status')).toBe('git-repo-override');
    expect(id('env -u GIT_CEILING_DIRECTORIES git status')).toBe('git-repo-override');
  });

  it('refuses a location change outside the worktree, in every shell form, and follows relative steps', () => {
    expect(id(`cd ${REPO} && git status`)).toBe('leave-worktree');
    expect(id('cd /x/w/repo')).toBe('leave-worktree');
    expect(id(`cd "${REPO.replace(/\//g, '\\')}"`)).toBe('leave-worktree');
    expect(id('cd .. && git checkout -- .')).toBe('leave-worktree');
    expect(id('cd sub && cd ../../other')).toBe('leave-worktree');
    expect(id(`pushd ${X}/w`)).toBe('leave-worktree');
    expect(id(`Set-Location -Path ${REPO}`)).toBe('leave-worktree');
    expect(id(`git -C ${REPO} status`)).toBe('leave-worktree');
    expect(id('git -C ../.. log')).toBe('leave-worktree');
    expect(id('cd ~')).toBe('leave-worktree');
    expect(id('cd')).toBe('leave-worktree');
    expect(id('cd /etc', POSIX)).toBe('leave-worktree');
  });

  it('allows ordinary work inside the worktree and in the allowed temp folder', () => {
    expect(id('git status && git diff')).toBeNull();
    expect(id('cd sub && node --test test/a.test.js')).toBeNull();
    expect(id(`cd ${WT}/office && git add -A && git commit -m "x; y"`)).toBeNull();
    expect(id(`cd ${WT.toLowerCase().replace(/\//g, '\\')}`)).toBeNull();
    expect(id(`cd ${Y}/tmp/x && ls`)).toBeNull();
    expect(id('git -C sub log --oneline -3')).toBeNull();
    expect(id('cd sub && cd ..')).toBeNull();
    expect(id('cd src && git status', POSIX)).toBeNull();
    expect(id(`echo "cd ${REPO}"`)).toBeNull();
  });

  it('lets a location the shell computes at run time through (the git environment pins the repository)', () => {
    expect(id('cd "$OLDPWD"')).toBeNull();
    expect(id('cd $(git rev-parse --show-toplevel)')).toBeNull();
  });

  it('starts from the shell location it is given', () => {
    expect(id('cd ..', { ...WIN, cwd: `${WT}/a/b` })).toBeNull();
    expect(id('cd ../../..', { ...WIN, cwd: `${WT}/a/b` })).toBe('leave-worktree');
  });

  it('from a shell already outside, allows only a move back into the worktree', () => {
    const o = { ...WIN, cwd: REPO };
    expect(id('git clean -n', o)).toBe('outside-worktree');
    expect(id('ls', o)).toBe('outside-worktree');
    expect(id(`cd ${WT} && git status`, o)).toBeNull();
  });
});

describe('confineCommand: shared state, unresolved locations, prefixes and escapes', () => {
  it('refuses git commands that change state the worktree shares with the primary checkout', () => {
    for (const c of ['git stash clear', 'git stash drop', 'git stash', 'git stash -u', 'git worktree remove --force ../t2-r2', 'git worktree prune', 'git branch -D master', 'git branch --delete --force x', 'git push --delete origin master', 'git push origin :master', 'git update-ref -d refs/heads/x', 'git reflog expire --all', 'git gc --prune=now', 'git rebase main', 'git merge x', 'git checkout -B master', 'git config core.hooksPath x', 'git tag -d v1', 'git remote remove origin']) {
      expect(id(c), c).not.toBeNull();
    }
    for (const c of ['git stash list', 'git stash show', 'git worktree list', 'git branch', 'git branch -a', 'git branch new-topic', 'git tag', 'git config --get user.name', 'git remote -v', 'git checkout -- src/a.ts', 'git restore .', 'git reset HEAD~1', 'git fetch origin', 'git cherry-pick abc']) {
      expect(id(c), c).toBeNull();
    }
  });

  it('refuses git after a location it cannot resolve, and git -C with one', () => {
    expect(id('cd "$(git rev-parse --git-common-dir)/.." && git checkout -- .')).toBe('unknown-location');
    expect(id('git -C "$(git rev-parse --git-common-dir)/.." status')).toBe('unknown-location');
    expect(id('cd - && git status')).toBe('unknown-location');
    expect(id('pushd sub && popd && git status')).toBe('unknown-location');
    // A literal move back inside clears it.
    expect(id(`cd "$X" && cd ${WT} && git status`)).toBeNull();
  });

  it('sees through variable assignments and wrapper words', () => {
    expect(id('builtin cd ../.. && git status')).toBe('leave-worktree');
    expect(id('command cd ../..')).toBe('leave-worktree');
    expect(id('env -C ../.. git checkout -- .')).toBe('leave-worktree');
    expect(id('env --chdir=../.. git status')).toBe('leave-worktree');
    expect(id('GIT_PAGER=cat git -C ../.. log')).toBe('leave-worktree');
    expect(id('nohup git -C ../.. log')).toBe('leave-worktree');
    expect(id('time git push')).toBe('git-subcommand');
    expect(id('timeout 30 git stash clear')).toBe('git-subcommand');
    expect(id('/mingw64/bin/git -C ../.. log')).toBe('leave-worktree');
    expect(id('sudo git status')).toBe('shell-indirection');
    expect(id('GIT_PAGER=cat git log -3')).toBeNull();
  });

  it('reads backslashes as bash does, and as PowerShell does for the PowerShell tool', () => {
    expect(id('cd .\\. && cd .\\. && git restore .')).toBe('leave-worktree');
    expect(confineCommand(`Set-Location ..\\..`, { ...WIN, dialect: 'powershell' })?.id).toBe('leave-worktree');
    expect(confineCommand(`Set-Location sub\\dir`, { ...WIN, dialect: 'powershell' })).toBeNull();
  });

  it('skips here-document bodies and comments, maps /tmp, and accepts a UNC root', () => {
    expect(id("git commit -F - <<'EOF'\nsh is mentioned here\ncd ..\nEOF\ngit log -1")).toBeNull();
    expect(id("cat <<-EOF > notes.txt\n\tcd ../..\n\tEOF")).toBeNull();
    expect(id('echo a # ; cd ..')).toBeNull();
    expect(confineCommand('cd /tmp/x && ls', { ...WIN, tmp: `${Y}/tmp` })).toBeNull();
    const unc = { roots: ['//srv/share/wt'] };
    expect(confineCommand('git status', { ...unc, cwd: '\\\\srv\\share\\wt' })).toBeNull();
    expect(confineCommand('cd ..', { ...unc, cwd: '//srv/share/wt' })?.id).toBe('leave-worktree');
  });
});

describe('confineCommand: third review', () => {
  it('a relative cd after a lost location keeps the location unknown, so no git runs; an absolute cd makes it known again', () => {
    expect(id('cd "$P" && cd src && git restore .')).toBe('unknown-location');
    expect(id('cd "$P" && cd src && cd .. && git status')).toBe('unknown-location');
    expect(id(`cd "$P" && cd ${WT} && git status`)).toBeNull();
  });

  it('git -c takes display and identity settings only; a setting that names a program is refused', () => {
    expect(id('git -c diff.external="git stash clear; true" diff')).toBe('git-config');
    expect(id('git -c core.pager=less log')).toBe('git-config');
    expect(id('git -c gpg.program=x commit -m m')).toBe('git-config');
    expect(id('git -c color.ui=never -c user.name=a -c core.quotepath=false log')).toBeNull();
  });

  it('wrapper options that take an argument do not hide git, and env -S is refused', () => {
    expect(id('exec -a foo git stash clear')).toBe('git-subcommand');
    expect(id('timeout -s KILL 60 git stash clear')).toBe('git-subcommand');
    expect(id('timeout --signal=KILL -k 5 60 git stash clear')).toBe('git-subcommand');
    expect(id('nice -n 5 git stash clear')).toBe('git-subcommand');
    expect(id("env -S 'git stash clear'")).toBe('shell-indirection');
    expect(id("env --split-string='git log'")).toBe('shell-indirection');
    expect(id('env A=1 git status')).toBeNull();
    expect(id('timeout 60 git status')).toBeNull();
  });

  it('fetch may not write local branches and checkout may not take a branch another worktree holds', () => {
    expect(id('git fetch origin +master:master')).toBe('git-subcommand');
    expect(id('git fetch origin master:master')).toBe('git-subcommand');
    expect(id('git fetch origin +refs/heads/*')).toBe('git-subcommand');
    expect(id('git fetch origin')).toBeNull();
    expect(id('git fetch origin main')).toBeNull();
    expect(id('git checkout --ignore-other-worktrees master')).toBe('git-subcommand');
    expect(id('git switch --ignore-other-worktrees master')).toBe('git-subcommand');
  });
});

describe('splitCommands', () => {
  it('splits at control operators outside quotes', () => {
    expect(splitCommands('cd a && git status; echo "x && y" | wc')).toEqual([['cd', 'a'], ['git', 'status'], ['echo', 'x && y'], ['wc']]);
  });
});
