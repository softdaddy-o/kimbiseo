// A task is named by a short integer (docs/architecture/task-ids.md). In code and on the wire it is a decimal string (`"123"`);
// people see and type `#123`. The three helpers here are the only places that know both forms.
import { compareIntId, isIntId } from './storage.js';

const TYPED = /^#?([1-9][0-9]{0,17})$/;

/**
 * Parses a task as a person typed it: `123` or `#123`, exactly. Nothing else is a task (no prefix or suffix match, no spaces,
 * no leading zeros). Returns the decimal string, or null.
 */
export function parseTaskId(text: string): string | null {
  const m = TYPED.exec(text);
  return m ? (m[1] as string) : null;
}

/** How a task id is shown to a person: `#123`. A value that is not a task number (an old id, a pseudo subject) is shown as it is. */
export function formatTaskId(id: string): string {
  return isIntId(id) ? `#${id}` : id;
}

/** Orders two task ids by number. A value that is not a task number sorts after the numbers, by text. */
export function compareTaskIds(a: string, b: string): number {
  const x = isIntId(a);
  const y = isIntId(b);
  if (x && y) return compareIntId(a, b);
  if (x !== y) return x ? -1 : 1;
  return a < b ? -1 : a > b ? 1 : 0;
}
