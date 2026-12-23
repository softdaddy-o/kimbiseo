import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, realpathSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, isAbsolute, join, relative, resolve } from 'node:path';
import { promisify } from 'node:util';
import type { PluginContext, WorkspaceInstance, WorkspaceOutcome, WorkspacePlugin } from '@kimbiseo/contracts';

const run = promisify(execFile);

export const manifest: WorkspacePlugin['manifest'] = {
  slot: 'workspace',
  apiVersion: '1.0.0',
  capabilities: { isolated: true, needsGit: true, ownRepository: true },
};

export interface GitCloneOptions {
  /** The source repository. Runs never write to it: the dispatcher fetches a finished run's commit into a landing ref. */
  repo?: string;
  /** The branch (or any commit-ish) each run starts from. Default `HEAD`. */
  base?: string;
  /** Folder that holds the run clones. It must be outside the source's working tree. Default: `<repo>/../<repo name>-runs`. */
  root?: string;
  /** How a clone folder is named. `{run}` is replaced by the run id and `{task}` by the task id. */
  nameTemplate?: string;
  /** Prefix of the landing refs in the source repository. Default `refs/kimbiseo/landing/`. */
  landingPrefix?: string;
  /**
   * Whether the run gets its own HOME. Default: on Windows only, where programs that hold the user's sign-ins (Claude Code, npm)
   * read USERPROFILE, so a separate HOME only moves what git and the shell read. On other systems HOME is where those sign-ins are.
   */
  isolateHome?: boolean;
}

/** The landing of a run: how its commit reaches the source repository (only through `finalize`, never by the run). */
export interface Landing {
  /** none: not attempted; empty: the run made no commit; fetched: the commit is in the landing ref; rejected: a check failed. */
  state: 'none' | 'empty' | 'fetched' | 'rejected';
  sha?: string;
  ref?: string;
  reasons?: string[];
  at?: string;
}

/**
 * The one record of a run clone. It lives beside the clones, never inside one, so git in the run never touches it. A run that writes
 * outside its folder (`../.kimbiseo/...`) could still edit it: that is the same-user residual an operating-system boundary closes.
 */
interface Meta {
  formatVersion: 1;
  runId: string;
  taskId: string | null;
  state: 'running' | 'finished' | 'kept';
  source: { repo: string; base: string; baseSha: string };
  clone: { dir: string; home: string | null };
  /** Hashes taken after the clone was set up: the run must leave the clone's git configuration and the source's as they were. */
  snapshot: { cloneConfig: string; cloneHooks: string; sourceConfig: string; sourceHooks: string };
  landing: Landing;
  outcome?: WorkspaceOutcome;
}

const META_DIR = '.kimbiseo';
const HOMES_DIR = '.homes';

/** Git settings the run's own configuration copies from the source's effective configuration (identity and line endings only). */
export const COPIED_GIT_KEYS: readonly string[] = ['user.name', 'user.email', 'core.autocrlf', 'core.eol', 'core.longpaths', 'core.symlinks'];

/** What a run does not inherit from the server: git location and behaviour variables, and the credentials git and gh would use. */
export const UNSET_ENV: readonly string[] = ['GIT_*', 'GH_TOKEN', 'GITHUB_TOKEN', 'GH_ENTERPRISE_TOKEN', 'GITHUB_ENTERPRISE_TOKEN', 'GCM_*', 'SSH_AUTH_SOCK', 'SSH_ASKPASS'];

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
  const walk = (d: string, rel: string): void => {
    if (!existsSync(d)) return;
    for (const n of readdirSync(d).sort()) {
      const f = join(d, n);
      const st = lstatSync(f);
      // A link (or a Windows junction) is hashed by where it points, never followed.
      if (st.isSymbolicLink()) h.update(`${rel}${n}\0link\0${readlinkSync(f)}`);
      else if (st.isDirectory()) walk(f, `${rel}${n}/`);
      else h.update(`${rel}${n}\0`).update(readFileSync(f));
    }
  };
  walk(dir, '');
  return h.digest('hex');
}
const hashFile = (f: string): string => (existsSync(f) ? createHash('sha256').update(readFileSync(f)).digest('hex') : 'none');

