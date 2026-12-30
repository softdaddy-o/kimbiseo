// No page shows a stored value as it is stored: the id of a person, a state name of the ledger, a time in UTC. Every page is drawn from data that holds each kind of them, with a
// dictionary that marks every translated text; what is left outside the marks is data. A Latin word there that is no name of the fixture is a stored value that slipped through.
// @ts-expect-error jsdom ships no types here
import { JSDOM, VirtualConsole } from 'jsdom';
import { afterEach, describe, expect, it } from 'vitest';
import {
  ACTION_KIND_NAMES, ActionItem, AccountStatus, ArtifactKind, DecisionState, DirectiveState, HealthLevel, MilestoneView, ProjectStatus, RequestOp, RunOutcomeKind, RunStatus, RunStep, TargetRef, TaskState, ThreadKind, WaitKind, WindowStatus,
  ownerCardOfAsk, ownerCardOfChange, ownerCardOfDecision, ownerCardOfItem, ownerCardOfReview, ownerCardOfSpecGap, DecisionMeta,
  stateLabel,
} from '@kimbiseo/contracts';
import { chatPageHtml } from '../src/chat-page.js';
import { webStringUses } from './web-string-uses.js';
import { runInNewContext } from 'node:vm';
import { WORDS_SCRIPT } from '../src/web/words.js';

const ctx: any = {};
runInNewContext(WORDS_SCRIPT, { window: ctx, globalThis: ctx });
const WORDS = ctx.KimWords.WORDS as Record<string, Record<string, string>>;
const plain = ctx.KimWords.make((k: string, v: Record<string, unknown> = {}) => k.replace(/\{(\w+)\}/g, (_m: string, n: string) => String(v[n])));

describe('the words of stored values', () => {
  const shape = (s: any, key: string): any => { let f = s.shape[key]; while (f.options === undefined && f.unwrap) f = f.unwrap(); return f; };
  const sets: Record<string, readonly string[]> = {
    task: TaskState.options, project: ProjectStatus.options, milestone: shape(MilestoneView, 'status').options, decision: DecisionState.options, act: ACTION_KIND_NAMES, due: shape(ActionItem, 'onDue').options, target: shape(TargetRef, 'type').options,
    file: ArtifactKind.options, entry: ThreadKind.options, op: RequestOp.options, run: RunStatus.options, outcome: RunOutcomeKind.options, step: RunStep.options, wait: WaitKind.options, level: HealthLevel.options, directive: DirectiveState.options,
    account: shape(AccountStatus, 'status').options, measure: shape(WindowStatus, 'state').options,
  };
  for (const [set, values] of Object.entries(sets)) it(`${set}: every value of the contract has a word`, () => {
    expect(values.length).toBeGreaterThan(1);
    expect(values.filter((v) => !Object.hasOwn(WORDS[set]!, v))).toEqual([]);
  });

  it('a person is a name or a role, never the stored form', () => {
    const guid = '0f8fad5b-d9cb-469f-a165-70867728950e';
    expect(['user', 'owner', 'person:owner', 'coordinator:' + guid, 'person:coordinator', 'person:Mina', 'person:*', 'session:' + guid, 'declared:' + guid, guid, 'worker:01MABMM3VDHNNM72KTS3AGQCNG', 'llm:codex', 'dispatcher', 'kimbiseo:auto', 'import:song', 'unknown', 'task:7', '', null, 'Kim'].map(plain.person))
      .toEqual(['Owner', 'Owner', 'Owner', 'Coordinator', 'Coordinator', 'Mina', 'Anyone', 'Session 0f8fad5b', 'Session 0f8fad5b', 'Session 0f8fad5b', 'Worker', 'codex', 'KimBiseo', 'KimBiseo', 'Taken over from older records', 'Not known who', 'Task #7', '-', '-', 'Kim']);
  });

  it('a time is told where the reader is', () => {
    const d = new Date(2026, 11, 29, 9, 5);
    expect([plain.full(d.toISOString()), plain.day(d.toISOString()), plain.full('no time'), plain.full(null)]).toEqual(['2026-12-29 09:05', '2026-12-29', '', '']);
  });

  it('only words.ts formats a time: no other part of the page script does', () => {
    const page = [...chatPageHtml('n', 2, 1, {}).matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/g)].map((m) => m[1]!).filter((s) => s.trim() !== WORDS_SCRIPT.trim()).join('\n');
    const lines = page.split('\n').filter((l) => /toLocale\w*String|\.get(UTC)?(Hours|Minutes|Date|Month|FullYear)\(|toISOString|\.title = iso|slice\(0, 1[069]\)/.test(l));
    expect(lines.filter((l) => !l.includes('function isoOf(v)'))).toEqual([]); // isoOf compares times, it shows none
  });
});

