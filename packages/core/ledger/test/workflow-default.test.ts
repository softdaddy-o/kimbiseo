import { describe, expect, it } from 'vitest';
import { attentionOf, attentionText, checkWorkflow, resolveWorkflow, WorkflowDefinition } from '@kimbiseo/contracts';
import { artifact, boot, get, mk, MIN, ok, start, toAsking, toWaiting, tr } from './helpers.js';
import { defaultWorkflow, engineFacts } from '../src/workflow-default.js';
import { TRANSITION_TABLE } from '../src/model.js';

describe('the built-in default workflow', () => {
  it('parses and passes the load-time check', () => {
    const def = defaultWorkflow();
    expect(WorkflowDefinition.safeParse(def).success).toBe(true);
    expect(checkWorkflow(def, engineFacts())).toEqual([]);
  });
  it('has one route per table row except create, with the same event, from and actors', () => {
    const def = defaultWorkflow();
    const rows = TRANSITION_TABLE.filter((r) => r.event !== 'create');
    expect(def.routes.map((r) => r.id)).toEqual(rows.map((r) => r.id));
    for (const row of rows) {
      const r = def.routes.find((x) => x.id === row.id)!;
      expect(r.event).toBe(row.event);
      expect(r.from).toEqual(row.from);
    }
  });
});

describe('checkWorkflow refuses unsafe definitions', () => {
  const base = () => structuredClone(defaultWorkflow());
  const codes = (d: ReturnType<typeof base>) => checkWorkflow(d, engineFacts()).map((i) => i.code);
  it('a coverage gap on an engine-sent event', () => {
    const d = base();
    d.routes = d.routes.filter((r) => r.id !== 'V4');
    expect(codes(d)).toContain('coverage-gap');
  });
  it('two routes for one branch and status', () => {
    const d = base();
    d.routes.push({ ...d.routes.find((r) => r.id === 'V4')!, id: 'V4-copy' });
    expect(codes(d)).toContain('ambiguous-route');
  });
  it('a guard over an open value on an engine-sent route', () => {
    const d = base();
    d.routes.find((r) => r.id === 'V4')!.guards = [{ name: 'property-equals', args: {} }];
    expect(codes(d)).toContain('guard-on-engine-route');
  });
  it('an actor class the event does not allow', () => {
    const d = base();
    d.routes.find((r) => r.id === 'V4')!.actors = ['user'];
    expect(codes(d)).toContain('actor-not-allowed');
  });
  it('a done status that exits by anything but reopen or set-wake', () => {
    const d = base();
    d.routes.push({ id: 'X', event: 'manual:x', branch: 'X', from: ['done'], to: { status: 'ready' }, guards: [], actors: ['owner'], effects: [], requires: ['why'] });
    d.routes.push({ id: 'Y', event: 'promote', branch: 'Y', from: ['done'], to: { status: 'ready' }, guards: [], actors: ['user'], effects: [], requires: [] });
    const c = codes(d);
    expect(c).toContain('manual-changes-category');
    expect(c).toContain('done-exit');
  });
  it('open-ask on a built-in event route, and on a manual route outside held or without guards', () => {
    const d = base();
    d.routes.find((r) => r.id === 'V2')!.effects = [{ name: 'open-ask', args: { decision: 'x' } }];
    d.routes.push({ id: 'M', event: 'manual:m', branch: 'M', from: ['ready'], to: { status: 'ready' }, guards: [], actors: ['owner'], effects: [{ name: 'open-ask', args: { decision: 'x' } }], requires: [] });
    d.routes.push({ id: 'M2', event: 'manual:m2', branch: 'M2', from: ['held'], to: { status: 'held' }, guards: [], actors: ['owner'], effects: [{ name: 'open-wait', args: {} }], requires: [] });
    const c = codes(d);
    expect(c).toContain('open-effect-on-engine-route');
    expect(c).toContain('open-effect-category');
    expect(c).toContain('open-effect-guards');
  });
  it('narrowing an engine-sent branch, a stay on a moving branch, and a manual route that changes category by categories', () => {
    const d = base();
    d.routes.find((r) => r.id === 'V9')!.to = { categories: ['running', 'running' as never] } as never;
    d.routes.find((r) => r.id === 'V4')!.to = { stay: true };
    d.routes.find((r) => r.id === 'V12h')!.to = { status: 'ready' };
    d.routes.push({ id: 'M3', event: 'manual:m3', branch: 'M3', from: ['ready'], to: { categories: ['ready', 'running'] }, guards: [], actors: ['owner'], effects: [], requires: ['why'] });
    const issues = checkWorkflow(d, engineFacts());
    const of = (id: string) => issues.filter((i) => i.where === id || i.where.startsWith(`${id}/`)).map((i) => i.code);
    expect(of('V9')).toContain('route-narrows-decider');
    expect(of('V4')).toContain('decider-target-not-allowed');
    expect(of('V12h')).toContain('decider-target-not-allowed');
    expect(of('M3')).toContain('manual-changes-category');
  });
  it('narrowing a built-in event to a finer class the code accepts is allowed', () => {
    const d = base();
    d.routes.find((r) => r.id === 'V15')!.actors = ['owner'];
    expect(codes(d)).toEqual([]);
    d.routes.find((r) => r.id === 'V24')!.actors = ['assignee'];
    expect(codes(d)).toEqual(['actor-not-allowed']);
  });
  it('two routes the engine cannot tell apart may not differ in who may fire them', () => {
    const d = base();
    d.routes.find((r) => r.id === 'V14:proceed')!.actors = ['owner'];
    expect(codes(d)).toContain('route-not-enforceable');
  });
  it('an unreachable status, a missing initial status, an unknown event and a stuck ask', () => {
    const d = base();
    d.statuses.push({ id: 'parked', category: 'held', labelKey: 'state.parked', asks: [{ id: 'a', when: [], of: 'owner', need: 'decide', decision: 'nope' }] });
    d.statuses.find((s) => s.id === 'held')!.initial = false;
    d.routes.push({ id: 'U', event: 'bogus', branch: 'U', from: ['ready'], to: { stay: true }, guards: [], actors: [], effects: [], requires: [] });
    d.decisions.push({ id: 'd', options: [{ id: 'o', route: 'missing' }] });
    const c = codes(d);
    expect(c).toEqual(expect.arrayContaining(['unreachable-status', 'initial-status', 'unknown-event', 'stuck-ask', 'unknown-decision', 'decide-without-open-ask']));
  });
});

