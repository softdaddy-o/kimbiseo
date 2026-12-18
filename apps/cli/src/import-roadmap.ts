import { createHash } from 'node:crypto';
import { ProjectSettings, ProjectStatus, assigneesOfExecutor, projectMayChange } from '@kimbiseo/contracts';
import type { MilestoneView } from '@kimbiseo/contracts';
import type { Backend } from './backend.js';

/**
 * `kim import roadmap` (roadmap import, units b to d): the frozen roadmap of an earlier system (projects, milestones and the pointers to
 * its report files) is written into the ledger, so that the roadmap lives only here afterwards. Reading, checking and planning are
 * pure; the one writer is `runRoadmapImport`, which sends only ledger commands.
 *
 * File (`song-roadmap-export/1`), every row checked before anything is written:
 *   projects[]   { legacyId, order, title, status, legacyStatus, goal{}, settings{} }
 *   milestones[] { legacyId, projectLegacyId, order, status, goal{}, dependsOn[legacy milestone ids] }
 *   reports[]    { legacyId, ref, status draft|final, createdAt, statusAt, origin, kind 'report', projectLegacyId | taskLegacyId,
 *                  note?, importTaskAsHistory?, skipped? }
 *
 * Where each thing goes (the id of a project and of a milestone is its legacy id, so the table legacy id -> id is the identity):
 *   project    -> `putProject`: title, status, goal (the file's goal plus `order`, `legacyStatus`, and `legacySettings` for the settings keys
 *                 that `ProjectSettings` does not know, a `null` among them dropped), settings (only the keys `ProjectSettings` knows)
 *   milestone  -> `putMilestone`, in dependency order; the goal is stored as given (a null `goal` or `deliverable` stays null)
 *   report     -> `registerArtifact` kind `report`, path = ref, hash = '', meta { legacyId, status, createdAt, statusAt, origin, note?, refKind },
 *                 owner = the project (`projectId`) or the task that `--task-map` gives for the legacy task id
 *
 * Idempotent: a command id is derived from the legacy id and from the content (and, for a project or milestone, from what is stored),
 * a project or milestone that is already as the file says is not written, and a report whose legacy id is already in `meta.legacyId`
 * of the same owner is not written again.
 */

export const ROADMAP_FORMAT = 'song-roadmap-export/1';
/** The origin the import gives its writes: milestones carry it as `importedBy`, report events as their actor. */
export const IMPORT_ORIGIN = 'import:roadmap';

export interface RoadmapProject {
  id: string;
  order: number;
  title: string;
  status: ProjectStatus;
  legacyStatus: string | null;
  goal: Record<string, unknown>;
  settings: Record<string, unknown>;
}
export interface RoadmapMilestone {
  id: string;
  projectId: string;
  order: number;
  status: MilestoneView['status'];
  goal: Record<string, unknown>;
  dependsOn: string[];
}
export interface RoadmapReportRow {
  legacyId: string;
  ref: string;
  status: 'draft' | 'final';
  createdAt: string;
  statusAt: string;
  origin: string;
  note: string | null;
  /** Exactly one of the two for a row that is not skipped. */
  projectId: string | null;
  taskLegacyId: string | null;
  /** Set by the exporter for a row that is not to be imported (for example an automatic alert). */
  skipped: string | null;
}
export interface RoadmapFile {
  projects: RoadmapProject[];
  milestones: RoadmapMilestone[];
  reports: RoadmapReportRow[];
}

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const nonEmpty = (v: unknown): v is string => typeof v === 'string' && v.trim().length > 0;
const isInt = (v: unknown): v is number => typeof v === 'number' && Number.isInteger(v);
const isTime = (v: unknown): v is string => typeof v === 'string' && Number.isFinite(Date.parse(v));

const PROJECT_KEYS = ['legacyId', 'order', 'title', 'status', 'legacyStatus', 'goal', 'settings'];
const MILESTONE_KEYS = ['legacyId', 'projectLegacyId', 'order', 'status', 'goal', 'dependsOn'];
const REPORT_KEYS = ['legacyId', 'ref', 'status', 'createdAt', 'statusAt', 'origin', 'kind', 'projectLegacyId', 'taskLegacyId', 'note', 'importTaskAsHistory', 'skipped'];
const MILESTONE_STATUSES = ['pending', 'active', 'done', 'dropped'];
const MAX_PROBLEMS = 200;

