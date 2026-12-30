// The workflow definition (docs/architecture/workflow-config.md): statuses, routes, asks and decisions as data, the
// closed vocabularies a definition may use, the load-time check, and the pure `attentionOf` read model.
// Deciders, invariants and actor checks stay code; a definition routes and permits (core NOD 29, README P1).
import { z } from 'zod';
import type { TaskState } from './modules/ledger.js';
import type { ResultKind } from './result-kind.js';

export const WORKFLOW_CATEGORIES = ['backlog', 'ready', 'running', 'waiting', 'held', 'done'] as const;
export const Category = z.enum(WORKFLOW_CATEGORIES);
export type Category = z.infer<typeof Category>;

/** Defined in code, each with the check that enforces it (workflow-config.md 1.1). */
export const WORKFLOW_ACTOR_CLASSES = ['owner', 'user', 'dispatcher', 'judgment', 'tracker', 'coordinator', 'any-session', 'assignee', 'reviewer'] as const;
export const WorkflowActorClass = z.enum(WORKFLOW_ACTOR_CLASSES);
export type WorkflowActorClass = z.infer<typeof WorkflowActorClass>;

/** Guards: closed vocabulary (1.3). `closed` marks guards over closed values, the only ones an engine-sent route may carry. */
export const GUARDS = {
  'assignee-is': { closed: false },
  'assignee-autonomous': { closed: false },
  'property-equals': { closed: false },
  'property-in': { closed: false },
  'has-open-ask': { closed: true },
  'has-open-wait': { closed: true },
  'no-open-ask': { closed: true },
  'no-open-wait': { closed: true },
  'result-kind-is': { closed: false },
  'ack-is': { closed: true },
  'no-live-run': { closed: false },
  'blocked-by-open': { closed: false },
  'attempt-below-cap': { closed: false },
  after: { closed: false },
} as const;
export type GuardName = keyof typeof GUARDS;
const guardName = z.enum(Object.keys(GUARDS) as [GuardName, ...GuardName[]]);
export const Guard = z.object({ name: guardName, args: z.record(z.string(), z.unknown()).default({}) }).strict();
export type Guard = z.infer<typeof Guard>;

/** Effects: closed vocabulary (1.4). `opens` marks the effects that open an ask or a wait. */
export const EFFECTS = {
  'set-assignees': {},
  'set-next-step': {},
  'open-ask': { opens: 'ask' },
  'close-ask': {},
  'set-property': {},
  'open-wait': { opens: 'wait' },
  'close-wait': {},
  note: {},
  emit: {},
} as const;
export type EffectName = keyof typeof EFFECTS;
const effectName = z.enum(Object.keys(EFFECTS) as [EffectName, ...EffectName[]]);
export const Effect = z.object({ name: effectName, args: z.record(z.string(), z.unknown()).default({}) }).strict();
export type Effect = z.infer<typeof Effect>;

export const AskNeed = z.enum(['decide', 'read', 'work', 'review', 'wait', 'none']);
export type AskNeed = z.infer<typeof AskNeed>;

export const WorkflowAsk = z
  .object({
    id: z.string().min(1),
    when: z.array(Guard).default([]),
    of: z.union([WorkflowActorClass, z.literal('none')]),
    need: AskNeed,
    decision: z.string().min(1).optional(),
  })
  .strict();
export type WorkflowAsk = z.infer<typeof WorkflowAsk>;

const statusId = z.string().regex(/^[a-z][a-z0-9-]*$/);

export const WorkflowStatus = z
  .object({
    id: statusId,
    category: Category,
    labelKey: z.string().min(1),
    initial: z.boolean().optional(),
    autostart: z.boolean().optional(),
    asks: z.array(WorkflowAsk).default([]),
  })
  .strict();
export type WorkflowStatus = z.infer<typeof WorkflowStatus>;

