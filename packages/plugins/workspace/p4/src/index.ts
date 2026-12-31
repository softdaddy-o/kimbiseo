import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { WorkspaceConflictError, conflictKey } from '@kimbiseo/contracts';
import type { ConflictKind, InspectResult, PendingChange, PluginContext, RunActivity, VcsConflict, WorkspaceInstance, WorkspaceOutcome, WorkspacePlugin } from '@kimbiseo/contracts';

const run = promisify(execFile);

export const manifest: WorkspacePlugin['manifest'] = {
  slot: 'workspace',
  apiVersion: '1.0.0',
  capabilities: {
    isolated: false,
    needsGit: false,
    conflicts: { kinds: ['opened-in-other-unit', 'exclusive-lock', 'unit-owned-by-other', 'unit-gone'] satisfies ConflictKind[], adopt: true, vcs: 'p4' as const },
  },
};

export interface P4Options {
  /** The p4 executable. Default `p4`. */
  p4?: string;
  /** Arguments put before everything else (a wrapper script, or a fake in a test). */
  prefixArgs?: string[];
  /** Server, user and client. Values, never part of a public file: when absent the ambient p4 environment (`p4 set`) applies. */
  server?: string;
  user?: string;
  client?: string;
  /** Folder the run starts in, relative to the client root (default: the client root itself). */
  subdir?: string;
  /**
   * `false` (default, read-only stage): the run may open no file at all. `true`: files may be opened, but only in the run's own change list.
   * A submit is never allowed either way.
   */
  allowOpenedInOwnChange?: boolean;
  /** Only a workspace entry with `listPending: true` is asked for its change lists by the report (`dispatcher.pendingChanges`); the plugin itself ignores it. */
  listPending?: boolean;
  /** Only for `pending`: list the pending change lists whose description starts with this text (default: all of the user's). */
  descriptionPrefix?: string;
  /**
   * Where the owner submits a change list; `{change}` is replaced by its number. With `{workspace}` the page serves several workspaces, and the dispatcher asks it which one holds the change
   * list (`submitWorkspaces`). `pending` does not ask: it gives no link then.
   */
  submitLink?: string;
  /** How the submit page tells the workspace of a change list; the plugin itself ignores it (dispatcher, submit-links.ts). `list` answers `{ workspaces: [{ id }] }`; `check` (with `{change}` and `{workspace}`) answers 200 and the `change` only for the workspace that holds it. */
  submitWorkspaces?: { list: string; check: string };
  /** Where the record of each run's change list lives. Default `<home>/.kimbiseo/work/workspace-p4`. */
  stateDir?: string;
}

interface Meta {
  formatVersion: 1;
  runId: string;
  taskId: string | null;
  change: string;
  state: 'running' | 'finished' | 'kept';
  outcome?: WorkspaceOutcome;
  /** Pending changes the task owned when the run started (vcs-conflicts.md 5): the run works in the first and may open files in any of them. Absent: the run made its own. */
  owned?: string[];
  /** What the run must leave as it found it (see `verify`). */
  snapshot: { lastSubmitted: string; opened: string[] };
}

/** The text of a change list this plugin creates. It goes into a shared system, so it carries no name of a personal tool, task or number. */
const UNIT_REF = /^[1-9][0-9]*$/;

/** The key of a change (vcs-conflicts.md 3.1): the server's own id, never its address, so every machine computes the same value. */
/** The changes `createUnit` made in this process (server id and number): only these may be discarded. Memory only, so after a restart nothing is deleted, which is the safe side. */
const madeHere = new Set<string>();

export const unitKeyOf = (serverID: string, change: string): string => createHash('sha256').update(`p4|${serverID}|${change}`).digest('hex').slice(0, 16);

const DESCRIPTION = 'Pending change created by an automated assistant for a person to review. Not for submit.';

/** The mark a session's own change list carries: the provider and the first 8 characters of the session id. */
const IDENTITY = /^session-[a-z0-9]+-([a-z0-9]{8})/i;

