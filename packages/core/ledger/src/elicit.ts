// Elicitation of a milestone specification (core-schema 5.3b, SP1b): SV2 draft, SV3 the question, SV4 proposal by code, SV5 the answer, SV6 the limit
// of two questions, and the list of drafts a judgment run may fill in (J4). Code decides every step; a model only drafts and relays.
// Only milestones are drafted and asked: individual tasks stay micro or light (follow-up SP1e).
import type { IdFactory, PlanAskReason, PlanTaken, Rec, Spec as SpecT, SpecGapItem, Tx } from '@kimbiseo/contracts';
import { SPEC_GAP_QUESTION_LIMIT, SPEC_RECOMMENDED, questionText, Spec, SpecGapAnswer, claimBasis, iso, markUser, setSpecValueAt, specGapItems, specGate, specRiskPaths, takeProposed } from '@kimbiseo/contracts';
import type { Env } from './decide.js';
import { assertMilestone } from './invariants.js';
import { sameSpec } from './specs.js';
import { actorClass, answerRefusal } from './model.js';

interface Owner {
  id: string;
  row: Rec;
  spec: SpecT | null;
  specRev: number;
  specState: 'draft' | 'proposed' | 'approved';
  project: string;
  title: string;
  closed: boolean;
  /** The ledger event `taskId` of this owner (a milestone has no task). */
  subjectId: string;
}

export type ElicitOutcome = 'proposed' | 'asked' | 'split-requested' | 'none';
export interface Gated {
  outcome: ElicitOutcome;
  askId?: string;
}
type Rejected = { ok: false; reason: string };

export interface ElicitDeps {
  rowV: number;
  ids: IdFactory;
}

const stampOf = (env: Env): string => iso(new Date(env.now));