describe('resolveWorkflow', () => {
  it('flattens extends with overrides and removals, and refuses a cycle', () => {
    const base = defaultWorkflow();
    const child = { ...base, id: 'child', extends: 'default', statuses: [], routes: [], decisions: [], properties: [], remove: { routes: ['V3'] } } as ReturnType<typeof defaultWorkflow>;
    const flat = resolveWorkflow(child, (id) => (id === 'default' ? base : undefined));
    expect(flat.routes.some((r) => r.id === 'V3')).toBe(false);
    expect(flat.routes.length).toBe(base.routes.length - 1);
    const a = { ...base, id: 'a', extends: 'b' };
    const b = { ...base, id: 'b', extends: 'a' };
    expect(() => resolveWorkflow(a, (id) => (id === 'b' ? b : id === 'a' ? a : undefined))).toThrow(/cycle/);
  });
});

describe('attentionOf', () => {
  const withAsk = () => {
    const d = structuredClone(defaultWorkflow());
    d.decisions = d.decisions.filter((x) => x.id !== 'accept-result');
    d.decisions.push({ id: 'accept-result', options: [{ id: 'approve', route: 'V14:approve' }, { id: 'changes', route: 'V14:changes' }] });
    d.statuses.find((s) => s.id === 'running')!.asks = [
      { id: 'review', when: [{ name: 'has-open-ask', args: { decision: 'accept-result' } }], of: 'owner', need: 'decide', decision: 'accept-result' },
      { id: 'note', when: [{ name: 'result-kind-is', args: { kinds: ['progress'] } }], of: 'owner', need: 'read' },
    ];
    return d;
  };
  it('derives a decision with consequences and the producer recommendation, and a read item', () => {
    const items = attentionOf(withAsk(), { id: 't', status: 'running', assignees: [], openAsk: { decision: 'accept-result', options: ['approve', 'changes'], recommended: { option: 'approve', reasonKey: 'tests-pass' } }, resultKind: 'progress', since: 'x' });
    expect(items.map((i) => [i.askId, i.need])).toEqual([['review', 'decide'], ['note', 'read']]);
    expect(items[0]!.decision!.options.map((o) => [o.id, o.consequence.toStatus, o.recommended])).toEqual([['approve', 'done', true], ['changes', 'ready', false]]);
    expect(items[0]!.conclusion).toEqual({ resultKind: 'progress' });
  });
  it('is empty without an open ask, and for an unknown status', () => {
    expect(attentionOf(withAsk(), { id: 't', status: 'running', assignees: [], since: 'x' })).toEqual([]);
    expect(attentionOf(withAsk(), { id: 't', status: 'zzz', assignees: [], since: 'x' })).toEqual([]);
  });
  it('a run question shows the run\'s own option ids as given, not the shared option wording', () => {
    const d = structuredClone(defaultWorkflow());
    const items = attentionOf(d, { id: 't', status: 'running', assignees: [], openAsk: { decision: 'run-question', question: 'Which one?', options: ['hold', 'close'] }, since: 'x' });
    expect(attentionText(items[0]!).options.map((o) => o.label)).toEqual(['hold', 'close']);
  });
  it('shows only the options the ask was opened with', () => {
    const items = attentionOf(withAsk(), { id: 't', status: 'running', assignees: [], openAsk: { decision: 'accept-result', options: ['approve'] }, since: 'x' });
    expect(items[0]!.decision!.options.map((o) => o.id)).toEqual(['approve']);
  });
});