const safe = (s: string): string => s.replace(/[^A-Za-z0-9._-]/g, '-');
const real = (p: string): string => {
  try {
    return realpathSync.native(p);
  } catch {
    return p;
  }
};
/** Whether `inner` is `outer` or inside it. */
const within = (outer: string, inner: string): boolean => {
  const rel = relative(real(outer), real(inner));
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
};

let hooksDir: string | null = null;
/** An empty folder of this process, outside any clone root, used as the hooks path of the dispatcher's git. Refuses when it is not empty. */
export function emptyHooksDir(): string {
  if (!hooksDir) hooksDir = mkdtempSync(join(tmpdir(), 'kimbiseo-no-hooks-'));
  const st = lstatSync(hooksDir);
  if (!st.isDirectory() || st.isSymbolicLink() || readdirSync(hooksDir).length > 0) {
    throw new Error(`the dispatcher hooks folder ${hooksDir} is not an empty folder: something wrote into it, so no git command runs`);
  }
  return hooksDir;
}

/** The server's environment without git location and behaviour variables. Used as is only to read identity values (nothing runs). */
function userEnv(): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(process.env)) if (!/^GIT_/i.test(k)) out[k] = v;
  out.GIT_TERMINAL_PROMPT = '0';
  return out;
}

/**
 * Its own clone of the source for every run: a separate `.git` (refs, configuration, hooks, stash), no remote, no credentials, and
 * its own git configuration and HOME. Git working in the run's folder changes only the clone; reaching the source or another clone
 * takes a command that names its path (same-user access an operating-system boundary would close; `verify` reports what git shows of it).
 * The clone reads the source's objects through an alternate. A repository that uses git LFS needs its `filter.lfs` keys in the run's
 * configuration, which this plugin does not copy. The run's work comes
 * back only through `finalize`: when the run ends done, the dispatcher checks the clone and fetches its commit into a landing ref
 * (`refs/kimbiseo/landing/<name>`) of the source. Moving a branch to that commit is a separate, gated step. `finalize` never deletes
 * a clone; `classify` reports leftovers and a person removes them.
 */
