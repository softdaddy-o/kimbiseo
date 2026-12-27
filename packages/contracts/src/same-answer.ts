/**
 * Do two answers of a question say the same (the option, the words, the values)? The database gives the fields of a stored answer back in its own order, so two answers are
 * never compared as text. The ledger reads the words without the blanks around them and takes empty words for none, so they are compared like that. Everything else, the
 * option included, must be equal as it is.
 * The function is self-contained because the web page runs its source text.
 */
export function sameAnswer(a: unknown, b: unknown): boolean {
  const canon = (v: unknown, top: boolean): unknown => {
    if (Array.isArray(v)) return v.map((x) => canon(x, false));
    if (v === null || typeof v !== 'object') return v === undefined ? null : v;
    const fields: Array<[string, unknown]> = [];
    for (const [k, x] of Object.entries(v)) {
      const words = top && k === 'text' && typeof x === 'string';
      const value: unknown = words ? x.trim() : x;
      if (value !== undefined && !(words && value === '')) fields.push([k, canon(value, false)]);
    }
    return { fields: fields.sort((p, q) => (p[0] < q[0] ? -1 : 1)) };
  };
  return JSON.stringify(canon(a, true)) === JSON.stringify(canon(b, true));
}
