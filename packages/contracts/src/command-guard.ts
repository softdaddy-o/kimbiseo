// Command confinement for worker runs. One source of truth for the command patterns that cannot be
// undone (the policy engine re-exports them) and a pure check that keeps a worker's shell commands inside its own
// folder. Provider plugins call it from a guard hook; nothing here starts a process or reads a file.
//
// `confineCommand` is advisory. A string check cannot see every way a shell, a wrapper program or a git setting runs another
// command, so it is not the boundary: the boundary is the workspace (`workspace-git-clone` gives each run its own repository,
// HOME and git configuration, and the dispatcher fetches its work back). A way past this check is a gap in an early warning,
// not an escape.

export interface IrreversiblePattern {
  id: string;
  /** Matched against the command text. */
  pattern: RegExp;
  reason: string;
}

/**
 * Actions that cannot be undone. The policy engine blocks them when no plugin can decide, and a confined worker is
 * never allowed to run them. State-dependent decisions (submission scope, merge gates) are not here.
 */
export const IRREVERSIBLE_COMMANDS: readonly IrreversiblePattern[] = [
  { id: 'git-force-push', pattern: /\bgit\s+push\b[^\n;&|]*(\s--force(?!-with-lease)\b|\s-f\b|\s\+\S)/i, reason: 'a force push rewrites shared history' },
  { id: 'git-hard-reset', pattern: /\bgit\s+reset\b[^\n;&|]*\s--hard\b/i, reason: 'a hard reset drops uncommitted work' },
  { id: 'git-clean-force', pattern: /\bgit\s+clean\b[^\n;&|]*\s(-[a-z]*f|--force\b)/i, reason: 'git clean -f deletes untracked files for good' },
  { id: 'recursive-delete', pattern: /\brm\s+(-[a-z]*r[a-z]*f|-[a-z]*f[a-z]*r|-r\s+-f|-f\s+-r|--recursive\s+--force|--force\s+--recursive)\b/i, reason: 'a forced recursive delete cannot be undone' },
  { id: 'windows-recursive-delete', pattern: /\b(rd|rmdir)\s+\/s\b|\bdel\s+\/[a-z]*[sf]/i, reason: 'a recursive delete cannot be undone' },
  { id: 'powershell-recursive-delete', pattern: /\bRemove-Item\b[^\n;&|]*-Recurse\b[^\n;&|]*-Force\b|\bRemove-Item\b[^\n;&|]*-Force\b[^\n;&|]*-Recurse\b/i, reason: 'a forced recursive delete cannot be undone' },
  { id: 'sql-drop', pattern: /\bdrop\s+(table|database|schema)\b/i, reason: 'dropping data cannot be undone' },
];

/** The first irreversible pattern the command text matches, or null. */
export function matchIrreversible(text: string): IrreversiblePattern | null {
  return IRREVERSIBLE_COMMANDS.find((p) => p.pattern.test(text)) ?? null;
}

export interface ConfineOptions {
  /** Folders the worker may work in (its worktree first). A location outside all of them is refused. */
  roots: string[];
  /** Where the shell is now. Defaults to the first root. */
  cwd?: string;
  /** The home folder, for `~`. Without it a `~` path counts as outside. */
  home?: string;
  /** The temp folder; Git Bash maps `/tmp` to it on Windows. */
  tmp?: string;
  /** How the text is read: `bash` (the default; a backslash escapes the next character) or `powershell` (a backslash is a path separator). */
  dialect?: 'bash' | 'powershell';
}

export interface ConfineVerdict {
  id: string;
  reason: string;
}

