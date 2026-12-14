// The operations of workspace-git-worktree, written once and used in two places: in this process for a local machine (index.ts), and, bundled into
// one file (remote-main.ts), on a linked machine, where the same code runs under that machine's own node. Nothing here imports another package.
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { promisify } from 'node:util';

const run = promisify(execFile);

export interface GitWorktreeOptions {
  /** The git repository the worktrees belong to. */
  repo?: string;
  /** The base branch (or any commit-ish) each detached worktree starts from. Default `HEAD`. */
  base?: string;
  /** Folder that holds the worktrees. Default: `<repo>/../<repo name>-worktrees`. */
  root?: string;
  /** How a worktree folder is named. `{run}` is replaced by the run id and `{task}` by the task id. */
  nameTemplate?: string;
}

export type Outcome = 'done' | 'next' | 'wait' | 'fail' | 'conflict';

/** What is remembered about a worktree's run. It lives beside the worktrees (never inside one, so git status stays clean) and `classify` reads it. */
interface Meta {
  formatVersion: 1;
  runId: string;
  taskId: string | null;
  state: 'running' | 'finished' | 'kept';
  /** What the run must leave as it found it (see `verify`). */
  snapshot?: { baseSha: string; hooks: string; config: string };
  outcome?: Outcome;
}

const META_DIR = '.kimbiseo';

function readMeta(root: string, name: string): Meta | null {
  try {
    const doc = JSON.parse(readFileSync(join(root, META_DIR, `${name}.json`), 'utf8')) as Meta;
    return doc.formatVersion === 1 ? doc : null;
  } catch {
    return null;
  }
}

function writeMeta(root: string, name: string, meta: Meta): void {
  mkdirSync(join(root, META_DIR), { recursive: true });
  const tmp = join(root, META_DIR, `${name}.json.tmp`);
  writeFileSync(tmp, JSON.stringify(meta));
  renameSync(tmp, join(root, META_DIR, `${name}.json`));
}

function hashDir(dir: string): string {
  const h = createHash('sha256');
  const walk = (d: string): void => {
    if (!existsSync(d)) return;
    for (const n of readdirSync(d).sort()) {
      const f = join(d, n);
      if (statSync(f).isDirectory()) walk(f);
      else h.update(`${f}\0`).update(readFileSync(f));
    }
  };
  walk(dir);
  return h.digest('hex');
}
const hashFile = (f: string): string => (existsSync(f) ? createHash('sha256').update(readFileSync(f)).digest('hex') : 'none');

const safe = (s: string): string => s.replace(/[^A-Za-z0-9._-]/g, '-');

export interface Resolved {
  repo: string;
  root: string;
  base: string;
  template: string;
}

/** The options with their defaults. Throws when `repo` is missing. */
export function resolveOptions(options: GitWorktreeOptions): Resolved {
  if (!options.repo) throw new Error('workspace-git-worktree needs the "repo" option (a git repository)');
  const repo = resolve(options.repo);
  return { repo, root: resolve(options.root ?? join(repo, '..', `${basename(repo)}-worktrees`)), base: options.base ?? 'HEAD', template: options.nameTemplate ?? '{run}' };
}

const git = (o: Resolved, args: string[], cwd = o.repo) => run('git', args, { cwd, windowsHide: true });

