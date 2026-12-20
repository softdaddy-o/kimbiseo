// Builds the single-file bundles a linked machine receives with every run (machine-transport.md, 3): the wrapper and the Claude guard hook.
// Each is one CommonJS file that needs no node_modules, no package.json and nothing else on the target: only its own `node`.
//
//   node tools/build-bundles.mjs            builds into <package>/dist/bundle/ (after `tsc -b`, which `npm run build` runs first)
//
// The bundler reads the compiled files of the packages, so what a target runs is what the server's own build produced.
import { mkdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { rolldown } from 'rolldown';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');

/** The bundles: the compiled entry and the file it becomes, relative to the repository. */
export const BUNDLES = [
  // The CLI is a fresh Node process for every command. Keep its dependency graph
  // in one file so warm commands do not reopen and compile hundreds of modules.
  { id: 'cli', name: 'cli.mjs', input: 'apps/cli/dist/bin.js', outDir: 'apps/cli/dist/bundle' },
  { id: 'wrapper', name: 'wrapper.cjs', input: 'packages/core/sessions/dist/wrapper.js', outDir: 'packages/core/sessions/dist/bundle' },
  { id: 'guard-main', name: 'guard-main.cjs', input: 'packages/plugins/provider/claude/dist/guard-main.js', outDir: 'packages/plugins/provider/claude/dist/bundle' },
  // The operations of `link-ssh` on a target: `link-local`'s code in the layout of a remote machine, copied to the target with the first call.
  { id: 'target-ops', name: 'target-ops.cjs', input: 'packages/plugins/machine-link/local/dist/target-main.js', outDir: 'packages/plugins/machine-link/ssh/dist/bundle' },
  // The operations of a workspace plugin on a linked machine: one script run by that machine's own node.
  { id: 'workspace-none', name: 'remote-main.cjs', input: 'packages/plugins/workspace/none/dist/remote-main.js', outDir: 'packages/plugins/workspace/none/dist/bundle' },
  { id: 'workspace-git-worktree', name: 'remote-main.cjs', input: 'packages/plugins/workspace/git-worktree/dist/remote-main.js', outDir: 'packages/plugins/workspace/git-worktree/dist/bundle' },
];

/** Builds every bundle. `outRoot` redirects the output (a test builds into a scratch folder); the default is each package's own `dist/bundle`. */
export async function buildBundles({ outRoot } = {}) {
  const built = [];
  for (const b of BUNDLES) {
    const outDir = outRoot ? join(outRoot, b.id) : join(root, b.outDir);
    mkdirSync(outDir, { recursive: true });
    const bundle = await rolldown({ input: join(root, b.input), platform: 'node', treeshake: true, logLevel: 'silent' });
    try {
      await bundle.write({ file: join(outDir, b.name), format: b.id === 'cli' ? 'esm' : 'cjs', codeSplitting: false, sourcemap: false });
    } finally {
      await bundle.close();
    }
    built.push(join(outDir, b.name));
  }
  return built;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  for (const f of await buildBundles()) process.stdout.write(`built ${f}\n`);
}