export const RouteTarget = z.union([
  z.object({ status: statusId }).strict(),
  z.object({ stay: z.literal(true) }).strict(),
  z.object({ category: Category, status: statusId.optional() }).strict(),
  /** The decider picks among these categories (V9: running or ready); the landing status is the default status of the chosen category. */
  z.object({ categories: z.array(Category).min(2) }).strict(),
]);
export type RouteTarget = z.infer<typeof RouteTarget>;

export const WorkflowRoute = z
  .object({
    id: z.string().min(1),
    event: z.string().min(1),
    /** The decider branch this route serves (`V29t`, `V14:approve`); routes of one event and from-status are unique per branch. */
    branch: z.string().min(1),
    from: z.union([z.array(statusId).min(1), z.literal('any')]),
    to: RouteTarget,
    guards: z.array(Guard).default([]),
    actors: z.array(WorkflowActorClass),
    effects: z.array(Effect).default([]),
    requires: z.array(z.string()).default([]),
    labelKey: z.string().optional(),
  })
  .strict();
export type WorkflowRoute = z.infer<typeof WorkflowRoute>;

export const DecisionOption = z
  .object({ id: z.string().min(1), route: z.string().min(1), recommend: z.string().optional(), reasonKeys: z.array(z.string()).optional() })
  .strict();
export const DecisionSpec = z
  .object({
    id: z.string().min(1),
    options: z.array(DecisionOption),
    /** The options are the ones the producer stored on the ask (a run's own question); each fires this route. */
    optionsFromAsk: z.string().min(1).optional(),
  })
  .strict()
  .refine((d) => d.options.length > 0 || !!d.optionsFromAsk, 'a decision lists options or takes them from the ask');
export type DecisionSpec = z.infer<typeof DecisionSpec>;

export const PropertySpec = z.object({ name: z.string().regex(/^[a-z][a-zA-Z0-9.-]*$/), type: z.enum(['enum', 'string', 'number', 'timestamp']), values: z.array(z.string()).optional() }).strict();

export const WorkflowDefinition = z
  .object({
    formatVersion: z.literal(1),
    id: z.string().min(1),
    extends: z.string().optional(),
    statuses: z.array(WorkflowStatus),
    routes: z.array(WorkflowRoute),
    decisions: z.array(DecisionSpec).default([]),
    properties: z.array(PropertySpec).default([]),
    remove: z.object({ statuses: z.array(z.string()).optional(), routes: z.array(z.string()).optional(), asks: z.array(z.string()).optional() }).strict().optional(),
    migrate: z.record(z.string(), z.string()).optional(),
  })
  .strict();
export type WorkflowDefinition = z.infer<typeof WorkflowDefinition>;

// ---------------------------------------------------------------------------------------------
// Resolving `extends` and `remove` into one flat definition (what the ledger stores per revision)

export function resolveWorkflow(def: WorkflowDefinition, lookup: (id: string) => WorkflowDefinition | undefined): WorkflowDefinition {
  const seen = new Set<string>();
  const chain: WorkflowDefinition[] = [];
  for (let cur: WorkflowDefinition | undefined = def; cur; cur = cur.extends ? lookup(cur.extends) : undefined) {
    if (seen.has(cur.id)) throw new Error(`workflow-extends-cycle: ${[...seen, cur.id].join(' -> ')}`);
    seen.add(cur.id);
    chain.unshift(cur);
    if (cur.extends && !lookup(cur.extends)) throw new Error(`workflow-extends-unknown: ${cur.extends}`);
  }
  let statuses: WorkflowStatus[] = [];
  let routes: WorkflowRoute[] = [];
  let decisions: DecisionSpec[] = [];
  let properties: z.infer<typeof PropertySpec>[] = [];
  const byId = <T extends { id: string }>(base: T[], over: T[]): T[] => {
    const m = new Map(base.map((x) => [x.id, x] as const));
    for (const x of over) m.set(x.id, x);
    return [...m.values()];
  };
  for (const d of chain) {
    const rm = d.remove;
    statuses = byId(statuses.filter((s) => !rm?.statuses?.includes(s.id)).map((s) => (rm?.asks?.length ? { ...s, asks: s.asks.filter((a) => !rm.asks!.includes(a.id)) } : s)), d.statuses);
    routes = byId(routes.filter((r) => !rm?.routes?.includes(r.id)), d.routes);
    decisions = byId(decisions, d.decisions);
    const pm = new Map(properties.map((p) => [p.name, p] as const));
    for (const p of d.properties) pm.set(p.name, p);
    properties = [...pm.values()];
  }
  const { extends: _e, remove: _r, ...rest } = def;
  return { ...rest, statuses, routes, decisions, properties };
}

