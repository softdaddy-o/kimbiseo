import { readFileSync } from 'node:fs';
import type { Command } from 'commander';

// Free text for a command that avoids shell quoting. A multi-line record pasted into a double-quoted argument gets its backticks run by the terminal (backticks, `$( )`, `$VAR`), so every
// command that takes free text also takes it from a file (`--file <path>`) or from standard input (`-`). Pure apart from the two reads, which a test replaces.

export type TextInput = { ok: true; text: string | undefined } | { ok: false; reason: string };

/** The text a command was given: the argument itself, `-` for standard input, or the content of the file. The edges of the file are kept except one final line break and a leading BOM. */
export function textFrom(inline: string | undefined, file: string | undefined, stdin: () => string = () => readFileSync(0, 'utf8'), readFile: (p: string) => string = (p) => readFileSync(p, 'utf8')): TextInput {
  const clean = (s: string): string => s.replace(/^\uFEFF/, '').replace(/\r?\n$/, '');
  if (file !== undefined && inline !== undefined) return { ok: false, reason: 'give the text either as an argument or with a file, not both' };
  try {
    if (file !== undefined) return { ok: true, text: clean(file === '-' ? stdin() : readFile(file)) };
    if (inline === '-') return { ok: true, text: clean(stdin()) };
  } catch (e) {
    return { ok: false, reason: `the text could not be read: ${(e as Error).message}` };
  }
  return { ok: true, text: inline };
}

export const FILE_HELP = 'prefer `--file <path>` (or `-` for standard input) for any text of more than one line: the shell runs backticks and `$( )` inside a double-quoted argument';

/** The options that carry free text. Each of them also takes `-` (standard input) and gets a `<name>-file <path>` twin, on every command that has it. */
export const FREE_TEXT_OPTIONS = ['note', 'summary', 'reason', 'text', 'description'] as const;

function walk(c: Command, visit: (c: Command) => void): void {
  visit(c);
  for (const sub of c.commands) walk(sub, visit);
}

/**
 * One mechanism for every command with free text (the incident: a record pasted into a double-quoted shell string was executed by the shell): each command that has `--note`,
 * `--summary`, `--reason`, `--text` or `--description` gets the twin `--<name>-file <path>`; before the command runs, the file (or `-` for standard input) becomes the value.
 */
export function addTextFileOptions(program: Command, stdin?: () => string, readFile?: (p: string) => string): void {
  walk(program, (cmd) => {
    const have = new Set(cmd.options.map((o) => o.long));
    const names = FREE_TEXT_OPTIONS.filter((n) => have.has(`--${n}`) && !have.has(`--${n}-file`));
    if (names.length === 0) return;
    // A required option must not stop the command before its file twin is read: the hook checks it instead.
    const required = new Set<string>();
    for (const o of cmd.options) {
      const name = names.find((n) => o.long === `--${n}`);
      if (name !== undefined && o.mandatory) {
        o.mandatory = false;
        required.add(name);
      }
    }
    for (const n of names) cmd.option(`--${n}-file <path>`, `the ${n} from this file (\`-\`: standard input); ${FILE_HELP}`);
    cmd.hook('preAction', (_this, action) => {
      for (const n of names) {
        const key = n;
        const fileKey = `${n}File`;
        const opts = action.opts() as Record<string, unknown>;
        // A default value is not something the person typed, so it never conflicts with the file.
        const typed = action.getOptionValueSource(key) !== 'default';
        const inline = typed && typeof opts[key] === 'string' ? (opts[key] as string) : undefined;
        const file = typeof opts[fileKey] === 'string' ? (opts[fileKey] as string) : undefined;
        if (file === undefined && inline === undefined && required.has(n)) {
          action.error(`error: required option '--${n} <text>' (or --${n}-file <path>) not specified`, { exitCode: 2 });
          return;
        }
        if (file === undefined && inline !== '-') continue;
        const got = textFrom(inline, file, stdin, readFile);
        if (!got.ok) {
          action.error(`error: --${n}: ${got.reason}`, { exitCode: 2 });
          return;
        }
        action.setOptionValue(key, got.text);
      }
    });
  });
}
