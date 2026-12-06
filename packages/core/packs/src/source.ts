import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { promisify } from 'node:util';
import type { PackSource } from './files.js';

const run = promisify(execFile);

/** What a text on the command line means: a git address, a folder, an npm package name or a tarball (packs.md 1.4, 1.5). */
export function parseSourceSpec(spec: string, cwd: string = process.cwd()): PackSource {
  const s = spec.trim();
  if (/^(https?|ssh|git|file):\/\//i.test(s) || /^git@/.test(s) || /\.git(#.*)?$/.test(s)) return { git: s };
  const asPath = resolve(cwd, s);
  if (existsSync(asPath)) return statSync(asPath).isDirectory() ? { path: asPath } : { package: asPath };
  if (/^(@[a-z0-9._-]+\/)?[a-z0-9._-]+(@.+)?$/i.test(s)) return { package: s };
  throw new Error(`cannot tell what "${spec}" is: give a git address, a folder, a .tgz file or an npm package name`);
}

export interface Fetched {
  /** The folder that holds the pack (package.json at its top). For a `path` source it is that folder itself. */
  dir: string;
  commit?: string;
  integrity?: string;
  /** Removes the temporary folder; does nothing for a `path` source. */
  cleanup(): void;
}

async function git(args: string[], cwd?: string): Promise<string> {
  try {
    const { stdout } = await run('git', args, { ...(cwd ? { cwd } : {}), windowsHide: true, maxBuffer: 32 * 1024 * 1024, env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } });
    return stdout.trim();
  } catch (e) {
    const err = e as { stderr?: string; message: string };
    throw new Error(`git ${args[0]} failed: ${(err.stderr ?? err.message).trim().split(/\r?\n/).slice(-3).join(' ')}`);
  }
}

/** A pack folder inside an unpacked npm tarball is `package/`. */
function packRoot(dir: string): string {
  if (existsSync(join(dir, 'package.json'))) return dir;
  const inner = join(dir, 'package');
  if (existsSync(join(inner, 'package.json'))) return inner;
  const only = readdirSync(dir).filter((n) => statSync(join(dir, n)).isDirectory());
  if (only.length === 1 && existsSync(join(dir, only[0] as string, 'package.json'))) return join(dir, only[0] as string);
  return dir;
}

/** Receives a source into a fresh temporary folder (`path` sources are read where they are). */
export async function fetchSource(source: PackSource, opts: { commit?: string } = {}): Promise<Fetched> {
  if ('path' in source) {
    if (!existsSync(source.path)) throw new Error(`folder ${source.path} does not exist`);
    return { dir: resolve(source.path), cleanup: () => {} };
  }
  const work = mkdtempSync(join(tmpdir(), 'kim-pack-'));
  if ('git' in source) {
    const hash = source.git.indexOf('#');
    const url = hash >= 0 ? source.git.slice(0, hash) : source.git;
    const ref = hash >= 0 ? source.git.slice(hash + 1) : '';
    const dest = join(work, 'repo');
    await git(['clone', '--quiet', ...(ref && !opts.commit ? ['--branch', ref] : []), ...(opts.commit ? [] : ['--depth', '1']), url, dest]);
    if (opts.commit) await git(['checkout', '--quiet', opts.commit], dest);
    const commit = await git(['rev-parse', 'HEAD'], dest);
    return { dir: dest, commit, cleanup: () => rmSync(work, { recursive: true, force: true, maxRetries: 3 }) };
  }
  // npm package or tarball
  let tarball = source.package;
  if (!(existsSync(tarball) && statSync(tarball).isFile())) {
    const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm';
    const { stdout } = await run(npm, ['pack', source.package, '--silent', '--pack-destination', work], { windowsHide: true, shell: process.platform === 'win32' }).catch((e: { stderr?: string; message: string }) => {
      throw new Error(`npm pack ${source.package} failed: ${(e.stderr ?? e.message).trim().split(/\r?\n/).slice(-2).join(' ')}`);
    });
    tarball = join(work, stdout.trim().split(/\r?\n/).pop() as string);
  }
  const integrity = 'sha512-' + createHash('sha512').update(readFileSync(tarball)).digest('base64');
  const out = join(work, 'unpacked');
  mkdirSync(out);
  await run('tar', ['-xzf', tarball, '-C', out], { windowsHide: true }).catch((e: { stderr?: string; message: string }) => {
    throw new Error(`could not unpack ${basename(tarball)}: ${(e.stderr ?? e.message).trim()}`);
  });
  return { dir: packRoot(out), integrity, cleanup: () => rmSync(work, { recursive: true, force: true, maxRetries: 3 }) };
}

/** Copies a received pack into its drop-in place, replacing what was there. Returns the old folder's new place when there was one. */
export function installDir(from: string, to: string, trash: string): string | null {
  let moved: string | null = null;
  if (existsSync(to)) {
    mkdirSync(trash, { recursive: true });
    moved = join(trash, `${basename(to)}-${Date.now()}`);
    renameSync(to, moved);
  }
  mkdirSync(resolve(to, '..'), { recursive: true });
  cpSync(from, to, { recursive: true, filter: (src) => basename(src) !== '.git' && basename(src) !== 'node_modules' });
  return moved;
}