// ---------------------------------------------------------------------------------------------
// The load-time check (6.2)

/** What the engine knows (from the ledger package): the class table per event, and which events the engine or dispatcher sends. */
export interface WorkflowEngineFacts {
  eventActors: Record<string, readonly WorkflowActorClass[]>;
  /** Events sent by the engine or the dispatcher: no guards, no narrowing, a route for every branch (3). */
  engineSent: readonly string[];
  /** Branch ids each event's decider can return, with the categories it may return (`returns`). */
  branches: Record<string, ReadonlyArray<{ branch: string; returns: readonly Category[]; from: readonly Category[] | 'none' }>>;
  /** Retired event names kept only so stored rows read; they need no route. */
  retired: readonly string[];
}

export interface WorkflowIssue {
  code: string;
  where: string;
  message: string;
}

export function checkWorkflow(def: WorkflowDefinition, facts: WorkflowEngineFacts): WorkflowIssue[] {
  const out: WorkflowIssue[] = [];
  const bad = (code: string, where: string, message: string) => out.push({ code, where, message });
  const status = new Map<string, WorkflowStatus>();
  for (const s of def.statuses) {
    if (status.has(s.id)) bad('duplicate-status', s.id, 'status id used twice');
    status.set(s.id, s);
  }
  const catOf = (id: string): Category | null => status.get(id)?.category ?? null;
  const routeIds = new Set<string>();
  for (const r of def.routes) {
    if (routeIds.has(r.id)) bad('duplicate-route', r.id, 'route id used twice');
    routeIds.add(r.id);
  }
  // Graph: initial statuses, reachability.
  const initials = def.statuses.filter((s) => s.initial);
  for (const c of ['backlog', 'ready', 'held'] as const) {
    const n = initials.filter((s) => s.category === c).length;
    if (n !== 1) bad('initial-status', c, `exactly one initial status is required in category ${c}, found ${n}`);
  }
  for (const s of def.statuses) {
    if (s.initial && !['backlog', 'ready', 'held'].includes(s.category)) bad('initial-category', s.id, 'a task is created only in backlog, ready or held');
    const askIds = new Set<string>();
    for (const a of s.asks) (askIds.has(a.id) ? bad('duplicate-ask', `${s.id}/${a.id}`, 'ask id used twice in one status') : askIds.add(a.id));
    if (s.autostart && s.category !== 'ready') bad('autostart-category', s.id, 'autostart is only for category ready');
    for (const a of s.asks) {
      if (a.need === 'decide') {
        if (!a.decision) bad('decide-without-decision', `${s.id}/${a.id}`, 'a decide ask names its decision');
        else if (!def.decisions.some((d) => d.id === a.decision)) bad('unknown-decision', `${s.id}/${a.id}`, `decision ${a.decision} is not defined`);
        if (!a.when.some((g) => g.name === 'has-open-ask')) bad('decide-without-open-ask', `${s.id}/${a.id}`, 'a decide ask requires the has-open-ask guard');
      }
    }
  }
  const decisionIds = new Set<string>();
  for (const d of def.decisions) (decisionIds.has(d.id) ? bad('duplicate-decision', d.id, 'decision id used twice') : decisionIds.add(d.id));
  const routeById = new Map(def.routes.map((r) => [r.id, r] as const));
  for (const d of def.decisions) {
    for (const o of d.options) if (!routeById.has(o.route)) bad('stuck-ask', `${d.id}/${o.id}`, `option route ${o.route} does not exist`);
    if (d.optionsFromAsk && !routeById.has(d.optionsFromAsk)) bad('stuck-ask', d.id, `option route ${d.optionsFromAsk} does not exist`);
  }

  for (const p of def.properties) if (['ack', 'tier', 'project', 'priority', 'nextStep.kind', 'wait.kind', 'assignees', 'attempt', 'blockedBy'].includes(p.name)) bad('property-shadows-builtin', p.name, 'an installation property may not reuse the name of a built-in property');
  const fromOf = (r: WorkflowRoute): string[] => (r.from === 'any' ? def.statuses.map((s) => s.id) : r.from);
  const engine = new Set(facts.engineSent);
  const edges = new Map<string, Set<string>>();
  const addEdge = (a: string, b: string) => (edges.get(a) ?? edges.set(a, new Set()).get(a)!).add(b);

  for (const r of def.routes) {
    const isManual = r.event.startsWith('manual:');
    const retired = facts.retired.includes(r.event);
    if (!isManual && !retired && !Object.hasOwn(facts.eventActors, r.event)) bad('unknown-event', r.id, `event ${r.event} is not an engine event`);
    if (r.event === 'create') bad('create-route', r.id, 'create is not a route; a task is created in an initial status');
    for (const f of fromOf(r)) if (!status.has(f)) bad('unknown-status', r.id, `from ${f} is not a status`);
    if (!isManual) {
      const allowed = facts.eventActors[r.event] ?? [];
      for (const a of r.actors) if (!allowed.includes(a)) bad('actor-not-allowed', r.id, `class ${a} may not fire ${r.event}`);
    }
    if (r.to && 'status' in r.to && r.to.status && !status.has(r.to.status)) bad('unknown-status', r.id, `to ${r.to.status} is not a status`);
    const tcats: Category[] | null = 'stay' in r.to ? null : 'categories' in r.to ? r.to.categories : 'category' in r.to ? [r.to.category] : [catOf((r.to as { status: string }).status)!];
    const tcat = tcats && tcats.length === 1 ? tcats[0]! : null;
    for (const g of r.guards) if (engine.has(r.event) && !GUARDS[g.name].closed) bad('guard-on-engine-route', r.id, `guard ${g.name} is not over closed values; engine-sent routes carry only closed-value guards`);
    if (isManual) {
      if (!r.requires.length && !r.effects.length) bad('manual-empty', r.id, 'a manual route does something or requires something');
      // `ledger.fire` runs only the effects that need no decider; a route that names another could not be enforced (workflow-config.md 8, landing 5).
      for (const e of r.effects) if (e.name !== 'set-property' && e.name !== 'note') bad('effect-not-enforceable', r.id, `a manual route runs set-property and note; ${e.name} is not enforced yet`);
      for (const name of r.requires) if (!def.properties.some((p) => p.name === name)) bad('unknown-property', r.id, `requires ${name}, which no property declares`);
      for (const e of r.effects) {
        if (e.name !== 'set-property') continue;
        const spec = def.properties.find((p) => p.name === e.args['name']);
        if (!spec) bad('unknown-property', r.id, `set-property names ${String(e.args['name'])}, which no property declares`);
        else if (e.args['value'] === undefined) {
          if (!r.requires.includes(spec.name)) bad('set-property-no-value', r.id, `set-property ${spec.name} has no value and the route does not require it`);
        } else {
          const v = e.args['value'];
          const ok = spec.type === 'number' ? typeof v === 'number' : spec.type === 'enum' ? typeof v === 'string' && (spec.values ?? []).includes(v) : typeof v === 'string' && (spec.type !== 'timestamp' || !Number.isNaN(Date.parse(v)));
          if (!ok) bad('set-property-bad-value', r.id, `the fixed value of ${spec.name} does not fit its type`);
        }
      }
      // `ledger.fire` keeps the task where it is: a route of this kind stays, or names the one status it starts from; and it does not start from a done status (a done-to-done row would read as a second finish).
      if (!('stay' in r.to) && !('status' in r.to && r.to.status && r.from !== 'any' && r.from.length === 1 && r.from[0] === r.to.status)) bad('manual-to-not-stay', r.id, 'a manual route stays in its status');
      for (const f of fromOf(r)) if (catOf(f) === 'done') bad('manual-from-done', r.id, 'a manual route does not start from a done status');
      for (const f of fromOf(r)) {
        if (tcats && tcats.some((c) => c !== catOf(f))) bad('manual-changes-category', r.id, 'a manual route stays within one category');
      }
    }
    for (const e of r.effects) {
      const opens = EFFECTS[e.name] && 'opens' in EFFECTS[e.name] ? (EFFECTS[e.name] as { opens: string }).opens : null;
      if (!opens) continue;
      if (!isManual) bad('open-effect-on-engine-route', r.id, `${e.name} is refused on routes of built-in events`);
      else {
        for (const f of fromOf(r)) if (catOf(f) !== 'held') bad('open-effect-category', r.id, `${e.name} is allowed only from held-category statuses`);
        const names = r.guards.map((g) => g.name);
        if (!names.includes('no-open-ask') || !names.includes('no-open-wait')) bad('open-effect-guards', r.id, `${e.name} needs the no-open-ask and no-open-wait guards`);
        if (opens === 'ask' && !e.args['decision']) bad('ask-properties-missing', r.id, 'open-ask names its decision');
      }
    }
    for (const f of fromOf(r)) {
      if ('stay' in r.to) continue;
      const toStatus = 'status' in r.to && r.to.status ? r.to.status : null;
      if (toStatus) addEdge(f, toStatus);
      else if (tcats) for (const s of def.statuses) if (tcats.includes(s.category)) addEdge(f, s.id);
      // A done status leaves only by reopen or by the wake of a done task.
      if (catOf(f) === 'done' && tcats && tcats.some((c) => c !== 'done') && !['reopen', 'set-wake'].includes(r.event) && !isManual) bad('done-exit', r.id, `a done status may leave only by reopen or set-wake, not ${r.event}`);
    }
  }
  // The engine consults by (event, from-status, landing category): routes of one event that share a from-status and a landing category cannot
  // be told apart there, so they may not differ in who may fire them (a narrowing on one of them could not be enforced).
  const groups = new Map<string, Set<string>>();
  for (const r of def.routes) {
    if (r.event.startsWith('manual:')) continue;
    for (const f of fromOf(r)) {
      const cats = 'stay' in r.to ? [catOf(f)] : 'categories' in r.to ? r.to.categories : 'category' in r.to ? [r.to.category] : [catOf(r.to.status)];
      for (const c of cats) {
        const key = `${r.event}|${f}|${c}`;
        (groups.get(key) ?? groups.set(key, new Set()).get(key)!).add([...r.actors].sort().join(','));
      }
    }
  }
  for (const [key, sets] of groups) if (sets.size > 1) bad('route-not-enforceable', key, 'routes of one event, from-status and landing category differ in who may fire them; the engine cannot tell them apart');
  // Reachability from the initial statuses.
  const reach = new Set<string>(initials.map((s) => s.id));
  for (let grew = true; grew; ) {
    grew = false;
    for (const id of [...reach]) for (const t of edges.get(id) ?? []) if (!reach.has(t)) (reach.add(t), (grew = true));
  }
  for (const s of def.statuses) if (!reach.has(s.id)) bad('unreachable-status', s.id, 'no route leads here from an initial status');
  // Every non-done status has an outgoing route an owner may fire.
  for (const s of def.statuses) {
    if (s.category === 'done') continue;
    const ok = def.routes.some((r) => fromOf(r).includes(s.id) && (r.actors.includes('owner') || r.actors.includes('user')));
    if (!ok) bad('stuck-status', s.id, 'no outgoing route the owner may fire');
  }
  // Engine contract: every branch of an engine-sent event has exactly one route per from-status; none narrows the decider.
  for (const ev of facts.engineSent) {
    for (const b of facts.branches[ev] ?? []) {
      if (b.from === 'none') continue;
      for (const s of def.statuses.filter((x) => (b.from as readonly Category[]).includes(x.category))) {
        const rs = def.routes.filter((r) => r.event === ev && r.branch === b.branch && fromOf(r).includes(s.id));
        if (rs.length === 0) bad('coverage-gap', `${ev}/${b.branch}@${s.id}`, 'no route for this event, branch and status');
        else if (rs.length > 1) bad('ambiguous-route', `${ev}/${b.branch}@${s.id}`, `${rs.length} routes serve this event, branch and status`);
        else {
          const r = rs[0]!;
          if (!r.actors.includes('dispatcher') && (facts.eventActors[ev] ?? []).includes('dispatcher')) bad('sender-missing', r.id, `the route must list the class that sends ${ev}`);
          const moves = b.returns.length > 0;
          if (!moves && !('stay' in r.to)) bad('decider-target-not-allowed', r.id, `branch ${b.branch} keeps the status; its route must stay`);
          if (moves && 'stay' in r.to) bad('decider-target-not-allowed', r.id, `branch ${b.branch} moves the task; its route cannot stay`);
          if (moves) {
            const got = 'categories' in r.to ? r.to.categories : 'category' in r.to ? [r.to.category] : 'status' in r.to ? [catOf(r.to.status)!] : [];
            if ([...new Set(b.returns)].some((c) => !got.includes(c))) bad('route-narrows-decider', r.id, `engine-sent branch ${b.branch} may return ${b.returns.join(', ')}; the route must cover all of them`);
          }
          if ('categories' in r.to) { for (const c of r.to.categories) if (b.returns.length && !b.returns.includes(c)) bad('decider-target-not-allowed', r.id, `decider branch ${b.branch} cannot return ${c}`); }
          else if ('category' in r.to && !b.returns.includes(r.to.category)) bad('decider-target-not-allowed', r.id, `decider branch ${b.branch} cannot return ${r.to.category}`);
          if ('status' in r.to && r.to.status && !('category' in r.to) && !b.returns.includes(catOf(r.to.status)!) && b.returns.length) bad('decider-target-not-allowed', r.id, `decider branch ${b.branch} cannot return category ${catOf(r.to.status)}`);
        }
      }
    }
  }
  return out;
}