export type Parsed<T> = { ok: true; value: T } | { ok: false; problems: string[] };

/** Reads the whole file and returns every problem it finds (at most MAX_PROBLEMS), or the typed rows. Writes nothing. */
export function parseRoadmap(doc: unknown): Parsed<RoadmapFile> {
  const problems: string[] = [];
  const bad = (where: string, what: string): void => {
    if (problems.length < MAX_PROBLEMS) problems.push(`${where}: ${what}`);
  };
  if (!isObj(doc)) return { ok: false, problems: ['file: must be a JSON object'] };
  if (doc.format !== ROADMAP_FORMAT) return { ok: false, problems: [`format: must be ${ROADMAP_FORMAT}`] };
  for (const k of ['projects', 'milestones', 'reports'] as const) if (!Array.isArray(doc[k])) bad(k, 'must be a list');
  if (problems.length > 0) return { ok: false, problems };

  const projects: RoadmapProject[] = [];
  const projectIds = new Set<string>();
  for (const [i, p] of (doc.projects as unknown[]).entries()) {
    const w = `projects[${i}]`;
    if (!isObj(p)) {
      bad(w, 'must be an object');
      continue;
    }
    const extra = Object.keys(p).filter((k) => !PROJECT_KEYS.includes(k));
    if (extra.length > 0) bad(w, `unknown key ${extra.join(', ')}`);
    if (!nonEmpty(p.legacyId)) bad(`${w}.legacyId`, 'must be a non-empty string');
    else if (projectIds.has(p.legacyId)) bad(`${w}.legacyId`, `${p.legacyId} is listed twice`);
    if (!isInt(p.order)) bad(`${w}.order`, 'must be an integer');
    if (!nonEmpty(p.title)) bad(`${w}.title`, 'must be a non-empty string');
    const status = ProjectStatus.safeParse(p.status);
    if (!status.success) bad(`${w}.status`, `must be one of ${ProjectStatus.options.join(', ')}`);
    if (p.legacyStatus !== undefined && p.legacyStatus !== null && typeof p.legacyStatus !== 'string') bad(`${w}.legacyStatus`, 'must be a string or null');
    if (!isObj(p.goal)) bad(`${w}.goal`, 'must be an object');
    if (!isObj(p.settings)) bad(`${w}.settings`, 'must be an object');
    else {
      // The keys the ledger knows are checked now, so that a bad value is refused here and not half way through the writes.
      const known = Object.fromEntries(Object.entries(p.settings).filter(([k]) => KNOWN_SETTINGS.has(k)));
      const checked = ProjectSettings.safeParse(known);
      if (!checked.success) bad(`${w}.settings`, checked.error.issues.map((i) => `${i.path.join('.') || '(settings)'}: ${i.message}`).join('; '));
    }
    if (nonEmpty(p.legacyId)) projectIds.add(p.legacyId);
    if (nonEmpty(p.legacyId) && isInt(p.order) && nonEmpty(p.title) && status.success && isObj(p.goal) && isObj(p.settings)) {
      projects.push({ id: p.legacyId, order: p.order, title: p.title, status: status.data, legacyStatus: typeof p.legacyStatus === 'string' ? p.legacyStatus : null, goal: p.goal, settings: p.settings });
    }
  }

  const milestones: RoadmapMilestone[] = [];
  const byId = new Map<string, { projectId: string; at: string }>();
  for (const [i, m] of (doc.milestones as unknown[]).entries()) {
    const w = `milestones[${i}]`;
    if (!isObj(m)) {
      bad(w, 'must be an object');
      continue;
    }
    const extra = Object.keys(m).filter((k) => !MILESTONE_KEYS.includes(k));
    if (extra.length > 0) bad(w, `unknown key ${extra.join(', ')}`);
    if (!nonEmpty(m.legacyId)) bad(`${w}.legacyId`, 'must be a non-empty string');
    else if (byId.has(m.legacyId)) bad(`${w}.legacyId`, `${m.legacyId} is listed twice`);
    if (!nonEmpty(m.projectLegacyId)) bad(`${w}.projectLegacyId`, 'must be a non-empty string');
    else if (!projectIds.has(m.projectLegacyId)) bad(`${w}.projectLegacyId`, `${m.projectLegacyId} is not a project of the file`);
    if (!isInt(m.order)) bad(`${w}.order`, 'must be an integer');
    if (typeof m.status !== 'string' || !MILESTONE_STATUSES.includes(m.status)) bad(`${w}.status`, `must be one of ${MILESTONE_STATUSES.join(', ')}`);
    if (!isObj(m.goal)) bad(`${w}.goal`, 'must be an object');
    if (!Array.isArray(m.dependsOn) || m.dependsOn.some((d) => !nonEmpty(d))) bad(`${w}.dependsOn`, 'must be a list of milestone ids');
    if (nonEmpty(m.legacyId) && nonEmpty(m.projectLegacyId)) byId.set(m.legacyId, { projectId: m.projectLegacyId, at: w });
    if (nonEmpty(m.legacyId) && nonEmpty(m.projectLegacyId) && isInt(m.order) && typeof m.status === 'string' && MILESTONE_STATUSES.includes(m.status) && isObj(m.goal) && Array.isArray(m.dependsOn) && m.dependsOn.every(nonEmpty)) {
      milestones.push({ id: m.legacyId, projectId: m.projectLegacyId, order: m.order, status: m.status as MilestoneView['status'], goal: m.goal, dependsOn: [...new Set(m.dependsOn as string[])] });
    }
  }
  // A dependency is another milestone of the same project, and the graph has no cycle (`putMilestone` refuses both, so they are checked first).
  for (const m of milestones) {
    for (const d of m.dependsOn) {
      const dep = byId.get(d);
      if (d === m.id) bad(byId.get(m.id)?.at ?? m.id, `${m.id} depends on itself`);
      else if (!dep) bad(byId.get(m.id)?.at ?? m.id, `dependsOn ${d} is not a milestone of the file`);
      else if (dep.projectId !== m.projectId) bad(byId.get(m.id)?.at ?? m.id, `dependsOn ${d} belongs to another project`);
    }
  }
  if (problems.length === 0 && !dependencyOrder(milestones).ok) bad('milestones', 'dependsOn has a cycle');

  const reports: RoadmapReportRow[] = [];
  const reportIds = new Set<string>();
  for (const [i, r] of (doc.reports as unknown[]).entries()) {
    const w = `reports[${i}]`;
    if (!isObj(r)) {
      bad(w, 'must be an object');
      continue;
    }
    const extra = Object.keys(r).filter((k) => !REPORT_KEYS.includes(k));
    if (extra.length > 0) bad(w, `unknown key ${extra.join(', ')}`);
    if (!nonEmpty(r.legacyId)) bad(`${w}.legacyId`, 'must be a non-empty string');
    else if (reportIds.has(r.legacyId)) bad(`${w}.legacyId`, `${r.legacyId} is listed twice`);
    else reportIds.add(r.legacyId);
    const skipped = r.skipped === undefined || r.skipped === null ? null : r.skipped;
    if (skipped !== null && !nonEmpty(skipped)) bad(`${w}.skipped`, 'must be a non-empty string when present');
    if (r.kind !== 'report') bad(`${w}.kind`, 'must be report');
    if (r.status !== 'draft' && r.status !== 'final') bad(`${w}.status`, 'must be draft or final');
    if (!nonEmpty(r.ref)) bad(`${w}.ref`, 'must be a non-empty string');
    if (!isTime(r.createdAt)) bad(`${w}.createdAt`, 'must be a time');
    if (!isTime(r.statusAt)) bad(`${w}.statusAt`, 'must be a time');
    if (!nonEmpty(r.origin)) bad(`${w}.origin`, 'must be a non-empty string');
    if (r.note !== undefined && r.note !== null && typeof r.note !== 'string') bad(`${w}.note`, 'must be a string');
    if (r.importTaskAsHistory !== undefined && typeof r.importTaskAsHistory !== 'boolean') bad(`${w}.importTaskAsHistory`, 'must be true or false');
    const hasProject = r.projectLegacyId !== undefined && r.projectLegacyId !== null;
    const hasTask = r.taskLegacyId !== undefined && r.taskLegacyId !== null;
    if (hasProject === hasTask) bad(w, 'needs exactly one of projectLegacyId and taskLegacyId');
    if (hasProject && !(nonEmpty(r.projectLegacyId) && projectIds.has(r.projectLegacyId))) bad(`${w}.projectLegacyId`, `${String(r.projectLegacyId)} is not a project of the file`);
    if (hasTask && !nonEmpty(r.taskLegacyId)) bad(`${w}.taskLegacyId`, 'must be a non-empty string');
    if (
      nonEmpty(r.legacyId) && nonEmpty(r.ref) && (r.status === 'draft' || r.status === 'final') && isTime(r.createdAt) && isTime(r.statusAt) && nonEmpty(r.origin) &&
      (skipped === null || nonEmpty(skipped)) && hasProject !== hasTask
    ) {
      reports.push({
        legacyId: r.legacyId,
        ref: r.ref,
        status: r.status,
        createdAt: r.createdAt,
        statusAt: r.statusAt,
        origin: r.origin,
        note: typeof r.note === 'string' ? r.note : null,
        projectId: hasProject && nonEmpty(r.projectLegacyId) ? r.projectLegacyId : null,
        taskLegacyId: hasTask && nonEmpty(r.taskLegacyId) ? r.taskLegacyId : null,
        skipped,
      });
    }
  }
  return problems.length > 0 ? { ok: false, problems } : { ok: true, value: { projects, milestones, reports } };
}

