import { createHash } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { npmCommand, runProgram } from '@kimbiseo/contracts';
import type { PackSource } from './files.js';

const NPM_NAME = /^(@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/i;
/** An exact or caret/tilde version (1, 1.2, 1.2.3, 1.2.x, with a pre-release tag) or a dist-tag such as latest. No operators, spaces, paths or URLs. */
const NPM_VERSION = /^([\^~]?\d+(\.(\d+|x))?(\.(\d+|x))?(-[0-9A-Za-z.-]+)?|[A-Za-z][A-Za-z0-9._-]*)$/;
const GIT_URL = /^(https?|ssh|git):\/\/[A-Za-z0-9._~:@%+\/-]+$|^git@[A-Za-z0-9.-]+:[A-Za-z0-9._~\/-]+$/;
const GIT_FILE_URL = /^file:\/\/[^\s]+$/;
const GIT_REF = /^[A-Za-z0-9][A-Za-z0-9._\/-]*$/;

export class SourceError extends Error {
  override name = 'SourceError';
}

/** A registry package: `name` or `name@version`. Anything else that npm would accept (git, URL, file, alias, range operators) is refused. */
export function isRegistrySpec(spec: string): boolean {
  const at = spec.lastIndexOf('@');
  const name = at > 0 ? spec.slice(0, at) : spec;
  const version = at > 0 ? spec.slice(at + 1) : null;
  return NPM_NAME.test(name) && (version === null || NPM_VERSION.test(version));
}

/** A git address with an optional `#ref` (tag, branch or commit). `file://` only where the caller allows it. */
export function isGitSpec(spec: string, allowFile = false): boolean {
  const hash = spec.indexOf('#');
  const url = hash >= 0 ? spec.slice(0, hash) : spec;
  const ref = hash >= 0 ? spec.slice(hash + 1) : '';
  if (url.startsWith('-') || (hash >= 0 && !GIT_REF.test(ref))) return false;
  return GIT_URL.test(url) || (allowFile && GIT_FILE_URL.test(url));
}

/**
 * What a text on the command line means: a git address, a folder, a tarball or an npm package name (packs.md 1.4, 1.5).
 * `dependency` is true for a source that a pack names for another pack (`requires.packs.*.source`): that text comes from the pack,
 * not from the user, so only a git address (a `file://` repository included) or a registry spec is accepted, never a bare path or a tarball.
 */
export function parseSourceSpec(spec: string, cwd: string = process.cwd(), o: { dependency?: boolean } = {}): PackSource {
  const s = spec.trim();
  const dep = o.dependency === true;
  if (/^(https?|ssh|git|file):\/\//i.test(s) || /^git@/.test(s) || /\.git(#.*)?$/.test(s)) {
    if (!isGitSpec(s, true)) throw new SourceError(`"${spec}" is not an accepted git address: use https://, ssh:// or git@host:path, optionally followed by #tag-or-commit`);
    return { git: s };
  }
  if (!dep) {
    const asPath = resolve(cwd, s);
    if (existsSync(asPath)) return statSync(asPath).isDirectory() ? { path: asPath } : { package: asPath };
  }
  if (isRegistrySpec(s)) return { package: s };
  throw new SourceError(
    dep
      ? `"${spec}" cannot be used as the source of a required pack: give a git address or a registry name with a plain version`
      : `cannot tell what "${spec}" is: give a git address, a folder, a .tgz file or an npm package name with a plain version`,
  );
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
  const r = await runProgram('git', args, { ...(cwd ? { cwd } : {}), env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } });
  if (r.code !== 0) throw new Error(`git ${args[0]} failed: ${r.stderr.trim().split(/\r?\n/).slice(-3).join(' ')}`);
  return r.stdout.trim();
}

/** The arguments of the npm call that fetches a registry package: no install scripts run (`--ignore-scripts`). */
export function npmPackArgs(spec: string, dest: string): string[] {
  return ['pack', spec, '--silent', '--ignore-scripts', '--pack-destination', dest];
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
    if (!isGitSpec(source.git, true)) throw new SourceError(`not an accepted git address: ${source.git}`);
    if (opts.commit && !/^[0-9a-f]{7,64}$/i.test(opts.commit)) throw new SourceError(`not a commit id: ${opts.commit}`);
    await git(['clone', '--quiet', ...(ref && !opts.commit ? ['--branch', ref] : []), ...(opts.commit ? [] : ['--depth', '1']), '--', url, dest]);
    if (opts.commit) await git(['checkout', '--quiet', opts.commit, '--'], dest);
    const commit = await git(['rev-parse', 'HEAD'], dest);
    return { dir: dest, commit, cleanup: () => rmSync(work, { recursive: true, force: true, maxRetries: 3 }) };
  }
  // npm package or tarball
  let tarball = source.package;
  if (!(existsSync(tarball) && statSync(tarball).isFile())) {
    if (!isRegistrySpec(source.package)) throw new SourceError(`not an accepted package name: ${source.package}`);
    const npm = npmCommand();
    if (!npm) throw new Error('npm was not found next to node; install a pack from a git address or a folder instead');
    const r = await runProgram(npm.file, [...npm.prefix, ...npmPackArgs(source.package, work)]);
    if (r.code !== 0) throw new Error(`npm pack ${source.package} failed: ${r.stderr.trim().split(/\r?\n/).slice(-2).join(' ')}`);
    const stdout = r.stdout;
    tarball = join(work, stdout.trim().split(/\r?\n/).pop() as string);
  }
  const integrity = 'sha512-' + createHash('sha512').update(readFileSync(tarball)).digest('base64');
  const out = join(work, 'unpacked');
  mkdirSync(out);
  const untar = await runProgram('tar', ['-xzf', tarball, '-C', out]);
  if (untar.code !== 0) throw new Error(`could not unpack ${basename(tarball)}: ${untar.stderr.trim()}`);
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