// ---------------------------------------------------------------------------------------------
// The engine's consult (workflow-config.md decision 2): a decider has decided; the definition says whether the route is open.

/**
 * What a guard reads (1.3), gathered by the ledger inside the transaction of the firing. A field that is absent means the ledger could not read it
 * for this firing; a guard over an absent fact is met (fail-open: a fact the code cannot read never strands a task).
 */
export interface GuardFacts {
  assignees?: readonly string[];
  /** The assignee is autonomous (assignee-model.md); resolved by the dispatcher saga. */
  autonomous?: boolean;
  /** Properties by name: the closed built-ins (`ack`, `tier`, `project`, `priority`, `nextStep.kind`, `wait.kind`) and the installation properties. */
  props?: Readonly<Record<string, string | number | null | undefined>>;
  openAskDecision?: string | null;
  hasOpenAsk?: boolean;
  hasOpenWait?: boolean;
  resultKind?: string | null;
  liveRun?: boolean;
  blockedByOpen?: boolean;
  attemptBelowCap?: boolean;
  /** ISO time of the firing. */
  now?: string;
}

/** Does the guard hold? Pure. */
export function guardHolds(g: Guard, f: GuardFacts): boolean {
  const arg = g.args;
  switch (g.name) {
    case 'assignee-is': return f.assignees === undefined ? true : f.assignees.includes(String(arg['actor']));
    case 'assignee-autonomous': return f.autonomous === undefined ? true : f.autonomous;
    case 'property-equals': return f.props === undefined || !(String(arg['name']) in f.props) ? true : f.props[String(arg['name'])] === arg['value'];
    case 'property-in': return f.props === undefined || !(String(arg['name']) in f.props) ? true : ((arg['values'] as unknown[] | undefined) ?? []).includes(f.props[String(arg['name'])]);
    case 'has-open-ask': return f.hasOpenAsk === undefined ? true : f.hasOpenAsk && (!arg['decision'] || f.openAskDecision === arg['decision']);
    case 'no-open-ask': return f.hasOpenAsk === undefined ? true : !f.hasOpenAsk;
    case 'has-open-wait': return f.hasOpenWait === undefined ? true : f.hasOpenWait;
    case 'no-open-wait': return f.hasOpenWait === undefined ? true : !f.hasOpenWait;
    case 'result-kind-is': return f.resultKind === undefined ? true : !!f.resultKind && ((arg['kinds'] as string[] | undefined) ?? []).includes(f.resultKind);
    case 'ack-is': return f.props === undefined || !('ack' in f.props) ? true : f.props['ack'] === arg['value'];
    case 'no-live-run': return f.liveRun === undefined ? true : !f.liveRun;
    case 'blocked-by-open': return f.blockedByOpen === undefined ? true : f.blockedByOpen === (arg['value'] !== false);
    case 'attempt-below-cap': return f.attemptBelowCap === undefined ? true : f.attemptBelowCap;
    case 'after': return f.now === undefined || typeof arg['at'] !== 'string' || Number.isNaN(Date.parse(arg['at'])) ? true : Date.parse(f.now) >= Date.parse(arg['at']);
  }
}