/** The milestones in an order where every one comes after what it depends on (file order otherwise), or `ok: false` for a cycle. */
export function dependencyOrder(milestones: readonly RoadmapMilestone[]): { ok: true; order: RoadmapMilestone[] } | { ok: false } {
  const byId = new Map(milestones.map((m) => [m.id, m]));
  const out: RoadmapMilestone[] = [];
  const state = new Map<string, 'open' | 'done'>();
  const visit = (m: RoadmapMilestone): boolean => {
    const s = state.get(m.id);
    if (s === 'done') return true;
    if (s === 'open') return false;
    state.set(m.id, 'open');
    for (const d of m.dependsOn) {
      const dep = byId.get(d);
      if (dep && !visit(dep)) return false;
    }
    state.set(m.id, 'done');
    out.push(m);
    return true;
  };
  for (const m of milestones) if (!visit(m)) return { ok: false };
  return { ok: true, order: out };
}

export interface TaskMapEntry {
  taskId: number;
  group?: string;
  ulid?: string;
}

/** The `--task-map` file: `{ "<legacy task id>": { "taskId": <number>, ... } }`. */
export function parseTaskMap(doc: unknown): Parsed<Map<string, TaskMapEntry>> {
  if (!isObj(doc)) return { ok: false, problems: ['task map: must be a JSON object'] };
  const problems: string[] = [];
  const map = new Map<string, TaskMapEntry>();
  for (const [k, v] of Object.entries(doc)) {
    if (!isObj(v)) {
      problems.push(`${k}: must be an object with a taskId`);
      continue;
    }
    if (typeof v.taskId !== 'number' || !Number.isSafeInteger(v.taskId) || v.taskId < 1) {
      problems.push(`${k}.taskId: must be a positive integer number`);
      continue;
    }
    map.set(k, { taskId: v.taskId, ...(typeof v.group === 'string' ? { group: v.group } : {}), ...(typeof v.ulid === 'string' ? { ulid: v.ulid } : {}) });
    if (problems.length >= MAX_PROBLEMS) break;
  }
  return problems.length > 0 ? { ok: false, problems } : { ok: true, value: map };
}

