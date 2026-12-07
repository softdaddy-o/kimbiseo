import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import { isSecretKey } from '@kimbiseo/contracts';
import type { ConfigProblem } from '@kimbiseo/contracts';
import type { LoadedPack } from './manifest.js';
import type { ValuesFile } from './files.js';

type JsonSchema = {
  type?: string;
  properties?: Record<string, { default?: unknown; description?: string }>;
  required?: string[];
};

export function readConfigSchema(pack: LoadedPack): JsonSchema | null {
  const rel = pack.manifest.configSchema;
  if (!rel) return null;
  const file = join(pack.dir, rel);
  if (!existsSync(file)) throw new Error(`configSchema ${rel} does not exist in the pack`);
  return JSON.parse(readFileSync(file, 'utf8')) as JsonSchema;
}

/** The values a new values file starts with: schema defaults, then the preset of a bundle pack on top. */
export function skeleton(pack: LoadedPack, preset: Record<string, unknown> = {}): ValuesFile {
  const schema = readConfigSchema(pack);
  const values: Record<string, unknown> = {};
  const descriptions: Record<string, string> = {};
  for (const [k, p] of Object.entries(schema?.properties ?? {})) {
    if (p.default !== undefined) values[k] = p.default;
    if (p.description) descriptions[k] = p.description;
  }
  return { schemaVersion: 1, descriptions, values: { ...values, ...preset }, hosts: {} };
}

/** Schema defaults, then `values`, then `hosts.<hostId>` on top. A value the file does not mention keeps its default. */
export function effectiveValues(pack: LoadedPack, file: ValuesFile | null, hostId: string): Record<string, unknown> {
  const defaults: Record<string, unknown> = {};
  try {
    for (const [k, p] of Object.entries(readConfigSchema(pack)?.properties ?? {})) if (p.default !== undefined) defaults[k] = p.default;
  } catch {
    // A missing schema file is reported by validateValues.
  }
  if (!file) return defaults;
  return { ...defaults, ...file.values, ...(file.hosts[hostId] ?? {}) };
}

/** Checks the effective values against the pack's `configSchema`. A required value that is empty or missing is a problem that names the key. */
export function validateValues(pack: LoadedPack, values: Record<string, unknown>, file: string): ConfigProblem[] {
  let schema: JsonSchema | null;
  try {
    schema = readConfigSchema(pack);
  } catch (e) {
    return [{ file, field: 'configSchema', reason: (e as Error).message }];
  }
  if (!schema) return [];
  const problems: ConfigProblem[] = [];
  for (const key of schema.required ?? []) {
    const v = values[key];
    if (v === undefined || v === null || v === '') problems.push({ file, field: `values.${key}`, reason: 'is required and empty' });
  }
  try {
    const parsed = z.fromJSONSchema(schema as never).safeParse(values);
    if (!parsed.success) {
      for (const i of parsed.error.issues) {
        const field = `values.${i.path.join('.')}`;
        if (!problems.some((p) => p.field === field)) problems.push({ file, field, reason: i.message });
      }
    }
  } catch (e) {
    problems.push({ file, field: 'configSchema', reason: `cannot be used as a JSON Schema: ${(e as Error).message}` });
  }
  return problems;
}

/** Fills `${values.<key>}` in every string of a parsed document. A string that is exactly one placeholder takes the value's own type. */
export function render(doc: unknown, values: Record<string, unknown>, onMissing: (key: string) => void = () => {}): unknown {
  const sub = (s: string): unknown => {
    const whole = /^\$\{values\.([A-Za-z0-9_.-]+)\}$/.exec(s);
    if (whole) {
      const v = values[whole[1] as string];
      if (v === undefined) onMissing(whole[1] as string);
      return v === undefined ? s : v;
    }
    return s.replace(/\$\{values\.([A-Za-z0-9_.-]+)\}/g, (m, key: string) => {
      const v = values[key];
      if (v === undefined) {
        onMissing(key);
        return m;
      }
      return typeof v === 'string' ? v : JSON.stringify(v);
    });
  };
  const walk = (v: unknown): unknown => {
    if (typeof v === 'string') return sub(v);
    if (Array.isArray(v)) return v.map(walk);
    if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v as Record<string, unknown>).map(([k, x]) => [k, walk(x)]));
    return v;
  };
  return walk(doc);
}

/** Strings that sit under a secret-looking key. A pack or values file never holds a secret value (only its name). */
export function plainSecrets(file: string, value: unknown, path: string[] = []): ConfigProblem[] {
  const out: ConfigProblem[] = [];
  if (Array.isArray(value)) value.forEach((v, i) => out.push(...plainSecrets(file, v, [...path, String(i)])));
  else if (value && typeof value === 'object') {
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (isSecretKey(k) && typeof v === 'string' && v !== '' && !/^\$\{values\./.test(v)) out.push({ file, field: [...path, k].join('.'), reason: 'looks like a secret value; keep only its name (secrets are resolved by the secrets slot)' });
      else out.push(...plainSecrets(file, v, [...path, k]));
    }
  }
  return out;
}