export interface TransitionAsk {
  event: string;
  /** The status the task is in (the status id equals the state name until a definition adds statuses). */
  from: string;
  /** The category the decider returned. */
  toCategory: Category;
  /** The classes the caller is in (the ledger's class plus the finer ones its checks established). */
  callerClasses: readonly WorkflowActorClass[];
  /** What the guards read. Without it the guards are not evaluated (a caller that has no facts yet). */
  facts?: GuardFacts;
}

/** The routes of the event from this status that land in the category the decider returned (before actors and guards). */
export function candidateRoutes(def: WorkflowDefinition, a: Pick<TransitionAsk, 'event' | 'from' | 'toCategory'>): WorkflowRoute[] {
  const status = new Map(def.statuses.map((s) => [s.id, s] as const));
  const fromCat = status.get(a.from)?.category;
  const lands = (r: WorkflowRoute): boolean => {
    if ('stay' in r.to) return fromCat === a.toCategory;
    if ('categories' in r.to) return r.to.categories.includes(a.toCategory);
    if ('category' in r.to) return r.to.category === a.toCategory;
    return status.get(r.to.status)?.category === a.toCategory;
  };
  return def.routes.filter((r) => r.event === a.event && (r.from === 'any' || r.from.includes(a.from)) && lands(r));
}