// ---------------------------------------------------------------------------------------------
// Plan

export type Action = 'insert' | 'update' | 'unchanged' | 'skipped';
export interface Counts {
  insert: number;
  update: number;
  unchanged: number;
  skipped: number;
}
const zero = (): Counts => ({ insert: 0, update: 0, unchanged: 0, skipped: 0 });

/** Keys of `settings` that the ledger knows; the rest is kept in the goal as `legacySettings`. */
const KNOWN_SETTINGS: ReadonlySet<string> = new Set(Object.keys(ProjectSettings.shape));

/** What the ledger is asked to store for a project of the file. */
export function desiredProject(p: RoadmapProject): { title: string; status: ProjectStatus; goal: Record<string, unknown>; settings: Record<string, unknown> } {
  const settings: Record<string, unknown> = {};
  const legacy: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(p.settings)) {
    if (k === 'executor') continue; // read below, so that the old key wins over `assignees` whatever the order of the file's keys (as in `putProject`)
    if (KNOWN_SETTINGS.has(k)) settings[k] = v;
    else if (v !== null && v !== undefined) legacy[k] = v;
  }
  const old = p.settings.executor;
  // The old wording is read as the set it stands for; `kim` is the default, so it clears a stored set (an undefined value overrides the stored one in the merge and is not serialised).
  if (old === 'kim' || old === 'external' || old === 'session') settings.assignees = old === 'kim' ? undefined : assigneesOfExecutor(old);
  const goal: Record<string, unknown> = { ...p.goal, order: p.order, ...(p.legacyStatus !== null ? { legacyStatus: p.legacyStatus } : {}), ...(Object.keys(legacy).length > 0 ? { legacySettings: legacy } : {}) };
  return { title: p.title, status: p.status, goal, settings };
}