const GUID = '0f8fad5b-d9cb-469f-a165-70867728950e';
const AT = '2026-12-12T15:04:05.000Z';
const L = (...rows: unknown[]) => ({ total: rows.length, rows });
/** The names of the fixture: data, not words; the written texts of the fixture are in Greek letters. Everything else in Latin letters must come from the dictionary. */
const NAMES = /P-1\/M\d|P-1|0f8fad5b|report:1\/a\.md|files\/x|PC-2|CL 7|claude|model-x|pc\.editor|sig\.one|5h|GiB|KB|\bms\b|\bms,|acc|\bvia\b|srv|a\.md|\bmd\b|\btxt\b|run-000001|--value \S+|ref\/x|abcdef12|https:\/\/x\.invalid\/\d/g;

const item = (id: string, over: Record<string, unknown> = {}) => ({
  id, kind: 'decide', actors: ['person:owner', 'session:' + GUID], taskId: '1', title: 'θεψα', targets: [{ type: 'report', ref: 'files/x' }, { type: 'change', ref: 'CL 7' }], input: { type: 'none' }, since: AT, priority: 1,
  origin: { source: 'ask', askId: id.slice(4), askKind: 'decision', ownerKind: 'task', ownerId: '1', question: 'δαγα', options: [] }, dueAt: AT, onDue: 'default', defaultOption: null, reversible: false, brief: null, ...over,
});
const askOf = (id: string, kind: string, over: Record<string, unknown> = {}) => ({ id, kind, question: 'δαγα', options: [] as string[], recommend: null, createdAt: AT, ...over });
const optionTexts = [{ id: 'approve', label: 'Finish as is', consequence: 'The task becomes done.', consequenceKey: 'The task becomes {status}.', consequenceVals: { status: 'done' } }];
const decisionMeta = (over: Record<string, unknown> = {}) => ({ v: 1, by: 'coordinator:' + GUID, state: 'open', question: 'δαγα', context: 'τκζα', options: [{ id: 'A', label: 'σγαα', pros: ['πνοα'], cons: ['ιμδα'] }, { id: 'B', label: 'φωπα', pros: [], cons: [] }], recommend: 'A', recommendWhy: 'οζκα', reversible: true, chosen: null, note: null, decidedBy: null, decidedAt: null, closedAt: null, ...over });
const brief = (over: Record<string, unknown>) => ({ gaps: [], brief: null, rereadSince: null, ...over });
const ITEMS = [
  item('ask:n', { kind: 'read', origin: { source: 'ask', askId: 'n', askKind: 'notice', ownerKind: 'task', ownerId: '1', question: 'ρυυα', options: ['seen'] } }),
  item('ask:rv', { kind: 'review' }), item('ask:sg', { kind: 'answer' }), item('ask:act', { kind: 'act' }), item('ask:hb'), item('ask:hb2'),
  item('change:7', { kind: 'submit', origin: { source: 'change', ref: 'CL 7', description: 'ηχσα', registeredAt: AT } }),
  item('request:1', { kind: 'request', onDue: 'cancel', origin: { source: 'request', requestId: '1', op: 'milestone.add', by: 'worker:01MABMM3VDHNNM72KTS3AGQCNG', target: 'P-1' } }),
  item('work:1', { kind: 'work', onDue: 'escalate', origin: { source: 'task', taskId: '1', state: 'ready' } }),
  item('decision:d', { origin: { source: 'decision', decisionId: 'd', by: 'session:' + GUID, question: 'δαγα', options: [{ id: 'A', label: 'σγαα' }], recommend: 'A' } }),
  item('feedback:f', { kind: 'feedback', input: { type: 'none' }, origin: { source: 'feedback', feedbackId: 'f', by: 'session:' + GUID, title: 'μιτα', items: 2, written: 1, drafts: 1 } }),
];
const FEEDBACK = (state: string) => ({ id: state, taskId: '1', at: AT, turn: state === 'open' ? 'owner' : null, items: 2, written: 1, drafts: 1, request: { v: 1, by: 'session:' + GUID, state, title: 'μιτα', intro: 'τκζα', closedAt: AT, closedBy: 'user', closeReason: null,
  items: [{ id: '1', title: 'σγαα', summary: 'δαγα', link: 'https://x.invalid/1', questions: ['οζκα'], draft: 'χηφα', draftAt: AT, rev: 2, texts: [{ text: 'χηφα', at: AT }] }, { id: '2', title: 'φωπα', summary: null, link: null, questions: [], draft: null, draftAt: null, rev: 0, texts: [] }] } });