/** Is there a route of this event, from this status, that lands in the category the decider returned, which the caller's classes may fire, and whose guards hold? */
export function permitsTransition(def: WorkflowDefinition, a: TransitionAsk): { ok: true; route: string } | { ok: false; reason: 'workflow-route-missing' | 'workflow-actor-not-allowed' | 'workflow-guard-failed' } {
  const open = candidateRoutes(def, a);
  if (open.length === 0) return { ok: false, reason: 'workflow-route-missing' };
  const byActor = open.filter((r) => r.actors.some((c) => a.callerClasses.includes(c)));
  if (byActor.length === 0) return { ok: false, reason: 'workflow-actor-not-allowed' };
  const hit = byActor.find((r) => !a.facts || r.guards.every((g) => guardHolds(g, a.facts!)));
  return hit ? { ok: true, route: hit.id } : { ok: false, reason: 'workflow-guard-failed' };
}

// ---------------------------------------------------------------------------------------------
// Attention: what the owner must do, derived (5.1). No text: surfaces render from these properties.

export interface AttentionTask {
  id: string;
  status: string;
  assignees: readonly string[];
  /** Open ask, if any: its decision id and the option ids it was opened with, and whether it is a spec-gap ask (I10). */
  openAsk?: { decision: string; question?: string; options: readonly string[]; specGap?: boolean; recommended?: { option: string; reasonKey?: string } };
  hasOpenWait?: boolean;
  /** Normalized kind of the last result artifact, if any. */
  resultKind?: ResultKind;
  ack?: string;
  since: string;
}

