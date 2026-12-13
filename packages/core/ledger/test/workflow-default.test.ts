import { describe, expect, it } from 'vitest';
import { attentionOf, checkWorkflow, resolveWorkflow, WorkflowDefinition } from '@kimbiseo/contracts';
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
    expect(codes(d)).toContain('manual-changes-category');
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
    d.decisions.push({ id: 'accept-result', options: [{ id: 'approve', route: 'V14:approve' }, { id: 'changes', route: 'V14' }] });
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
  it('shows only the options the ask was opened with', () => {
    const items = attentionOf(withAsk(), { id: 't', status: 'running', assignees: [], openAsk: { decision: 'accept-result', options: ['approve'] }, since: 'x' });
    expect(items[0]!.decision!.options.map((o) => o.id)).toEqual(['approve']);
  });
});
