// The ratchet key of one test type error (tools/check-test-types.mjs): file, code and a short hash of the message.
// The message can name the checkout (a path under the repo root), so the repo root is replaced before hashing:
// the same error gets the same key in every checkout, and the baseline file holds no local path.
import { createHash } from 'node:crypto';

/** A pattern that matches `root` in either slash form, any drive-letter case, only as a path: after the start, a quote, a space or `(`, and before a path separator. */
export function rootPattern(root) {
  const parts = root.replace(/[\\/]+$/, '').split(/[\\/]+/).map((p) => p.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  return new RegExp(`(^|[\\s'"(])${parts.join('[\\\\/]+')}(?=[\\\\/])`, 'gi');
}

export function keyOf(line, root) {
  const m = /^(.*?)\(\d+,\d+\): error (TS\d+): (.*)$/.exec(line.trim());
  if (!m) return line.trim();
  const message = m[3].replace(rootPattern(root), '$1<root>');
  return `${m[1]} ${m[2]} ${createHash('sha1').update(message).digest('hex').slice(0, 8)}`;
}