export interface AttentionDecisionOption {
  id: string;
  route: string;
  consequence: { toStatus: string | null; stay: boolean; assignees?: readonly string[] };
  /** The producer's own option id (a run's question): shown as given, never mapped to the shared option wording. */
  own?: boolean;
  recommended: boolean;
  reasonKey?: string;
}
export interface AttentionItem {
  askId: string;
  audience: WorkflowActorClass | 'none';
  need: AskNeed;
  decision?: { id: string; options: AttentionDecisionOption[] };
  conclusion?: { resultKind: string };
  /** The producer's own question (author text, shown as given); present for a decision whose options come from the ask. */
  question?: string;
  specGap: boolean;
  since: string;
}

const attentionGuardHolds = (g: Guard, t: AttentionTask): boolean => {
  switch (g.name) {
    case 'has-open-ask': return !!t.openAsk && (!g.args['decision'] || t.openAsk.decision === g.args['decision']);
    case 'no-open-ask': return !t.openAsk;
    case 'has-open-wait': return !!t.hasOpenWait;
    case 'no-open-wait': return !t.hasOpenWait;
    case 'result-kind-is': return !!t.resultKind && ((g.args['kinds'] as string[] | undefined) ?? []).includes(t.resultKind);
    case 'ack-is': return t.ack === g.args['value'];
    case 'assignee-is': return t.assignees.includes(String(g.args['actor']));
    default: return false; // guards over properties the read model is not given are not met
  }
};