const CARDS = {
  'ask:n': ownerCardOfAsk(ITEMS[0] as any, askOf('n', 'notice', { options: ['seen'] }) as any),
  'ask:rv': ownerCardOfReview(ITEMS[1] as any, askOf('rv', 'result_review', { options: ['approve'], recommend: 'approve' }) as any, null, ['2', '3'], optionTexts, [{ state: 'fetched', sha: 'abcdef12', ref: 'ref/x', reasons: [] }, { state: 'rejected', sha: null, ref: null, reasons: ['οζκα'] }, { state: 'unknown', sha: null, ref: 'ref/x', reasons: ['οζκα'] }]),
  'ask:sg': ownerCardOfSpecGap(ITEMS[2] as any, askOf('sg', 'spec_gap', { items: [{ path: 'P-1', reason: 'empty' }, { path: 'P-1', reason: 'tbd', recommend: 3 }, { path: 'P-1', reason: 'approve', recommend: true, why: ['irreversible', 'missing'] }] }) as any),
  'ask:act': ownerCardOfAsk(ITEMS[3] as any, askOf('act', 'user_action', { options: ['ξψεα'], recommend: 'ξψεα' }) as any),
  'ask:hb': ownerCardOfItem({ ...ITEMS[4], brief: brief({ gaps: ['unread'] }) } as any, { ask: askOf('hb', 'decision') as any }),
  'ask:hb2': ownerCardOfItem({ ...ITEMS[5], brief: brief({ gaps: ['machine-word'], brief: { state: 'ready', what: 'νπωα', options: [], recommend: 'A', recommendWhy: 'οζκα', checks: [], searched: [], at: AT } }) } as any, { ask: askOf('hb2', 'decision') as any }),
  'change:7': ownerCardOfChange(ITEMS[6] as any, { ref: 'CL 7', description: 'ηχσα' }),
  'decision:d': ownerCardOfDecision('d', DecisionMeta.parse(decisionMeta())),
};
/** The label of a wait with a part of every kind, and of a hold by everyone who can decide, with and without a reason: as the ledger makes them. */
const WAITS = [{ kind: 'time', on: { at: AT } }, { kind: 'task', on: { mode: 'all' } }, { kind: 'lease', on: {} }, { kind: 'lease', on: {}, label: 'νπωα' }, { kind: 'vcs', on: { conflicts: [] } }, { kind: 'vcs', on: { conflicts: [{ resource: { type: 'path', id: 'νπωα' }, holderTask: '7' }] } },
  { kind: 'judgment', on: {} }, { kind: 'external', on: {} }, { kind: 'external', on: { source: 'νπωα' } }, { kind: 'file', on: { path: 'νπωα' } }, { kind: 'composite', on: { mode: 'any', parts: [{ kind: 'judgment', on: {} }, { kind: 'composite', on: {} }] } }];
