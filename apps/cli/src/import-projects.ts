import type { Backend } from './backend.js';

// The projects file of the import (roadmap MG5, B1): the projects that the tasks of an import name in `project`. A task whose project does not
// exist here is refused (the one refusal the ledger can give), so the projects are written first, from a typed file that the legacy adapter writes.
// No text is read for a decision: the adapter maps its own states to the four statuses.

export const PROJECT_STATUSES = ['planned', 'active', 'parked', 'retired'] as const;
export type ProjectStatus = (typeof PROJECT_STATUSES)[number];

export interface ImportProject {
  id: string;
  title: string;
  status: ProjectStatus;
}

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const nonEmpty = (v: unknown): v is string => typeof v === 'string' && v.trim().length > 0;

function strictKeys(o: Record<string, unknown>, allowed: string[], where: string): string | null {
  const extra = Object.keys(o).filter((k) => !allowed.includes(k));
  return extra.length > 0 ? `${where}: unknown key ${extra.join(', ')}` : null;
}

/** `{schema: 'kimbiseo.import-projects', version: 1, projects: [{id, title, status}]}`. Strict; an id appears once. */
export function parseProjects(doc: unknown): { ok: true; value: ImportProject[] } | { ok: false; error: string } {
  if (!isObj(doc)) return { ok: false, error: 'file: must be a JSON object' };
  const bad = strictKeys(doc, ['schema', 'version', 'projects'], 'file');
  if (bad) return { ok: false, error: bad };
  if (doc.schema !== 'kimbiseo.import-projects' || doc.version !== 1) return { ok: false, error: 'file: schema must be kimbiseo.import-projects, version 1' };
  if (!Array.isArray(doc.projects)) return { ok: false, error: 'projects: must be a list' };
  const seen = new Set<string>();
  const out: ImportProject[] = [];
  for (const [i, x] of doc.projects.entries()) {
    if (!isObj(x)) return { ok: false, error: `projects.${i}: must be an object` };
    const extra = strictKeys(x, ['id', 'title', 'status'], `projects.${i}`);
    if (extra) return { ok: false, error: extra };
    if (!nonEmpty(x.id)) return { ok: false, error: `projects.${i}: id must be a non-empty string` };
    if (!nonEmpty(x.title)) return { ok: false, error: `projects.${i}: title must be a non-empty string` };
    if (typeof x.status !== 'string' || !(PROJECT_STATUSES as readonly string[]).includes(x.status)) return { ok: false, error: `projects.${i}: status must be one of ${PROJECT_STATUSES.join(', ')}` };
    if (x.id !== x.id.trim()) return { ok: false, error: `projects.${i}: id must not start or end with a space` };
    if (seen.has(x.id)) return { ok: false, error: `projects.${i}: id ${x.id} appears twice` };
    seen.add(x.id);
    out.push({ id: x.id, title: x.title, status: x.status as ProjectStatus });
  }
  return { ok: true, value: out };
}

export interface ProjectPlan {
  create: ImportProject[];
  /** Already here, left as it is. */
  existing: string[];
  /** Already here with another title or status: left as it is and listed. */
  differs: Array<{ id: string; title: { here: string; file: string } | null; status: { here: string; file: string } | null }>;
}

/** A pure function of the file and of the projects that exist here. */
export function planProjects(entries: readonly ImportProject[], here: ReadonlyArray<{ id: string; title: string; status: string }>): ProjectPlan {
  const byId = new Map(here.map((p) => [p.id, p]));
  const plan: ProjectPlan = { create: [], existing: [], differs: [] };
  for (const e of entries) {
    const h = byId.get(e.id);
    if (!h) {
      plan.create.push(e);
      continue;
    }
    plan.existing.push(e.id);
    const title = h.title === e.title ? null : { here: h.title, file: e.title };
    const status = h.status === e.status ? null : { here: h.status, file: e.status };
    if (title || status) plan.differs.push({ id: e.id, title, status });
  }
  return plan;
}

/** Writes the projects that are missing; a project that exists is not touched. Each write is replay-safe by its command id. */
export async function applyProjects(b: Pick<Backend, 'ledger'>, plan: ProjectPlan): Promise<{ created: number; refused: Array<{ id: string; reason: string }> }> {
  let created = 0;
  const refused: Array<{ id: string; reason: string }> = [];
  for (const p of plan.create) {
    const r = await b.ledger.putProject({ commandId: `import-project:${p.id}`, id: p.id, title: p.title, status: p.status });
    if (r.ok) created++;
    else refused.push({ id: p.id, reason: String((r as { reason?: unknown }).reason ?? 'refused') });
  }
  return { created, refused };
}
