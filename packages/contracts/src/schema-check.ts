// A small JSON Schema subset check for structured results (type, properties, required, enum, items).
// Providers with `structuredOutput=validated` get their answer checked here; one re-request follows a failure.

type Schema = Record<string, unknown>;

function typeOf(v: unknown): string {
  if (v === null) return 'null';
  if (Array.isArray(v)) return 'array';
  return typeof v === 'number' && Number.isInteger(v) ? 'integer' : typeof v;
}

/** Returns the problems found (empty when the value satisfies the schema). Unknown schema keywords are ignored. */
export function validateAgainstSchema(value: unknown, schema: Schema, path = '$'): string[] {
  const problems: string[] = [];
  const type = schema.type;
  if (typeof type === 'string' || Array.isArray(type)) {
    const allowed = (Array.isArray(type) ? type : [type]) as string[];
    const actual = typeOf(value);
    const ok = allowed.some((t) => t === actual || (t === 'number' && actual === 'integer'));
    if (!ok) return [`${path}: expected ${allowed.join('|')}, got ${actual}`];
  }
  if (Array.isArray(schema.enum) && !schema.enum.some((e) => JSON.stringify(e) === JSON.stringify(value))) {
    problems.push(`${path}: not one of the allowed values`);
  }
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    const obj = value as Record<string, unknown>;
    for (const k of (schema.required as string[] | undefined) ?? []) if (!(k in obj)) problems.push(`${path}.${k}: required`);
    const props = (schema.properties as Record<string, Schema> | undefined) ?? {};
    for (const [k, s] of Object.entries(props)) if (k in obj) problems.push(...validateAgainstSchema(obj[k], s, `${path}.${k}`));
  }
  if (Array.isArray(value) && schema.items && typeof schema.items === 'object') {
    value.forEach((v, i) => problems.push(...validateAgainstSchema(v, schema.items as Schema, `${path}[${i}]`)));
  }
  return problems;
}

/** Finds the first JSON object in a text answer (a fenced block or the first balanced braces). */
export function extractJson(text: string): unknown {
  const fenced = /```(?:json)?\s*([\s\S]*?)```/.exec(text);
  const candidates = fenced ? [fenced[1] as string, text] : [text];
  for (const c of candidates) {
    const start = c.indexOf('{');
    if (start < 0) continue;
    let depth = 0;
    let inStr = false;
    for (let i = start; i < c.length; i++) {
      const ch = c[i];
      if (inStr) {
        if (ch === '\\') i++;
        else if (ch === '"') inStr = false;
      } else if (ch === '"') inStr = true;
      else if (ch === '{') depth++;
      else if (ch === '}' && --depth === 0) {
        try {
          return JSON.parse(c.slice(start, i + 1));
        } catch {
          break;
        }
      }
    }
  }
  return undefined;
}
