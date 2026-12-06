export type ConformanceStatus = 'pass' | 'fail' | 'skip';

export interface ConformanceResult {
  suite: string;
  name: string;
  status: ConformanceStatus;
  message?: string;
}

export interface ConformanceCase<M> {
  name: string;
  run(make: M): Promise<void>;
}

export async function runCases<M>(suite: string, cases: ConformanceCase<M>[], make: M): Promise<ConformanceResult[]> {
  const out: ConformanceResult[] = [];
  for (const c of cases) {
    try {
      await c.run(make);
      out.push({ suite, name: c.name, status: 'pass' });
    } catch (e) {
      out.push({ suite, name: c.name, status: 'fail', message: (e as Error).message });
    }
  }
  return out;
}