const HOLDS = [null, { decider: 'owner', reason: 'οζκα' }, { decider: 'person:νινα', reason: 'οζκα' }, { decider: 'session:' + GUID, reason: '' }];
const LABELS = [{ taskId: '4', ...stateLabel({ task: { state: 'waiting', blockedBy: ['5', '6'] }, openWait: { kind: 'composite', on: { mode: 'all', parts: WAITS } }, hold: null }) },
  ...HOLDS.map((hold, i) => ({ taskId: i ? String(i + 19) : '5', ...stateLabel({ task: { state: 'held', blockedBy: [] }, openWait: null, hold }) }))];
const run = (over: Record<string, unknown>) => ({ id: 'run-000001', taskId: '1', kind: 'external', status: 'running', outcome: null, provider: 'claude', model: 'model-x', account: 'acc', machine: 'PC-2', step: 'collecting', startedAt: AT, reservedAt: AT, heartbeatAt: AT, pendingCancel: true, linkState: 'unreachable', claimedBy: 'declared:' + GUID, workerKind: 'session', workerId: null, result: null, ...over });
const task = (id: string, state: string) => ({ id, title: 'μιτα', state, project: 'P-1', priority: 3, updatedAt: AT, createdAt: AT, wakeAt: AT, wakeEverySec: null, wakeNote: null, body: { description: 'ηχσα' }, milestone: 'P-1/M1' });
const row = (over: Record<string, unknown>) => ({ taskId: '1', title: 'μιτα', ...over });
const PROGRESS = {
  schema: 'kim.report.progress/2', at: AT, partial: true, warnings: [],
  now: { runs: L(row({ runId: 'r1', kind: 'external', worker: { kind: 'session', id: 'declared:' + GUID, actor: 'session:' + GUID }, machine: 'PC-2', since: AT, overdue: true }), row({ runId: 'r2', kind: 'external', worker: { kind: 'person', id: 'person:owner', actor: 'person:owner' }, machine: null, since: AT, overdue: false })), empty: null },
  next: {
    queue: L(row({ priority: 1, status: 'external', assignees: ['person:owner', 'session:*'], noEligibleReviewer: true }), row({ priority: 1, status: 'skipped', reason: 'machine-full', since: AT }), row({ priority: 1, status: 'not-due', notBefore: AT }), row({ priority: 1, status: 'next' })),
    wakes: L(row({ wakeAt: AT, everySec: 60, effect: 'resume', external: true })), waits: L(...['judgment', 'time', 'external'].map((kind, i) => row({ kind, label: 'νπωα', until: AT, escalateAfter: AT, onExpire: ['judgment', 'recheck_extend', 'fail'][i] }))),
  },
  owner: { submit: L({ change: 'CL 7', description: 'ηχσα', taskId: '1', link: 'https://x.invalid/7' }), review: L(row({ summary: 'εθθα', since: AT })), decide: L(row({ question: 'δαγα' })), act: L(row({ question: 'δαγα' })) },
  blocked: L(row({ reason: 'The machine is at its limit of live runs.', since: AT, next: { code: 'judgment-at', at: AT } }), row({ reason: 'Held by the system.', since: AT, next: { code: 'owner-resume', at: null } })),
  held: { total: 5, groups: ['import', 'owner', 'coordinator', 'session', 'system'].map((heldBy) => ({ heldBy, count: 1 })), rows: L(...['import', 'owner', 'coordinator', 'session', 'system', 'worker'].map((heldBy) => row({ heldBy, by: 'worker:1', reason: 'οζκα', heldAt: AT }))) },
  projects: L({ id: 'P-1', title: 'αδμα', milestones: { done: 1, total: 2 }, current: { id: 'P-1/M1', title: 'υρλα', status: 'pending' }, next: null, running: L({ id: '1', title: 'μιτα', state: 'running', priority: 1 }), candidates: L({ id: '1', title: 'μιτα', state: 'backlog', priority: 1 }),
    blocked: L({ id: '1', title: 'μιτα', state: 'waiting', priority: 1, why: 'owner', askKind: 'decision' }, ...LABELS.map((l) => ({ id: l.taskId, title: 'μιτα', state: l.state, priority: 1, why: 'held', words: l.words }))), recent: L({ taskId: '1', text: 'χηφα', kind: 'comment', by: 'unknown', at: AT }) }),
  projectProgress: L(...[...ProjectStatus.options, 'none'].map((status, i) => ({ id: i ? 'P-1' : null, title: 'αδμα', status, group: '-', rank: i || null, milestones: { done: 1, total: 2 }, current: { title: 'υρλα' }, counts: { backlog: 1, ready: 1, running: 1, waiting: 1, held: 1, done: 1 }, top: L({ taskId: '1', title: 'μιτα', state: 'waiting', stateLabel: 'Question open' }, { taskId: '1', title: 'μιτα', state: 'held', stateLabel: null }) }))),
  machines: [{ id: 'PC-2', disks: [{ drive: 'D', freeGiB: 3, level: 'red', sampledAt: AT, note: null }, { drive: 'E', freeGiB: null, level: 'unknown', sampledAt: null, note: null }], resources: L({ id: 'pc.editor', kind: 'app-editor', present: true, available: false, busyReason: 'βλρα', observedAt: AT }),
    held: L({ leaseId: '11', resourceId: 'pc.editor', holder: GUID, title: 'μιτα', worker: { kind: 'session', id: GUID, actor: 'session:' + GUID }, overdue: true, dueAt: AT }), queued: L({ leaseId: '12', resourceId: 'pc.editor', holder: 'task:7', title: 'μιτα', requestedAt: AT, blockedReason: null, etaMin: 3 }) }],
};
const AWAY = {
  schema: 'kim.report.away/1', at: AT, partial: true, warnings: [], since: { at: AT, basis: 'last-input' }, machines: PROGRESS.machines,
  decisions: L({ at: AT, kind: 'decision', by: 'coordinator:' + GUID, title: 'μιτα', taskId: '1', text: 'χηφα' }), done: L({ id: '1', title: 'μιτα', state: 'done', doneAt: AT, rule: 'V9', actor: 'dispatcher', result: null }),
  owner: { submit: L({ ref: 'CL 7', description: 'ηχσα', title: 'μιτα', new: true }), decide: L(row({ question: 'δαγα', new: true })), act: L(), review: L() }, running: L({ id: '1', title: 'μιτα', state: 'running', startedAt: AT, startedInWindow: true }),
  stalled: L(...[{ reason: 'no-run' }, { reason: 'silent', silentMin: 4 }, { reason: 'held', heldFrom: 'ready', note: 'λβξα' }, { reason: 'x', row: 'vanished', taskId: '1', runId: '2', ageSec: 5 }].map((x) => ({ id: '1', title: 'μιτα', state: 'held', ...x }))),
  waiting: L({ id: '1', title: 'μιτα', state: 'waiting', waits: [{ kind: 'lease', label: 'νπωα', until: AT }] }), problems: L({ level: 'yellow', id: 'sig.one', value: null, unit: '%', note: null }),
};
const OVERVIEW = {
  schema: 'kim.overview/1', at: AT, view: 'all', ready: true, partial: true, rowsLeftOut: false, unknownRoadmaps: true, activityRead: true, notShown: ['work-without-roadmap'],
  warnings: ['ledger.todo', 'ledger.tasks', 'ledger.projects', 'ledger.milestones', 'resources.machines', 'ledger.thread', 'ledger.stateLabels'].map((source) => ({ source, message: 'x' })),
  decide: ACTION_KIND_NAMES.map((kind, i) => ({ id: 'ask:n', kind, fixed: ['plan', 'values', 'result', 'wait', null][i % 5], question: i % 2 ? null : 'δαγα', title: 'μιτα', taskId: '1', project: { id: 'P-1', title: 'αδμα' }, since: AT, dueAt: i ? AT : null, overdue: i === 1 })),
  roadmaps: [true, false, null].map((running, i) => ({ id: 'P-1', title: 'αδμα', steps: { done: 1, total: 2 }, current: i === 1 ? null : { id: 'P-1/M1', title: 'υρλα' }, running, quiet: i === 1, latest: i ? null : { taskId: '1', title: 'μιτα', at: AT, line: 'χηφα' }, stopped: LABELS.map((l) => ({ taskId: l.taskId, title: 'μιτα', words: l.words, text: l.text })), changedAt: AT, side: i ? 'company' : 'unknown' })),
  machines: [{ id: 'PC-2', waiting: 2, more: true, uses: [{ taskId: '1', title: 'μιτα', holder: 'worker:' + GUID, resources: ['PC-2'], until: AT, overdue: true }, { taskId: null, title: null, holder: 'session:' + GUID, resources: ['pc.editor'], until: null, overdue: false }] }, { id: 'PC-2', waiting: 0, more: false, uses: [] }],
};
const REPORT = { id: 'a1', taskId: '1', runId: null, kind: 'report', path: 'report:1/a.md', registeredAt: AT, meta: { title: 'γσχα', format: 'md', bytes: 2048, modifiedAt: AT } };
const ANSWERS: Record<string, unknown> = {
  'ledger.asks': [{ ...askOf('q', 'decision', { options: ['σγαα', 'φωπα'], recommend: 'σγαα' }), taskId: '1', decision: null, status: 'open', subject: 's' }, { ...askOf('rv', 'result_review', { options: ['approve', 'changes'] }), taskId: '1', decision: 'accept-result', status: 'open', subject: 'result-review:run-000001' }, { ...askOf('fr', 'direction'), taskId: '1', decision: 'escalation', status: 'open', subject: 's' }],
  'ledger.attention': { items: [{ askId: 'fr', headline: 'A wait ran out. What should happen with the task?', conclusion: 'The run reports progress.' }] },
  'ledger.find': (r: any) => (r.states?.includes('done') ? [task('9', 'done')] : [...['backlog', 'ready', 'running', 'waiting', 'held'].map((s, i) => task(String(i + 1), s)), ...HOLDS.slice(1).map((_h, i) => task(String(i + 20), 'held'))]),
  'ledger.get': { ...task('1', 'waiting'), body: { description: `Purpose: 1\nOrigin: coordinator:${GUID} · 2026-12-12 · inbox:01MAM1WHWRZZDSHGRKM1TZVDMS · related #5\nRequest: 2` } }, 'ledger.todo': ITEMS, 'ledger.threadPage': { rows: [{ seq: 1, by: 'person:owner', at: AT, kind: 'comment', text: 'χηφα' }, { seq: 2, by: 'dispatcher', at: AT, kind: 'system', text: 'χηφα' }], total: 9, older: 3, newer: 4 },
  'ledger.artifactsList': [REPORT, { ...REPORT, id: 'a2' }, { id: 'a3', taskId: '1', runId: null, kind: 'evidence', path: 'files/x', registeredAt: AT, meta: {} }, { id: 'a4', taskId: '1', runId: null, kind: 'media', path: 'files/x', registeredAt: AT, meta: { title: 'κτια', name: 'x', mime: 'image/png', bytes: 5000, state: 'stored', capturedBy: 'session:' + GUID } }],
  'ledger.artifactsGet': { id: 'd', taskId: '1', kind: 'decision', meta: decisionMeta() }, 'ledger.stateLabels': LABELS, 'ledger.submitRequests': [{ ref: 'CL 7', taskId: '1', description: 'ηχσα', checks: { reviewedBy: 'llm:' } }],
  'ledger.recentExchanges': [{ text: 'χηφα', assistant: 'ψξβα', outcome: { status: 'routed', taskId: '1' } }], 'ledger.inbox': [], 'ledger.counts': { rows: [{ project: 'P-1', state: 'ready', n: 1 }] },
  'ledger.projects': ProjectStatus.options.map((status) => ({ id: 'P-1', title: 'αδμα', status, goal: { text: 'χηφα', group: 'ζονα', tags: [], order: 1 }, settings: {} })),
  'ledger.milestones': ['pending', 'active', 'done', 'dropped'].map((status, i) => ({ id: 'P-1/M' + (i + 1), projectId: 'P-1', order: i, status, goal: { title: 'υρλα', goal: 'χηφα', deliverable: 'χηφα', success: 'χηφα' }, dependsOn: i ? ['P-1/M1'] : [] })),
  'sessions.active': [run({}), run({ taskId: '3', workerKind: 'person', workerId: 'person:owner' })], 'sessions.byTask': [run({ status: 'ended', outcome: 'policy' }), run({ status: 'lost' })], 'sessions.pendingLandings': [{ runId: 'r', state: 'fetched', sha: 'abcdef12', ref: 'ref/x', reasons: [] }],
  'ledger.feedback': (r: any) => FEEDBACK(r.id),
  'server.ownerCards': { cards: CARDS, notes: [] }, 'server.reportProgress': PROGRESS, 'server.reportAway': AWAY, 'server.overview': OVERVIEW,
  'server.reportDocument': { ok: true, taskId: '1', artifactId: 'a1', title: 'γσχα', name: 'a.md', format: 'txt', bytes: 2048, text: 'χηφα', hashOk: false, registeredAt: AT, by: 'coordinator:' + GUID },
  'server.info': { pid: 42, version: '0.0.0', startedAt: AT, rounds: 5, roundErrors: 0, lastRoundMs: 100, roundP95Ms: 200, draining: true },
  'dispatcher.status': { activeRuns: 1, ready: 2, running: 3, inconsistencies: [{ row: 'S2-unapplied', taskId: '9', runId: null, ageSec: 12.4, assignmentId: null }] },
  'dispatcher.placement': { providers: [{ id: 'claude', maxRuns: null, live: 2 }], machines: [{ id: 'PC-2', local: true, via: null, maxRuns: null, effectiveMax: null, live: 2, workspaces: [] }] },
  'health.report': { overall: { level: 'yellow', score: 80 }, computedAt: AT, modules: Object.fromEntries(['ledger', 'dispatcher', 'sessions', 'resources', 'tokens', 'trace', 'server', 'tracker', 'media', 'machines'].map((m) => [m, { level: 'red', score: 1, signals: [{ id: 'sig.one', level: 'unknown', value: 1, unit: '%', note: null }] }])) },
  'tokens.status': [{ account: 'acc', provider: 'claude', status: 'limited', ceilingPct: 100, windows: ['measured', 'bound', 'stale', 'reset', 'none'].map((state) => ({ kind: '5h', state, usedPct: 1, heldPct: 1, headroomPct: 1, resetAt: AT, source: null, observedAt: AT })) }],
  'resources.machines': [{ id: 'PC-2', resources: [{ id: 'pc.editor', kind: 'machine', machine: null, present: true, available: false, busyReason: null, observedAt: AT }], held: [{ id: 'l', resourceId: 'pc.editor', state: 'granted', holder: GUID, taskId: '1', grantedAt: AT, dueAt: AT }], queued: [{ id: 'l2', resourceId: 'pc.editor', holder: 'owner', taskId: null, requestedAt: AT, blockedReason: null, etaMin: 3 }] }],
  'resources.directives': DirectiveState.options.map((state) => ({ id: 'd', resourceId: 'pc.editor', state, requestedAt: AT, reason: 'οζκα' })),
};