/** Pure: the asks of the task's status whose guards hold, in order. At most one ordinary decide item and one spec-gap item (I2, I3, I10). */
export function attentionOf(def: WorkflowDefinition, task: AttentionTask): AttentionItem[] {
  const st = def.statuses.find((s) => s.id === task.status);
  if (!st) return [];
  const items: AttentionItem[] = [];
  let ordinary = false;
  for (const a of st.asks) {
    if (!a.when.every((g) => attentionGuardHolds(g, task))) continue;
    const specGap = !!task.openAsk?.specGap && a.need === 'decide';
    if (a.need === 'decide') {
      if (!specGap && ordinary) continue;
      if (!specGap) ordinary = true;
    }
    const item: AttentionItem = { askId: a.id, audience: a.of, need: a.need, specGap, since: task.since };
    if (task.resultKind && (a.need === 'decide' || a.need === 'read')) item.conclusion = { resultKind: task.resultKind };
    if (a.need === 'decide' && a.decision) {
      const spec = def.decisions.find((d) => d.id === a.decision);
      const stored = task.openAsk?.options;
      const fromAsk = spec?.optionsFromAsk;
      const specOptions = fromAsk ? (task.openAsk?.options ?? []).map((id) => ({ id, route: fromAsk }) as { id: string; route: string }) : (spec?.options ?? []);
      if (fromAsk && task.openAsk?.question) item.question = task.openAsk.question;
      const options = specOptions.filter((o) => !stored || stored.includes(o.id)).map((o): AttentionDecisionOption => {
        const r = def.routes.find((x) => x.id === o.route);
        const to = r?.to;
        const toStatus = !to || 'stay' in to || 'categories' in to ? null : 'status' in to && to.status ? to.status : null;
        const eff = r?.effects.find((e) => e.name === 'set-assignees');
        const rec = task.openAsk?.recommended;
        return { id: o.id, route: o.route, ...(fromAsk ? { own: true } : {}), consequence: { toStatus, stay: !!to && 'stay' in to, ...(eff?.args['actors'] ? { assignees: eff.args['actors'] as string[] } : {}) }, recommended: rec?.option === o.id, ...(rec?.option === o.id && rec.reasonKey ? { reasonKey: rec.reasonKey } : {}) };
      });
      item.decision = { id: a.decision, options };
    }
    items.push(item);
  }
  return items;
}

/** The status id for a state in the default workflow: identity (workflow-config.md decision 1). */
export const defaultStatusOf = (state: TaskState): string => state;
