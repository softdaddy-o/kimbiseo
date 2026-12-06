import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { basename, join, relative } from 'node:path';

// The general rules of the public gate (core 1.5), applied to a pack folder by `kim pack test --public`.
// They mirror tools/public-gate.mjs of the repository. The private deny-list is read from KIM_DENYLIST (env,
// newline separated) or KIM_DENYLIST_FILE (path); matches are reported by index only, never by text.

const NOREPLY = /@users\.noreply\.github\.com$/i;

interface Rule {
  id: string;
  re: RegExp;
  allow?: (m: string) => boolean;
}

const RULES: Rule[] = [
  { id: 'email', re: /[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}/g, allow: (m) => NOREPLY.test(m) || /@(example|localhost)\b|@example\.(com|org|net)$/i.test(m) },
  { id: 'absolute-drive-path', re: /(?<![A-Za-z])[A-Za-z]:[/][^\s"'`)]*/g, allow: (m) => /^[A-Za-z]:[/]?$/.test(m) },
  { id: 'home-path', re: /(?:\/Users\/|\/home\/)[A-Za-z0-9._-]+\//g, allow: (m) => /\/(user|runner|me|name|you)\/$/i.test(m) },
  { id: 'ticket-number', re: /\b(?:K|FC|WU|NOD)-\d+\b/g },
  { id: 'hangul', re: /[\uAC00-\uD7A3]/g },
  { id: 'tailnet-address', re: /\.ts\.net\b|\btail[0-9a-f]{5,}\b/gi },
  { id: 'cgnat-ip', re: /\b100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.\d{1,3}\.\d{1,3}\b/g },
];

export function loadDenylist(env: NodeJS.ProcessEnv = process.env): string[] {
  let text = env.KIM_DENYLIST ?? '';
  const file = env.KIM_DENYLIST_FILE;
  if (file && existsSync(file)) text += '\n' + readFileSync(file, 'utf8');
  return text
    .split(/\r?\n/)
    .map((s) => s.trim().toLowerCase())
    .filter((s) => s && !s.startsWith('#'));
}

const SKIP_DIRS = new Set(['node_modules', '.git', 'dist']);
const TEXT = /\.(json|md|txt|js|mjs|cjs|ts|yml|yaml|html|css|sh|ps1|toml)$/i;

function* files(dir: string): Generator<string> {
  for (const n of readdirSync(dir)) {
    const p = join(dir, n);
    const st = statSync(p);
    if (st.isDirectory()) {
      if (!SKIP_DIRS.has(n)) yield* files(p);
    } else if (TEXT.test(n) || n === 'LICENSE') yield p;
  }
}

export interface GateFinding {
  file: string;
  line: number;
  rule: string;
}

/** Scans every text file of a pack folder. A deny-list match is reported as `deny-list[<index>]`. */
export function publicGate(dir: string, deny: string[] = loadDenylist()): GateFinding[] {
  const out: GateFinding[] = [];
  for (const f of files(dir)) {
    const rel = relative(dir, f).split('\\').join('/');
    readFileSync(f, 'utf8')
      .split(/\r?\n/)
      .forEach((line, i) => {
        for (const rule of RULES) {
          rule.re.lastIndex = 0;
          let m: RegExpExecArray | null;
          while ((m = rule.re.exec(line)) !== null) {
            if (rule.allow?.(m[0])) continue;
            out.push({ file: rel, line: i + 1, rule: rule.id });
          }
        }
        const lower = line.toLowerCase();
        deny.forEach((term, idx) => {
          if (lower.includes(term)) out.push({ file: rel, line: i + 1, rule: `deny-list[${idx}]` });
        });
      });
  }
  return out;
}

export interface Permissions {
  exec: string[];
  network: string[];
  files: string[];
}

const globToRe = (g: string) => new RegExp('^' + g.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*\*/g, '\u0000').replace(/\*/g, '[^/]*').replace(/\u0000/g, '.*') + '$');
const norm = (p: string) => p.split('\\').join('/');

/**
 * A declaration check for `runs.kind=command` runs of a pack: the program must be listed in `exec` (by name) and every
 * file the command touches must match a `files` pattern. This is not isolation (packs.md, decision 4).
 */
export function checkCommandPermission(perms: Permissions, cmd: { exec: string; files?: string[] }): { ok: true } | { ok: false; reason: string } {
  const name = basename(norm(cmd.exec)).replace(/\.(exe|cmd|bat)$/i, '');
  if (!perms.exec.some((e) => basename(norm(e)).replace(/\.(exe|cmd|bat)$/i, '') === name)) return { ok: false, reason: `program "${name}" is not in the pack's permissions.exec` };
  for (const f of cmd.files ?? []) {
    if (!perms.files.some((g) => globToRe(norm(g)).test(norm(f)))) return { ok: false, reason: `file "${f}" is not covered by the pack's permissions.files` };
  }
  return { ok: true };
}