/** The meta of an imported report. `refKind` is `url` when the ref has a scheme, `path` otherwise. */
export function reportMeta(r: RoadmapReportRow): Record<string, unknown> {
  return {
    legacyId: r.legacyId,
    status: r.status,
    createdAt: r.createdAt,
    statusAt: r.statusAt,
    origin: r.origin,
    ...(r.note !== null ? { note: r.note } : {}),
    refKind: /^[a-z][a-z0-9+.-]*:\/\//i.test(r.ref) ? 'url' : 'path',
  };
}

/** Same JSON with the keys of every object in sorted order, so that two equal values give the same text. */
export function stable(v: unknown): string {
  const sort = (x: unknown): unknown => (Array.isArray(x) ? x.map(sort) : isObj(x) ? Object.fromEntries(Object.keys(x).sort().map((k) => [k, sort(x[k])])) : x);
  return JSON.stringify(sort(v));
}
const digest = (v: unknown): string => createHash('sha256').update(stable(v)).digest('hex').slice(0, 12);

export interface RoadmapOptions {
  dryRun: boolean;
  taskMap: ReadonlyMap<string, TaskMapEntry>;
  allowUnresolved: boolean;
}

export interface Failure {
  kind: 'project' | 'milestone' | 'report';
  id: string;
  reason: string;
}

export interface RoadmapResult {
  /** `applied`: the writes were made; `dry-run`: nothing was written on request; `refused`: nothing was written and the plan says why. */
  outcome: 'applied' | 'dry-run' | 'refused';
  refusal: 'unresolved-task-ids' | 'project-status' | 'spec-defaults' | null;
  counts: { projects: Counts; milestones: Counts; reports: Counts };
  /** Legacy task ids of reports (not skipped) that `--task-map` does not resolve to a task that exists. */
  unresolved: string[];
  /** A dry run (or a refusal) that would be refused when applied, and why. */
  wouldRefuse: 'unresolved-task-ids' | 'project-status' | 'spec-defaults' | null;
  blocked: Array<{ project: string; from: string; to: string }>;
  /** Milestones that differ from the file but carry no import mark (changed live since): left as they are. */
  keptLive: string[];
  /** Projects whose stored `specDefaults` revisions the file's settings would not keep (the ledger only lets them grow at the end). */
  specDefaultsConflicts: string[];
  failed: Failure[];
  warnings: string[];
  /** legacy id -> KimBiseo id. Projects and milestones are the identity. A report gets the id of its artifact once it exists. */
  idMap: { projects: Record<string, string>; milestones: Record<string, string>; tasks: Record<string, number>; reports: Record<string, string> };
}

type L = Pick<Backend['ledger'], 'projects' | 'milestones' | 'get' | 'artifactsList' | 'putProject' | 'putMilestone' | 'putMilestones' | 'registerArtifact' | 'releaseImported'>;

interface ReportJob {
  row: RoadmapReportRow;
  owner: { taskId: string } | { projectId: string };
  ownerKey: string;
}

