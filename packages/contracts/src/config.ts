import type { z } from 'zod';

export interface ConfigProblem {
  file: string;
  /** Dotted path of the field, or empty for the whole file. */
  field: string;
  reason: string;
}

/** A configuration file that cannot be used. Says where and why, for every problem found. */
export class ConfigError extends Error {
  override name = 'ConfigError';
  constructor(public readonly problems: ConfigProblem[]) {
    super(formatProblems(problems));
  }
}

export function formatProblems(problems: ConfigProblem[]): string {
  return problems.map((p) => `${p.file}${p.field ? `: ${p.field}` : ''}: ${p.reason}`).join('\n');
}

export function zodProblems(file: string, error: z.ZodError): ConfigProblem[] {
  return error.issues.map((i) => ({ file, field: i.path.join('.'), reason: i.message }));
}

/** Parses JSON text; a syntax error becomes a problem with the position when the runtime reports one. */
export function parseJsonFile(file: string, text: string): unknown {
  try {
    return JSON.parse(text);
  } catch (e) {
    throw new ConfigError([{ file, field: '', reason: `not valid JSON: ${(e as Error).message}` }]);
  }
}
