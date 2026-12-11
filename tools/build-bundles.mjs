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
  { name: 'wrapper.cjs', input: 'packages/core/sessions/dist/wrapper.js', outDir: 'packages/core/sessions/dist/bundle' },
  { name: 'guard-main.cjs', input: 'packages/plugins/provider/claude/dist/guard-main.js', outDir: 'packages/plugins/provider/claude/dist/bundle' },
];

/** Builds every bundle. `outRoot` redirects the output (a test builds into a scratch folder); the default is each package's own `dist/bundle`. */
export async function buildBundles({ outRoot } = {}) {
  const built = [];
  for (const b of BUNDLES) {
    const outDir = outRoot ? join(outRoot, b.name.replace(/\.cjs$/, '')) : join(root, b.outDir);
    mkdirSync(outDir, { recursive: true });
    const bundle = await rolldown({ input: join(root, b.input), platform: 'node', treeshake: true, logLevel: 'silent' });
    try {
      await bundle.write({ file: join(outDir, b.name), format: 'cjs', codeSplitting: false, sourcemap: false });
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
