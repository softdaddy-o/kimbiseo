import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import type { PendingChange, PluginContext, WorkspaceInstance, WorkspaceOutcome, WorkspacePlugin } from '@kimbiseo/contracts';

const run = promisify(execFile);

export const manifest: WorkspacePlugin['manifest'] = {
  slot: 'workspace',
  apiVersion: '1.0.0',
  capabilities: { isolated: false, needsGit: false },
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
  /** Only for `pending`: where the owner submits a change list; `{change}` is replaced by its number. */
  submitLink?: string;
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
  /** What the run must leave as it found it (see `verify`). */
  snapshot: { lastSubmitted: string; opened: string[] };
}

/** The text of a change list this plugin creates. It goes into a shared system, so it carries no name of a personal tool, task or number. */
const DESCRIPTION = 'Pending change created by an automated assistant for a person to review. Not for submit.';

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

  async function snapshot(user: string, client: string): Promise<Meta['snapshot']> {
    const last = tagged(await p4(['-ztag', 'changes', '-m', '1', '-s', 'submitted', '-u', user, '-c', client]))[0]?.change ?? '0';
    const opened = tagged(await p4(['-ztag', 'opened'])).map((r) => `${r.depotFile ?? ''}#${r.change ?? ''}`).sort();
    return { lastSubmitted: last, opened };
  }

  return {
    async prepare(task, runRef) {
      const i = await info();
      const root = i.clientRoot;
      const user = o.user ?? i.userName;
      const client = o.client ?? i.clientName;
      if (!root || !user || !client) throw new Error('workspace-p4: p4 info gave no client root, user or client name (is the client set and the server reachable?)');
      const spec = await p4(['change', '-o']);
      const filled = spec.replace(/^Description:\r?\n(?:\t.*\r?\n?)*/m, `Description:\n\t${DESCRIPTION}\n`).replace(/^Files:\r?\n(?:\t.*\r?\n?)*/m, '');
      if (!filled.includes(DESCRIPTION)) throw new Error('workspace-p4: the change spec had no Description field to fill');
      const made = /Change (\d+) created/.exec(await p4(['change', '-i'], filled));
      if (!made) throw new Error('workspace-p4: p4 did not report the new change list number');
      const change = made[1]!;
      writeMeta(stateDir, { formatVersion: 1, runId: runRef.id, taskId: task.id, change, state: 'running', snapshot: await snapshot(user, client) });
      return { cwd: o.subdir ? join(root, o.subdir) : root, ref: { change, user, client } };
    },
    async verify(ref) {
      const { change, user, client } = ref as { change: string; user: string; client: string };
      const snap = readMeta(stateDir, change)?.snapshot;
      if (!snap) return ['no snapshot of the p4 state was taken before the run: it cannot be shown to be unchanged'];
      const out: string[] = [];
      try {
        const last = tagged(await p4(['-ztag', 'changes', '-m', '1', '-s', 'submitted', '-u', user, '-c', client]))[0]?.change ?? '0';
        if (last !== snap.lastSubmitted) out.push(`something was submitted from this client during the run (latest ${snap.lastSubmitted} -> ${last})`);
        const mine = tagged(await p4(['-ztag', 'change', '-o', change]))[0];
        if (!mine || mine.Status !== 'pending') out.push(`the run's change list ${change} is not pending any more (${mine?.Status ?? 'gone'})`);
        const opened = tagged(await p4(['-ztag', 'opened'])).map((r) => ({ key: `${r.depotFile ?? ''}#${r.change ?? ''}`, change: r.change ?? '' }));
        const before = new Set(snap.opened);
        for (const f of opened) {
          if (before.has(f.key)) continue;
          if (!o.allowOpenedInOwnChange) out.push(`a file was opened during the run: ${f.key}`);
          else if (f.change !== change) out.push(`a file was opened outside the run's own change list: ${f.key}`);
        }
      } catch (e) {
        out.push(`the integrity check could not run: ${(e as Error).message}`);
      }
      return out;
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
        out.push({ change, description: text.split(/\r?\n/)[0] ?? '', files, ready: notReady.length === 0, notReady, link: o.submitLink ? o.submitLink.split('{change}').join(change) : null });
      }
      return out.sort((a, b) => Number(b.change) - Number(a.change));
    },
    async finalize(ref, outcome) {
      const { change } = ref as { change: string };
      const meta = readMeta(stateDir, change);
      if (meta) writeMeta(stateDir, { ...meta, state: outcome === 'next' || outcome === 'wait' || outcome === 'conflict' ? 'kept' : 'finished', outcome });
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