// Names that move git to another repository, work tree or configuration, in any form (flag, variable, unset).
const REPO_OVERRIDE = /--git-dir\b|--work-tree\b|--exec-path\b|--namespace\b|\bGIT_(DIR|WORK_TREE|COMMON_DIR|INDEX_FILE|OBJECT_DIRECTORY|ALTERNATE_OBJECT_DIRECTORIES|CEILING_DIRECTORIES|DISCOVERY_ACROSS_FILESYSTEM|CONFIG\w*|EXEC_PATH|NAMESPACE)\b/;
const CD_COMMANDS = new Set(['cd', 'pushd', 'popd', 'chdir', 'set-location', 'sl', 'push-location', 'pop-location']);
// Commands that run text this check cannot see: another shell, `eval`, `source`, `xargs`. A worker runs its commands directly.
const INDIRECT = new Set(['bash', 'sh', 'zsh', 'dash', 'ksh', 'fish', 'cmd', 'powershell', 'pwsh', 'wsl', 'eval', 'source', '.', 'xargs', 'invoke-expression', 'iex', 'invoke-command', 'icm', 'start-process', 'start', 'sudo', 'runas', 'parallel', 'watch']);
const SCRIPT_FILE = /\.(sh|bash|ps1|psm1|bat|cmd)$/i;
// Words that only run the next word (`time git ...`); the next word is what is checked. Per wrapper, the options that take an argument
// (short forms may also carry it attached, `-sKILL`) and the number of leading operands before the command (`timeout 60`, `chrt 10`).
const WRAPPERS: Record<string, { args: string[]; operands: number }> = {
  builtin: { args: [], operands: 0 },
  command: { args: [], operands: 0 },
  exec: { args: ['-a'], operands: 0 },
  time: { args: ['-f', '--format', '-o', '--output'], operands: 0 },
  nohup: { args: [], operands: 0 },
  nice: { args: ['-n', '--adjustment'], operands: 0 },
  stdbuf: { args: ['-i', '-o', '-e', '--input', '--output', '--error'], operands: 0 },
  timeout: { args: ['-s', '--signal', '-k', '--kill-after'], operands: 1 },
  env: { args: ['-u', '--unset', '-C', '--chdir', '-P', '--path'], operands: 0 },
  ionice: { args: ['-c', '--class', '-n', '--classdata', '-p', '--pid', '-P', '--pgid', '-u', '--uid'], operands: 0 },
  chrt: { args: [], operands: 1 },
  taskset: { args: [], operands: 1 },
  setsid: { args: [], operands: 0 },
  unbuffer: { args: [], operands: 0 },
  winpty: { args: [], operands: 0 },
};
// An argument that the shell expands at run time cannot be resolved here.
const DYNAMIC = /[$`%*?]|\$\(/;

/**
 * What a confined worker may ask git to do. Everything else (push, rebase, merge, gc, prune, reflog, update-ref, aliases, any unknown
 * name) is refused: a worker's git work is reading, staging and committing in its own worktree, and a person does the rest.
 */
const GIT_ALLOWED = new Set([
  'status', 'diff', 'log', 'show', 'rev-parse', 'ls-files', 'ls-tree', 'blame', 'annotate', 'grep', 'describe', 'shortlog', 'cat-file',
  'merge-base', 'rev-list', 'diff-tree', 'diff-index', 'diff-files', 'show-ref', 'for-each-ref', 'var', 'version', 'help', 'whatchanged',
  'name-rev', 'count-objects', 'check-ignore', 'check-attr', 'range-diff', 'add', 'commit', 'mv', 'rm', 'restore', 'checkout', 'switch',
  'reset', 'revert', 'cherry-pick', 'apply', 'format-patch', 'fetch', 'init',
  // Allowed only in their listing forms (checked below).
  'branch', 'stash', 'worktree', 'tag', 'config', 'remote', 'clean',
]);
// Git options that may come before the subcommand.
const GIT_GLOBAL_FLAGS = new Set(['--no-pager', '-p', '--paginate', '-P', '--literal-pathspecs', '--no-optional-locks', '--no-replace-objects', '--glob-pathspecs', '--noglob-pathspecs', '--icase-pathspecs']);
// `-c key=value` settings a worker may give one git call: display and identity settings only. Any other key may name a program git
// runs (`diff.external`, `core.pager`, `gpg.program`, filters and drivers) or move where it works, so it is refused.
const GIT_SAFE_CONFIG = /^(color(\.[\w.-]+)?|advice\.[\w-]+|i18n\.[\w-]+|log\.[\w-]+|format\.(pretty|date)|core\.(quotepath|autocrlf|safecrlf|eol|filemode|ignorecase|precomposeunicode|longpaths|whitespace|abbrev)|user\.(name|email)|init\.defaultbranch|diff\.(renames|renamelimit|algorithm|noprefix|mnemonicprefix|context|interhunkcontext|indentheuristic|colormoved|wserrorhighlight|relative|statgraphwidth|ignoresubmodules|suppressblankempty)|status\.[\w-]+|merge\.conflictstyle|commit\.(verbose|cleanup|status)|gc\.auto|maintenance\.auto|fetch\.(prune|parallel)|pack\.threads)$/i;

/** Splits a command line into simple commands at control operators outside quotes, skipping comments and here-document bodies. */
export function splitCommands(text: string, dialect: 'bash' | 'powershell' = 'bash'): string[][] {
  const out: string[][] = [];
  let words: string[] = [];
  let word = '';
  let has = false;
  let quote: '"' | "'" | null = null;
  const heredocs: Array<{ tag: string; strip: boolean }> = [];
  const endWord = () => {
    if (has) {
      // A here-document starts at `<<TAG` (or `<< TAG`); its body is data, read after this line ends.
      const prev = words[words.length - 1];
      const m = /^<<(-?)(.*)$/.exec(word);
      if (dialect === 'bash' && m && m[2]) heredocs.push({ tag: m[2], strip: m[1] === '-' });
      else if (dialect === 'bash' && prev !== undefined && /^<<-?$/.test(prev)) heredocs.push({ tag: word, strip: prev === '<<-' });
      words.push(word);
    }
    word = '';
    has = false;
  };
  const endCommand = () => {
    endWord();
    if (words.length) out.push(words);
    words = [];
  };
  for (let i = 0; i < text.length; i++) {
    const ch = text[i] as string;
    if (quote) {
      if (ch === quote) quote = null;
      else if (ch === '\\' && quote === '"' && dialect === 'bash' && i + 1 < text.length && /["\\$`]/.test(text[i + 1] as string)) word += text[++i];
      else word += ch;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      has = true;
    } else if (ch === '\\' && dialect === 'bash') {
      // Bash: an unquoted backslash escapes the next character (Git Bash reads `C:\x` as `C:x`); a backslash-newline joins lines.
      if (i + 1 < text.length) {
        if (text[i + 1] !== '\n') word += text[i + 1];
        i++;
        has = true;
      }
    } else if (ch === '#' && !has) {
      // A comment runs to the end of the line.
      while (i + 1 < text.length && text[i + 1] !== '\n') i++;
    } else if (ch === '\n') {
      endCommand();
      // Skip the bodies of here-documents opened on this line.
      for (const h of heredocs.splice(0)) {
        for (;;) {
          const nl = text.indexOf('\n', i + 1);
          const line = text.slice(i + 1, nl < 0 ? text.length : nl);
          i = nl < 0 ? text.length : nl;
          if ((h.strip ? line.replace(/^\t+/, '') : line).trim() === h.tag || nl < 0) break;
        }
      }
    } else if (ch === ';' || ch === '|' || ch === '&') {
      endCommand();
    } else if (ch === ' ' || ch === '\t' || ch === '\r' || ch === '(' || ch === ')' || ch === '{' || ch === '}') {
      endWord();
    } else {
      word += ch;
      has = true;
    }
  }
  endCommand();
  return out;
}

