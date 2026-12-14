import { mkdirSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { callRemoteWorkspace } from '@kimbiseo/contracts';
import type { MachineLink, PluginContext, WorkspaceInstance, WorkspacePlugin } from '@kimbiseo/contracts';

export const manifest: WorkspacePlugin['manifest'] = {
  slot: 'workspace',
  apiVersion: '1.0.0',
  // `remote`: with a link the shared folder is on that machine, under its work folder unless `dir` is given (see `remote-main.ts`).
  capabilities: { isolated: false, needsGit: false, remote: true },
};

export interface NoneOptions {
  /** The folder every run starts in. The host fills this with the work folder of kimbiseo.json when it is not set. On a linked machine: a folder on that machine (relative: under its work folder). */
  dir?: string;
}

/** The default: runs start in one shared folder, nothing is prepared and nothing is cleaned up. */
export function create(ctx: PluginContext): WorkspaceInstance {
  const options = ctx.options as NoneOptions;
  if (ctx.link) return remote(ctx.link, options);
  const dir = resolve(options.dir ?? '.');
  return {
    async prepare() {
      mkdirSync(dir, { recursive: true });
      return { cwd: dir, ref: { dir } };
    },
    async finalize() {
      return { kept: true };
    },
    async classify() {
      return [];
    },
  };
}

function remote(link: MachineLink, options: NoneOptions): WorkspaceInstance {
  let script: string | undefined;
  const call = (op: string): Promise<unknown> => {
    script ??= readFileSync(fileURLToPath(new URL('./bundle/remote-main.cjs', import.meta.url)), 'utf8');
    return callRemoteWorkspace(link, { name: 'workspace-none', script }, op, { options: { ...(options.dir ? { dir: options.dir } : {}) } });
  };
  return {
    prepare: async () => (await call('prepare')) as { cwd: string; ref: unknown },
    finalize: async () => (await call('finalize')) as { kept: boolean },
    classify: async () => (await call('classify')) as [],
  };
}
