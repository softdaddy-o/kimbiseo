// A small semver subset for `requires` ranges: space-separated comparators (>=, >, <=, <, =), caret and tilde.
// Pre-release tags are not ordered; a version with one is read by its numeric part.

export type Ver = [number, number, number];

export function parseVer(text: string): Ver | null {
  const m = /^v?(\d+)(?:\.(\d+))?(?:\.(\d+))?(?:[-+].*)?$/.exec(text.trim());
  if (!m) return null;
  return [Number(m[1]), Number(m[2] ?? 0), Number(m[3] ?? 0)];
}

export function cmp(a: Ver, b: Ver): number {
  for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return (a[i] as number) < (b[i] as number) ? -1 : 1;
  return 0;
}

/** True when `version` satisfies `range`. An empty or `*` range accepts everything. Throws on a range it cannot read. */
export function satisfies(version: string, range: string): boolean {
  const v = parseVer(version);
  if (!v) throw new Error(`"${version}" is not a version`);
  const r = range.trim();
  if (r === '' || r === '*') return true;
  for (const part of r.split(/\s+/)) {
    const m = /^(>=|<=|>|<|=|\^|~)?(.+)$/.exec(part);
    const target = m ? parseVer(m[2] as string) : null;
    if (!m || !target) throw new Error(`cannot read the version range "${range}"`);
    const op = m[1] ?? '=';
    const c = cmp(v, target);
    let ok: boolean;
    switch (op) {
      case '>=':
        ok = c >= 0;
        break;
      case '>':
        ok = c > 0;
        break;
      case '<=':
        ok = c <= 0;
        break;
      case '<':
        ok = c < 0;
        break;
      case '^': {
        const upper: Ver = target[0] > 0 ? [target[0] + 1, 0, 0] : target[1] > 0 ? [0, target[1] + 1, 0] : [0, 0, target[2] + 1];
        ok = c >= 0 && cmp(v, upper) < 0;
        break;
      }
      case '~':
        ok = c >= 0 && cmp(v, [target[0], target[1] + 1, 0]) < 0;
        break;
      default:
        ok = c === 0;
    }
    if (!ok) return false;
  }
  return true;
}
