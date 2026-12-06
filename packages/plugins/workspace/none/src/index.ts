import { mkdirSync } from 'node:fs';
import { resolve } from 'node:path';
import type { PluginContext, WorkspaceInstance, WorkspacePlugin } from '@kimbiseo/contracts';

export const manifest: WorkspacePlugin['manifest'] = {
  slot: 'workspace',
  apiVersion: '1.0.0',
  capabilities: { isolated: false, needsGit: false },
};

export interface NoneOptions {
  /** The folder every run starts in. The host fills this with the work folder of kimbiseo.json when it is not set. */
  dir?: string;
}

/** The default: runs start in one shared folder, nothing is prepared and nothing is cleaned up. */
export function create(ctx: PluginContext): WorkspaceInstance {
  const options = ctx.options as NoneOptions;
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