/** Plans the import against the ledger (reads only) and, unless it is a dry run or refused, writes it. */
export async function runRoadmapImport(ledger: L, file: RoadmapFile, o: RoadmapOptions): Promise<RoadmapResult> {
  const result: RoadmapResult = {
    outcome: 'dry-run',
    refusal: null,
    counts: { projects: zero(), milestones: zero(), reports: zero() },
    unresolved: [],
    wouldRefuse: null,
    blocked: [],
    specDefaultsConflicts: [],
    keptLive: [],
    failed: [],
    warnings: [],
    idMap: { projects: {}, milestones: {}, tasks: {}, reports: {} },
  };

  // Projects
  const here = new Map((await ledger.projects({})).map((p) => [p.id, p]));
  const projectWrites: Array<{ p: RoadmapProject; want: ReturnType<typeof desiredProject>; commandId: string; action: 'insert' | 'update' }> = [];
  for (const p of file.projects) {
    result.idMap.projects[p.id] = p.id;
    const want = desiredProject(p);
    const have = here.get(p.id);
    if (!have) {
      result.counts.projects.insert++;
      projectWrites.push({ p, want, commandId: `import-roadmap:project:${p.id}:${digest(want)}:none`, action: 'insert' });
      continue;
    }
    // `putProject` replaces settings and goal as a whole, so for a project that exists the file's values are laid over what is stored: a setting or goal key
    // that only the ledger has stays. What is compared, and what is written, is this merged value.
    const merged = { title: want.title, status: want.status, goal: { ...have.goal, ...want.goal }, settings: { ...have.settings, ...want.settings } };
    const same = have.title === merged.title && have.status === merged.status && stable(have.goal) === stable(merged.goal) && stable(have.settings) === stable(merged.settings);
    if (same) {
      result.counts.projects.unchanged++;
      continue;
    }
    if (!projectMayChange(have.status, merged.status)) result.blocked.push({ project: p.id, from: have.status, to: merged.status });
    // The ledger refuses a change that is not an append to the stored `specDefaults` revisions; the run is refused here, before the first write.
    // The merged settings are read through `ProjectSettings` as the ledger reads them, and compared revision by revision as `sameSpec` does (same canonical text).
    const oldDefaults = (ProjectSettings.safeParse(have.settings).data?.specDefaults as unknown[] | undefined) ?? [];
    const newDefaults = (ProjectSettings.safeParse(merged.settings).data?.specDefaults as unknown[] | undefined) ?? [];
    if (oldDefaults.length > 0 && !oldDefaults.every((r, i) => stable(r ?? null) === stable(newDefaults[i] ?? null))) result.specDefaultsConflicts.push(p.id);
    result.counts.projects.update++;
    projectWrites.push({ p, want: merged, commandId: `import-roadmap:project:${p.id}:${digest(merged)}:${digest({ title: have.title, status: have.status, goal: have.goal, settings: have.settings })}`, action: 'update' });
  }

  // Milestones, in dependency order
  const ordered = dependencyOrder(file.milestones);
  if (!ordered.ok) throw new Error('the milestones have a cycle (parseRoadmap refuses this)');
  const haveMs = new Map<string, MilestoneView>();
  for (const p of file.projects) if (here.has(p.id)) for (const m of await ledger.milestones({ projectId: p.id })) haveMs.set(m.id, m);
  const milestoneWrites: Array<{ m: RoadmapMilestone; commandId: string; action: 'insert' | 'update' }> = [];
  for (const m of ordered.order) {
    result.idMap.milestones[m.id] = m.id;
    const want = { projectId: m.projectId, order: m.order, status: m.status, goal: m.goal, dependsOn: m.dependsOn };
    const have = haveMs.get(m.id);
    if (!have) {
      result.counts.milestones.insert++;
      milestoneWrites.push({ m, commandId: `import-roadmap:milestone:${m.id}:${digest(want)}:none`, action: 'insert' });
      continue;
    }
    const same = have.projectId === m.projectId && have.order === m.order && have.status === m.status && stable(have.goal) === stable(m.goal) && stable(have.dependsOn) === stable(m.dependsOn);
    if (same) {
      result.counts.milestones.unchanged++;
      continue;
    }
    // A milestone without the import's mark was written or changed by someone since: it is live, and the import leaves it alone.
    if (have.importedBy === null) {
      result.keptLive.push(m.id);
      continue;
    }
    result.counts.milestones.update++;
    milestoneWrites.push({ m, commandId: `import-roadmap:milestone:${m.id}:${digest(want)}:${digest({ projectId: have.projectId, order: have.order, status: have.status, goal: have.goal, dependsOn: have.dependsOn })}`, action: 'update' });
  }

  // Reports: owners first, then what each owner already holds
  const taskExists = new Map<number, boolean>();
  const jobs: ReportJob[] = [];
  const unresolved = new Set<string>();
  for (const row of file.reports) {
    if (row.skipped !== null) {
      result.counts.reports.skipped++;
      continue;
    }
    if (row.projectId !== null) {
      jobs.push({ row, owner: { projectId: row.projectId }, ownerKey: `project:${row.projectId}` });
      continue;
    }
    const legacy = row.taskLegacyId as string;
    const entry = o.taskMap.get(legacy);
    if (!entry) {
      unresolved.add(legacy);
      continue;
    }
    if (!taskExists.has(entry.taskId)) taskExists.set(entry.taskId, (await ledger.get({ id: String(entry.taskId) })) !== null);
    if (!taskExists.get(entry.taskId)) {
      unresolved.add(legacy);
      continue;
    }
    result.idMap.tasks[legacy] = entry.taskId;
    jobs.push({ row, owner: { taskId: String(entry.taskId) }, ownerKey: `task:${entry.taskId}` });
  }
  result.unresolved = [...unresolved].sort();
  const skippedUnresolved = file.reports.filter((r) => r.skipped === null && r.taskLegacyId !== null && unresolved.has(r.taskLegacyId)).length;
  result.counts.reports.skipped += skippedUnresolved;

  const stored = new Map<string, Map<string, string>>();
  const holdings = async (j: ReportJob): Promise<Map<string, string>> => {
    let m = stored.get(j.ownerKey);
    if (!m) {
      m = new Map();
      const rows = await ledger.artifactsList({ ...('taskId' in j.owner ? { taskId: j.owner.taskId } : { projectId: j.owner.projectId }), kind: 'report', limit: 1000 });
      if (rows.length >= 1000) result.warnings.push(`${j.ownerKey} already holds 1000 or more reports; a repeated legacy id beyond them would not be seen (the command id still stops it)`);
      for (const a of rows) {
        const id = (a.meta as { legacyId?: unknown }).legacyId;
        if (typeof id === 'string') m.set(id, a.id);
      }
      stored.set(j.ownerKey, m);
    }
    return m;
  };
  const reportWrites: ReportJob[] = [];
  for (const j of jobs) {
    const known = (await holdings(j)).get(j.row.legacyId);
    if (known !== undefined) {
      result.counts.reports.unchanged++;
      result.idMap.reports[j.row.legacyId] = known;
    } else {
      result.counts.reports.insert++;
      reportWrites.push(j);
    }
  }

  // Decide
  if (result.blocked.length > 0) result.wouldRefuse = 'project-status';
  else if (result.specDefaultsConflicts.length > 0) result.wouldRefuse = 'spec-defaults';
  else if (result.unresolved.length > 0 && !o.allowUnresolved) result.wouldRefuse = 'unresolved-task-ids';
  if (o.dryRun) return result;
  if (result.wouldRefuse !== null) {
    result.outcome = 'refused';
    result.refusal = result.wouldRefuse;
    return result;
  }

  // Apply: projects, then milestones, then reports. The first refusal stops the run; a second run continues where it stopped.
  result.outcome = 'applied';
  for (const w of projectWrites) {
    const d = w.want;
    const r = await ledger.putProject({ commandId: w.commandId, id: w.p.id, title: d.title, status: d.status, goal: d.goal, settings: d.settings });
    if (!r.ok) {
      result.failed.push({ kind: 'project', id: w.p.id, reason: r.reason });
      return result;
    }
  }
  // All milestones are one transaction: a reordering is judged by its final order (I13), and a refusal leaves none of them written.
  if (milestoneWrites.length > 0) {
    const r = await ledger.putMilestones({ commandId: `import-roadmap:milestones:${createHash('sha1').update(milestoneWrites.map((w) => w.commandId).join('|')).digest('hex').slice(0, 16)}`, writes: milestoneWrites.map((w) => ({ commandId: w.commandId, id: w.m.id, projectId: w.m.projectId, order: w.m.order, status: w.m.status, goal: w.m.goal, dependsOn: w.m.dependsOn, origin: IMPORT_ORIGIN, actor: 'user' })) });
    if (!r.ok) {
      result.failed.push({ kind: 'milestone', id: (r as { id?: string }).id ?? milestoneWrites[0]!.m.id, reason: (r as { ids?: string[] }).ids ? `${r.reason}: ${(r as { ids: string[] }).ids.join(', ')}` : r.reason });
      return result;
    }
  }
  for (const j of reportWrites) {
    const r = await ledger.registerArtifact({ commandId: `import-roadmap:report:${j.row.legacyId}:${j.ownerKey}`, ...j.owner, kind: 'report', path: j.row.ref, hash: '', meta: reportMeta(j.row), origin: IMPORT_ORIGIN });
    if (!r.ok) {
      result.failed.push({ kind: 'report', id: j.row.legacyId, reason: r.reason });
      return result;
    }
    result.idMap.reports[j.row.legacyId] = r.id;
  }
  return result;
}