const opened: JSDOM[] = [];
const errors: string[] = [];
afterEach(() => { for (const d of opened.splice(0)) d.window.close(); expect(errors.splice(0)).toEqual([]); });
/** Every key with its words between marks; a slot stays outside them, so a stored value in a slot is seen. */
const marked = Object.fromEntries(webStringUses().keys.map((k) => [k, k.split(/(\{\w+\})/).filter((x) => x !== '').map((x) => (/^\{\w+\}$/.test(x) ? x : `\u00ab${x}\u00bb`)).join('')]));

async function open(hash: string): Promise<Document> {
  const vc = new VirtualConsole();
  vc.on('jsdomError', (e: Error) => errors.push(String(e.message)));
  const dom = new JSDOM(chatPageHtml('N', 2, 1, marked, { dispatcher: 1, tokens: 1, resources: 1, server: 1, health: 1 }), {
    virtualConsole: vc, runScripts: 'dangerously', pretendToBeVisual: true, url: `http://page.invalid/${hash}`,
    beforeParse(win: any) {
      win.scrollTo = () => {};
      win.Element.prototype.scrollIntoView = () => {};
      win.fetch = async (path: string, init?: { body?: string }) => {
        const [, , mod, , op] = path.split('/');
        const a = ANSWERS[`${mod}.${op}`];
        return { ok: true, status: 200, json: async () => ({ ok: true, res: typeof a === 'function' ? a(JSON.parse(init?.body ?? '{}')) : a ?? [] }) };
      };
    },
  });
  opened.push(dom);
  const d = dom.window.document;
  (d.getElementById('token') as HTMLInputElement).value = 'tok';
  d.getElementById('login-form')!.dispatchEvent(new dom.window.Event('submit', { cancelable: true, bubbles: true }));
  await new Promise((r) => setTimeout(r, 60));
  for (const x of d.querySelectorAll('details')) { x.open = true; x.dispatchEvent(new dom.window.Event('toggle')); }
  await new Promise((r) => setTimeout(r, 20));
  return d;
}
/** The texts and the spoken or hovered attributes of what is on screen, without commands (a command is typed as it is). */
function shown(d: Document): string[] {
  const out: string[] = [];
  const walk = (n: Element): void => {
    if (['SCRIPT', 'STYLE', 'CODE'].includes(n.tagName) || (n as HTMLElement).hidden) return;
    for (const a of ['title', 'aria-label', 'placeholder', 'alt']) if (n.hasAttribute(a)) out.push(n.getAttribute(a)!);
    for (const c of n.childNodes) if (c.nodeType === 3) out.push(c.textContent ?? ''); else if (c.nodeType === 1) walk(c as Element);
  };
  walk(d.body);
  return out;
}
const utc = AT.slice(0, 16).replace('T', ' ');