export async function prepareOp(o: Resolved, task: { id: string | null; project: string | null }, runRef: { id: string }): Promise<{ cwd: string; ref: { dir: string; name: string }; env: Record<string, string> }> {
  const name = safe(o.template.replace('{run}', runRef.id).replace('{task}', task.id ?? 'none'));
  if (o.base.startsWith('-')) throw new Error(`the base ${o.base} looks like an option`);
  const dir = join(o.root, name);
  if (existsSync(dir)) throw new Error(`the worktree folder ${dir} already exists`);
  mkdirSync(o.root, { recursive: true });
  await git(o, ['worktree', 'add', '--detach', dir, o.base]);
  const common = (await git(o, ['rev-parse', '--git-common-dir'])).stdout.trim();
  const gitDir = resolve(o.repo, common);
  const baseSha = (await git(o, ['rev-parse', o.base])).stdout.trim();
  writeMeta(o.root, name, { formatVersion: 1, runId: runRef.id, taskId: task.id, state: 'running', snapshot: { baseSha, hooks: hashDir(join(gitDir, 'hooks')), config: hashFile(join(gitDir, 'config')) } });
  // Git must never walk up from the run's folder into another repository: when the worktree's `.git` is missing or
  // broken (a removed worktree, a failed `cd`), a folder like `<repo>/.worktrees/<name>` would otherwise resolve to the
  // primary checkout, and a clean or reset there destroys files that are not the run's.
  return { cwd: dir, ref: { dir, name }, env: { GIT_CEILING_DIRECTORIES: o.root } };
}

export async function verifyOp(o: Resolved, ref: { dir: string; name: string }): Promise<string[]> {
  const { dir, name } = ref;
  const snap = readMeta(o.root, name)?.snapshot;
  if (!snap) return ['no snapshot of the repository was taken before the run: it cannot be shown to be unchanged'];
  const out: string[] = [];
  try {
    const gitDir = resolve(o.repo, (await git(o, ['rev-parse', '--git-common-dir'])).stdout.trim());
    if (hashDir(join(gitDir, 'hooks')) !== snap.hooks) out.push('.git/hooks changed during the run');
    if (hashFile(join(gitDir, 'config')) !== snap.config) out.push('.git/config changed during the run');
    const isAncestor = async (a: string, b: string): Promise<boolean> => git(o, ['merge-base', '--is-ancestor', a, b]).then(() => true, () => false);
    // Other people move the base branch forward all the time; only a rewrite or a deletion of what the run started from is a violation.
    if (!(await isAncestor(snap.baseSha, o.base))) out.push(`the base ${o.base} no longer contains the commit the run started from (rewritten or moved back)`);
    const head = (await git(o, ['rev-parse', 'HEAD'], dir)).stdout.trim();
    if (head !== snap.baseSha) {
      // The run's own commits stay in its detached worktree. Reachable from any branch means someone integrated or pushed them.
      const on = (await git(o, ['branch', '-a', '--contains', head])).stdout.split('\n').map((l) => l.trim()).filter(Boolean);
      if (on.length > 0) out.push(`the run's commit ${head.slice(0, 8)} is on a branch: ${on.join(', ')}`);
    }
  } catch (e) {
    out.push(`the integrity check could not run: ${(e as Error).message}`);
  }
  return out;
}

export function finalizeOp(o: Resolved, ref: { dir: string; name: string }, outcome: Outcome): { kept: boolean; detail: { dir: string } } {
  const { dir, name } = ref;
  const meta = readMeta(o.root, name);
  if (meta) writeMeta(o.root, name, { ...meta, state: outcome === 'next' || outcome === 'wait' || outcome === 'conflict' ? 'kept' : 'finished', outcome });
  // Kept on purpose: removing a worktree can lose uncommitted work.
  return { kept: true, detail: { dir } };
}

export function classifyOp(o: Resolved): Array<{ ref: { dir: string; runId: string | null }; state: 'active' | 'idle' | 'orphan' }> {
  if (!existsSync(o.root) || !statSync(o.root).isDirectory()) return [];
  const out: Array<{ ref: { dir: string; runId: string | null }; state: 'active' | 'idle' | 'orphan' }> = [];
  for (const name of readdirSync(o.root).filter((n) => !n.startsWith('.')).sort()) {
    const dir = join(o.root, name);
    if (!statSync(dir).isDirectory()) continue;
    const meta = readMeta(o.root, name);
    // A folder with no record is not ours to judge: it is reported as an orphan, never touched.
    const state = !meta ? 'orphan' : meta.state === 'running' ? 'active' : meta.state === 'kept' ? 'idle' : 'orphan';
    out.push({ ref: { dir, runId: meta?.runId ?? null }, state });
  }
  return out;
}