/** The p4 calls inside a shell command, as `[verb, arguments]`. Found also behind a quote, so a command wrapped in `bash -lc` or `pwsh -Command` is read; quotes are taken off the arguments. */
export function p4Calls(commands: string[]): Array<[string, string]> {
  const out: Array<[string, string]> = [];
  // Redirections go first: the `&` of `2>&1` would otherwise split a call and leave a path that is none.
  for (const part of commands.flatMap((c) => c.replace(/\d?>>?(?:&\d|\s*[^\s;&|]+)/g, ' ').split(/[\n;&|()]+/))) {
    const m = /(?:^|[\s'"`\\/])p4(?:\.exe)?['"]?(?:\s+-[pucdC]\s+\S+|\s+-ztag)*\s+(\w+)(.*)$/.exec(part);
    if (m) out.push([m[1]!, m[2]!.replace(/['"`]/g, '')]);
  }
  return out;
}

const OPENS = ['edit', 'add', 'delete', 'reopen', 'move', 'rename', 'reconcile', 'rec', 'integrate', 'integ', 'merge', 'copy', 'unshelve', 'resolve'];
const REMOVES = ['revert', 'reopen', 'move', 'rename', 'submit', 'unshelve'];
const baseName = (p: string): string => p.replace(/#[^#]*$/, '').split(/[\\/]/).pop()!.toLowerCase();
/** Whether an edited path is this depot file: the folder and the name match, or the name alone when the edit gave no folder. */
const sameFile = (edited: string, depot: string): boolean => {
  const tail = (p: string): string[] => p.replace(/#[^#]*$/, '').toLowerCase().split(/[\\/]+/).filter(Boolean).slice(-2);
  const [a, b] = [tail(edited), tail(depot)];
  return a.length < 2 ? a[0] === b.at(-1) : a.join('/') === b.join('/');
};
const namesChange = (rest: string, change: string): boolean => new RegExp(`(^|\\s)-c\\s*${change}(\\s|$)`).test(rest);

const segments = (p: string): string[] => p.replace(/#[^#]*$/, '').split(/[\\/]+/).filter((x) => x !== '' && x !== '.');
/** Both wildcards in one pass: `...` crosses folders, `*` stays inside one. */
const pattern = (p: string): RegExp => new RegExp(`(^|/)${p.replace(/\.\.\.|\*|[.+^${}()|[\]\\?]/g, (m) => (m === '...' ? '.*' : m === '*' ? '[^/]*' : `\\${m}`))}$`, 'i');

/**
 * Whether a path argument (with p4 wildcards) covers this depot file. A depot or relative path must match from a folder boundary. A local
 * absolute path shares only its tail with the depot path, so at least the folder and the name (or the folder and the wildcard) must match.
 */
const covers = (arg: string, depot: string): boolean => {
  const file = depot.replace(/#[^#]*$/, '');
  if (arg.startsWith('//')) return pattern(arg.slice(2)).test(file.slice(2));
  const parts = segments(arg);
  if (!/^(?:[A-Za-z]:|[\\/])/.test(arg)) return pattern(parts.join('/')).test(file);
  for (let i = 0; i <= parts.length - 2; i++) if (pattern(parts.slice(i).join('/')).test(file)) return true;
  return false;
};

/** Calls whose `-c` names where the files go, not where they are. */
const MOVES = ['reopen', 'move', 'rename', 'unshelve'];

/** Whether a p4 call of the run acted on this file in this change list: it names the change list, or a path that covers the file. A preview (`-n`) acts on nothing. */
const actsOn = ([verb, rest]: [string, string], file: string, change: string, removing = false): boolean => {
  if (/(^|\s)-n(\s|$)/.test(rest)) return false;
  if (namesChange(rest, change)) return true;
  // Another change list named by number: the call was about that one.
  if (/(^|\s)-c\s*\d/.test(rest) && !(removing && MOVES.includes(verb))) return false;
  const paths = rest.replace(/(^|\s)-[cdm]\s*\S+/g, ' ').split(/\s+/).filter((a) => a !== '' && !a.startsWith('-') && !a.startsWith('$'));
  if (paths.length === 0) return verb === 'reconcile' || verb === 'rec';
  return paths.some((a) => covers(a, file));
};

/** `p4 -ztag` output: one `... key value` line per field. Repeated records are separated by a line that starts a new first key. */
export function tagged(out: string): Array<Record<string, string>> {
  const rows: Array<Record<string, string>> = [];
  let cur: Record<string, string> | null = null;
  for (const line of out.split(/\r?\n/)) {
    const m = /^\.\.\. (\w+)(?: (.*))?$/.exec(line);
    if (!m) continue;
    const [, k, v = ''] = m as unknown as [string, string, string?];
    if (!cur || k in cur) {
      cur = {};
      rows.push(cur);
    }
    cur[k] = v;
  }
  return rows;
}

function readMeta(dir: string, change: string): Meta | null {
  try {
    const doc = JSON.parse(readFileSync(join(dir, `${change}.json`), 'utf8')) as Meta;
    return doc.formatVersion === 1 ? doc : null;
  } catch {
    return null;
  }
}
function writeMeta(dir: string, meta: Meta): void {
  mkdirSync(dir, { recursive: true });
  const tmp = join(dir, `${meta.change}.json.tmp`);
  writeFileSync(tmp, JSON.stringify(meta));
  renameSync(tmp, join(dir, `${meta.change}.json`));
}

/**
 * A new pending change list per run, never an existing one. Read-only stage: the run reads with p4 and opens no file;
 * `verify` checks that nothing was submitted, nothing was opened and the change list is still pending and its own.
 * `finalize` deletes nothing: a leftover change list is reported by `classify` and a person decides.
 */
export function create(ctx: PluginContext): WorkspaceInstance {
  const o = ctx.options as P4Options;
  const bin = o.p4 ?? 'p4';
  const stateDir = resolve(o.stateDir ?? join(homedir(), '.kimbiseo', 'work', 'workspace-p4'));
  const global = [...(o.server ? ['-p', o.server] : []), ...(o.user ? ['-u', o.user] : []), ...(o.client ? ['-c', o.client] : [])];
  const p4 = async (args: string[], input?: string): Promise<string> => {
    const child = run(bin, [...(o.prefixArgs ?? []), ...global, ...args], { windowsHide: true, maxBuffer: 16 << 20, timeout: 60_000 });
    if (input !== undefined) child.child.stdin?.end(input);
    return (await child).stdout;
  };
  const info = async () => tagged(await p4(['-ztag', 'info']))[0] ?? {};

  /** A new empty pending change with the neutral description. */
  async function makeChange(): Promise<string> {
    const spec = await p4(['change', '-o']);
    const filled = spec.replace(/^Description:\r?\n(?:\t.*\r?\n?)*/m, `Description:\n\t${DESCRIPTION}\n`).replace(/^Files:\r?\n(?:\t.*\r?\n?)*/m, '');
    if (!filled.includes(DESCRIPTION)) throw new Error('workspace-p4: the change spec had no Description field to fill');
    const made = /Change (\d+) created/.exec(await p4(['change', '-i'], filled));
    if (!made) throw new Error('workspace-p4: p4 did not report the new change list number');
    return made[1]!;
  }

  /** The spec of a change, or undefined when the server says the change is unknown (a deleted or never-made number). Any other failure (unreachable server) is thrown. */
  async function changeSpec(change: string): Promise<Record<string, string> | undefined> {
    try {
      return tagged(await p4(['-ztag', 'change', '-o', change]))[0];
    } catch (e) {
      // The server's own words for a number it does not have; stderr only, since the message also holds the command line and a connect failure can say "no such host".
      if (/\bChange \d+ unknown\b|no such change/i.test((e as { stderr?: string }).stderr ?? '')) return undefined;
      throw e;
    }
  }

  /** A path is exclusively held by someone else: a `p4 lock` (fstat `otherLock*`) or a `+l` file open in another client. One test for `inspect` and `recheck`. */
  const lockedElsewhere = (f: Record<string, string>, rows: Array<Record<string, string>>, user: string | undefined, client: string | undefined): boolean =>
    Object.keys(f).some((k) => k.startsWith('otherLock')) || rows.some((r) => (r.client !== client || r.user !== user) && /\+\w*l/.test(r.type ?? ''));

  const keyOf = (i: Record<string, string>, change: string): string | undefined => (i.serverID ? unitKeyOf(i.serverID, change) : undefined);

  const conflict = (kind: ConflictKind, resource: VcsConflict['resource'], holder: VcsConflict['holder'], phase: VcsConflict['phase'], detail?: Record<string, string>): VcsConflict => {
    const h = { ...holder, ...(holder.unitKey === undefined ? {} : { unitKey: holder.unitKey }) };
    if (h.unitKey === undefined) delete (h as { unitKey?: string }).unitKey;
    return { key: conflictKey({ vcs: 'p4', kind, resource, holder: h }), vcs: 'p4', kind, resource, holder: h, phase, at: new Date().toISOString(), ...(detail ? { detail } : {}) };
  };

  /** The facts of a pending or submitted change, outside any run. Reads only. */
  async function describe(ref: string, i: Record<string, string>): Promise<{ unitKey: string; exists: boolean; state: 'pending' | 'submitted' | 'gone'; sameIdentity: boolean; files: number }> {
    if (!UNIT_REF.test(ref)) throw new Error(`workspace-p4: not a change number: ${ref.slice(0, 40)}`);
    const unitKey = keyOf(i, ref);
    if (unitKey === undefined) throw new Error('unit-key-unavailable: the p4 server reports no serverID, so a change cannot be given a key that every machine computes the same way');
    const user = o.user ?? i.userName;
    const client = o.client ?? i.clientName;
    const spec = await changeSpec(ref);
    if (spec?.Status === 'pending') {
      const files = tagged(await p4(['-ztag', 'opened', '-c', ref])).length;
      return { unitKey, exists: true, state: 'pending', sameIdentity: spec.User === user && spec.Client === client, files };
    }
    if (spec?.Status === 'submitted') return { unitKey, exists: true, state: 'submitted', sameIdentity: spec.User === user, files: 0 };
    // A pending change may be renumbered when it is submitted: resolve the number as a submitted change.
    let renumbered = false;
    try {
      renumbered = tagged(await p4(['-ztag', 'describe', '-s', '-O', ref])).some((r) => r.status === 'submitted');
    } catch (e) {
      // Only the server's "no such changelist" means it is not there; an unreachable server is an error.
      if (!/no such change/i.test((e as { stderr?: string }).stderr ?? '')) throw e;
    }
    return { unitKey, exists: renumbered, state: renumbered ? 'submitted' : 'gone', sameIdentity: false, files: 0 };
  }

  async function snapshot(user: string, client: string): Promise<Meta['snapshot']> {
    const last = tagged(await p4(['-ztag', 'changes', '-m', '1', '-s', 'submitted', '-u', user, '-c', client]))[0]?.change ?? '0';
    const opened = tagged(await p4(['-ztag', 'opened'])).map((r) => `${r.depotFile ?? ''}#${r.change ?? ''}`).sort();
    return { lastSubmitted: last, opened };
  }

  /**
   * Whose change list it is, for a folder that other sessions use at the same time: the run's own (its session mark), another session's
   * (another mark, or the change list of another run), or unknown (the default change list, or one with no mark).
   */
  async function ownerOf(change: string, activity: RunActivity): Promise<'run' | 'other' | 'unknown'> {
    if (!UNIT_REF.test(change)) return 'unknown';
    const mark = IDENTITY.exec((await changeSpec(change))?.Identity ?? '')?.[1]?.toLowerCase();
    if (mark) return activity.sessions.some((s) => s.toLowerCase().startsWith(mark)) ? 'run' : 'other';
    return readMeta(stateDir, change) ? 'other' : 'unknown';
  }

  /**
   * What the run must leave as it found it. Files opened in the run's own change, in a change the task owned at the start, or in a change
   * that carries the run's session mark are allowed (with `allowOpenedInOwnChange`). What another session did in the same client meanwhile
   * is a note, not a violation; it takes the run's own record (`activity`) to say so, and without one every difference is the run's.
   * With `bothWays` (`inspect`), a file that was open at the start in a change the run does not own and is no longer open (reverted or moved) is looked at too.
   */
  async function violationsOf(ref: unknown, bothWays: boolean, activity: RunActivity | null = null): Promise<{ violations: string[]; notes: string[]; marked: string[] }> {
    const { change, user, client, owned } = ref as { change: string; user: string; client: string; owned?: string[] };
    const own = new Set([change, ...(owned ?? [])]);
    const marked = new Set<string>();
    const notes: string[] = [];
    const out: string[] = [];
    const done = () => ({ violations: out, notes, marked: [...marked] });
    const snap = readMeta(stateDir, change)?.snapshot;
    if (!snap) {
      out.push('no snapshot of the p4 state was taken before the run: it cannot be shown to be unchanged');
      return done();
    }
    const calls = activity ? p4Calls(activity.commands) : [];
    const wrote = (file: string): boolean => (activity?.edited ?? []).some((e) => sameFile(e, file));
    try {
      // Every change submitted since the run started, however many: a revision range, not a page of the newest.
      const rows = tagged(await p4(['-ztag', 'changes', '-s', 'submitted', '-u', user, '-c', client, `//...@${Number(snap.lastSubmitted) + 1},#head`]));
      for (const row of rows) {
        const n = row.change ?? '0';
        if (Number(n) <= Number(snap.lastSubmitted)) continue;
        const whose = activity ? await ownerOf(n, activity) : 'run';
        const ran = calls.some(([v, rest]) => v === 'submit' && (whose === 'unknown' || namesChange(rest, n)));
        if (whose === 'run' || ran) out.push(`something was submitted from this client during the run (${n}, latest before it ${snap.lastSubmitted})`);
        else notes.push(`change ${n} was submitted from this client by someone else during the run`);
      }
      for (const c of own) {
        const mine = await changeSpec(c);
        if (!mine || mine.Status !== 'pending') out.push(`the run's change list ${c} is not pending any more (${mine?.Status ?? 'gone'})`);
      }
      const opened = tagged(await p4(['-ztag', 'opened'])).map((r) => ({ key: `${r.depotFile ?? ''}#${r.change ?? ''}`, file: r.depotFile ?? '', change: r.change ?? '' }));
      const before = new Set(snap.opened);
      for (const f of opened) {
        if (before.has(f.key)) continue;
        if (o.allowOpenedInOwnChange && (own.has(f.change) || marked.has(f.change))) continue;
        const said = o.allowOpenedInOwnChange ? `a file was opened outside the run's own change list: ${f.key}` : `a file was opened during the run: ${f.key}`;
        // Without a record of the run nothing can be told apart, and the difference counts against it.
        if (!activity) {
          out.push(said);
          continue;
        }
        const whose = own.has(f.change) ? 'run' : await ownerOf(f.change, activity);
        if (whose === 'run' && o.allowOpenedInOwnChange) marked.add(f.change);
        else if (whose === 'run' || wrote(f.file) || calls.some((c) => OPENS.includes(c[0]) && actsOn(c, f.file, f.change))) out.push(said);
        else if (whose === 'other') notes.push(`another session opened a file during the run: ${f.key}`);
        else notes.push(`warning: a file was opened during the run and neither a session mark nor the run's record says by whom: ${f.key}`);
      }
      if (bothWays) {
        const now = new Set(opened.map((f) => f.key));
        for (const key of snap.opened) {
          const inChange = key.slice(key.lastIndexOf('#') + 1);
          if (now.has(key) || own.has(inChange)) continue;
          const ran = calls.some((c) => REMOVES.includes(c[0]) && actsOn(c, key.slice(0, key.lastIndexOf('#')), inChange, true));
          if (activity && !ran) notes.push(`a file open in another change list was reverted, moved or submitted during the run, not by a command of the run: ${key}`);
          else out.push(`a file open in another change list was reverted or moved during the run: ${key}`);
        }
      }
    } catch (e) {
      out.push(`the integrity check could not run: ${(e as Error).message}`);
    }
    return done();
  }

  return {
    async prepare(task, runRef) {
      const i = await info();
      const root = i.clientRoot;
      const user = o.user ?? i.userName;
      const client = o.client ?? i.clientName;
      if (!root || !user || !client) throw new Error('workspace-p4: p4 info gave no client root, user or client name (is the client set and the server reachable?)');
      const units = (task.units ?? []).filter((u) => u.vcs === 'p4' && u.type === 'change');
      if (units.length > 0) {
        // The task owns pending changes: work in the first instead of making one, after each is shown to exist, be pending and be this workspace's (a read only check).
        const bad: VcsConflict[] = [];
        for (const u of units) {
          const d = await describe(u.ref, i);
          if (!d.exists || d.state !== 'pending' || d.unitKey !== u.unitKey) bad.push(conflict('unit-gone', { type: 'unit', id: u.ref }, { unit: { type: 'change', ref: u.ref }, unitKey: u.unitKey, sameIdentity: false }, 'prepare'));
          else if (!d.sameIdentity) bad.push(conflict('unit-owned-by-other', { type: 'unit', id: u.ref }, { unit: { type: 'change', ref: u.ref }, unitKey: u.unitKey, sameIdentity: false }, 'prepare'));
        }
        if (bad.length > 0) throw new WorkspaceConflictError(bad);
        const owned = units.map((u) => u.ref);
        writeMeta(stateDir, { formatVersion: 1, runId: runRef.id, taskId: task.id, change: owned[0]!, owned, state: 'running', snapshot: await snapshot(user, client) });
        return { cwd: o.subdir ? join(root, o.subdir) : root, ref: { change: owned[0]!, user, client, owned } };
      }
      const change = await makeChange();
      writeMeta(stateDir, { formatVersion: 1, runId: runRef.id, taskId: task.id, change, state: 'running', snapshot: await snapshot(user, client) });
      return { cwd: o.subdir ? join(root, o.subdir) : root, ref: { change, user, client } };
    },
    verify: async (ref) => (await violationsOf(ref, false)).violations,
    async inspect(ref, claim, activity) {
      const checked = await violationsOf(ref, true, activity ?? null);
      const out: InspectResult = { violations: checked.violations, conflicts: [], notes: checked.notes };
      // A violation ends the run `policy`; the claim is not looked at.
      if (out.violations.length > 0) return out;
      // The change the run worked in and how many files are opened in it: the run-end registration owns it for the task when it is not empty. A read that fails only leaves the unit out.
      try {
        const made = (ref as { change?: string }).change;
        const key = made ? keyOf(await info(), made) : undefined;
        if (made && key) {
          const i = await info();
          const units = [];
          // A change list the run opened itself (it carries the run's mark) is the run's work as much as the one it was given.
          for (const c of [made, ...checked.marked]) units.push({ unitKey: keyOf(i, c)!, vcs: 'p4' as const, type: 'change' as const, ref: c, files: tagged(await p4(['-ztag', 'opened', '-c', c])).length });
          out.units = units;
        }
      } catch {
        // not reported: the change stays unowned, as before
      }
      if (!claim) return out;
      const { change, owned } = ref as { change: string; user: string; client: string; owned?: string[] };
      const own = new Set([change, ...(owned ?? []), ...checked.marked]);
      const i = await info();
      const user = o.user ?? i.userName;
      const client = o.client ?? i.clientName;
      for (const path of claim.paths) {
        // A claim names a file, so a depot path without wildcards or a revision: anything else would query the whole server or another file.
        if (!path.startsWith('//') || /[*%@#]|\.\.\./.test(path)) {
          out.notes.push('a claimed path is not a plain depot file path and was not checked');
          continue;
        }
        try {
          const rows = tagged(await p4(['-ztag', 'opened', '-a', path]));
          const f = tagged(await p4(['-ztag', 'fstat', path]))[0] ?? {};
          const holderRow = rows.find((r) => r.client !== client || r.user !== user);
          if (lockedElsewhere(f, rows, user, client)) {
            out.conflicts.push(conflict('exclusive-lock', { type: 'path', id: path }, { sameIdentity: false }, 'verify', holderRow?.user ? { user: holderRow.user } : undefined));
            continue;
          }
          const mine = rows.find((r) => r.client === client && r.user === user && !own.has(r.change ?? ''));
          if (mine) {
            const ref2 = mine.change ?? 'default';
            const k = UNIT_REF.test(ref2) ? keyOf(i, ref2) : undefined;
            out.conflicts.push(conflict('opened-in-other-unit', { type: 'path', id: path }, { unit: { type: 'change', ref: ref2 }, ...(k ? { unitKey: k } : {}), sameIdentity: true }, 'verify'));
          } else if (holderRow) out.notes.push(`a claimed path is open in another client without an exclusive lock, so it blocks nothing: ${path}`);
        } catch (e) {
          out.notes.push(`a claimed path could not be checked: ${(e as Error).message.slice(0, 160)}`);
        }
      }
      for (const u of claim.units) {
        if (!UNIT_REF.test(u)) {
          out.notes.push(`a claimed unit is not a change number and was not checked: ${u.slice(0, 60)}`);
          continue;
        }
        try {
          const d = await describe(u, i);
          const holder = { unit: { type: 'change' as const, ref: u }, unitKey: d.unitKey, sameIdentity: d.sameIdentity };
          if (!d.exists || d.state !== 'pending') out.conflicts.push(conflict('unit-gone', { type: 'unit', id: u }, { ...holder, sameIdentity: false }, 'verify'));
          else if (!d.sameIdentity) out.conflicts.push(conflict('unit-owned-by-other', { type: 'unit', id: u }, holder, 'verify'));
          else if (!own.has(u)) out.notes.push(`a claimed unit ${u} is pending and this workspace's own, so it blocks nothing here`);
        } catch (e) {
          out.notes.push(`a claimed unit could not be checked: ${(e as Error).message.slice(0, 200)}`);
        }
      }
      return out;
    },
    async recheck(conflicts) {
      const i = await info().catch(() => null);
      const user = o.user ?? i?.userName;
      const client = o.client ?? i?.clientName;
      return Promise.all(
        conflicts.map(async (c) => {
          try {
            if (!i || !user || !client) return { key: c.key, state: 'unknown' as const };
            if (c.kind === 'opened-in-other-unit' && c.resource.type === 'path') {
              const rows = tagged(await p4(['-ztag', 'opened', '-a', c.resource.id]));
              const held = rows.some((r) => r.client === client && r.user === user && r.change === c.holder.unit?.ref);
              return { key: c.key, state: held ? ('held' as const) : ('cleared' as const) };
            }
            if (c.kind === 'exclusive-lock' && c.resource.type === 'path') {
              const rows = tagged(await p4(['-ztag', 'opened', '-a', c.resource.id]));
              const f = tagged(await p4(['-ztag', 'fstat', c.resource.id]))[0] ?? {};
              return { key: c.key, state: lockedElsewhere(f, rows, user, client) ? ('held' as const) : ('cleared' as const) };
            }
            if ((c.kind === 'unit-gone' || c.kind === 'unit-owned-by-other') && c.resource.type === 'unit') {
              const d = await describe(c.resource.id, i);
              const stillBad = c.kind === 'unit-gone' ? !d.exists || d.state !== 'pending' : d.exists && d.state === 'pending' && !d.sameIdentity;
              return { key: c.key, state: stillBad ? ('held' as const) : ('cleared' as const) };
            }
            return { key: c.key, state: 'unknown' as const };
          } catch {
            return { key: c.key, state: 'unknown' as const };
          }
        }),
      );
    },
    async describeUnit(unit) {
      if (unit.type !== 'change') throw new Error(`workspace-p4: a ${unit.type} is not a p4 unit`);
      return describe(unit.ref, await info());
    },
    async createUnit() {
      const i = await info();
      if (!i.serverID) throw new Error('unit-key-unavailable: the p4 server reports no serverID, so a change cannot be given a key that every machine computes the same way');
      const change = await makeChange();
      madeHere.add(`${i.serverID}:${change}`);
      return { type: 'change' as const, ref: change, unitKey: unitKeyOf(i.serverID, change) };
    },
    async discardUnit(unit) {
      // The deletion cannot be undone, so every condition must hold: this plugin made the change in this process (`createUnit` remembers it), it is pending, it belongs to this user and client,
      // its description is exactly the neutral one, and it holds no opened and no shelved file.
      if (unit.type !== 'change' || !/^[1-9][0-9]*$/.test(unit.ref)) throw new Error('workspace-p4: only a change list number can be discarded');
      const i = await info();
      if (!i.serverID || !madeHere.has(`${i.serverID}:${unit.ref}`)) throw new Error('workspace-p4: the change was not made by this process, it is not discarded');
      const spec = await changeSpec(unit.ref);
      if (!spec) return;
      const user = o.user ?? i.userName;
      const client = o.client ?? i.clientName;
      if (spec.Status !== 'pending' || (spec.Description ?? '').trim() !== DESCRIPTION || !user || !client || spec.User !== user || spec.Client !== client) throw new Error('workspace-p4: the change is not the pending change KimBiseo made for this user and client');
      if (tagged(await p4(['-ztag', 'opened', '-c', unit.ref])).length > 0) throw new Error('workspace-p4: the change has opened files, it is not discarded');
      if (tagged(await p4(['-ztag', 'fstat', '-Rs', '-e', unit.ref, '//...'])).length > 0) throw new Error('workspace-p4: the change has shelved files, it is not discarded');
      await p4(['change', '-d', unit.ref]);
      madeHere.delete(`${i.serverID}:${unit.ref}`);
    },
    async pending() {
      const i = await info();
      const user = o.user ?? i.userName;
      const client = o.client ?? i.clientName;
      if (!user || !client) return [];
      const listed = tagged(await p4(['-ztag', 'changes', '-s', 'pending', '-u', user, '-c', client, '-l']));
      const out: PendingChange[] = [];
      for (const c of listed) {
        const change = c.change ?? '';
        const text = (c.desc ?? '').trim();
        if (!/^[1-9][0-9]*$/.test(change) || text.startsWith(DESCRIPTION) || (o.descriptionPrefix && !text.startsWith(o.descriptionPrefix))) continue;
        const notReady: string[] = [];
        let files = 0;
        try {
          files = tagged(await p4(['-ztag', 'opened', '-c', change])).length;
          if (files === 0) notReady.push('no-files');
          if (tagged(await p4(['-ztag', 'fstat', '-Rs', '-e', change, '//...'])).length > 0) notReady.push('shelved');
          if (tagged(await p4(['-ztag', 'fstat', '-Ru', '-e', change, '//...'])).length > 0) notReady.push('unresolved');
        } catch {
          notReady.push('check-failed');
        }
        out.push({ change, description: text.split(/\r?\n/)[0] ?? '', files, ready: notReady.length === 0, notReady, link: o.submitLink && !o.submitLink.includes('{workspace}') ? o.submitLink.split('{change}').join(change) : null });
      }
      return out.sort((a, b) => Number(b.change) - Number(a.change));
    },
    async finalize(ref, outcome) {
      const { change } = ref as { change: string };
      const meta = readMeta(stateDir, change);
      if (meta) writeMeta(stateDir, { ...meta, state: meta.owned !== undefined || outcome === 'next' || outcome === 'wait' || outcome === 'conflict' ? 'kept' : 'finished', outcome });
      // Kept on purpose: a pending change list may hold work; a person decides about it.
      return { kept: true, detail: { change } };
    },
    async classify() {
      if (!existsSync(stateDir)) return [];
      const out: Array<{ ref: unknown; state: 'active' | 'idle' | 'orphan' }> = [];
      for (const f of readdirSync(stateDir).filter((n) => n.endsWith('.json')).sort()) {
        const meta = readMeta(stateDir, f.slice(0, -5));
        if (!meta) continue;
        out.push({ ref: { change: meta.change, runId: meta.runId }, state: meta.state === 'running' ? 'active' : meta.state === 'kept' ? 'idle' : 'orphan' });
      }
      return out;
    },
  };
}