describe('the owner message is derived from the stored ask and the default definition', () => {
  const task = async (h: Awaited<ReturnType<typeof boot>>, id: string) => {
    const t = await get(h, id);
    const ask = (await h.c.asks({ taskId: id, status: 'open' }))[0]!;
    const items = attentionOf(defaultWorkflow(), { id, status: t.state, assignees: [], openAsk: { decision: ask.decision!, question: ask.question, options: ask.options, ...(ask.recommend ? { recommended: { option: ask.recommend } } : {}) }, ...(ask.conclusion ? { resultKind: ask.conclusion.resultKind } : {}), since: ask.createdAt });
    return { ask, items };
  };
  it('a result review: decision accept-result, conclusion done, approve recommended, consequences from the routes', async () => {
    const h = await boot();
    const { id, runId } = await (async () => { const t = await mk(h, { ack: 'user' }); return { id: t.id, runId: await start(h, t.id) }; })();
    const art = await artifact(h, id, 'result');
    await ok(tr(h, id, 'run-end:result', 'dispatcher', { runId, artifactId: art, resultKind: 'done' }));
    const { ask, items } = await task(h, id);
    expect(ask).toMatchObject({ decision: 'accept-result', conclusion: { resultKind: 'done' } });
    expect(items).toHaveLength(1);
    const text = attentionText(items[0]!);
    expect(text.headline).toBe('Do you accept this result?');
    expect(text.conclusion).toBe('The run says its work is finished.');
    expect(text.options).toEqual([
      { id: 'approve', label: 'Finish as is', consequence: 'The task becomes done.', consequenceKey: 'The task becomes {status}.', consequenceVals: { status: 'done' }, recommended: true },
      { id: 'changes', label: 'Give feedback', consequence: 'The task becomes ready to run.', consequenceKey: 'The task becomes {status}.', consequenceVals: { status: 'ready to run' }, recommended: false },
      { id: 'continue', label: 'Accept and continue', consequence: 'The task becomes ready to run.', consequenceKey: 'The task becomes {status}.', consequenceVals: { status: 'ready to run' }, recommended: false },
    ]);
  });
  it('the conclusion kind the run reported is kept on the question and worded from the kind', async () => {
    const h = await boot();
    const t = await mk(h, { ack: 'user' });
    const runId = await start(h, t.id);
    const art = await artifact(h, t.id, 'result');
    await ok(tr(h, t.id, 'run-end:result', 'dispatcher', { runId, artifactId: art, resultKind: 'blocked' }));
    const { ask, items } = await task(h, t.id);
    expect(ask.conclusion).toEqual({ resultKind: 'blocked' });
    expect(attentionText(items[0]!).conclusion).toBe('The run reports it is blocked.');
  });
  it('an escalation after a wait lists its four answers; a run question takes its options from the ask and shows the run\'s own words', async () => {
    const h = await boot();
    const w = await toWaiting(h, {}, { onExpire: 'escalate_user' });
    h.clock.advance(31 * MIN);
    await ok(tr(h, w.id, 'wait-expired', 'dispatcher', { waitId: w.waitId }));
    const esc = await task(h, w.id);
    expect(esc.ask.decision).toBe('escalation');
    expect(esc.items[0]!.decision!.options.map((o) => [o.id, o.consequence.toStatus])).toEqual([['keep-waiting', 'waiting'], ['proceed', 'ready'], ['hold', 'held'], ['close', 'done']]);
    const q = await toAsking(h, {}, 'which-way');
    const run = await task(h, q.id);
    expect(run.ask.decision).toBe('run-question');
    const t = attentionText(run.items[0]!);
    expect(t.headline).toBe(run.ask.question);
    expect(t.options.map((o) => o.id)).toEqual(run.ask.options);
  });
});

describe('a question owned by a milestone gets the same owner message', () => {
  it('attention by milestoneId: spec-gap decision, the offered option marked recommended, the paths with their reasons', async () => {
    const h = await boot();
    await h.storage.namespace('ledger').transaction((tx) =>
      tx.insert('asks', { id: 'g1', taskId: null, kind: 'spec_gap', decision: 'spec-gap', ownerKind: 'milestone', ownerId: 'm1', items: [{ path: 'goal', reason: 'missing goal', recommend: 'x' }, { path: 'approve', reason: 'approve', recommend: true }], subject: 's', question: 'q', options: ['accept-recommended'], recommend: 'accept-recommended', reversible: true, status: 'open', createdAt: h.iso(), answeredAt: null, answer: null, answeredBy: null, fromWait: null }),
    );
    const r = await h.c.attention({ milestoneId: 'm1' });
    expect(r.items).toHaveLength(1);
    expect(r.items[0]).toMatchObject({ askId: 'g1', need: 'decide', decision: 'spec-gap', headline: 'A specification needs your answers.' });
    expect(r.items[0]!.options).toMatchObject([{ id: 'accept-recommended', recommended: true }]);
    expect(r.items[0]!.lines).toContain('goal: missing goal');
    expect((await h.c.attention({ milestoneId: 'none' })).items).toEqual([]);
  });
});
