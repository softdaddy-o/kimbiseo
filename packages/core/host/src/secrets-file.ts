import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { restrictToCurrentUser } from './server-file.js';
import type { Protection } from './server-file.js';

// The server's own secrets (caller-identity.md): the web entrance token and channel tokens live in a file that only the
// server reads, not in the user's environment, which every agent session inherits. The values are never copied into
// process.env, so a run the server starts does not inherit them either. A name that the file does not hold falls back to
// the environment, so moving a secret into the file is one step and can be undone by deleting the line.

export const secretsPath = (home: string): string => join(home, 'state', 'secrets.env');

const NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

/** `NAME=value` lines; blank lines and `#` comments are skipped. A line that is not one of these is an error naming its line number, never its text. */
export function parseSecrets(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  text
    .replace(/^﻿/, '')
    .split(/\r?\n/)
    .forEach((raw, i) => {
      const line = raw.trim();
      if (line === '' || line.startsWith('#')) return;
      const at = line.indexOf('=');
      const name = at > 0 ? line.slice(0, at).trim() : '';
      if (!NAME.test(name)) throw new Error(`secrets file line ${i + 1} is not NAME=value`);
      out[name] = line.slice(at + 1).trim();
    });
  return out;
}

export interface SecretReader {
  /** The value of a secret: the file first, then the environment. */
  get(name: string): string | undefined;
  /** The names the file holds (never the values). */
  names: string[];
  /** Set when the file exists but could not be read; the environment is used alone. */
  problem?: string;
}

export function readSecrets(home: string, env: NodeJS.ProcessEnv = process.env): SecretReader {
  const file = secretsPath(home);
  let held: Record<string, string> = {};
  let problem: string | undefined;
  if (existsSync(file)) {
    try {
      held = parseSecrets(readFileSync(file, 'utf8'));
    } catch (e) {
      problem = (e as Error).message;
    }
  }
  return { get: (name) => (Object.hasOwn(held, name) ? held[name] : env[name]), names: Object.keys(held), ...(problem ? { problem } : {}) };
}

/**
 * An environment-shaped view of a reader for the `secrets-env` plugin: reading a name asks the reader, so the file wins over the
 * environment there too. Nothing is copied; the view cannot be listed.
 */
export function secretsAsEnv(reader: SecretReader): Record<string, string | undefined> {
  return new Proxy({} as Record<string, string | undefined>, { get: (_t, name) => (typeof name === 'string' ? reader.get(name) : undefined) });
}

/**
 * Copies the named secrets from `env` into the file (adding or replacing those names, keeping the others) and restricts the
 * file to the current user. Returns the names written, those that `env` did not have or holds empty, and those that were
 * refused because the value has a line break (it would split the line); values are never returned or put in a message.
 * The file is built as `writeServerInfo` builds server.json: an empty temporary file is created and restricted first, the values go
 * in only after that, and a rename puts it in place. When the restriction fails nothing is written and the temporary file is removed.
 * `restrict` is the restriction (tests give their own).
 */
export function storeSecrets(
  home: string,
  names: string[],
  env: NodeJS.ProcessEnv = process.env,
  restrict: (file: string) => Protection = restrictToCurrentUser,
): { written: string[]; missing: string[]; rejected: string[]; protection: Protection } {
  for (const n of names) if (!NAME.test(n)) throw new Error(`"${n}" is not an environment variable name`);
  const file = secretsPath(home);
  const held = existsSync(file) ? parseSecrets(readFileSync(file, 'utf8')) : {};
  const written: string[] = [];
  const missing: string[] = [];
  const rejected: string[] = [];
  for (const n of names) {
    const v = env[n];
    if (v === undefined || v === '') missing.push(n);
    else if (/[\r\n]/.test(v)) rejected.push(n);
    else {
      held[n] = v;
      written.push(n);
    }
  }
  if (written.length === 0) return { written, missing, rejected, protection: { ok: true } };
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.partial`;
  const drop = (): void => {
    try {
      unlinkSync(tmp);
    } catch {
      // Already gone.
    }
  };
  // The values go in only after the file is restricted, so they are never in a file that others can read (on Windows the mode is ignored and the file inherits the folder's ACL).
  writeFileSync(tmp, '', { mode: 0o600 });
  let protection: Protection;
  try {
    protection = restrict(tmp);
  } catch (e) {
    protection = { ok: false, reason: (e as Error).message };
  }
  if (!protection.ok) {
    drop();
    return { written: [], missing, rejected, protection };
  }
  try {
    writeFileSync(tmp, '# Read by kim-server only. One NAME=value per line.\n' + Object.entries(held).map(([k, v]) => `${k}=${v}`).join('\n') + '\n');
    renameSync(tmp, file);
  } catch (e) {
    drop();
    throw e;
  }
  return { written, missing, rejected, protection };
}
