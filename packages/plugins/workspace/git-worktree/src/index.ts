import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { callRemoteWorkspace } from '@kimbiseo/contracts';
import type { MachineLink, PluginContext, WorkspaceInstance, WorkspacePlugin } from '@kimbiseo/contracts';
import { classifyOp, finalizeOp, prepareOp, resolveOptions, verifyOp } from './ops.js';
import type { GitWorktreeOptions } from './ops.js';

export type { GitWorktreeOptions } from './ops.js';

export const manifest: WorkspacePlugin['manifest'] = {
  slot: 'workspace',
  apiVersion: '1.0.0',
  // `remote`: with a link the same operations run on the machine, as one script under its own node and git (see `remote-main.ts`).
  capabilities: { isolated: true, needsGit: true, ownRepository: false, remote: true },
};

type Ref = { dir: string; name: string };

/**
 * A detached git worktree of the base branch for every run. `finalize` never deletes anything: a worktree whose run
 * ended is reported by `classify` as `orphan` (or `idle` when the run asked for a follow-up), and only a person removes it.
 * With `ctx.link` the folders and the repository are on that machine, and every operation runs there.
 */
export function create(ctx: PluginContext): WorkspaceInstance {
  const options = ctx.options as GitWorktreeOptions;
  if (!options.repo) throw new Error('workspace-git-worktree needs the "repo" option (a git repository)');
  if (ctx.link) return remote(ctx.link, options);
  const o = resolveOptions(options);
  return {
    prepare: (task, runRef) => prepareOp(o, task, runRef),
    verify: (ref) => verifyOp(o, ref as Ref),
    finalize: async (ref, outcome) => finalizeOp(o, ref as Ref, outcome),
    classify: async () => classifyOp(o),
  };
}

function remote(link: MachineLink, options: GitWorktreeOptions): WorkspaceInstance {
  // The script is the bundle built with the package; it is read when first needed, so a server without the build still loads the plugin for local runs.
  let script: string | undefined;
  const call = (op: string, values: Record<string, unknown>): Promise<unknown> => {
    script ??= readFileSync(fileURLToPath(new URL('./bundle/remote-main.cjs', import.meta.url)), 'utf8');
    return callRemoteWorkspace(link, { name: 'workspace-git-worktree', script }, op, { options, ...values });
  };
  return {
    prepare: async (task, run) => (await call('prepare', { task, run })) as { cwd: string; ref: unknown; env: Record<string, string> },
    verify: async (ref) => (await call('verify', { ref })) as string[],
    finalize: async (ref, outcome) => (await call('finalize', { ref, outcome })) as { kept: boolean; detail?: unknown },
    classify: async () => (await call('classify', {})) as Array<{ ref: unknown; state: 'active' | 'idle' | 'orphan' }>,
  };
}
