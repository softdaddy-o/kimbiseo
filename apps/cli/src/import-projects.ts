/**
 * The projects file of an import (roadmap MG5, rehearsal finding B1): the projects that the portable task files name, written by the
 * private adapter next to the task files. `kim import projects` creates the ones this ledger lacks before `kim import dir`, which refuses a
 * task whose project does not exist. Pure: parsing and planning read no file and write nothing.
 *
 * File: { schema: 'kimbiseo.import-projects', version: 1, projects: [{ id, title, status }] }, status one of planned, active, parked,
 * retired, done. Strict: an unknown key, a duplicate id or a status outside the list refuses the whole file.
 *
 * Plan per entry: `create` when the ledger has no project of that id; `unchanged` when it has one with the same title and status;
 * `differs` when it has one with another title or status. A project that exists is never changed: after the first import the ledger
 * owns it, and a person decides a difference.
 */

export const PROJECT_STATUSES = ['planned', 'active', 'parked', 'retired', 'done'] as const;
export type ProjectStatus = (typeof PROJECT_STATUSES)[number];

export interface ImportProject {
  id: string;
  title: string;
  status: ProjectStatus;
}

export interface ExistingProject {
  id: string;
  title: string;
  status: string;
}

export type ProjectPlanEntry =
  | { id: string; action: 'create'; title: string; status: ProjectStatus }
  | { id: string; action: 'unchanged' }
  | { id: string; action: 'differs'; file: { title: string; status: ProjectStatus }; here: { title: string; status: string } };

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const nonEmpty = (v: unknown): v is string => typeof v === 'string' && v.trim().length > 0;

export function parseProjectsFile(doc: unknown): { ok: true; projects: ImportProject[] } | { ok: false; error: string } {
  if (!isObj(doc)) return { ok: false, error: 'file: must be a JSON object' };
  const extra = Object.keys(doc).filter((k) => !['schema', 'version', 'projects'].includes(k));
  if (extra.length > 0) return { ok: false, error: `file: unknown key ${extra.join(', ')}` };
  if (doc.schema !== 'kimbiseo.import-projects' || doc.version !== 1) return { ok: false, error: 'file: schema must be kimbiseo.import-projects, version 1' };
  if (!Array.isArray(doc.projects)) return { ok: false, error: 'projects: must be a list' };
  const out: ImportProject[] = [];
  const seen = new Set<string>();
  for (const [i, p] of doc.projects.entries()) {
    const where = `projects[${i}]`;
    if (!isObj(p)) return { ok: false, error: `${where}: must be an object` };
    const bad = Object.keys(p).filter((k) => !['id', 'title', 'status'].includes(k));
    if (bad.length > 0) return { ok: false, error: `${where}: unknown key ${bad.join(', ')}` };
    if (!nonEmpty(p.id)) return { ok: false, error: `${where}.id: must be a non-empty string` };
    if (!nonEmpty(p.title)) return { ok: false, error: `${where}.title: must be a non-empty string` };
    if (typeof p.status !== 'string' || !(PROJECT_STATUSES as readonly string[]).includes(p.status)) return { ok: false, error: `${where}.status: must be one of ${PROJECT_STATUSES.join(', ')}` };
    if (seen.has(p.id)) return { ok: false, error: `${where}.id: ${p.id} is listed twice` };
    seen.add(p.id);
    out.push({ id: p.id, title: p.title, status: p.status as ProjectStatus });
  }
  return { ok: true, projects: out };
}

/** What `kim import projects` does for each entry of the file, in file order. */
export function planProjects(projects: readonly ImportProject[], existing: readonly ExistingProject[]): ProjectPlanEntry[] {
  const here = new Map(existing.map((p) => [p.id, p]));
  return projects.map((p): ProjectPlanEntry => {
    const h = here.get(p.id);
    if (!h) return { id: p.id, action: 'create', title: p.title, status: p.status };
    if (h.title === p.title && h.status === p.status) return { id: p.id, action: 'unchanged' };
    return { id: p.id, action: 'differs', file: { title: p.title, status: p.status }, here: { title: h.title, status: h.status } };
  });
}

/** The projects that task files name and that neither the projects file nor this ledger has (sorted, once each): `import dir` would refuse those tasks. */
export function missingProjects(taskProjects: readonly (string | null)[], fileIds: readonly string[], ledgerIds: readonly string[]): string[] {
  const known = new Set([...fileIds, ...ledgerIds]);
  return [...new Set(taskProjects.filter((p): p is string => p !== null && !known.has(p)))].sort();
}

export function countPlan(plan: readonly ProjectPlanEntry[]): { create: number; unchanged: number; differs: number } {
  return {
    create: plan.filter((x) => x.action === 'create').length,
    unchanged: plan.filter((x) => x.action === 'unchanged').length,
    differs: plan.filter((x) => x.action === 'differs').length,
  };
}