const isWindowsRoot = (p: string): boolean => /^[A-Za-z]:[\\/]/.test(p) || /^(\\\\|\/\/)[^\\/]/.test(p);

/** A normalized absolute path in the style of the roots, or null when it cannot be resolved without running the shell. */
function resolvePath(p: string, cwd: string, windows: boolean, home: string | undefined, tmp: string | undefined): string | null {
  if (!p || DYNAMIC.test(p)) return null;
  let s = p;
  if (s === '~' || s.startsWith('~/') || s.startsWith('~\\')) {
    if (!home) return '\0outside';
    s = home + s.slice(1);
  } else if (s.startsWith('~')) return '\0outside';
  if (windows) {
    s = s.replace(/\\/g, '/');
    const unc = s.startsWith('//');
    // Git Bash style: a leading /c/ names the drive c, and /tmp is the temp folder.
    const posixDrive = /^\/([A-Za-z])(\/|$)/.exec(s);
    if (unc) s = `//${s.slice(2)}`;
    else if (posixDrive) s = `${posixDrive[1]}:/${s.slice(posixDrive[0].length)}`;
    else if (/^\/tmp(\/|$)/.test(s) && tmp) s = tmp.replace(/\\/g, '/') + s.slice(4);
    else if (/^[A-Za-z]:$/.test(s)) s = `${s}/`;
    else if (s.startsWith('/')) s = `${cwd.replace(/\\/g, '/').slice(0, 2)}${s}`;
    if (!/^[A-Za-z]:\//.test(s) && !s.startsWith('//')) s = `${cwd.replace(/\\/g, '/').replace(/\/$/, '')}/${s}`;
  } else if (!s.startsWith('/')) s = `${cwd.replace(/\/$/, '')}/${s}`;
  const unc = s.startsWith('//');
  const parts: string[] = [];
  const segs = s.split('/');
  const head = unc ? `//${segs[2] ?? ''}` : (segs[0] as string);
  for (const part of segs.slice(unc ? 3 : 1)) {
    if (part === '' || part === '.') continue;
    if (part === '..') parts.pop();
    else parts.push(part);
  }
  const joined = `${head}/${parts.join('/')}`;
  return windows ? joined.toLowerCase() : joined;
}

/** A target that does not depend on the current folder: an absolute path (any style) or a home path. */
function isAbsoluteTarget(p: string): boolean {
  return p.startsWith('/') || p.startsWith('\\') || /^[A-Za-z]:([\\/]|$)/.test(p) || p === '~' || p.startsWith('~/') || p.startsWith('~\\');
}

function inside(path: string, root: string): boolean {
  const r = root.replace(/\/$/, '');
  return path === r || path.startsWith(`${r}/`);
}

/**
 * Drops leading variable assignments and wrapper words (`time`, `env -C dir`, `timeout -s KILL 60`, ...). Returns the command words,
 * a location change the wrappers make, and `hidden` when a wrapper takes its command as one string this check cannot split (`env -S`).
 */
function unwrap(words: string[]): { words: string[]; chdir?: string; hidden?: string } {
  let i = 0;
  let chdir: string | undefined;
  for (;;) {
    while (i < words.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(words[i] as string)) i++;
    const w = (words[i] ?? '').toLowerCase().replace(/^.*[\\/]/, '').replace(/\.exe$/, '');
    const spec = WRAPPERS[w];
    if (!spec) break;
    i++;
    let operands = spec.operands;
    // Skip the wrapper's own options, their arguments and its leading operands.
    while (i < words.length) {
      const a = words[i] as string;
      if (a === '--') {
        i++;
        break;
      }
      if (w === 'env' && (a === '-S' || a === '--split-string' || a.startsWith('--split-string=') || /^-[a-zA-Z]*S/.test(a))) return { words: [], hidden: `env ${a}` };
      if (a.startsWith('--')) {
        const [name, value] = a.split(/=(.*)/s) as [string, string | undefined];
        if (w === 'env' && name === '--chdir') {
          if (value !== undefined) chdir = value;
          else chdir = words[++i];
        } else if (value === undefined && spec.args.includes(name)) i++;
        i++;
        continue;
      }
      if (a.startsWith('-') && a.length > 1) {
        const flag = a.slice(0, 2);
        if (spec.args.includes(flag)) {
          const attached = a.length > 2 ? a.slice(2) : undefined;
          const value = attached ?? words[i + 1];
          if (w === 'env' && flag === '-C') chdir = value;
          i += attached !== undefined ? 1 : 2;
        } else i++;
        continue;
      }
      if (w === 'env' && /^[A-Za-z_][A-Za-z0-9_]*=/.test(a)) {
        i++;
        continue;
      }
      if (operands > 0) {
        operands--;
        i++;
        continue;
      }
      break;
    }
  }
  return { words: words.slice(i), ...(chdir !== undefined ? { chdir } : {}) };
}

/** Why a git command (words after `git`) is refused for a confined worker, or null. Also returns the `-C` targets. */
function gitProblem(args: string[]): { verdict: ConfineVerdict | null; dirs: string[] } {
  const dirs: string[] = [];
  let i = 0;
  for (; i < args.length; i++) {
    const a = args[i] as string;
    if (a === '-C') {
      if (i + 1 >= args.length) return { verdict: { id: 'git-option', reason: 'git -C needs a folder' }, dirs };
      dirs.push(args[++i] as string);
    } else if (a === '-c') {
      const kv = args[++i] ?? '';
      if (!GIT_SAFE_CONFIG.test(kv.split('=')[0] as string)) return { verdict: { id: 'git-config', reason: `a worker may not set ${kv.split('=')[0]} for one git call; it changes what git runs or where it works` }, dirs };
    } else if (GIT_GLOBAL_FLAGS.has(a)) continue;
    else if (a.startsWith('-')) return { verdict: { id: 'git-option', reason: `git option ${a} is not one a worker may use` }, dirs };
    else break;
  }
  const sub = (args[i] ?? '').toLowerCase();
  const rest = args.slice(i + 1);
  const refuse = (why: string): { verdict: ConfineVerdict; dirs: string[] } => ({ verdict: { id: 'git-subcommand', reason: why }, dirs });
  if (!sub) return { verdict: null, dirs };
  if (!GIT_ALLOWED.has(sub)) return refuse(`git ${sub} is not one a worker may run (allowed: reading, add, commit, restore and checkout in its own worktree); a person does the rest`);
  const has = (...flags: string[]) => rest.some((a) => flags.includes(a) || flags.some((f) => f.startsWith('--') && a.startsWith(`${f}=`)));
  const positional = rest.filter((a) => !a.startsWith('-'));
  switch (sub) {
    case 'clean':
      if (!rest.some((a) => a === '-n' || a === '--dry-run' || /^-[a-z]*n[a-z]*$/i.test(a))) return refuse('git clean deletes untracked files for good; only a dry run (-n) is allowed');
      break;
    case 'branch':
      if (has('-d', '-D', '--delete', '-m', '-M', '--move', '-c', '-C', '--copy', '-f', '--force', '-u', '--set-upstream-to', '--unset-upstream', '--edit-description') || rest.some((a) => /^-[a-z]*[dDmMcCfu]/.test(a) && !a.startsWith('--'))) return refuse('git branch may only list or create a branch; deleting, moving or forcing one changes refs other worktrees share');
      break;
    case 'stash':
      if (!['list', 'show'].includes(positional[0] ?? '')) return refuse('git stash may only list or show: the stash is shared with the primary checkout');
      break;
    case 'worktree':
      if (positional[0] !== 'list') return refuse('git worktree may only list: adding, moving or removing a worktree is for a person');
      break;
    case 'tag':
      if (positional.length > 0 && !has('-l', '--list')) return refuse('git tag may only list');
      if (has('-d', '--delete', '-f', '--force')) return refuse('git tag may only list');
      break;
    case 'config':
      if (!has('--get', '--get-all', '--get-regexp', '--list', '-l', '--show-origin', '--show-scope') && !['get', 'list'].includes(positional[0] ?? '')) return refuse('git config may only read settings');
      break;
    case 'remote':
      if (positional.length > 0 && !['show', 'get-url'].includes(positional[0] as string)) return refuse('git remote may only show remotes');
      break;
    case 'checkout':
      if (has('-B')) return refuse('git checkout -B resets a shared branch');
      if (has('--ignore-other-worktrees')) return refuse('git checkout --ignore-other-worktrees takes a branch another worktree has checked out');
      break;
    case 'switch':
      if (has('-C', '--force-create')) return refuse('git switch -C resets a shared branch');
      if (has('--ignore-other-worktrees')) return refuse('git switch --ignore-other-worktrees takes a branch another worktree has checked out');
      break;
    case 'fetch':
      if (has('--prune-tags', '--refmap', '--update-head-ok', '-u', '--upload-pack')) return refuse('this git fetch option is not one a worker may use');
      // A refspec with a destination (`+main:main`, `main:main`) writes local refs that every worktree shares.
      if (positional.slice(1).some((r) => r.includes(':') || r.startsWith('+'))) return refuse('git fetch may not write local branches (a refspec with a destination); fetch the remote and read origin/<branch>');
      break;
    default:
      break;
  }
  return { verdict: null, dirs };
}

/**
 * Whether a worker may run this shell command. Refuses: an irreversible pattern anywhere in the text; any attempt to point git at
 * another repository, work tree or configuration; a git subcommand outside the worker set (`gitProblem`); a command that runs text
 * this check cannot see (another shell, `eval`, `xargs`, `find -exec`, a shell script file); a location change (`cd`, `pushd`,
 * `Set-Location`, `env -C`, `git -C`) to a folder outside the roots; and any git command after a location this check cannot
 * resolve (`cd "$(...)"`), because the git environment pins only the worktree root, not the primary checkout.
 *
 * Out of reach of any command check: a program that runs code (`node`, `npm test`) can do anything its code does. That is
 * bounded by the run profile's command allow list and the git environment, and closed only by an operating system sandbox.
 */
export function confineCommand(text: string, opts: ConfineOptions): ConfineVerdict | null {
  const hit = matchIrreversible(text);
  if (hit) return { id: hit.id, reason: hit.reason };
  if (REPO_OVERRIDE.test(text)) return { id: 'git-repo-override', reason: 'a worker may not point git at another repository, work tree or configuration' };
  if (!opts.roots.length) return null;
  const dialect = opts.dialect ?? 'bash';
  const windows = isWindowsRoot(opts.roots[0] as string);
  const roots = opts.roots.map((r) => resolvePath(r, r, windows, undefined, undefined)).filter((r): r is string => r !== null);
  const outside = (p: string | null): boolean => p !== null && !roots.some((r) => inside(p, r));
  let cwd = opts.cwd ?? (opts.roots[0] as string);
  // `away`: the shell is outside (it may only move back in). `unknown`: a location this check could not resolve (no git after it).
  let away = outside(resolvePath(cwd, cwd, windows, opts.home, opts.tmp));
  let unknown = false;
  const move = (target: string, label: string): ConfineVerdict | null => {
    // After a location this check lost, a relative target is relative to that unknown folder: still unknown.
    if (unknown && !isAbsoluteTarget(target)) return null;
    const to = resolvePath(target, cwd, windows, opts.home, opts.tmp);
    if (to === null) {
      unknown = true;
      return null;
    }
    if (outside(to)) return { id: 'leave-worktree', reason: `a worker may not ${label} a folder outside its worktree (${target})` };
    cwd = to;
    away = false;
    unknown = false;
    return null;
  };
  for (const raw of splitCommands(text, dialect)) {
    const { words, chdir, hidden } = unwrap(raw);
    if (hidden) return { id: 'shell-indirection', reason: `${hidden} runs a command string this guard cannot check; run the command directly` };
    if (chdir !== undefined) {
      const v = move(chdir, 'run a command in');
      if (v) return v;
    }
    const [first, ...args] = words;
    if (!first) continue;
    const name = first.toLowerCase();
    const base = name.replace(/^.*[\\/]/, '').replace(/\.exe$/, '');
    if (CD_COMMANDS.has(base)) {
      if (base === 'popd' || base === 'pop-location') {
        unknown = true;
        continue;
      }
      if (args.includes('-')) {
        // `cd -` goes back to a folder this check does not track.
        unknown = true;
        continue;
      }
      const target = args.find((a) => !a.startsWith('-')) ?? (base === 'cd' ? '~' : undefined);
      if (target === undefined) continue;
      const v = move(target, 'change to');
      if (v) return v;
      continue;
    }
    if (away) return { id: 'outside-worktree', reason: `the shell is outside the worktree; change back with cd ${opts.roots[0]} first` };
    if (INDIRECT.has(base) || SCRIPT_FILE.test(name)) return { id: 'shell-indirection', reason: `${first} runs commands this guard cannot check; run the commands directly` };
    if (base === 'find' && args.some((a) => /^-(exec|execdir|ok|okdir|delete)$/.test(a))) return { id: 'shell-indirection', reason: 'find -exec or -delete runs or deletes beyond what this guard can check' };
    if (base === 'git') {
      if (unknown) return { id: 'unknown-location', reason: `git after a folder change this guard cannot resolve; cd to a literal path inside ${opts.roots[0]} first` };
      const { verdict, dirs } = gitProblem(args);
      for (const d of dirs) {
        const to = resolvePath(d, cwd, windows, opts.home, opts.tmp);
        if (to === null) return { id: 'unknown-location', reason: `git -C ${d} names a folder this guard cannot resolve` };
        if (outside(to)) return { id: 'leave-worktree', reason: `a worker may not run git on a folder outside its worktree (${d})` };
      }
      if (verdict) return verdict;
    }
  }
  return null;
}