describe('no page shows a stored value as it is stored', () => {
  const PAGES = ['#/overview', '#/board', '#/chat', '#/item/1', '#/doc/1/a1', '#/todo', ...ITEMS.map((i) => '#/todo/' + encodeURIComponent(i.id)), '#/feedback/open', '#/feedback/closed', '#/feedback/withdrawn', '#/report', '#/report/away', '#/roadmap', '#/roadmap/P-1', '#/resources', '#/sessions', '#/dispatcher', '#/health', '#/tokens'];
  for (const hash of PAGES) it(decodeURIComponent(hash), async () => {
    const d = await open(hash);
    const texts = shown(d);
    expect(texts.join(' ')).toContain('\u00ab');
    expect(texts.join(' ')).not.toContain('This card could not be drawn');
    const raw = texts.map((t) => t.replace(/\u00ab[^\u00bb]*\u00bb/g, ' ').replace(NAMES, ' ')).filter((t) => /[A-Za-z]{2}|\w:[A-Za-z]/.test(t)).map((t) => t.trim());
    expect([...new Set(raw)]).toEqual([]);
    if (new Date(AT).getTimezoneOffset() !== 0) expect(texts.filter((t) => t.includes(utc) || t.includes(utc.slice(11)))).toEqual([]);
  });
});