export function create(ctx: PluginContext): WorkspaceInstance {
  const options = ctx.options as GitCloneOptions;
  if (!options.repo) throw new Error('workspace-git-clone needs the "repo" option (a git repository)');
  const repo = resolve(options.repo);
  const root = resolve(options.root ?? join(repo, '..', `${basename(repo)}-runs`));
  const base = options.base ?? 'HEAD';
  const template = options.nameTemplate ?? '{run}';
  const landingPrefix = options.landingPrefix ?? 'refs/kimbiseo/landing/';
  const isolateHome = options.isolateHome ?? process.platform === 'win32';
  if (!/^refs\/[A-Za-z0-9._/-]+\/$/.test(landingPrefix) || landingPrefix.startsWith('refs/heads/') || landingPrefix.startsWith('refs/tags/')) {
    throw new Error(`the landing prefix ${landingPrefix} must be a ref folder outside refs/heads and refs/tags, ending in /`);
  }
  // A clone inside the source's working tree sits where a git command that lost its folder would walk up into the source.
  if (within(repo, root)) throw new Error(`the clone root ${root} is inside the source repository ${repo}; put it beside the repository`);
  if (within(root, repo)) throw new Error(`the source repository ${repo} is inside the clone root ${root}`);

  // The dispatcher's own git: no system or user configuration (a run may be able to write the user's), no hooks, no fsmonitor, objects
  // checked on fetch. Only the source's own configuration applies, and verify checks it is unchanged. The global configuration is
  // `/dev/null` (Git for Windows opens it as `nul`). The hooks path is a folder made for this process outside the clone root and
  // checked empty before every call: `/dev/null` would not do on Windows, where git resolves it to `<drive>:\\dev\\null`.
  function dispatcherEnv(): NodeJS.ProcessEnv {
    return { ...userEnv(), GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' };
  }
  const SAFE = (): string[] => ['-c', `core.hooksPath=${emptyHooksDir()}`, '-c', 'core.fsmonitor=false', '-c', 'fetch.fsckObjects=true', '-c', 'transfer.fsckObjects=true'];
  const git = async (args: string[], cwd: string, env: NodeJS.ProcessEnv = dispatcherEnv()) => run('git', [...SAFE(), ...args], { cwd, env, windowsHide: true, maxBuffer: 16 * 1024 * 1024 });
  const isAncestor = (a: string, b: string): Promise<boolean> => git(['merge-base', '--is-ancestor', a, b], repo).then(() => true, () => false);
  const sourceGitDir = async (): Promise<string> => resolve(repo, (await git(['rev-parse', '--git-common-dir'], repo)).stdout.trim());

  /** The environment of the run (and of the set-up commands in the clone). */
  function runEnv(home: string): Record<string, string> {
    const env: Record<string, string> = {
      GIT_CEILING_DIRECTORIES: root,
      GIT_CONFIG_GLOBAL: join(home, '.gitconfig'),
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_TERMINAL_PROMPT: '0',
    };
    // Where other tools keep sign-ins too: moved only with HOME (git reads GIT_CONFIG_GLOBAL and skips the XDG file anyway).
    if (isolateHome) {
      env.HOME = home;
      env.XDG_CONFIG_HOME = join(home, '.config');
    }
    return env;
  }

  /** The run's git configuration: identity and line endings copied from the source, nothing that names a program or a credential. */
  async function writeRunGitConfig(home: string): Promise<void> {
    const lines: string[] = [];
    for (const key of COPIED_GIT_KEYS) {
      // Read with the user's configuration (identity usually lives there); reading a value runs nothing.
      const value = await run('git', ['config', '--get', key], { cwd: repo, env: userEnv(), windowsHide: true }).then((r) => r.stdout.trim(), () => '');
      if (value && !/[\r\n"\\]/.test(value)) {
        const [section, name] = key.split('.') as [string, string];
        lines.push(`[${section}]`, `\t${name} = "${value}"`);
      }
    }
    mkdirSync(join(home, '.config'), { recursive: true });
    writeFileSync(join(home, '.gitconfig'), lines.length ? `${lines.join('\n')}\n` : '');
  }

  /** What makes the clone unfit to fetch from: the run changed its git configuration, hooks or layout. */
  function cloneProblems(meta: Meta): string[] {
    const gitDir = join(meta.clone.dir, '.git');
    const out: string[] = [];
    if (!existsSync(gitDir) || !statSync(gitDir).isDirectory()) return ['the clone has no .git folder of its own'];
    if (existsSync(join(gitDir, 'commondir'))) out.push('the clone was turned into a worktree of another repository (.git/commondir)');
    if (hashFile(join(gitDir, 'config')) !== meta.snapshot.cloneConfig) out.push('the clone .git/config changed during the run');
    if (hashDir(join(gitDir, 'hooks')) !== meta.snapshot.cloneHooks) out.push('the clone .git/hooks changed during the run');
    return out;
  }

  /** The run's HEAD commit read from the clone's files, without running anything in the clone. */
  function cloneHead(dir: string): string | null {
    try {
      let head = readFileSync(join(dir, '.git', 'HEAD'), 'utf8').trim();
      const sym = /^ref: (refs\/[A-Za-z0-9._/-]+)$/.exec(head);
      if (sym && sym[1]!.split('/').some((part) => part === '..' || part === '.' || part === '')) return null;
      if (sym) head = readFileSync(join(dir, '.git', ...sym[1]!.split('/')), 'utf8').trim();
      return /^[0-9a-f]{40,64}$/.test(head) ? head : null;
    } catch {
      return null;
    }
  }

  async function land(name: string, meta: Meta): Promise<Landing> {
    const at = new Date().toISOString();
    const problems = cloneProblems(meta);
    if (problems.length) return { state: 'rejected', reasons: problems, at };
    // The commit is fixed when the clone is checked: a process the run left behind cannot swap it between the check and the fetch.
    const sha = cloneHead(meta.clone.dir);
    if (!sha) return { state: 'rejected', reasons: ['the clone HEAD cannot be read as a commit'], at };
    if (sha === meta.source.baseSha) return { state: 'empty', sha, at };
    const ref = `${landingPrefix}${name}`;
    try {
      // Runs upload-pack in the clone, whose configuration was just shown unchanged; nothing is written but the landing ref.
      await git(['-c', 'uploadpack.allowAnySHA1InWant=true', 'fetch', '--no-tags', '--no-write-fetch-head', '--no-recurse-submodules', '--', meta.clone.dir, `+${sha}:${ref}`], repo);
    } catch (e) {
      return { state: 'rejected', sha, reasons: [`the fetch from the clone failed: ${(e as Error).message.split('\n')[0]}`], at };
    }
    const drop = () => git(['update-ref', '-d', ref, sha], repo).catch(() => undefined);
    if (!(await isAncestor(meta.source.baseSha, sha))) {
      await drop();
      return { state: 'rejected', sha, reasons: [`the run's commit ${sha.slice(0, 8)} does not descend from the base ${meta.source.baseSha.slice(0, 8)}`], at };
    }
    return { state: 'fetched', sha, ref, at };
  }

  /**
   * Whether the run's work is found on the base: its commit is an ancestor, or every commit since the base it started from has an equal patch
   * there (a rebase or a cherry-pick). A squash of several commits is not recognized. Throws when git cannot answer (no repository, no such
   * base, a failing command), so that a check that did not run never reads as an answer.
   */
  async function onBase(sha: string, base: string, from: string): Promise<boolean> {
    await git(['rev-parse', '--verify', '--quiet', `${base}^{commit}`], repo);
    try {
      await git(['merge-base', '--is-ancestor', sha, base], repo);
      return true;
    } catch (e) {
      if ((e as { code?: unknown }).code !== 1) throw e;
    }
    const marks = (await git(['cherry', base, sha, from], repo)).stdout.split('\n').filter(Boolean);
    return marks.length > 0 && marks.every((l) => l.startsWith('-'));
  }

  return {
    async prepare(task, runRef) {
      const name = safe(template.replace('{run}', runRef.id).replace('{task}', task.id ?? 'none'));
      if (base.startsWith('-')) throw new Error(`the base ${base} looks like an option`);
      if (name.startsWith('.')) throw new Error(`the clone name ${name} starts with a dot`);
      const dir = join(root, name);
      const home = join(root, HOMES_DIR, name);
      if (existsSync(dir)) throw new Error(`the clone folder ${dir} already exists`);
      if (existsSync(home)) throw new Error(`the home folder ${home} already exists`);
      mkdirSync(root, { recursive: true });
      const baseSha = (await git(['rev-parse', '--verify', `${base}^{commit}`], repo)).stdout.trim();
      // --shared reads the source's objects through an alternate and writes new ones only to the clone; --template= copies no hooks.
      await git(['clone', '--quiet', '--shared', '--no-checkout', '--template=', '--', repo, dir], root);
      await writeRunGitConfig(home);
      const env = { ...dispatcherEnv(), ...runEnv(home) };
      await git(['remote', 'remove', 'origin'], dir, env);
      await git(['checkout', '--quiet', '--detach', baseSha], dir, env);
      const gitDir = await sourceGitDir();
      const meta: Meta = {
        formatVersion: 1,
        runId: runRef.id,
        taskId: task.id,
        state: 'running',
        source: { repo, base, baseSha },
        clone: { dir, home: isolateHome ? home : null },
        snapshot: {
          cloneConfig: hashFile(join(dir, '.git', 'config')),
          cloneHooks: hashDir(join(dir, '.git', 'hooks')),
          sourceConfig: hashFile(join(gitDir, 'config')),
          sourceHooks: hashDir(join(gitDir, 'hooks')),
        },
        landing: { state: 'none' },
      };
      writeMeta(root, name, meta);
      return { cwd: dir, ref: { dir, name }, env: runEnv(home), unsetEnv: [...UNSET_ENV] };
    },
    async verify(ref) {
      const { dir, name } = ref as { dir: string; name: string };
      const meta = readMeta(root, name);
      if (!meta) return ['no record of the clone was kept before the run: it cannot be shown that the source is unchanged'];
      const out: string[] = [];
      try {
        const gitDir = await sourceGitDir();
        if (hashDir(join(gitDir, 'hooks')) !== meta.snapshot.sourceHooks) out.push('the source .git/hooks changed during the run');
        if (hashFile(join(gitDir, 'config')) !== meta.snapshot.sourceConfig) out.push('the source .git/config changed during the run');
        // The base is not checked here: the owner may switch, rebase or force-push it, which is not the run's doing. A landed commit
        // that no longer fits the base fails the fast-forward of the later branch step instead.
        const head = cloneHead(dir);
        const known = head && head !== meta.source.baseSha && (await git(['cat-file', '-e', `${head}^{commit}`], repo).then(() => true, () => false));
        if (head && known) {
          // The run's own commits reach the source only through the landing fetch, which has not happened yet.
          const on = (await git(['branch', '-a', '--contains', head], repo)).stdout.split('\n').map((l) => l.trim()).filter(Boolean);
          if (on.length > 0) out.push(`the run's commit ${head.slice(0, 8)} is already on a source branch: ${on.join(', ')}`);
        }
      } catch (e) {
        out.push(`the integrity check could not run: ${(e as Error).message}`);
      }
      return out;
    },
    async pendingLanding(ref) {
      const { name } = ref as { name: string };
      const meta = readMeta(root, name);
      if (!meta) return { state: 'unknown', sha: null, ref: `${landingPrefix}${name}`, reasons: ['the record of the clone cannot be read'] };
      const { state, sha, ref: at, reasons } = meta.landing;
      if (state !== 'fetched' && state !== 'rejected') return null;
      const pending = { state, sha: sha ?? null, ref: state === 'fetched' ? (at ?? null) : null, reasons: reasons ?? [] };
      if (!sha) return pending;
      try {
        // A rejected commit may never have reached the source (its ref was dropped): then it is on no branch of it.
        if (state === 'rejected' && !(await git(['cat-file', '-e', `${sha}^{commit}`], repo).then(() => true, () => false))) {
          await git(['rev-parse', '--git-dir'], repo);
          return pending;
        }
        return (await onBase(sha, meta.source.base, meta.source.baseSha)) ? null : pending;
      } catch (e) {
        return { ...pending, state: 'unknown', reasons: [(e as Error).message.split('\n').filter(Boolean).slice(-1)[0] ?? 'git failed'] };
      }
    },
    async finalize(ref, outcome) {
      const { dir, name } = ref as { dir: string; name: string };
      const meta = readMeta(root, name);
      if (!meta) return { kept: true, detail: { dir } };
      let landing = meta.landing;
      // Only a run that ended done hands its work back, and only once.
      if (outcome === 'done' && landing.state === 'none') landing = await land(name, meta);
      writeMeta(root, name, { ...meta, state: outcome === 'next' || outcome === 'wait' || outcome === 'conflict' ? 'kept' : 'finished', outcome, landing });
      // Kept on purpose: removing a clone can lose work that was not handed back.
      return { kept: true, detail: { dir, landing } };
    },
    async classify() {
      if (!existsSync(root) || !statSync(root).isDirectory()) return [];
      const out: Array<{ ref: unknown; state: 'active' | 'idle' | 'orphan' }> = [];
      for (const name of readdirSync(root).filter((n) => !n.startsWith('.')).sort()) {
        const dir = join(root, name);
        if (!statSync(dir).isDirectory()) continue;
        const meta = readMeta(root, name);
        // A folder with no record is not ours to judge: it is reported as an orphan, never touched.
        const state = !meta ? 'orphan' : meta.state === 'running' ? 'active' : meta.state === 'kept' ? 'idle' : 'orphan';
        out.push({ ref: { dir, runId: meta?.runId ?? null, landing: meta?.landing.state ?? null }, state });
      }
      return out;
    },
  };
}