export function createElicitation(d: ElicitDeps) {
  async function owner(tx: Tx, id: string): Promise<Owner | null> {
    const row = await tx.get('milestones', id);
    if (!row) return null;
    const goal = (row.goal ?? {}) as Rec;
    return {
      id,
      row,
      spec: (row.spec ?? null) as SpecT | null,
      specRev: Number(row.specRev ?? 0),
      specState: (row.specState as Owner['specState'] | null | undefined) ?? 'draft',
      project: row.projectId as string,
      title: typeof goal.title === 'string' ? goal.title : id,
      closed: row.status === 'done' || row.status === 'dropped',
      subjectId: `milestone:${id}`,
    };
  }

  /** What the gate says about the milestone now: what is missing and the paths a person must approve. */
  const analyse = (o: Owner): { missing: Array<{ path: string; reason: string }>; risk: string[] } => ({ missing: specGate(o.spec, 'milestone').missing, risk: specRiskPaths(o.spec) });

  const event = (tx: Tx, o: Owner, env: Env, type: string, actor: string, payload: Rec): Promise<number> =>
    tx.append('events', { v: d.rowV, type, taskId: o.subjectId, actor, payload: { ownerKind: 'milestone', ownerId: o.id, specRev: o.specRev, ...payload }, at: stampOf(env) });

  const gapAsks = async (tx: Tx, o: Owner): Promise<Rec[]> => (await tx.find('asks', { where: { ownerId: o.id }, limit: 100 })).filter((a) => a.kind === 'spec_gap' && a.ownerKind === 'milestone');
  /** The one count of questions used (SV6): the `spec_gap` questions of the owner that were answered. An open one is not used yet; a cancelled one was replaced. */
  const usedOf = (asks: Rec[]): number => asks.filter((x) => x.status === 'answered').length;

  const seenAt = async (tx: Tx, o: Owner, type: string): Promise<boolean> =>
    (await tx.find('events', { where: { taskId: o.subjectId, type }, orderBy: [{ field: 'seq', dir: 'desc' }], limit: 200 })).some((e) => (e.payload as Rec | null)?.specRev === o.specRev);
  /** The one test of "this milestone is to be split" (SV6): it used its questions, or code requested a split for this `specRev` (an answer that changed nothing while the gate still fails). */
  const splitWanted = async (tx: Tx, o: Owner, asks: Rec[]): Promise<boolean> => usedOf(asks) >= SPEC_GAP_QUESTION_LIMIT || (await seenAt(tx, o, 'spec.split_requested'));

  /** The events of one type about this milestone, oldest first. */
  const eventsOf = async (tx: Tx, o: Owner, type: string): Promise<Rec[]> => (await tx.find('events', { where: { taskId: o.subjectId, type }, orderBy: [{ field: 'seq' }], limit: 1000 })) as Rec[];

  /**
   * The owner's words that no draft has read yet: a question that was answered in words alone (SV5w), or the reason of a plan that was taken back (SV4u, `undo:<specRev>`), that no
   * `spec.drafted` event names, whatever changed the specification since.
   */
  const wordsOf = async (tx: Tx, o: Owner, asks: Rec[]): Promise<{ askId: string; text: string } | null> => {
    const inWords = asks.filter((x) => x.status === 'answered' && typeof (x.answer as Rec | null)?.text === 'string');
    const words = [
      ...inWords.map((x) => ({ askId: x.id as string, text: (x.answer as Rec).text as string, at: String(x.answeredAt) })),
      ...(await eventsOf(tx, o, 'spec.taken_back')).map((e) => ({ askId: `undo:${String((e.payload as Rec).specRev)}`, text: String((e.payload as Rec).reason), at: String(e.at) })),
    ];
    if (words.length === 0) return null;
    const read = new Set((await eventsOf(tx, o, 'spec.drafted')).map((e) => (e.payload as Rec | null)?.readWords));
    const last = words.filter((x) => !read.has(x.askId)).sort((a, b) => a.at.localeCompare(b.at)).at(-1);
    return last ? { askId: last.askId, text: last.text } : null;
  };

  /** Writes `spec.split_requested` once for a `specRev`. */
  async function requestSplit(tx: Tx, env: Env, o: Owner, used: number): Promise<void> {
    if (!(await seenAt(tx, o, 'spec.split_requested'))) await event(tx, o, env, 'spec.split_requested', 'code', { questionsUsed: used });
  }

  /**
   * The one rule of what a person is asked about a plan (SV3) and what code takes (SV4). `why` is empty: code takes the plan with its proposed values. It is not: only a person may say yes.
   * An approval is remembered by its event; what it covered is not stored, so every change that ended an approval (`keepsApproval`) is asked for.
   */
  async function planRule(tx: Tx, o: Owner, recommend: Record<string, unknown>): Promise<{ spec: SpecT; taken: PlanTaken[]; unusable: string[]; why: PlanAskReason[] }> {
    const p = takeProposed(o.spec, recommend);
    const why = [...p.why];
    if ((await eventsOf(tx, o, 'spec.approved')).length > 0 || (await eventsOf(tx, o, 'spec.set')).some((e) => (e.payload as Rec | null)?.specState === 'approved')) why.push('changed-after-approval');
    if ((await eventsOf(tx, o, 'spec.taken_back')).length > 0) why.push('taken-back');
    if ((await tx.get('projects', o.project))?.status !== 'active') why.push('project-not-active');
    return { spec: p.spec, taken: p.taken, unusable: p.unusable, why };
  }

  /**
   * SV4, SV6 and SV3 in this order, for a draft milestone. A plan that no person has to be asked about (`planRule`) is taken by code with its proposed values: it becomes `proposed`,
   * never `approved`, and one event says what was taken and how to take it back. Otherwise one `spec_gap` question is opened for this `specRev` and never again for it, and a milestone that
   * used its two questions is asked to be split, with no third question.
   */
  async function gateEval(tx: Tx, env: Env, id: string, recommend: Record<string, unknown> = {}): Promise<Gated> {
    const o = await owner(tx, id);
    if (!o || o.closed || o.specState !== 'draft') return { outcome: 'none' };
    const a = analyse(o);
    const at = stampOf(env);
    const rule = await planRule(tx, o, recommend);
    const asks = await gapAsks(tx, o);
    if (rule.why.length === 0) {
      if (!sameSpec(o.spec, rule.spec)) o.specRev += 1;
      o.spec = rule.spec;
      await tx.update('milestones', o.id, { spec: o.spec, specRev: o.specRev, specState: 'proposed' });
      for (const x of asks.filter((q) => q.status === 'open')) await tx.update('asks', x.id as string, { status: 'cancelled' });
      // The budget is information: nothing stops at it.
      await event(tx, o, env, 'spec.proposed', 'code', { by: 'gate', taken: rule.taken, budget: o.spec.budget ?? null, undo: `kim roadmap plan undo ${o.id} --reason <why>` });
      await assertMilestone(tx, o.id);
      return { outcome: 'proposed' };
    }
    const subject = `spec-gap:${o.specRev}`;
    const same = asks.find((x) => x.subject === subject && x.status === 'open');
    if (same) return { outcome: 'asked', askId: same.id as string };
    // A question for an older `specRev` that is still open is replaced: its items no longer describe the specification, and it is not used.
    for (const x of asks.filter((q) => q.status === 'open')) await tx.update('asks', x.id as string, { status: 'cancelled' });
    const used = usedOf(asks);
    // The question of this `specRev` was answered and the gate still fails: it is never asked again for the same `specRev` (SV3).
    if (used >= SPEC_GAP_QUESTION_LIMIT || asks.some((x) => x.subject === subject && x.status === 'answered')) {
      await requestSplit(tx, env, o, used);
      return { outcome: 'split-requested' };
    }
    const gaps = specGapItems(a.missing, a.risk, o.spec, recommend).map(({ recommend: value, ...i }) => (value === undefined || rule.unusable.includes(i.path) ? i : { ...i, recommend: value }));
    const items: SpecGapItem[] = [...gaps, { path: 'approve', reason: 'approve', recommend: true, why: rule.why }];
    const all = items.every((i) => i.recommend !== undefined);
    const askId = d.ids();
    await tx.insert('asks', {
      id: askId,
      taskId: null,
      kind: 'spec_gap',
      decision: 'spec-gap',
      ownerKind: 'milestone',
      ownerId: o.id,
      items,
      subject,
      question: questionText('spec-gap', { title: o.title, items: items.length - 1 }),
      options: all ? ['accept-recommended'] : [],
      recommend: all ? 'accept-recommended' : null,
      reversible: true,
      status: 'open',
      createdAt: at,
      answeredAt: null,
      answer: null,
      answeredBy: null,
      fromWait: null,
    });
    await event(tx, o, env, 'spec.gap_asked', 'code', { askId, items: items.map((i) => i.path), why: rule.why });
    await assertMilestone(tx, o.id);
    return { outcome: 'asked', askId };
  }

  /** The budget is never a question (question-brief.md): a specification without one keeps the one that was stored (`prior`, with who wrote it), else code takes the recommended one. */
  const withBudget = (spec: SpecT, prior: SpecT | null, recommend: Record<string, unknown> = {}, mayReplace = true): { spec: SpecT; set: boolean } => {
    // A draft does not replace the budget a person wrote, unless it was written from that person's new words.
    if (spec.budget && (mayReplace || prior?.basis?.budget?.source !== 'user')) return { spec, set: false };
    if (prior?.budget) return { spec: { ...spec, budget: prior.budget, ...(prior.basis?.budget ? { basis: { ...spec.basis, budget: prior.basis.budget } } : {}) }, set: false };
    const given = Spec.safeParse({ budget: recommend.budget });
    return { spec: { ...spec, budget: (given.success ? given.data.budget : undefined) ?? { ...SPEC_RECOMMENDED.budget } }, set: true };
  };

  /** SV2: a judgment run wrote a draft. The draft is stored as the milestone's specification (what a model gives is marked `inferred`), then the gate runs. */
  async function draft(tx: Tx, env: Env, a: { ownerId: string; expectSpecRev: number; spec: unknown; recommend: Record<string, unknown> }): Promise<Rejected | ({ ok: true } & Gated)> {
    const o = await owner(tx, a.ownerId);
    if (!o) return { ok: false, reason: 'no-such-milestone' };
    if (o.closed) return { ok: false, reason: 'owner-closed' };
    if (o.specState !== 'draft') return { ok: false, reason: 'owner-not-draft' };
    // A milestone that an import wrote and nobody changed since is not drafted (and so never gets a `proposed` or a `spec_gap` from here).
    if (o.row.importedBy !== null && o.row.importedBy !== undefined) return { ok: false, reason: 'imported' };
    if (o.specRev !== a.expectSpecRev) return { ok: false, reason: 'spec-rev-mismatch' };
    // A milestone that used its questions is to be split, not drafted again; the owner's words are read by one draft first.
    const asks = await gapAsks(tx, o);
    const words = await wordsOf(tx, o, asks);
    if (words === null && (await splitWanted(tx, o, asks))) return { ok: false, reason: 'split-requested' };
    const parsed = Spec.safeParse(a.spec);
    if (!parsed.success) return { ok: false, reason: 'spec-invalid' };
    const budget = withBudget(claimBasis(parsed.data, o.spec, false), o.spec, a.recommend, words !== null);
    const next = budget.spec;
    const changed = !sameSpec(o.spec, next);
    if (changed) {
      o.specRev += 1;
      o.spec = next;
      await tx.update('milestones', o.id, { spec: next, specRev: o.specRev, specState: 'draft', importedBy: null });
    }
    if (budget.set) await event(tx, o, env, 'spec.budget_set', 'code', { budget: next.budget });
    await event(tx, o, env, 'spec.drafted', 'judgment', { changed, ...(words !== null ? { readWords: words.askId } : {}) });
    return { ok: true, ...(await gateEval(tx, env, o.id, a.recommend)) };
  }

  /** SV5: the person's answer. It fills the items, writes the specification (SV1, the values count as the person's), and approves with `approve` or `accept-recommended`. */
  async function answer(tx: Tx, env: Env, req: { askId: string; answer: unknown; actor: string; via?: string }): Promise<Rejected | { ok: true; ownerKind: 'milestone'; ownerId: string; specRev: number; specState: Owner['specState']; outcome: string }> {
    if (actorClass(req.actor) !== 'user') return { ok: false, reason: 'actor-not-allowed' };
    const parsed = SpecGapAnswer.safeParse(req.answer);
    if (!parsed.success) return { ok: false, reason: 'answer-invalid' };
    const ans = parsed.data;
    // The approval is an item of the question like the others, so it may come as the value of that item (`--value approve=false`).
    // Two answers that differ, or one that is not exactly a yes or a no, are no answer.
    const YES_NO = new Map<unknown, boolean>([[true, true], ['true', true], [false, false], ['false', false]]);
    const said = [ans.approve, ans.values?.approve].filter((x) => x !== undefined).map((x) => YES_NO.get(x));
    if (said.some((x) => x === undefined || x !== said[0])) return { ok: false, reason: 'answer-invalid:approve' };
    const yes = said[0];
    const ask = await tx.get('asks', req.askId);
    if (!ask) return { ok: false, reason: 'no-such-ask' };
    if (ask.kind !== 'spec_gap') return { ok: false, reason: 'not-a-spec-gap' };
    if (ask.status !== 'open') return { ok: false, reason: 'ask-not-open' };
    // AI4: the same rule as the answer of any other question, checked here in the transaction that writes the answer.
    const refused = answerRefusal(ask, req.actor);
    if (refused) return { ok: false, reason: refused };
    if (ask.ownerKind !== 'milestone') return { ok: false, reason: 'owner-must-be-milestone' };
    const o = await owner(tx, ask.ownerId as string);
    if (!o) return { ok: false, reason: 'no-such-owner' };
    if (ask.subject !== `spec-gap:${o.specRev}` || o.specState !== 'draft') return { ok: false, reason: 'spec-gap-stale' };
    if (ans.text !== undefined) {
      // SV5w: words alone fill no item and approve nothing. The milestone stays a draft and goes back to the drafting run (J4), which reads them (`wordsOf`).
      // `specRev` goes up although the specification is the same: a draft written before the words is refused by its `expectSpecRev`, and the next draft may ask again.
      o.specRev += 1;
      await tx.update('milestones', o.id, { specRev: o.specRev });
      await tx.update('asks', req.askId, { status: 'answered', answeredAt: stampOf(env), answer: { text: ans.text }, answeredBy: req.actor });
      await event(tx, o, env, 'spec.answered_in_words', req.actor, { askId: req.askId, ...(req.via ? { via: req.via } : {}) });
      return { ok: true, ownerKind: 'milestone', ownerId: o.id, specRev: o.specRev, specState: o.specState, outcome: 'words' };
    }
    let spec: SpecT | null = o.spec;
    const written: string[] = [];
    for (const item of (ask.items ?? []) as SpecGapItem[]) {
      if (item.path === 'approve') continue;
      const value = ans.values?.[item.path] ?? (ans.choice === 'accept-recommended' ? item.recommend : undefined);
      // A no needs no values: the ones that were given are kept.
      if (value === undefined && yes === false) continue;
      if (value === undefined) return { ok: false, reason: `answer-incomplete:${item.path}` };
      const w = setSpecValueAt(spec, item.path, value);
      if (!w) return { ok: false, reason: `answer-path-invalid:${item.path}` };
      spec = w.spec;
      written.push(w.path);
    }
    const budget = withBudget(markUser(spec ?? {}, written), o.spec);
    const next = budget.spec;
    const valid = Spec.safeParse(next);
    if (!valid.success) return { ok: false, reason: 'spec-invalid' };
    const at = stampOf(env);
    const changed = !sameSpec(o.spec, valid.data);
    if (changed) o.specRev += 1;
    o.spec = valid.data;
    await tx.update('milestones', o.id, { spec: valid.data, specRev: o.specRev, specState: 'draft', importedBy: null });
    o.specState = 'draft';
    await tx.update('asks', req.askId, { status: 'answered', answeredAt: at, answer: ans as unknown as Rec, answeredBy: req.actor });
    if (budget.set) await event(tx, o, env, 'spec.budget_set', 'code', { budget: next.budget });
    await event(tx, o, env, 'spec.set', req.actor, { changed, askId: req.askId, ...(req.via ? { via: req.via } : {}) });
    const a = analyse(o);
    let outcome: string;
    if (a.missing.length === 0 && a.risk.length === 0 && yes !== false && (yes === true || ans.choice === 'accept-recommended')) {
      await tx.update('milestones', o.id, { specState: 'approved', importedBy: null });
      o.specState = 'approved';
      await event(tx, o, env, 'spec.approved', req.actor, { by: 'answer', askId: req.askId });
      outcome = 'approved';
    } else if (yes === false || (a.missing.length === 0 && a.risk.length === 0 && !changed)) {
      // The person said no, or was asked for nothing but a yes and gave none: the plan is not taken by code later, and it is not a plan to split. It is a draft that was taken back (SV4u).
      o.specRev += 1;
      await tx.update('milestones', o.id, { specRev: o.specRev });
      await event(tx, o, env, 'spec.taken_back', req.actor, { reason: 'The question about this plan was answered without a yes.' });
      outcome = 'taken-back';
    } else {
      // Values without a word about the approval: the one rule says whether code may take the plan now (SV4) or a reason to ask is left (SV3).
      outcome = (await gateEval(tx, env, o.id)).outcome;
      const now = await owner(tx, o.id);
      if (now) Object.assign(o, { specRev: now.specRev, specState: now.specState });
    }
    await assertMilestone(tx, o.id);
    return { ok: true, ownerKind: 'milestone', ownerId: o.id, specRev: o.specRev, specState: o.specState, outcome };
  }

  /** Closes the open question of a milestone whose plan is no draft any more. */
  async function closeOpen(tx: Tx, id: string): Promise<void> {
    const o = await owner(tx, id);
    for (const x of o ? await gapAsks(tx, o) : []) if (x.status === 'open') await tx.update('asks', x.id as string, { status: 'cancelled' });
  }

  /** The values a question proposes, by path: what code would take in its place. A question for an older `specRev` says nothing about the plan of now. */
  const proposedOf = (o: Owner, ask: Rec): Record<string, unknown> =>
    ask.subject !== `spec-gap:${o.specRev}` ? {} : Object.fromEntries(((ask.items ?? []) as SpecGapItem[]).filter((i) => i.path !== 'approve' && i.recommend !== undefined).map((i) => [i.path, i.recommend]));

  /** SV5x: takes an open question back. The row stays (`cancelled`), the event keeps the reason, and the gate runs at once, so the plan is taken and not asked for again. */
  async function withdraw(tx: Tx, env: Env, a: { askId: string; reason: string; actor: string }): Promise<(Rejected & { why?: PlanAskReason[] }) | { ok: true; askId: string; milestoneId: string; specState: Owner['specState'] }> {
    const ask = await tx.get('asks', a.askId);
    if (!ask) return { ok: false, reason: 'no-such-ask' };
    if (ask.kind !== 'spec_gap' || ask.ownerKind !== 'milestone') return { ok: false, reason: 'not-a-spec-gap' };
    if (ask.status !== 'open') return { ok: false, reason: 'ask-not-open' };
    const o = await owner(tx, ask.ownerId as string);
    if (!o) return { ok: false, reason: 'no-such-owner' };
    const recommend = proposedOf(o, ask);
    const { why } = await planRule(tx, o, recommend);
    if (!o.closed && o.specState === 'draft' && why.length > 0) return { ok: false, reason: 'question-still-needed', why };
    await tx.update('asks', a.askId, { status: 'cancelled' });
    await event(tx, o, env, 'spec.gap_withdrawn', a.actor, { askId: a.askId, reason: a.reason });
    await gateEval(tx, env, o.id, recommend);
    return { ok: true, askId: a.askId, milestoneId: o.id, specState: (await owner(tx, o.id))?.specState ?? o.specState };
  }

  /** SV4u: takes back a plan that code took. `specRev` goes up, as in SV5w, so a draft written before the words is refused. */
  async function undo(tx: Tx, env: Env, a: { milestoneId: string; reason: string; actor: string }): Promise<Rejected | { ok: true; milestoneId: string; specRev: number; specState: Owner['specState'] }> {
    const o = await owner(tx, a.milestoneId);
    if (!o) return { ok: false, reason: 'no-such-milestone' };
    if (o.closed) return { ok: false, reason: 'owner-closed' };
    if (o.specState !== 'proposed') return { ok: false, reason: 'plan-not-proposed' };
    o.specRev += 1;
    await tx.update('milestones', o.id, { specRev: o.specRev, specState: 'draft' });
    await event(tx, o, env, 'spec.taken_back', a.actor, { reason: a.reason });
    return { ok: true, milestoneId: o.id, specRev: o.specRev, specState: 'draft' };
  }

  /** The open questions about a plan with what the rule says now. Read only. */
  async function questions(tx: Tx): Promise<Array<{ askId: string; milestoneId: string; title: string; projectId: string; since: string; verdict: 'take' | 'ask' | 'closed'; why: PlanAskReason[]; taken: string[] }>> {
    const out: Awaited<ReturnType<typeof questions>> = [];
    for (const ask of (await tx.find('asks', { where: { status: 'open', kind: 'spec_gap' }, orderBy: [{ field: 'createdAt' }], limit: 1000 })) as Rec[]) {
      if (ask.ownerKind !== 'milestone') continue;
      const o = await owner(tx, ask.ownerId as string);
      if (!o) continue;
      const over = o.closed || o.specState !== 'draft';
      const rule = over ? { why: [], taken: [] } : await planRule(tx, o, proposedOf(o, ask));
      out.push({ askId: ask.id as string, milestoneId: o.id, title: o.title, projectId: o.project, since: String(ask.createdAt), verdict: over ? 'closed' : rule.why.length > 0 ? 'ask' : 'take', why: rule.why, taken: rule.taken.map((t) => t.path) });
    }
    return out;
  }

  /** The model's proposal to split a milestone that used its questions. It changes nothing but the record: a person decides (G1). */
  async function proposeSplit(tx: Tx, env: Env, a: { ownerId: string; reason: string; parts: unknown[] }): Promise<Rejected | { ok: true }> {
    const o = await owner(tx, a.ownerId);
    if (!o) return { ok: false, reason: 'no-such-milestone' };
    if (o.closed) return { ok: false, reason: 'owner-closed' };
    const asks = await gapAsks(tx, o);
    if (o.specState === 'approved' || asks.some((x) => x.status === 'open') || !(await splitWanted(tx, o, asks))) return { ok: false, reason: 'split-not-requested' };
    await event(tx, o, env, 'spec.split_proposed', 'judgment', { reason: a.reason, parts: a.parts });
    return { ok: true };
  }

  /**
   * The milestones whose specification a judgment run may fill in now (J4): per project the active ones, or the first open one when none is
   * active (so a project imported with many milestones is not asked all at once); draft, not done or dropped, no open question, and either no
   * question for this `specRev` yet and fewer than the limit used, or the limit used and no split proposed for this `specRev`, or the owner's words that no draft has read yet.
   */
  async function drafts(tx: Tx, limit: number): Promise<Array<{ ownerKind: 'milestone'; ownerId: string; title: string; project: string | null; specRev: number; spec: SpecT | null; missing: Array<{ path: string; reason: string }>; risk: string[]; questionsUsed: number; splitRequested: boolean; ownerWords: { askId: string; text: string } | null }>> {
    const out: Awaited<ReturnType<typeof drafts>> = [];
    const consider = async (o: Owner): Promise<void> => {
      if (o.closed || o.specState !== 'draft') return;
      const a = analyse(o);
      const asks = (await gapAsks(tx, o)).filter((x) => x.status !== 'cancelled');
      if (asks.some((x) => x.status === 'open')) return;
      const used = usedOf(asks);
      let splitRequested = false;
      const ownerWords = await wordsOf(tx, o, asks);
      if (ownerWords !== null) {
        // The words are read by one draft, whatever was asked for this `specRev` and however many questions were used.
      } else if (await splitWanted(tx, o, asks)) {
        if (await seenAt(tx, o, 'spec.split_proposed')) return;
        splitRequested = true;
      } else if (asks.some((x) => x.subject === `spec-gap:${o.specRev}`)) return;
      out.push({ ownerKind: 'milestone', ownerId: o.id, title: o.title, project: o.project, specRev: o.specRev, spec: o.spec, missing: a.missing, risk: a.risk, questionsUsed: used, splitRequested, ownerWords });
    };
    for (const p of await tx.find('projects', { limit: 1000 })) {
      // A project that is retired, done or parked is not worked on, and a milestone that an import wrote and nobody changed since (`importedBy`) is not drafted: its text is the old system's.
      if (p.status === 'retired' || p.status === 'done' || p.status === 'parked') continue;
      // The candidates are chosen among all open milestones first; a marked one that is chosen is then skipped (dropping it before the choice would pick another milestone in its place).
      const open = (await tx.find('milestones', { where: { projectId: p.id }, orderBy: [{ field: 'order' }], limit: 1000 })).filter((m) => m.status !== 'done' && m.status !== 'dropped');
      const active = open.filter((m) => m.status === 'active');
      for (const m of active.length > 0 ? active : open.slice(0, 1)) {
        if (m.importedBy !== null && m.importedBy !== undefined) continue;
        const o = await owner(tx, m.id as string);
        if (o) await consider(o);
      }
    }
    // The owner's words come first, so drafts that cannot be made now never keep them out of the limit.
    return [...out.filter((x) => x.ownerWords !== null), ...out.filter((x) => x.ownerWords === null)].slice(0, limit);
  }

  /**
   * SV20: the open `spec_gap` questions that are older than the project setting `specGapStaleDays` (default 3 days), with the ones that already have their `spec_gap.stale`
   * event. Read only.
   */
  async function staleGaps(tx: Tx, nowMs: number): Promise<Array<{ ask: Rec; ownerId: string; ageDays: number; marked: boolean }>> {
    const out: Array<{ ask: Rec; ownerId: string; ageDays: number; marked: boolean }> = [];
    const marked = new Set<string>(((await tx.find('events', { where: { type: 'spec_gap.stale' }, limit: 5000 })) as Rec[]).map((e) => String((e.payload as Rec | null)?.askId ?? '')));
    const stales = new Map<string, number>();
    for (const a of await tx.find('asks', { where: { status: 'open' }, limit: 1000 })) {
      if (a.kind !== 'spec_gap' || a.ownerKind !== 'milestone') continue;
      const ms = await tx.get('milestones', a.ownerId as string);
      const pid = (ms?.projectId as string | undefined) ?? '';
      if (!stales.has(pid)) {
        const days = ((await tx.get('projects', pid))?.settings as Rec | undefined)?.specGapStaleDays;
        stales.set(pid, typeof days === 'number' && days >= 1 ? days : 3);
      }
      const ageMs = nowMs - Date.parse(String(a.createdAt));
      if (Number.isFinite(ageMs) && ageMs > (stales.get(pid) as number) * 86_400_000) out.push({ ask: a, ownerId: a.ownerId as string, ageDays: Math.floor(ageMs / 86_400_000), marked: marked.has(a.id as string) });
    }
    return out;
  }

  /** SV20: one `spec_gap.stale` event per stale question, once. No state moves and the question stays open. */
  async function markStale(tx: Tx, env: Env): Promise<{ marked: number; open: number }> {
    const stale = await staleGaps(tx, env.now);
    let marked = 0;
    for (const s of stale) {
      if (s.marked) continue;
      const o = await owner(tx, s.ownerId);
      if (!o) continue;
      await event(tx, o, env, 'spec_gap.stale', 'code', { askId: s.ask.id, ageDays: s.ageDays });
      marked += 1;
    }
    return { marked, open: stale.length };
  }

  /** Whether a milestone that is not closed has words of the owner that no draft has read, whatever its project's state; null when it is closed. */
  async function unreadWords(tx: Tx, milestoneId: string): Promise<{ askId: string } | null> {
    const o = await owner(tx, milestoneId);
    return !o || o.closed ? null : wordsOf(tx, o, await gapAsks(tx, o));
  }

  return { gateEval, draft, answer, closeOpen, withdraw, undo, questions, proposeSplit, drafts, staleGaps, markStale, unreadWords };
}
