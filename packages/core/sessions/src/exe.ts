import { accessSync, constants, statSync } from 'node:fs';
import { delimiter, isAbsolute, join } from 'node:path';

export class ExecutableNotFound extends Error {
  override name = 'ExecutableNotFound';
}

const isFile = (p: string): boolean => {
  try {
    return statSync(p).isFile();
  } catch {
    return false;
  }
};

/** Resolves a command to an absolute path. Windows batch files are refused: use a real executable. */
export function resolveExecutable(file: string, env: NodeJS.ProcessEnv = process.env): string {
  const win = process.platform === 'win32';
  const hasDir = file.includes('/') || file.includes('\\');
  const exts = win ? (env.PATHEXT ?? '.COM;.EXE').split(';').filter(Boolean) : [''];
  const candidates: string[] = [];
  const dirs = hasDir || isAbsolute(file) ? [''] : (env.PATH ?? env.Path ?? '').split(delimiter).filter(Boolean);
  for (const d of dirs) {
    const base = d ? join(d, file) : file;
    if (win && /\.[A-Za-z0-9]+$/.test(file)) candidates.push(base);
    else for (const e of exts) candidates.push(base + e.toLowerCase(), base + e);
  }
  for (const c of candidates) {
    if (!isFile(c)) continue;
    if (win && /\.(cmd|bat)$/i.test(c)) throw new ExecutableNotFound(`${file} resolves to a batch file (${c}); batch files are not supported`);
    if (!win) {
      try {
        accessSync(c, constants.X_OK);
      } catch {
        continue;
      }
    }
    return c;
  }
  throw new ExecutableNotFound(`executable not found: ${file}`);
}