/** The lines `kim import roadmap` prints (no JSON). */
export function renderResult(r: RoadmapResult, o: { dryRun: boolean }): string[] {
  const out: string[] = [];
  const line = (name: string, c: Counts): string => `${name.padEnd(11)} insert ${c.insert}, update ${c.update}, unchanged ${c.unchanged}, skipped ${c.skipped}`;
  out.push(line('projects:', r.counts.projects), line('milestones:', r.counts.milestones), line('reports:', r.counts.reports));
  if (r.unresolved.length > 0) {
    const shown = r.unresolved.slice(0, 50);
    out.push(`unresolved task ids (${r.unresolved.length}): ${shown.join(', ')}${r.unresolved.length > shown.length ? `, and ${r.unresolved.length - shown.length} more (--json lists all)` : ''}`);
  }
  if (r.keptLive.length > 0) out.push(`milestones kept live (changed since the import, left as they are): ${r.keptLive.length}${r.keptLive.length <= 20 ? ` (${r.keptLive.join(', ')})` : ''}`);
  for (const b of r.blocked) out.push(`project ${b.project}: ${b.from} cannot change to ${b.to} (a project that is retired or done does not change status; retired may become done)`);
  for (const id of r.specDefaultsConflicts) out.push(`project ${id}: the file's settings would not keep its stored specDefaults revisions (they only grow at the end)`);
  for (const w of r.warnings) out.push(`warning: ${w}`);
  for (const f of r.failed) out.push(`refused ${f.kind} ${f.id}: ${f.reason}`);
  if (r.outcome === 'refused') out.push(`refused: ${r.refusal === 'unresolved-task-ids' ? 'some reports name a task that --task-map does not give (use --allow-unresolved to skip them)' : r.refusal === 'spec-defaults' ? 'a project would lose stored specDefaults revisions' : 'a project status change is not allowed'}; nothing was written`);
  else if (o.dryRun) out.push(`dry run: nothing was written${r.wouldRefuse ? `; applying would be refused (${r.wouldRefuse})` : ''}`);
  else if (r.failed.length > 0) out.push('the import stopped at the first refusal; running it again is safe');
  else out.push('imported; running the same file again changes nothing');
  return out;
}

/** `--release`: clears the import mark of every milestone of the projects, so that J4 may draft them. Returns how many were released. */
export async function releaseProjects(ledger: Pick<L, 'releaseImported'>, projectIds: readonly string[], commandId: string): Promise<{ ok: true; released: number; unknown: string[] } | { ok: false; reason: string }> {
  const r = await ledger.releaseImported({ commandId, actor: 'user', projectIds: [...new Set(projectIds)] });
  return r.ok ? { ok: true, released: r.released, unknown: r.unknown } : { ok: false, reason: r.reason };
}
