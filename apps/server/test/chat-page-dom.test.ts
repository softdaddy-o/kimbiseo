import { JSDOM, VirtualConsole } from 'jsdom';
import { afterEach, describe, expect, it } from 'vitest';
import { DecisionMeta, ownerCardOfDecision, ownerCardOfReview, ownerCardOfSpecGap, renderOwnerCard } from '@kimbiseo/contracts';
import type { OwnerCard, OwnerCardLine, OwnerCardSay } from '@kimbiseo/contracts';
import { chatPageHtml } from '../src/chat-page.js';

// The page run in a DOM with a fake server: routing, the stale-answer guard, question drafts kept across a refresh, answering and sending.

interface Fake {
  asks: any[];
  tasks: Record<string, any>;
  calls: Array<{ op: string; req: any }>;
  delay: Record<string, Promise<void>>; // by task id: a detail that waits for this before it answers
  failOps: Set<string>;
  refuseOps?: Set<string>; // these answer as a refused credential
  handIn?: any[];
  runs?: any[];
  thread?: Record<string, any[]>;
  byTask?: Record<string, any[]>;
  landings?: Record<string, any[]>;
  artifacts?: Record<string, any[]>; // by task id
  docs?: Record<string, any>; // by artifact id: the answer of server.reportDocument
  todoItems?: any[]; // the answer of ledger.todo (else one item per ask)
  answerTodoRes?: any; // the answer of ledger.answerTodo
  withdrawRes?: any; // the answer of ledger.withdrawDecision
  answerWait?: Promise<void>; // the answer waits for this
  decisionRow?: unknown; // the answer of ledger.artifactsGet
  ownerCards?: { cards: Record<string, unknown>; notes: unknown[] } | 'fail'; // the answer of server.ownerCards
  submitLink?: string; // the answer of dispatcher.changeLink: the template with {change} (none when unset)
}

const task = (id: string, title: string, state = 'running') => ({ id, title, state, project: 'p', rev: 3 });
const ask = (id: string, taskId: string, kind = 'result_review') => ({ id, taskId, kind, decision: kind === 'result_review' ? 'accept-result' : null, question: 'Which way?', options: kind === 'result_review' ? ['approve', 'changes'] : ['A', 'B'], status: 'open', subject: 'result-review:r1', createdAt: '' });

const opened: JSDOM[] = [];
const pageErrors: string[] = [];
afterEach(() => {
  for (const d of opened.splice(0)) d.window.close();
  const errs = pageErrors.splice(0);
  expect(errs).toEqual([]);
});

function boot(fake: Fake, hash = '', strings: Record<string, string> = {}) {
  const virtualConsole = new VirtualConsole();
  virtualConsole.on('jsdomError', (e) => pageErrors.push(String(e.message)));
  const dom = new JSDOM(chatPageHtml('N', 2, 1, strings, { server: 1, dispatcher: 1 }), {
    virtualConsole,
    runScripts: 'dangerously',
    pretendToBeVisual: true,
    url: `http://page.invalid/${hash}`,
    beforeParse(win) {
      // jsdom has no layout: scrolling is a no-op here, not a page error
      win.scrollTo = () => {};
      win.Element.prototype.scrollIntoView = () => {};
      (win as any).fetch = async (path: string, init: { body: string }) => {
        const op = path.split('/').pop() as string;
        const req = JSON.parse(init.body);
        fake.calls.push({ op, req });
        if (fake.refuseOps?.has(op)) return { ok: false, status: 401, json: async () => ({ ok: false, error: { name: 'Unauthorized', message: 'Unauthorized: a bearer token is needed' } }) };
        if (fake.failOps.has(op)) return { ok: false, status: 500, json: async () => ({ ok: false, error: { message: 'boom' } }) };
        let res: unknown = [];
        if (op === 'asks') res = fake.asks.filter((a) => (!req.taskId || a.taskId === req.taskId) && (!req.status || a.status === req.status) && a.kind !== 'notice');
        else if (op === 'answerTodo' && fake.answerWait) { await fake.answerWait; res = { ok: true, itemId: req.itemId, taskId: null, state: null, outcome: 'answered' }; }
        else if (op === 'answerTodo') res = fake.answerTodoRes ?? { ok: true, itemId: req.itemId, taskId: null, state: null, outcome: 'answered' };
        else if (op === 'assignTodo') res = { ok: true, itemId: req.itemId, assignee: req.to };
        else if (op === 'withdrawDecision') res = fake.withdrawRes ?? { ok: true, id: req.id };
        else if (op === 'todo') res = fake.todoItems ?? fake.asks.filter((a) => a.taskId).map((a) => ({ taskId: a.taskId, kind: a.kind === 'result_review' ? 'review' : 'decide' }));
        else if (op === 'artifactsGet') res = fake.decisionRow ?? null;
        else if (op === 'ownerCards') {
          if (fake.ownerCards === undefined || fake.ownerCards === 'fail') return { ok: false, status: 500, json: async () => ({ ok: false, error: { message: 'no cards' } }) };
          res = fake.ownerCards;
        }
        else if (op === 'find') res = req.states.includes('done') ? [] : Object.values(fake.tasks);
        else if (op === 'get') {
          if (fake.delay[req.id]) await fake.delay[req.id];
          res = fake.tasks[req.id] ?? null;
        } else if (op === 'submitRequests') res = fake.handIn ?? [];
        else if (op === 'changeLink') res = { rows: (req as any).items.map((i: any) => ({ ref: i.ref, link: fake.submitLink && i.project ? fake.submitLink.split('{change}').join(i.ref) : null })) };
        else if (op === 'active') res = fake.runs ?? [];
        else if (op === 'threadPage') {
          const all = fake.thread?.[req.taskId] ?? [];
          const end = (req as any).beforeSeq === undefined ? all.length : all.filter((e) => e.seq < (req as any).beforeSeq).length;
          const from = Math.max(0, end - (req as any).limit);
          res = { rows: all.slice(from, end), total: all.length, older: from, newer: all.length - end };
        }
        else if (op === 'artifactsList') res = fake.artifacts?.[req.taskId] ?? [];
        else if (op === 'reportDocument') res = fake.docs?.[req.artifactId] ?? { ok: false, reason: 'not-found' };
        else if (op === 'frame-ticket') res = { url: '/frame?k=' + encodeURIComponent(req.key) + '&e=1&s=sig' };
        else if (op === 'media-ticket') {
          const state = (fake.artifacts?.[(req as any).task] ?? []).find((a) => a.id === (req as any).artifact)?.meta?.state;
          if (state !== 'stored') return { ok: false, status: 410, json: async () => ({ ok: false, error: { name: 'gone', message: 'the media was removed' } }) };
          res = { url: `/media/${(req as any).task}/${(req as any).artifact}?e=1&s=sig` };
        }
        else if (op === 'byTask') res = fake.byTask?.[req.taskId] ?? [];
        else if (op === 'pendingLandings') res = fake.landings?.[req.taskId] ?? [];
        else if (op === 'addInbox') res = { ok: true, id: 'i1' };
        return { ok: true, status: 200, json: async () => ({ ok: true, res }) };
      };
    },
  });
  opened.push(dom);
  return dom;
}
/** The answers the page sent: the option and the words of each request. */
const answersOf = (fake: Fake) => fake.calls.filter((c) => c.op === 'answerTodo').map((c) => { const { choice, text } = c.req; return { ...(choice === undefined ? {} : { choice }), ...(text === undefined ? {} : { text }) }; });
const tick = (ms = 30) => new Promise((r) => setTimeout(r, ms));
async function signIn(dom: JSDOM) {
  const d = dom.window.document;
  (d.getElementById('token') as HTMLInputElement).value = 'tok';
  d.getElementById('login-form')!.dispatchEvent(new dom.window.Event('submit', { cancelable: true, bubbles: true }));
  await tick();
}
const fresh = (): Fake => ({ asks: [ask('a1', 't1')], tasks: { t1: task('t1', 'First task'), t2: task('t2', 'Second task') }, calls: [], delay: {}, failOps: new Set() });

describe('the chat page in a DOM', () => {
  it('signs in, shows the question card and the badge, and opens the board', async () => {
    const dom = boot(fresh());
    await signIn(dom);
    const d = dom.window.document;
    expect(d.getElementById('app')!.hidden).toBe(false);
    expect(d.getElementById('nav-badge')!.textContent).toBe('1');
    expect(d.getElementById('questions')!.textContent).toContain('First task');
    expect(d.getElementById('board')!.textContent).toContain('Second task');
  });

  it('a running task shows who works it: a session, a person, or KimBiseo', async () => {
    const fake = fresh();
    fake.tasks.t3 = task('t3', 'Third task');
    fake.runs = [
      { id: 'r1', taskId: 't1', kind: 'external', claimedBy: 'declared:0f8fad5b-d9cb-469f-a165-70867728950e', workerKind: 'session', workerId: null },
      { id: 'r2', taskId: 't2', kind: 'external', claimedBy: 'coordinator:x', workerKind: 'person', workerId: 'person:Mina' },
      { id: 'r3', taskId: 't3', kind: 'local', claimedBy: null, workerKind: null, workerId: null },
    ];
    const dom = boot(fake);
    await signIn(dom);
    const text = dom.window.document.getElementById('board')!.textContent ?? '';
    expect(text).toContain('by Session 0f8fad5b');
    expect(text).toContain('by Mina');
    expect(text).toContain('by KimBiseo');
  });

  describe('submit links of change lists', () => {
    it('links a ready change list to its submit page, with the project of its task', async () => {
      const fake = fresh();
      fake.submitLink = 'http://host/{change}';
      fake.handIn = [{ ref: '123', taskId: 't1', description: 'a change', checks: { reviewedBy: 'rev' } }];
      const dom = boot(fake);
      await signIn(dom);
      const links = (Array.from(dom.window.document.querySelectorAll('#handin a')) as HTMLAnchorElement[]).filter((a) => a.getAttribute('href')!.startsWith('http'));
      expect(links.map((a) => [a.textContent, a.getAttribute('href'), a.getAttribute('target')])).toEqual([['Change list 123', 'http://host/123', '_blank']]);
      expect(fake.calls.filter((c) => c.op === 'changeLink').map((c) => c.req)).toEqual([{ items: [{ ref: '123', project: 'p' }] }]);
    });

    it('keeps the change list as text when no submit link is configured or the query fails', async () => {
      const fake = fresh();
      fake.handIn = [{ ref: '123', taskId: 't1', description: 'a change', checks: { reviewedBy: 'rev' } }];
      const dom = boot(fake);
      await signIn(dom);
      const external = () => Array.from(dom.window.document.querySelectorAll('#handin a')).filter((a) => a.getAttribute('href')!.startsWith('http'));
      expect(external().length).toBe(0);
      expect(dom.window.document.getElementById('handin')!.textContent).toContain('Change list 123');
      fake.submitLink = 'http://host/{change}';
      fake.failOps.add('changeLink');
      dom.window.dispatchEvent(new dom.window.Event('hashchange'));
      await tick();
      expect(external().length).toBe(0);
      expect(dom.window.document.getElementById('handin')!.textContent).toContain('Change list 123');
    });

    it('a refused credential on the link query alone leaves the page and the task page up, with the change list as text', async () => {
      const fake = fresh();
      fake.submitLink = 'http://host/{change}';
      fake.refuseOps = new Set(['changeLink']);
      fake.handIn = [{ ref: '123', taskId: 't1', description: 'a change', checks: { reviewedBy: 'rev' } }];
      fake.artifacts = { t1: [{ id: 'c1', taskId: 't1', projectId: null, runId: null, kind: 'change', path: 'p4:123', hash: 'h', meta: { vcs: 'p4', ref: '123', state: 'submit_ready' }, registeredAt: '' }] };
      for (const [hash, box, text] of [['', 'handin', 'Change list 123'], ['#/item/t1', 'item', 'p4:123']] as const) {
        fake.calls.length = 0;
        const dom = boot(fake, hash);
        await signIn(dom);
        const d = dom.window.document;
        expect(fake.calls.some((c) => c.op === 'changeLink')).toBe(true);
        expect(d.getElementById(box)!.textContent).toContain(text);
        expect(Array.from(d.querySelectorAll('a')).filter((x) => ((x as HTMLAnchorElement).getAttribute('href') ?? '').startsWith('http://host/')).length).toBe(0);
      }
    });

    it('says that the project is not known for a change list whose task is not in the list of the page, and shows it as text', async () => {
      const fake = fresh();
      fake.submitLink = 'http://host/{change}';
      fake.handIn = [{ ref: '123', taskId: 't1', description: 'a change', checks: { reviewedBy: 'rev' } }, { ref: '789', taskId: 'not-listed', description: 'another', checks: { reviewedBy: 'rev' } }];
      const dom = boot(fake);
      await signIn(dom);
      const box = dom.window.document.getElementById('handin')!;
      expect(fake.calls.filter((c) => c.op === 'changeLink').map((c) => c.req)).toEqual([{ items: [{ ref: '123', project: 'p' }, { ref: '789', project: null }] }]);
      expect(Array.from(box.querySelectorAll('a')).map((a) => a.getAttribute('href')).filter((h) => h!.startsWith('http'))).toEqual(['http://host/123']);
      expect(box.textContent).toContain('789');
    });

    it('refuses a link that is not a web address', async () => {
      const fake = fresh();
      fake.submitLink = 'javascript:alert({change})';
      fake.handIn = [{ ref: '123', taskId: 't1', description: 'a change', checks: { reviewedBy: 'rev' } }];
      const dom = boot(fake);
      await signIn(dom);
      expect(Array.from(dom.window.document.querySelectorAll('#handin a')).filter((a) => a.getAttribute('href')!.startsWith('javascript')).length).toBe(0);
      expect(dom.window.document.getElementById('handin')!.textContent).toContain('Change list 123');
    });

    it('links on the task page only the change lists that are ready, and keeps the others as text', async () => {
      const fake = fresh();
      fake.submitLink = 'http://host/{change}';
      fake.handIn = [{ ref: '123', taskId: 't1', description: 'a change', checks: { reviewedBy: 'rev' } }];
      const change = (id: string, ref: string) => ({ id, taskId: 't1', projectId: null, runId: null, kind: 'change', path: 'p4:' + ref, hash: 'h', meta: { vcs: 'p4', ref: ref, state: 'submit_ready' }, registeredAt: '' });
      fake.artifacts = { t1: [change('c1', '123'), change('c2', '456')] };
      const dom = boot(fake, '#/item/t1');
      await signIn(dom);
      const item = dom.window.document.getElementById('item')!;
      const links = Array.from(item.querySelectorAll('a')).filter((a) => (a as HTMLAnchorElement).getAttribute('href')!.startsWith('http://host/'));
      expect(links.map((a) => [a.textContent, a.getAttribute('href')])).toEqual([['Change list · p4:123', 'http://host/123']]);
      expect(item.textContent).toContain('p4:456');
    });
  });

  it('lists only what the ledger gives as ready to hand in, and none when the query is missing', async () => {
    const fake = fresh();
    fake.handIn = [{ ref: '123', taskId: 't1', description: 'a change', checks: { reviewedBy: 'rev' } }];
    const dom = boot(fake);
    await signIn(dom);
    const d = dom.window.document;
    expect(d.getElementById('handin-head')!.hidden).toBe(false);
    expect(d.getElementById('handin')!.textContent).toContain('Change list 123');
    expect(d.getElementById('handin')!.textContent).toContain('rev');
    fake.failOps.add('submitRequests');
    dom.window.dispatchEvent(new dom.window.Event('hashchange'));
    await tick();
    expect(d.getElementById('handin-head')!.hidden).toBe(true);
    expect(d.getElementById('status')!.textContent).toBe('Connected');
  });

  it('keeps what is typed as feedback across a refresh', async () => {
    const dom = boot(fresh());
    await signIn(dom);
    const d = dom.window.document;
    const change = [...d.querySelectorAll('#questions button')].find((b) => b.textContent === 'Give feedback') as HTMLButtonElement;
    change.click();
    const box = d.querySelector('#questions textarea') as HTMLTextAreaElement;
    expect(box.hidden).toBe(false);
    box.value = 'please redo';
    box.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
    box.focus();
    dom.window.dispatchEvent(new dom.window.Event('hashchange'));
    await tick();
    expect((d.querySelector('#questions textarea') as HTMLTextAreaElement).value).toBe('please redo');
    // even when the cards are redrawn (focus elsewhere), the text and the opened box come back
    box.blur();
    dom.window.dispatchEvent(new dom.window.Event('hashchange'));
    await tick();
    const again = d.querySelector('#questions textarea') as HTMLTextAreaElement;
    expect(again).not.toBe(box);
    expect(again.value).toBe('please redo');
    expect(again.hidden).toBe(false);
  });

  it('a question with options on the board takes own words alone, sent as typed and never read as an option', async () => {
    const fake = fresh();
    fake.asks = [{ ...ask('a1', 't1'), kind: 'direction', decision: 'run-question', options: ['a', 'b'], recommend: 'a' }] as typeof fake.asks;
    const dom = boot(fake);
    await signIn(dom);
    const d = dom.window.document;
    const send = () => [...d.querySelectorAll('#questions button')].find((b) => b.textContent === 'Send my own answer') as HTMLButtonElement;
    const box = d.querySelector('#questions textarea') as HTMLTextAreaElement;
    expect(send().disabled).toBe(true);
    box.value = 'a\n';
    box.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
    send().click();
    await tick();
    expect(answersOf(fake)).toEqual([{ text: 'a\n' }]);
  });

  it('a result that was read for shows what it must show with its page and the limits of an option, not the summary of the run (2198)', async () => {
    const fake = fresh();
    fake.asks[0]!.brief = { state: 'ready', what: 'Accept the news repair?', options: [{ id: 'approve', label: 'Accept it', effect: 'The task ends.', limits: 'The rewrite stays off.' }, { id: 'changes', label: 'Send it back', effect: 'Work goes on.' }], recommend: 'approve', recommendWhy: 'News is out.', checks: [{ text: 'News is out', state: 'shown', page: { name: 'news page', url: 'https://a.example/' } }, { text: 'It runs daily', state: 'said' }, { text: 'No repeat', state: 'open' }] };
    const dom = boot(fake);
    await signIn(dom);
    const card = dom.window.document.querySelector('#questions .card')!;
    expect([...card.querySelectorAll('.kw-card-note')].map((n) => n.textContent)).toEqual(['open it here: news page', 'only the result says so', 'not reached', 'limits: The rewrite stays off.']);
    expect(card.querySelector('.kw-card-note a')!.getAttribute('href')).toBe('https://a.example/');
    expect(card.textContent).not.toContain('There is no result summary');
    expect(card.textContent).not.toContain('Files: ');
    expect(card.textContent).not.toContain('it is being read for');
  });

  it('accepting sends one approve answer, by the call of the to-do page', async () => {
    const fake = fresh();
    const dom = boot(fake);
    await signIn(dom);
    const d = dom.window.document;
    const accept = [...d.querySelectorAll('#questions button')].find((b) => b.textContent === 'Finish as is') as HTMLButtonElement;
    accept.click();
    accept.click();
    expect(accept.disabled).toBe(true);
    await tick();
    const t = fake.calls.filter((c) => c.op === 'answerTodo');
    expect(t).toHaveLength(1);
    expect(t[0]!.req).toMatchObject({ itemId: 'ask:a1', actor: 'user', choice: 'approve', commandId: expect.stringMatching(/^web:/) });
  });

  // One record per question: what the ledger said is what the reader is told, and typed words are never lost (2301).
  const CLOSED = 'First task: This item was closed before, so this press was not stored.';
  const boardOf = async (over: object = {}) => {
    const fake = fresh();
    const open = { ...ask('a1', 't1', 'direction'), ...over };
    fake.asks = [open as never];
    const dom = boot(fake);
    await signIn(dom);
    const d = dom.window.document;
    const all = (root: string, sel: string) => [...d.querySelectorAll(`${root} ${sel}`)] as any[];
    return {
      fake, d, open,
      button: (label: string, root = '#questions') => all(root, 'button').find((b) => b.textContent === label) as HTMLButtonElement,
      area: (root = '#questions') => d.querySelector(`${root} textarea`) as HTMLTextAreaElement,
      type: (text: string, root = '#questions') => { const f = d.querySelector(`${root} textarea`) as HTMLTextAreaElement; f.value = text; f.dispatchEvent(new dom.window.Event('input', { bubbles: true })); },
      flash: () => d.getElementById('flash')!.textContent,
      left: () => (d.getElementById('answers-open')!.hidden ? [] : all('#answers-open', '.kw-own-answer').map((n) => n.textContent)),
      go: async (hash: string) => { if (dom.window.location.hash === hash) dom.window.dispatchEvent(new dom.window.Event('hashchange')); else dom.window.location.hash = hash; await tick(80); },
    };
  };
  it('a question that was closed before: the press is told as not stored with what stands, never compared, also when the same answer stands', async () => {
    const told = async (row: object | null, over: object = {}) => {
      const p = await boardOf(over);
      p.fake.answerTodoRes = { ok: false, reason: 'not-open' };
      p.button('A').click();
      p.fake.asks = row ? [{ ...p.open, ...row } as never] : [];
      await tick(80);
      return p.flash();
    };
    const stands = (words: string) => CLOSED + ' What stands is: ' + words;
    expect(await told({ status: 'answered', answer: { choice: 'B', text: 'from Friday' } })).toBe(stands('B: from Friday'));
    expect(await told({ status: 'answered', answer: { choice: 'A' } })).toBe(stands('A'));
    expect(await told({ status: 'answered', answer: { choice: 'A', byDefault: true } })).toBe(stands('A'));
    expect(await told({ status: 'answered', answer: { text: ' soon ' } })).toBe(stands(' soon '));
    expect(await told({ status: 'cancelled', answer: null })).toBe(CLOSED + ' No answer is stored.');
    expect(await told(null)).toBe(CLOSED);
    // an option by the name on its button
    const brief = { state: 'ready', at: 'x', what: 'w', options: [{ id: 'A', label: 'A', effect: 'e' }, { id: 'B', label: 'Wait for Friday', effect: 'e' }], recommend: 'A', recommendWhy: 'y' };
    expect(await told({ status: 'answered', answer: { choice: 'B' } }, { brief })).toBe(stands('Wait for Friday'));
  });
  it('typed words stay after a refusal and when the card is gone, on the board and on their task, until the reader deletes them', async () => {
    const p = await boardOf();
    p.fake.answerTodoRes = { ok: false, reason: 'not-open' };
    p.type(' my own\nwords ');
    p.button('Send my own answer').click();
    await tick(80);
    expect(p.area().value).toBe(' my own\nwords ');
    expect(p.area().disabled).toBe(false);
    expect(p.left()).toEqual([]); // the card still shows them
    p.fake.asks = [];
    await p.go('#/board');
    expect(p.left()).toEqual([' my own\nwords ']);
    const shown = p.d.querySelector('#answers-open .kw-own-answer');
    await p.go('#/board');
    expect(p.d.querySelector('#answers-open .kw-own-answer')).toBe(shown); // not drawn again: a selection to copy stays
    await p.go('#/item/t1');
    expect(p.left()).toEqual([' my own\nwords ']);
    await p.go('#/chat');
    expect(p.left()).toEqual([' my own\nwords ']); // on every page
    // the question comes back: the words are in its field again
    p.fake.asks = [p.open as never];
    await p.go('#/board');
    expect(p.left()).toEqual([]);
    expect(p.area().value).toBe(' my own\nwords ');
    p.fake.asks = [];
    await p.go('#/board');
    p.button('Delete this', '#answers-open').click(); p.button('Tap again to confirm: Delete this', '#answers-open').click();
    expect(p.left()).toEqual([]);
    p.fake.asks = [p.open as never];
    await p.go('#/board');
    expect(p.area().value).toBe('');
  });
  const idsOf = (fake: Fake) => fake.calls.filter((c) => c.op === 'answerTodo').map((c) => c.req.commandId);
  it('each request whose answer was lost stands on its own and can be sent again exactly, with its card, after the words were changed and after the card is gone', async () => {
    const p = await boardOf();
    const again = () => [...p.d.querySelectorAll('#answers-open button')].filter((b) => b.textContent === 'Send exactly this again') as HTMLButtonElement[];
    p.fake.failOps.add('answerTodo');
    p.type('from Friday');
    p.button('A').click();
    await tick(80);
    expect(p.flash()).toContain('First task: No answer came (boom). It is not known whether this was stored.');
    expect(p.button('A').disabled).toBe(false);
    expect(p.left()).toEqual(['A: from Friday']); // beside its card
    p.type('from Monday');
    p.button('B').click();
    await tick(80);
    expect(p.left()).toEqual(['A: from Friday', 'B: from Monday']);
    const [a, b] = idsOf(p.fake);
    expect(b).not.toBe(a);
    // the first was stored: the question is gone from the board
    p.fake.asks = [];
    await p.go('#/board');
    p.fake.failOps.clear();
    again()[0]!.click();
    await tick(80);
    expect(idsOf(p.fake)[2]).toBe(a);
    expect(answersOf(p.fake)[2]).toEqual({ choice: 'A', text: 'from Friday' });
    expect(p.flash()).toBe('First task: Stored: A: from Friday');
    expect(p.left()).toEqual(['B: from Monday']);
    // the second was not: it is told, and its words stay until they are deleted
    p.fake.answerTodoRes = { ok: false, reason: 'not-open' };
    p.fake.asks = [{ ...p.open, status: 'answered', answer: { choice: 'A', text: 'from Friday' } } as never];
    again()[0]!.click();
    await tick(80);
    expect(idsOf(p.fake)[3]).toBe(b);
    expect(p.flash()).toBe(CLOSED + ' What stands is: A: from Friday');
    p.fake.asks = [];
    await p.go('#/board');
    expect(p.left()).toEqual(['from Monday']);
    expect(again()).toHaveLength(0);
    p.button('Delete this', '#answers-open').click(); p.button('Tap again to confirm: Delete this', '#answers-open').click();
    expect(p.d.getElementById('answers-open')!.hidden).toBe(true);
  });
  it('the words of a refused request stay also when the field holds other words by now', async () => {
    const p = await boardOf();
    p.fake.failOps.add('answerTodo');
    p.type('first');
    p.button('Send my own answer').click();
    await tick(80);
    p.type('second');
    p.fake.failOps.clear();
    p.fake.answerTodoRes = { ok: false, reason: 'not-open' };
    p.button('Send exactly this again', '#answers-open').click();
    await tick(80);
    expect(p.left()).toEqual(['first']);
    expect(p.d.getElementById('answers-open')!.textContent).toContain('This was not stored.');
    expect(p.area().value).toBe('second');
    p.button('Delete this', '#answers-open').click(); p.button('Tap again to confirm: Delete this', '#answers-open').click();
    expect(p.left()).toEqual([]);
    expect(p.area().value).toBe('second');
  });
  it('a lost request without words is offered again too, and can be given up', async () => {
    const p = await boardOf();
    p.fake.failOps.add('answerTodo');
    p.button('A').click();
    await tick(80);
    p.fake.asks = [];
    await p.go('#/board');
    expect(p.left()).toEqual(['A']);
    p.button('Delete this', '#answers-open').click(); p.button('Tap again to confirm: Delete this', '#answers-open').click();
    expect(p.d.getElementById('answers-open')!.hidden).toBe(true);
  });
  it('blanks alone are no draft: they are not sent and not kept', async () => {
    const p = await boardOf();
    p.type(' \n ');
    expect(p.button('Send my own answer').disabled).toBe(true);
    p.button('A').click();
    await tick(80);
    expect(answersOf(p.fake)).toEqual([{ choice: 'A' }]);
    expect(p.area().value).toBe('');
    p.type(' yes ');
    p.button('A').click();
    await tick(80);
    expect(p.area().value).toBe('');
  });
  it('while an answer is on its way nothing else of the question can be sent, in any view and however often the card is drawn', async () => {
    const p = await boardOf();
    let let_go = () => {};
    const slow = new Promise<void>((r) => { let_go = r; });
    p.fake.answerWait = slow;
    p.type('first words');
    p.button('Send my own answer').click();
    await p.go('#/item/t1');
    expect(p.button('A', '#item').disabled).toBe(true);
    expect(p.area('#item').disabled).toBe(true);
    expect(p.area('#item').value).toBe('first words'); // to read
    expect(p.button('Send my own answer', '#item').disabled).toBe(true);
    p.button('A', '#item').click();
    let_go();
    p.fake.asks = [];
    await tick(120);
    expect(answersOf(p.fake)).toEqual([{ text: 'first words' }]);
    expect(p.flash()).toBe('First task: Stored: first words');
    expect(p.left()).toEqual([]);
  });
  it('what is typed on the task page is in the field of the board too', async () => {
    const p = await boardOf();
    p.type('one');
    await p.go('#/item/t1');
    expect(p.area('#item').value).toBe('one');
    p.type('one two', '#item');
    expect(p.area().value).toBe('one two');
  });
  it('a refusal is told in words with the words kept, and the state of the task is named by its label', async () => {
    const p = await boardOf();
    p.fake.answerTodoRes = { ok: false, reason: 'not-your-item' };
    p.type('mine');
    p.button('A').click();
    await tick(80);
    expect(p.flash()).toBe('First task: This item is addressed to someone else.');
    expect(p.area().value).toBe('mine');
    p.fake.answerTodoRes = { ok: true, itemId: 'ask:a1', taskId: 't1', state: 'ready', outcome: 'answered', since: [{ taskId: 't1', seq: 1, at: 'x', text: 'one more thing' }] };
    p.button('A').click();
    await tick(80);
    expect(p.flash()).toMatch(/^First task: Stored: A: mine\. Task .*t1: NextThis was written after the question you answered:.*t1 one more thing$/);
    expect(p.area().value).toBe('');
  });

  // What is typed on a card goes with whichever button is pressed: no button of a question drops the owner's words (2301).
  const typeAndPress = async (kind: string, open: string | null, words: string, button: string) => {
    const fake = fresh();
    fake.asks = [ask('a1', 't1', kind)];
    const dom = boot(fake);
    await signIn(dom);
    const d = dom.window.document;
    const buttons = () => [...d.querySelectorAll('#questions button')] as HTMLButtonElement[];
    if (open !== null) buttons().find((b) => b.textContent === open)!.click();
    const area = d.querySelector('#questions textarea') as HTMLTextAreaElement;
    area.value = words;
    area.dispatchEvent(new dom.window.Event('input'));
    buttons().find((b) => b.textContent === button)!.click();
    await tick();
    return answersOf(fake);
  };
  it('feedback typed on a result goes with each of its three buttons', async () => {
    expect(await typeAndPress('result_review', 'Give feedback', 'the title is wrong', 'Finish as is')).toEqual([{ choice: 'approve', text: 'the title is wrong' }]);
    expect(await typeAndPress('result_review', 'Give feedback', 'the title is wrong', 'Accept and continue')).toEqual([{ choice: 'continue', text: 'the title is wrong' }]);
    expect(await typeAndPress('result_review', 'Give feedback', 'the title is wrong', 'Send feedback')).toEqual([{ choice: 'changes', text: 'the title is wrong' }]);
  });
  it('own words typed on a question go with the option that is pressed; blanks alone are no words', async () => {
    const options = ask('a1', 't1', 'direction').options;
    expect(options.length).toBeGreaterThan(1);
    for (const o of options) expect(await typeAndPress('direction', null, 'but only until Friday', o)).toEqual([{ choice: o, text: 'but only until Friday' }]);
    expect(await typeAndPress('direction', null, ' \n ', options[0]!)).toEqual([{ choice: options[0] }]);
    expect(await typeAndPress('direction', null, 'neither of them', 'Send my own answer')).toEqual([{ text: 'neither of them' }]);
  });

  it('a pressed button sends its own option, also when the option is a number; a number typed as own words stays words', async () => {
    const pressOf = async (options: string[], button: string, words = '') => {
      const fake = fresh();
      fake.asks = [{ ...ask('a1', 't1', 'direction'), options }];
      const dom = boot(fake);
      await signIn(dom);
      const d = dom.window.document;
      const area = d.querySelector('#questions textarea') as HTMLTextAreaElement;
      area.value = words;
      area.dispatchEvent(new dom.window.Event('input'));
      ([...d.querySelectorAll('#questions button')] as HTMLButtonElement[]).find((b) => b.textContent === button)!.click();
      await tick();
      return answersOf(fake);
    };
    for (const options of [['A', '1'], ['2', '1'], ['stop', 'continue']]) for (const o of options) expect(await pressOf(options, o)).toEqual([{ choice: o }]);
    expect(await pressOf(['A', '1'], '1', 'as said')).toEqual([{ choice: '1', text: 'as said' }]);
    expect(await pressOf(['A', '1'], 'Send my own answer', '1')).toEqual([{ text: '1' }]);
  });

  it('a question without options sends the words with Reply, and an empty field sends nothing', async () => {
    const press = async (words: string) => {
      const fake = fresh();
      fake.asks = [{ ...ask('a1', 't1', 'direction'), options: [] }];
      const dom = boot(fake);
      await signIn(dom);
      const d = dom.window.document;
      const field = d.querySelector('#questions textarea') as HTMLTextAreaElement;
      field.value = words;
      field.dispatchEvent(new dom.window.Event('input'));
      ([...d.querySelectorAll('#questions button')] as HTMLButtonElement[]).find((b) => b.textContent === 'Reply')!.click();
      await tick();
      return answersOf(fake);
    };
    expect(await press('use the second one\n- and tell me')).toEqual([{ text: 'use the second one\n- and tell me' }]); // with its lines
    expect(await press('  ')).toEqual([]);
  });

  it('drops a slow answer for an item the user already left', async () => {
    const fake = fresh();
    let release!: () => void;
    fake.delay['t1'] = new Promise<void>((r) => (release = r));
    fake.asks = [];
    const dom = boot(fake);
    await signIn(dom);
    const d = dom.window.document;
    dom.window.location.hash = '#/item/t1';
    await tick();
    dom.window.location.hash = '#/item/t2';
    await tick(60);
    expect(d.getElementById('item')!.textContent).toContain('Second task');
    release();
    await tick(60);
    expect(d.getElementById('item')!.textContent).toContain('Second task');
    expect(d.getElementById('item')!.textContent).not.toContain('First task');
  });

  it.each([1001, 2500])('a thread of %i entries: the newest is shown, the heading counts the rest, and the older pages open and close', async (n) => {
    const fake = fresh();
    fake.tasks['t1'] = task('t1', 'First task');
    fake.thread = { t1: Array.from({ length: n }, (_x, i) => ({ seq: 100 + i, at: '2026-12-14T00:00:00.000Z', by: 'user', kind: 'comment', text: `comment ${i + 1}.` })) };
    const dom = boot(fake);
    await signIn(dom);
    dom.window.location.hash = '#/item/t1';
    await tick(60);
    const item = () => dom.window.document.getElementById('item')!;
    const press = async (label: string) => {
      [...item().querySelectorAll('button')].find((b) => b.textContent!.startsWith(label))!.click();
      await tick(60);
    };
    expect(item().textContent).toContain(`Thread (latest 5 of ${n})`);
    expect(item().textContent).toContain(`comment ${n}.`);
    expect(item().textContent).not.toContain(`comment ${n - 5}.`);
    await press(`Older entries (${n - 5})`);
    expect(item().textContent).toContain(`Thread (50 of ${n}; 5 newer ones are not shown)`);
    expect(item().textContent).toContain(`comment ${n - 5}.`);
    expect(item().textContent).not.toContain(`comment ${n}.`);
    await press('Back to the latest');
    expect(item().textContent).toContain(`comment ${n}.`);
    // another task starts at its latest entries again
    await press('Older entries');
    dom.window.location.hash = '#/item/t2';
    await tick(60);
    dom.window.location.hash = '#/item/t1';
    await tick(60);
    expect(item().textContent).toContain(`Thread (latest 5 of ${n})`);
  });

  it('a redraw while an older page is open keeps the page, the comment that is being typed and the open title form', async () => {
    const fake = fresh();
    fake.tasks['t1'] = task('t1', 'First task');
    fake.thread = { t1: Array.from({ length: 1001 }, (_x, i) => ({ seq: 100 + i, at: '2026-12-14T00:00:00.000Z', by: 'user', kind: 'comment', text: `comment ${i + 1}.` })) };
    const dom = boot(fake);
    await signIn(dom);
    dom.window.location.hash = '#/item/t1';
    await tick(60);
    const d = dom.window.document;
    const item = () => d.getElementById('item')!;
    const button = (label: string) => [...item().querySelectorAll('button')].find((b) => b.textContent!.startsWith(label))!;
    button('Older entries').click();
    await tick(60);
    button('Rename').click();
    (d.getElementById('item-title-input') as HTMLInputElement).value = 'Better name';
    const comment = d.getElementById('comment-text') as HTMLTextAreaElement;
    comment.value = 'half a comment';
    comment.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
    // a new entry arrives, and the page reads again by itself
    fake.thread['t1']!.push({ seq: 2000, at: '2026-12-14T01:00:00.000Z', by: 'user', kind: 'comment', text: 'the newest one.' });
    const reads = () => fake.calls.filter((c) => c.op === 'threadPage').length;
    const before = reads();
    for (let i = 0; i < 80 && reads() === before; i++) await tick(100);
    expect(reads()).toBeGreaterThan(before);
    await tick(60);
    expect(item().textContent).toContain('Thread (50 of 1002; 6 newer ones are not shown)');
    expect(item().textContent).toContain('comment 996.');
    expect((d.getElementById('item-title-input') as HTMLInputElement).value).toBe('Better name');
    expect((d.getElementById('comment-text') as HTMLTextAreaElement).value).toBe('half a comment');
    button('Back to the latest').click();
    await tick(60);
    expect(item().textContent).toContain('the newest one.');
  }, 20_000);

  it('shows the written texts of a task with their line breaks and basic marks, and never as markup', async () => {
    const fake = fresh();
    fake.tasks['t2'] = { ...task('t2', 'Second task'), body: { prompt: 'Second task\n\nThe description\nsecond line', purpose: 'Why <b>it</b> matters' } };
    fake.byTask = { t2: [{ id: 'r-abcdef', status: 'ended', outcome: 'result', result: { summary: 'Done.', text: 'Done.\n\n- fixed **three** things\n- left `one`\n\n| a | b |\n|---|---|\n| 1 | 2 |' } }] };
    fake.thread = { t2: [{ seq: 1, at: '2026-12-14T00:00:00.000Z', by: 'user', kind: 'comment', text: 'line one\nline two\nsee [doc](https://x.test/a) <img src=x onerror=alert(1)> [bad](javascript:alert(1))' }] };
    const dom = boot(fake);
    await signIn(dom);
    const d = dom.window.document;
    dom.window.location.hash = '#/item/t2';
    await tick(60);
    const item = d.getElementById('item')!;
    // the description: the prompt without its repeated title line, with the break kept; a tag in the purpose stays text
    expect(item.textContent).toContain('The description');
    expect(item.innerHTML).toContain('The description<br>second line');
    expect(item.innerHTML).toContain('Why &lt;b&gt;it&lt;/b&gt; matters');
    // the result: the whole text, as a list and a table
    expect(item.querySelectorAll('ul.md-list li')).toHaveLength(2);
    expect(item.querySelector('ul.md-list strong')!.textContent).toBe('three');
    expect(item.querySelector('table.md-table td')!.textContent).toBe('1');
    // the comment: breaks kept, one safe link, no image, no script address
    expect(item.innerHTML).toContain('line one<br>line two<br>see ');
    const links = [...item.querySelectorAll('a')].map((a) => a.getAttribute('href'));
    expect(links).toEqual(['https://x.test/a']);
    expect(item.querySelector('img')).toBeNull();
    expect(item.textContent).toContain('<img src=x onerror=alert(1)>');
    expect(item.textContent).toContain('[bad](javascript:alert(1))');
  });

  it('says on the task that code of a run is not on the base branch', async () => {
    const fake = fresh();
    fake.landings = { t1: [{ runId: 'r1', state: 'fetched', sha: '0123456789abcdef', ref: 'refs/kimbiseo/landing/r1', reasons: [] }] };
    const dom = boot(fake);
    await signIn(dom);
    dom.window.location.hash = '#/item/t1';
    await tick(60);
    expect(dom.window.document.getElementById('item')!.textContent).toContain('Code not found on the base branch: refs/kimbiseo/landing/r1 01234567');
  });

  it('shows the failure of a run as written, not the text of an older field, and cuts a long result card to its first lines', async () => {
    const fake = fresh();
    fake.byTask = { t1: [{ id: 'r-111111', status: 'failed', outcome: null, result: { reason: 'other', detail: 'the build failed\nsee log', text: 'left over text' } }] };
    const dom = boot(fake);
    await signIn(dom);
    const d = dom.window.document;
    dom.window.location.hash = '#/item/t1';
    await tick(60);
    const item = d.getElementById('item')!;
    expect(item.innerHTML).toContain('Failed: other: the build failed<br>see log');
    expect(item.textContent).not.toContain('left over text');
  });

  it('a task body with a detail and a prompt that is only the title shows the detail once and not the title again', async () => {
    const fake = fresh();
    fake.tasks['t2'] = { ...task('t2', 'Second task'), body: { prompt: 'Second task', detail: 'The **detail** text' } };
    const dom = boot(fake);
    await signIn(dom);
    const d = dom.window.document;
    dom.window.location.hash = '#/item/t2';
    await tick(60);
    const item = d.getElementById('item')!;
    expect(item.querySelectorAll('strong')).toHaveLength(1);
    expect(item.textContent!.split('Second task').length - 1).toBe(1); // the heading only
  });

  it('shows the priority of the opened task, read only', async () => {
    const fake = fresh();
    fake.tasks['t2'] = { ...fake.tasks['t2'], priority: 730 };
    const dom = boot(fake);
    await signIn(dom);
    const d = dom.window.document;
    dom.window.location.hash = '#/item/t2';
    await tick(60);
    expect(d.getElementById('item')!.textContent).toContain('priority 730');
    dom.window.location.hash = '#/item/t1';
    await tick(60);
    expect(d.getElementById('item')!.textContent).not.toContain('priority');
  });

  it('renames the opened task with the same command as kim task title, keeps the typed text across a refresh, and shows a refusal', async () => {
    const fake = fresh();
    const dom = boot(fake);
    await signIn(dom);
    const d = dom.window.document;
    dom.window.location.hash = '#/item/t2';
    await tick(60);
    const rename = [...d.querySelectorAll('#item-head button')].find((b) => b.textContent === 'Rename') as HTMLButtonElement;
    rename.click();
    const input = d.getElementById('item-title-input') as HTMLInputElement;
    expect(input.value).toBe('Second task');
    input.value = 'Better name';
    input.dispatchEvent(new dom.window.Event('input'));
    input.blur();
    dom.window.dispatchEvent(new dom.window.Event('hashchange'));
    await tick(60);
    expect((d.getElementById('item-title-input') as HTMLInputElement).value).toBe('Better name'); // a redraw keeps what was typed
    // a refusal (not the owner) is shown and the form stays
    (dom.window as any).fetch = ((orig) => async (path: string, init: { body: string }) => {
      if (path.endsWith('/setTitle')) { fake.calls.push({ op: 'setTitle', req: JSON.parse(init.body) }); return { ok: true, status: 200, json: async () => ({ ok: true, res: { ok: false, reason: 'not-owner', state: null, rev: null } }) }; }
      return orig(path, init);
    })((dom.window as any).fetch);
    d.getElementById('item-title-form')!.dispatchEvent(new dom.window.Event('submit', { cancelable: true, bubbles: true }));
    await tick(60);
    expect(d.getElementById('flash')!.textContent).toMatch(/^Title of .*t2 Second task: ./);
    expect(d.getElementById('flash')!.className + d.querySelector('#flash > div')!.className).toContain('bad');
    expect((d.getElementById('item-title-input') as HTMLInputElement).value).toBe('Better name');
    expect(fake.calls.filter((c) => c.op === 'setTitle').map((c) => [c.req.taskId, c.req.title])).toEqual([['t2', 'Better name']]);
    expect(fake.calls.find((c) => c.op === 'setTitle')!.req.commandId).toMatch(/^web:/);
    // Escape closes the form without a call
    d.getElementById('item-title-input')!.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Escape' }));
    await tick(60);
    expect(d.getElementById('item-title-form')).toBeNull();
    expect(d.querySelector('#item-head h2')!.textContent).toContain('Second task');
  });

  it('edits the description of the opened task with setBody (expect = the stored text), keeps the draft over a refresh, and a stale answer shows the stored text', async () => {
    const fake = fresh();
    const dom = boot(fake);
    await signIn(dom);
    const d = dom.window.document;
    dom.window.location.hash = '#/item/t2';
    await tick(60);
    let n = 0;
    (dom.window as any).fetch = ((orig) => async (path: string, init: { body: string }) => {
      if (path.endsWith('/setBody')) {
        const req = JSON.parse(init.body);
        fake.calls.push({ op: 'setBody', req });
        const res = ++n === 1 ? { ok: false, reason: 'stale', state: null, rev: null } : { ok: true, taskId: req.taskId, state: 'ready', rev: 2 };
        return { ok: true, status: 200, json: async () => ({ ok: true, res }) };
      }
      return orig(path, init);
    })((dom.window as any).fetch);
    const edit = [...d.querySelectorAll('#item-body button')].find((b) => b.getAttribute('aria-label') === 'Edit task description t2') as HTMLButtonElement;
    expect(edit).toBeDefined();
    edit.click();
    const box = d.querySelector('#item-body textarea') as HTMLTextAreaElement;
    box.value = 'new words';
    box.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
    dom.window.dispatchEvent(new dom.window.Event('hashchange'));
    await tick(60);
    expect((d.querySelector('#item-body textarea') as HTMLTextAreaElement).value).toBe('new words');
    d.querySelector('#item-body form')!.dispatchEvent(new dom.window.Event('submit', { cancelable: true, bubbles: true }));
    await tick(80);
    expect(d.querySelector('#item-body form')!.textContent).toContain('Changed meanwhile');
    expect((d.querySelector('#item-body textarea') as HTMLTextAreaElement).value).toBe('new words');
    d.querySelector('#item-body form')!.dispatchEvent(new dom.window.Event('submit', { cancelable: true, bubbles: true }));
    await tick(80);
    const sent = fake.calls.filter((c) => c.op === 'setBody');
    expect(sent).toHaveLength(2);
    expect(sent[0]!.req.taskId).toBe('t2');
    expect(sent[0]!.req.actor).toBe('user');
    expect(sent[0]!.req.description).toBe('new words');
    expect(typeof sent[0]!.req.expect).toBe('string');
    expect(sent[1]!.req.commandId).not.toBe(sent[0]!.req.commandId);
    expect(d.querySelector('#item-body form')).toBeNull();
  });

  it('a refresh while the rename form is open (focus on Save) keeps the form, the typed text and the refusal', async () => {
    const fake = fresh();
    const dom = boot(fake);
    await signIn(dom);
    const d = dom.window.document;
    (dom.window as any).fetch = ((orig) => async (path: string, init: { body: string }) => {
      if (path.endsWith('/setTitle')) return { ok: true, status: 200, json: async () => ({ ok: true, res: { ok: false, reason: 'not-owner', state: null, rev: null } }) };
      return orig(path, init);
    })((dom.window as any).fetch);
    dom.window.location.hash = '#/item/t1';
    await tick(60);
    ([...d.querySelectorAll('#item-head button')].find((b) => b.textContent === 'Rename') as HTMLButtonElement).click();
    const input = d.getElementById('item-title-input') as HTMLInputElement;
    input.value = 'Typed';
    input.dispatchEvent(new dom.window.Event('input'));
    const save = d.querySelector('#item-title-form button[type="submit"]') as HTMLButtonElement;
    save.focus();
    d.getElementById('item-title-form')!.dispatchEvent(new dom.window.Event('submit', { cancelable: true, bubbles: true }));
    await tick(60);
    const form = d.getElementById('item-title-form');
    dom.window.dispatchEvent(new dom.window.Event('hashchange'));
    await tick(60);
    expect(d.getElementById('item-title-form')).toBe(form); // not redrawn
    expect((d.getElementById('item-title-input') as HTMLInputElement).value).toBe('Typed');
    expect(d.getElementById('flash')!.textContent).toMatch(/^Title of .*t1 First task: ./);
  });

  it('a rename form left open ends when another task is shown, so coming back shows the task again', async () => {
    const fake = fresh();
    const dom = boot(fake);
    await signIn(dom);
    const d = dom.window.document;
    dom.window.location.hash = '#/item/t1';
    await tick(60);
    ([...d.querySelectorAll('#item-head button')].find((b) => b.textContent === 'Rename') as HTMLButtonElement).click();
    expect(d.getElementById('item-title-form')).not.toBeNull();
    dom.window.location.hash = '#/item/t2';
    await tick(60);
    expect(d.getElementById('item')!.textContent).toContain('Second task');
    dom.window.location.hash = '#/item/t1';
    await tick(60);
    expect(d.getElementById('item-title-form')).toBeNull();
    expect(d.querySelector('#item-head h2')!.textContent).toContain('First task');
    expect(d.getElementById('item')!.textContent).toContain('State: ');
  });

  it('while the rename form is open the rest of the task page still updates', async () => {
    const fake = fresh();
    const dom = boot(fake);
    await signIn(dom);
    const d = dom.window.document;
    dom.window.location.hash = '#/item/t1';
    await tick(60);
    ([...d.querySelectorAll('#item-head button')].find((b) => b.textContent === 'Rename') as HTMLButtonElement).click();
    const form = d.getElementById('item-title-form');
    expect(d.getElementById('item')!.textContent).not.toContain('priority 640');
    fake.tasks['t1'] = { ...fake.tasks['t1'], priority: 640 };
    dom.window.dispatchEvent(new dom.window.Event('hashchange'));
    await tick(60);
    expect(d.getElementById('item-title-form')).toBe(form);
    expect(d.getElementById('item')!.textContent).toContain('priority 640');
    expect(d.querySelectorAll('#item-head').length).toBe(1);
  });

  it('a rename that the ledger accepts closes the form and shows the new title', async () => {
    const fake = fresh();
    const dom = boot(fake);
    await signIn(dom);
    const d = dom.window.document;
    (dom.window as any).fetch = ((orig) => async (path: string, init: { body: string }) => {
      if (path.endsWith('/setTitle')) { const req = JSON.parse(init.body); fake.tasks[req.taskId] = { ...fake.tasks[req.taskId], title: req.title }; return { ok: true, status: 200, json: async () => ({ ok: true, res: { ok: true, taskId: req.taskId, state: 'running', rev: 3, transitionSeq: 9, title: { from: 'First task', to: req.title } } }) }; }
      return orig(path, init);
    })((dom.window as any).fetch);
    dom.window.location.hash = '#/item/t1';
    await tick(60);
    ([...d.querySelectorAll('#item-head button')].find((b) => b.textContent === 'Rename') as HTMLButtonElement).click();
    (d.getElementById('item-title-input') as HTMLInputElement).value = '  Clear name  ';
    d.getElementById('item-title-form')!.dispatchEvent(new dom.window.Event('submit', { cancelable: true, bubbles: true }));
    await tick(80);
    expect(d.getElementById('item-title-form')).toBeNull();
    expect(d.querySelector('#item-head h2')!.textContent).toContain('Clear name');
  });

  it('shows the wake of a task as kim wake does, on the board card and in the opened task, read only', async () => {
    const fake = fresh();
    const at = new Date(2030, 1, 1, 9, 0, 0).toISOString();
    fake.tasks['t2'] = { ...fake.tasks['t2'], wakeAt: at, wakeEverySec: 86400, wakeNote: 'check the build' };
    const dom = boot(fake);
    await signIn(dom);
    const d = dom.window.document;
    expect(d.getElementById('board')!.textContent).toContain('wake 2030-02-01 09:00 every 1d');
    dom.window.location.hash = '#/item/t2';
    await tick(60);
    expect(d.getElementById('item')!.textContent).toContain('Wake: 2030-02-01 09:00 every 1d - check the build');
    dom.window.location.hash = '#/item/t1';
    await tick(60);
    expect(d.getElementById('item')!.textContent).not.toContain('Wake:');
  });

  it('falls back to the board on a malformed hash and keeps the page alive', async () => {
    const dom = boot(fresh());
    await signIn(dom);
    const d = dom.window.document;
    dom.window.location.hash = '#/item/t2';
    await tick();
    expect(d.getElementById('view-item')!.hidden).toBe(false);
    dom.window.location.hash = '#/item/%E0%A4%A';
    await tick();
    expect(d.getElementById('view-board')!.hidden).toBe(false);
    expect(d.getElementById('view-item')!.hidden).toBe(true);
  });

  it('a failing server shows the error and does not crash the page', async () => {
    const fake = fresh();
    const dom = boot(fake);
    await signIn(dom);
    fake.failOps.add('find');
    dom.window.dispatchEvent(new dom.window.Event('hashchange'));
    await tick();
    const d = dom.window.document;
    expect(d.getElementById('status')!.textContent).toBe('boom');
    fake.failOps.clear();
    dom.window.dispatchEvent(new dom.window.Event('hashchange'));
    await tick();
    expect(d.getElementById('status')!.textContent).toBe('Connected');
  });

  it('sends a chat entry to the inbox and shows the note', async () => {
    const fake = fresh();
    const dom = boot(fake);
    await signIn(dom);
    const d = dom.window.document;
    dom.window.location.hash = '#/chat';
    await tick();
    (d.getElementById('text') as HTMLTextAreaElement).value = 'hello';
    d.getElementById('send-form')!.dispatchEvent(new dom.window.Event('submit', { cancelable: true, bubbles: true }));
    await tick();
    const sent = fake.calls.filter((c) => c.op === 'addInbox');
    expect(sent).toHaveLength(1);
    expect(sent[0]!.req).toMatchObject({ text: 'hello', channel: 'cli', by: 'user' });
    expect(d.getElementById('note')!.textContent).toBe('Stored: hello');
    expect((d.getElementById('text') as HTMLTextAreaElement).value).toBe('');
  });

  describe('attached reports', () => {
    const art = (id: string, extra: any = {}) => ({ id, taskId: 't1', projectId: null, runId: null, kind: 'report', path: 'report:t1/' + id + '.md', hash: 'h', meta: { title: 'Title of ' + id, format: 'md', bytes: 2048 }, registeredAt: '2029-06-10T12:00:00.000Z', ...extra });
    const doc = (o: any = {}) => ({ ok: true, artifactId: 'r1', taskId: 't1', name: 'design.md', title: 'The design', format: 'md', bytes: 40, hash: 'h', hashOk: true, registeredAt: '2029-06-10T12:00:00.000Z', by: 'session:abc', text: '# Heading\n\n- one\n- two\n\n<img src=x onerror=alert(1)>', ...o });

    it('lists the attached reports of a task with a link that opens them, apart from the other files', async () => {
      const fake = fresh();
      fake.artifacts = { t1: [art('r1'), { id: 'x1', taskId: 't1', runId: null, kind: 'log', path: 'out.log', meta: {}, registeredAt: '' }, { ...art('r2'), path: 'elsewhere/r2.md' }] };
      const dom = boot(fake, '#/item/t1');
      await signIn(dom);
      const d = dom.window.document;
      const links = Array.from(d.querySelectorAll('#item a')).filter((a) => (a as HTMLAnchorElement).getAttribute('href')!.startsWith('#/doc/'));
      expect(links.map((a) => [a.textContent, a.getAttribute('href')])).toEqual([['Title of r1', '#/doc/t1/r1']]);
      expect(d.getElementById('item')!.textContent).toContain('out.log');
      expect(d.getElementById('item')!.textContent).toContain('2.0 KB');
    });

    it('opens a markdown report as formatted text, and never as markup', async () => {
      const fake = fresh();
      fake.docs = { r1: doc() };
      const dom = boot(fake, '#/doc/t1/r1');
      await signIn(dom);
      const d = dom.window.document;
      expect(d.getElementById('view-doc')!.hidden).toBe(false);
      expect(d.getElementById('view-item')!.hidden).toBe(true);
      const box = d.getElementById('doc')!;
      expect(box.querySelector('h2')!.textContent).toBe('The design');
      expect(box.querySelectorAll('li').length).toBe(2);
      expect(box.querySelector('img')).toBeNull();
      expect(box.textContent).toContain('<img src=x onerror=alert(1)>');
      expect(box.querySelector('a.back')!.getAttribute('href')).toBe('#/item/t1');
      expect(fake.calls.filter((c) => c.op === 'reportDocument')[0]!.req).toEqual({ taskId: 't1', artifactId: 'r1' });
    });

    it('shows an html report in a frame that can only open links in a new tab, at the signed address the server gave, and puts none of its markup in the page', async () => {
      const fake = fresh();
      fake.docs = { r1: doc({ format: 'html', name: 'a.html', text: '<html><head><style>p{color:red}</style><script>window.hacked=1</script></head><body><h1 onclick="window.hacked=2">Hello</h1><img src="data:image/png;base64,AA"></body></html>' }) };
      const dom = boot(fake, '#/doc/t1/r1');
      await signIn(dom);
      const d = dom.window.document;
      const box = d.getElementById('doc')!;
      const frames = Array.from(box.querySelectorAll('iframe'));
      expect(frames).toHaveLength(1);
      const f = frames[0]!;
      // only a clicked link may open a tab: no script, no same origin, no forms, no top navigation
      expect(f.getAttribute('sandbox')).toBe('allow-popups allow-popups-to-escape-sandbox');
      expect(f.getAttribute('referrerpolicy')).toBe('no-referrer');
      expect(f.getAttribute('srcdoc')).toBeNull();
      expect(f.getAttribute('src')).toBe('/frame?k=report%3At1%2Fr1&e=1&s=sig');
      expect(fake.calls.filter((c) => c.op === 'frame-ticket').map((c) => c.req)).toEqual([{ key: 'report:t1/r1' }]);
      // nothing of the report is inserted into the page itself
      expect(box.querySelector('h1, img, script, style')).toBeNull();
      expect(box.textContent).not.toContain('Hello');
      expect(box.textContent).toContain('with its own style, without scripts');
      expect((dom.window as any).hacked).toBeUndefined();
    });

    it('says why when the server gives no frame address, and shows no frame', async () => {
      const fake = fresh();
      fake.failOps.add('frame-ticket');
      fake.docs = { r1: doc({ format: 'html', name: 'a.html', text: '<p>x</p>' }) };
      const dom = boot(fake, '#/doc/t1/r1');
      await signIn(dom);
      const box = dom.window.document.getElementById('doc')!;
      expect(box.querySelector('iframe')).toBeNull();
      expect(box.querySelector('.note.bad')!.textContent).toBe('boom');
    });

    it('does not ask for a frame address for a markdown or text report', async () => {
      const fake = fresh();
      fake.docs = { r1: doc() };
      const dom = boot(fake, '#/doc/t1/r1');
      await signIn(dom);
      expect(dom.window.document.querySelector('#doc iframe')).toBeNull();
      expect(fake.calls.some((c) => c.op === 'frame-ticket')).toBe(false);
    });

    it('asks for the text of an open report once, not at each refresh', async () => {
      const fake = fresh();
      fake.docs = { r1: doc() };
      const dom = boot(fake, '#/doc/t1/r1');
      await signIn(dom);
      dom.window.dispatchEvent(new dom.window.Event('hashchange'));
      await tick(100);
      dom.window.dispatchEvent(new dom.window.Event('hashchange'));
      await tick(100);
      expect(fake.calls.filter((c) => c.op === 'reportDocument')).toHaveLength(1);
      expect(dom.window.document.querySelector('#doc h2')!.textContent).toBe('The design');
    });

    it('says what is wrong when the stored file changed or cannot be opened', async () => {
      const fake = fresh();
      fake.docs = { r1: doc({ hashOk: false, format: 'txt', text: 'plain text' }), r2: { ok: false, reason: 'missing-file' } };
      const dom = boot(fake, '#/doc/t1/r1');
      await signIn(dom);
      const d = dom.window.document;
      expect(d.getElementById('doc')!.textContent).toContain('changed after it was attached');
      expect(d.querySelector('#doc pre')!.textContent).toBe('plain text');
      dom.window.location.hash = '#/doc/t1/r2';
      await tick(100);
      expect(d.getElementById('doc')!.textContent).toContain('stored file is gone');
    });
  });
});

/** A line of a card as the command prints it: its name, then the parts, which the page draws on lines of their own. */
const lineOf = (li: Element): string => [...li.childNodes].map((n) => n.textContent).join(' | ');

describe('the todo page in a DOM', () => {
  const item = (id: string, over: Record<string, unknown> = {}) => ({
    id, kind: 'decide', actors: ['person:owner'], taskId: 't1', title: 'First task', targets: [], input: { type: 'choice', options: [{ id: 'A', recommended: true }, { id: 'B', recommended: false }] },
    since: '2026-12-10T00:00:00.000Z', priority: 1, origin: { source: 'ask', askId: id.slice(4), askKind: 'decision', ownerKind: 'task', ownerId: 't1', question: 'Which way?', options: ['A', 'B'] },
    dueAt: null, onDue: null, defaultOption: null, reversible: true, ...over,
  });
  const buttons = (d: Document) => [...d.querySelectorAll('#page button')] as HTMLButtonElement[];
  const byText = (d: Document, t: string) => buttons(d).find((b) => (b.textContent ?? '').includes(t))!;

  it('draws the groups and the CLI line, and a reversible answer is one answerTodo call', async () => {
    const fake = fresh();
    fake.todoItems = [item('ask:q1'), item('ask:q2', { kind: 'review', title: 'Second task', taskId: 't2' })];
    const dom = boot(fake, '#/todo');
    await signIn(dom);
    const d = dom.window.document;
    expect(d.getElementById('nav-todo')!.className).toContain('on');
    expect(d.getElementById('page')!.textContent).toContain('kim todo');
    expect(d.getElementById('page')!.textContent).toContain('2 open, 0 overdue');
    fake.todoItems = [item('ask:q2', { kind: 'review', title: 'Second task', taskId: 't2' })];
    byText(d, 'A (recommended)').click();
    await tick(60);
    const call = fake.calls.find((c) => c.op === 'answerTodo')!;
    expect(call.req).toMatchObject({ commandId: expect.stringMatching(/^web:/), itemId: 'ask:q1', choice: 'A', actor: 'user' });
    expect(d.getElementById('page')!.textContent).toContain('1 open');
  });

  const CLOSED = 'This item was closed before, so this press was not stored.';
  const NOT_STORED = CLOSED + ' What stands is: ';
  const flash = (d: Document) => d.getElementById('flash')!.textContent;
  it('an option pressed after another answer was stored: the page names the answer that stands, the line outlives the next read, and the line of the answer before is gone', async () => {
    const fake = fresh();
    fake.todoItems = [item('ask:q1'), item('ask:q2', { title: 'Second task', taskId: 't2' })];
    fake.answerTodoRes = { ok: true, itemId: 'ask:q2', taskId: 't2', state: 'ready', outcome: 'answered', choice: 'A', since: [{ taskId: 't2', seq: 1, at: 'x', text: 'one more thing' }] };
    const dom = boot(fake, '#/todo/ask%3Aq2');
    await signIn(dom);
    const d = dom.window.document;
    byText(d, 'A (recommended)').click();
    await tick(80);
    expect(flash(d)).toContain('one more thing');
    // the first question was answered with B elsewhere; this page still shows it
    fake.asks = [{ ...ask('q1', 't1', 'direction'), status: 'answered', answer: { choice: 'B', text: 'from Friday' } }] as never;
    fake.answerTodoRes = { ok: false, reason: 'not-open' };
    dom.window.location.hash = '#/todo/ask%3Aq1';
    await tick(80);
    byText(d, 'A (recommended)').click();
    await tick(80);
    expect(flash(d)).toBe('First task: ' + NOT_STORED + 'B: from Friday');
    fake.todoItems = [];
    dom.window.dispatchEvent(new dom.window.Event('hashchange'));
    await tick(80);
    expect(flash(d)).toBe('First task: ' + NOT_STORED + 'B: from Friday');
    expect(flash(d)).not.toContain('one more thing');
  });

  it('the line of an answer before ends with the next press on the same view', async () => {
    const fake = fresh();
    fake.todoItems = [item('ask:q1'), item('ask:q2', { title: 'Second task', taskId: 't2' })];
    fake.answerTodoRes = { ok: true, itemId: 'ask:q1', taskId: 't1', state: 'ready', outcome: 'answered', choice: 'A', since: [{ taskId: 't1', seq: 1, at: 'x', text: 'one more thing' }] };
    const dom = boot(fake, '#/todo');
    await signIn(dom);
    const d = dom.window.document;
    fake.todoItems = [item('ask:q2', { title: 'Second task', taskId: 't2' })];
    byText(d, 'A (recommended)').click();
    await tick(80);
    expect(flash(d)).toContain('one more thing');
    fake.asks = [{ ...ask('q2', 't2', 'direction'), status: 'answered', answer: { choice: 'B' } }] as never;
    fake.answerTodoRes = { ok: false, reason: 'not-open' };
    byText(d, 'A (recommended)').click();
    await tick(80);
    expect(flash(d)).toBe('Second task: ' + NOT_STORED + 'B');
    expect(flash(d)).not.toContain('one more thing');
  });

  it('a refused press is never told as done, not even when the same answer stands; what stands is not guessed when it cannot be read', async () => {
    const run = async (asks: unknown[]) => {
      const fake = fresh();
      fake.todoItems = [item('ask:q1')];
      fake.answerTodoRes = { ok: false, reason: 'not-open' };
      const dom = boot(fake, '#/todo');
      await signIn(dom);
      fake.asks = asks as never;
      byText(dom.window.document, 'A (recommended)').click();
      await tick(80);
      return flash(dom.window.document);
    };
    const row = (over: object) => ({ ...ask('q1', 't1', 'direction'), status: 'answered', ...over });
    expect(await run([row({ answer: { choice: 'A' } })])).toBe('First task: ' + NOT_STORED + 'A');
    expect(await run([row({ status: 'cancelled', answer: null })])).toBe('First task: ' + CLOSED + ' No answer is stored.');
    expect(await run([])).toBe('First task: ' + CLOSED);
  });

  it('a notice that was seen elsewhere before: a second Seen is told as not stored', async () => {
    const fake = fresh();
    fake.todoItems = [item('ask:n1', { kind: 'read', input: { type: 'none', options: [] }, origin: { source: 'ask', askId: 'n1', askKind: 'notice', ownerKind: 'task', ownerId: 't1', question: 'The bake is done.', options: ['seen'] } })];
    fake.answerTodoRes = { ok: false, reason: 'not-open' };
    const dom = boot(fake, '#/todo');
    await signIn(dom);
    byText(dom.window.document, 'I have seen it').click();
    await tick(80);
    expect(flash(dom.window.document)).toBe('First task: ' + CLOSED);
  });

  it('a notice has its own words on the button and in the line after it, not those of a column title', async () => {
    const fake = fresh();
    fake.todoItems = [item('ask:n1', { kind: 'read', input: { type: 'none', options: [] }, origin: { source: 'ask', askId: 'n1', askKind: 'notice', ownerKind: 'task', ownerId: 't1', question: 'The bake is done.', options: ['seen'] } })];
    const dom = boot(fake, '#/todo', { Seen: 'time of the observation', 'I have seen it': 'Got it', 'You have seen it': 'OK' });
    await signIn(dom);
    expect(dom.window.document.getElementById('page')!.textContent).not.toContain('time of the observation');
    byText(dom.window.document, 'Got it').click();
    await tick(80);
    expect(flash(dom.window.document)).toBe('First task: Stored: OK');
  });

  it('the line of an answer before ends with the first tap of a question that needs two', async () => {
    const fake = fresh();
    fake.todoItems = [item('ask:q1'), item('ask:q2', { title: 'Second task', taskId: 't2', reversible: false })];
    fake.answerTodoRes = { ok: true, itemId: 'ask:q1', taskId: 't1', state: 'ready', outcome: 'answered', choice: 'A', since: [{ taskId: 't1', seq: 1, at: 'x', text: 'one more thing' }] };
    const dom = boot(fake, '#/todo');
    await signIn(dom);
    const d = dom.window.document;
    fake.todoItems = [item('ask:q2', { title: 'Second task', taskId: 't2', reversible: false })];
    byText(d, 'A (recommended)').click();
    await tick(80);
    expect(flash(d)).toContain('one more thing');
    byText(d, 'A (recommended)').click();
    await tick(20);
    expect(byText(d, 'Tap again to confirm: A (recommended)')).toBeTruthy();
    expect(flash(d)).not.toContain('one more thing');
    expect(fake.calls.filter((c) => c.op === 'answerTodo')).toHaveLength(1);
  });

  it('typed words stay after a refusal, also when their item is gone, until they are deleted or stored', async () => {
    const fake = fresh();
    const words = { origin: { ...item('ask:q1').origin, words: 'question' } };
    fake.todoItems = [item('ask:q1', words)];
    fake.answerTodoRes = { ok: false, reason: 'not-open' };
    fake.asks = [{ ...ask('q1', 't1', 'direction'), status: 'answered', answer: { text: 'soon' } }] as never;
    const dom = boot(fake, '#/todo/ask%3Aq1');
    await signIn(dom);
    const d = dom.window.document;
    const type = (sel: string, text: string) => { const f = d.querySelector(sel) as HTMLInputElement; f.value = text; f.dispatchEvent(new dom.window.Event('input')); };
    const field = (sel: string) => (d.querySelector(sel) as HTMLInputElement).value;
    const HAND = '#page input[aria-label="Hand to (actor)"]';
    const read = async () => { dom.window.dispatchEvent(new dom.window.Event('hashchange')); await tick(80); };
    type('#page textarea', ' soon ');
    type(HAND, 'person:a');
    byText(d, 'Send my own answer').click();
    await tick(80);
    expect(flash(d)).toBe('First task: ' + NOT_STORED + 'soon');
    expect([field('#page textarea'), field(HAND)]).toEqual([' soon ', 'person:a']);
    // the item leaves the list: the words are shown on their own, on its page and in the list
    fake.todoItems = [];
    await read();
    const left = () => [...d.querySelectorAll('#answers-open .kw-own-answer')].map((n) => n.textContent);
    expect(left().sort()).toEqual([' soon ', 'person:a']);
    dom.window.location.hash = '#/todo';
    await tick(80);
    expect(left().sort()).toEqual([' soon ', 'person:a']);
    // one is deleted by the reader, the other comes back into its field with the item and is stored
    [...d.querySelectorAll('#answers-open button')].map((b) => b as HTMLElement)[left().indexOf('person:a')]!.click();
    [...d.querySelectorAll('#answers-open button')].map((b) => b as HTMLElement)[left().indexOf('person:a')]!.click();
    await tick(20);
    expect(left()).toEqual([' soon ']);
    fake.todoItems = [item('ask:q1', words)];
    fake.answerTodoRes = undefined;
    await read();
    expect(d.getElementById('answers-open')!.hidden).toBe(true);
    expect(field('#page textarea')).toBe(' soon ');
    fake.todoItems = [];
    byText(d, 'Send my own answer').click();
    await tick(80);
    expect(d.getElementById('answers-open')!.hidden).toBe(true);
    expect(d.getElementById('page')!.textContent).toContain('Nothing waits for you.');
  });

  it('a press on a button is always a new request; only sending exactly this again uses the id again, also after the list was read again', async () => {
    const fake = fresh();
    fake.todoItems = [item('ask:q1')];
    fake.failOps.add('answerTodo');
    const dom = boot(fake, '#/todo');
    await signIn(dom);
    const d = dom.window.document;
    const press = async (b: string) => { byText(d, b).click(); await tick(80); };
    await press('A (recommended)');
    expect(flash(d)).toContain('First task: No answer came (boom). It is not known whether this was stored.');
    await press('A (recommended)');
    dom.window.dispatchEvent(new dom.window.Event('hashchange'));
    await tick(80);
    ([...d.querySelectorAll('#answers-open button')] as HTMLButtonElement[]).find((b) => b.textContent === 'Send exactly this again')!.click();
    await tick(80);
    const ids = fake.calls.filter((c) => c.op === 'answerTodo').map((c) => c.req.commandId);
    expect(ids).toHaveLength(3);
    expect(ids[1]).not.toBe(ids[0]);
    expect(ids[2]).toBe(ids[0]);
  });

  it('handed to one, to another and to the first again: three commands', async () => {
    const fake = fresh();
    fake.todoItems = [item('ask:q1')];
    const dom = boot(fake, '#/todo/ask%3Aq1');
    await signIn(dom);
    const d = dom.window.document;
    for (const who of ['person:a', 'person:b', 'person:a']) {
      const to = d.querySelector('#page input[aria-label="Hand to (actor)"]') as HTMLInputElement;
      to.value = who;
      to.dispatchEvent(new dom.window.Event('input'));
      byText(d, 'Hand over').click();
      await tick(80);
    }
    const sent = fake.calls.filter((c) => c.op === 'assignTodo').map((c) => c.req);
    expect(sent.map((r) => r.to)).toEqual(['person:a', 'person:b', 'person:a']);
    expect(new Set(sent.map((r) => r.commandId)).size).toBe(3);
  });

  it('typed words stay in the field after each refusal of the ledger, and what stands is taken from the refusal itself', async () => {
    const run = async (res: object) => {
      const fake = fresh();
      fake.todoItems = [item('ask:q1', { origin: { ...item('ask:q1').origin, words: 'question' } })];
      fake.answerTodoRes = res as never;
      const dom = boot(fake, '#/todo');
      await signIn(dom);
      fake.asks = []; // a read finds nothing
      const d = dom.window.document;
      const field = () => d.querySelector('#page textarea') as HTMLTextAreaElement;
      field().value = ' my own\nwords ';
      field().dispatchEvent(new dom.window.Event('input', { bubbles: true }));
      byText(d, 'A (recommended)').click();
      await tick(80);
      expect(field().value).toBe(' my own\nwords ');
      expect(field().disabled).toBe(false);
      return flash(d);
    };
    expect(await run({ ok: false, reason: 'not-open', stands: { status: 'answered', answer: { choice: 'B', text: 'from Friday' }, by: 'user' } })).toBe('First task: ' + NOT_STORED + 'B: from Friday');
    expect(await run({ ok: false, reason: 'not-open', stands: { status: 'cancelled', answer: null, by: null } })).toBe('First task: ' + CLOSED + ' No answer is stored.');
    expect(await run({ ok: false, reason: 'command-id-used' })).toBe('First task: This request was used for something else before. Press the button of the field again.');
  });

  it('a second dismissal with another reason is told as not stored, with the reason that stands', async () => {
    const fake = fresh();
    fake.todoItems = cardItems();
    fake.ownerCards = { cards: cardsFixture(), notes: [] };
    fake.decisionRow = { id: 'd1', taskId: 't1', kind: 'decision', meta: decisionMeta };
    fake.withdrawRes = { ok: false, reason: 'not-open' };
    const dom = boot(fake, '#/decision/d1');
    await signIn(dom);
    await tick(60);
    const d = dom.window.document;
    const title = cardItems().find((i) => i.id === 'decision:d1')!.title;
    const why = d.querySelector('#page .kw-todo-dismiss input') as HTMLInputElement;
    why.value = 'not needed';
    why.dispatchEvent(new dom.window.Event('input'));
    fake.decisionRow = { id: 'd1', taskId: 't1', kind: 'decision', meta: { ...decisionMeta, state: 'withdrawn', closedAt: '2026-12-25T00:00:00.000Z', closedBy: 'user', closeReason: 'a duplicate' } };
    byText(d, 'Dismiss (wrong request)').click();
    await tick(80);
    expect(fake.calls.filter((c) => c.op === 'withdrawDecision').map((c) => c.req)).toMatchObject([{ id: 'd1', reason: 'not needed', commandId: expect.stringMatching(/^web:/) }]);
    expect(flash(d)).toBe(title + ': ' + CLOSED + ' No answer is stored. Dismissed: a duplicate');
  });

  it('an irreversible answer needs a second tap; a refusal is told at the top of the page', async () => {
    const fake = fresh();
    fake.todoItems = [item('ask:q1', { reversible: false })];
    fake.answerTodoRes = { ok: false, reason: 'not-open' };
    const dom = boot(fake, '#/todo');
    await signIn(dom);
    const d = dom.window.document;
    byText(d, 'B').click();
    await tick();
    expect(fake.calls.some((c) => c.op === 'answerTodo')).toBe(false);
    expect(byText(d, 'B').textContent).toContain('Tap again');
    byText(d, 'B').click();
    await tick(60);
    expect(fake.calls.filter((c) => c.op === 'answerTodo')).toHaveLength(1);
    expect(flash(d)).toContain(CLOSED);
  });

  it('the detail of an item, and an id that is not open any more', async () => {
    const fake = fresh();
    fake.todoItems = [item('ask:q1')];
    const dom = boot(fake, '#/todo/ask%3Aq1');
    await signIn(dom);
    const d = dom.window.document;
    expect(d.getElementById('page')!.textContent).toContain('kim todo show ask:q1');
    expect(d.getElementById('page')!.textContent).toContain('Which way?');
    dom.window.location.hash = '#/todo/ask%3Agone';
    await tick(80);
    expect(d.getElementById('page')!.textContent).toContain('not open any more');
  });

  // The loss test of the owner card (owner-card.md 6b): the page draws the rows of the card exactly as the server gave them, and the commands that answer it. The
  // cards are built with the contract functions from the shapes of the real items of 2026-12-22 (the open decision of #2212, the reviews of #2206 and #2180, a specification gap).
  const rowsOf = (d: Document, itemSel: string) => [...d.querySelectorAll(`${itemSel} .kw-card-row`)].map((r) => ({ label: r.querySelector('.kw-card-label')!.textContent, text: r.querySelector('.kw-card-text')?.textContent?.trim() ?? null, list: [...r.querySelectorAll('li')].map(lineOf) }));
  // A fixed sentence is shown through its key: a time where the reader is, a text of the asker as written, a code as its words.
  const local = (iso: string): string => { const t = new Date(iso); const p = (n: number) => String(n).padStart(2, '0'); return `${t.getFullYear()}-${p(t.getMonth() + 1)}-${p(t.getDate())} ${p(t.getHours())}:${p(t.getMinutes())}`; };
  const told = (text: string, say?: OwnerCardSay | OwnerCardSay[]): string => (say === undefined ? text : Array.isArray(say) ? say.map((x) => told('', x)).join(', ') : say.key.replace(/\{(\w+)\}/g, (_m, n: string) => { const v = say.vals![n]!; return typeof v === 'string' ? v : 'at' in v ? local(v.at) : v.is; }));
  const toldLine = (p: OwnerCardLine): string => [told(p.head, p.words), ...p.notes.map((n) => (n.text === '' ? n.word : `${n.word}: ${told(n.text, n.words)}`))].join(' | ');
  const expectedRows = (card: OwnerCard) => card.rows.map((r) => ({ label: told(r.label, r.labelWords), text: r.text === undefined ? null : told(r.text, r.words), list: r.parts ? r.parts.map(toldLine) : r.list ?? [] }));
  const optionTexts = [{ id: 'approve', label: 'Finish as is', consequence: 'The task becomes done.' }, { id: 'changes', label: 'Give feedback', consequence: 'The task becomes ready to run.' }, { id: 'continue', label: 'Accept and continue', consequence: 'The task becomes ready to run.' }];
  const reviewAsk = { id: 'rv1', kind: 'result_review', question: 'A run finished with a result. Do you accept it?', options: ['approve', 'changes', 'continue'], recommend: 'approve', createdAt: '2026-12-21T14:26:08.870Z' };
  const decisionMeta = { v: 1, by: 'coordinator:x', state: 'open', question: 'How should the engine-build download be opened?', context: 'The manager cannot take https and a password.', options: [{ id: 'A', label: 'Funnel for 7 days', pros: ['can start today'], cons: ['depends on one PC'] }, { id: 'B', label: 'Relay agent', pros: ['no relay PC'], cons: ['policy risk'] }], recommend: 'A', recommendWhy: 'the only option that starts today', reversible: true, chosen: null, note: null, decidedBy: null, decidedAt: null, closedAt: null };
  const cardsFixture = () => ({
    'ask:rv1': ownerCardOfReview({ id: 'ask:rv1', taskId: 't1', title: 'Code work for planners', since: '2026-12-21T14:26:08.870Z' }, reviewAsk, '# R\n\n## Conclusion\nCode is built locally.\n\n## Evidence\n- independent review: PASS-WITH-NOTES', undefined, optionTexts),
    'ask:rv2': ownerCardOfReview({ id: 'ask:rv2', taskId: 't2', title: 'English learning app design', since: '2026-12-21T16:28:00.000Z' }, { ...reviewAsk, id: 'rv2' }, '# Round 4 final report\n\n## Work done\n- contracts', undefined, optionTexts),
    'ask:sg1': ownerCardOfSpecGap({ id: 'ask:sg1', title: 'Market research', since: '2026-12-21T00:31:00.000Z' }, { id: 'sg1', kind: 'spec_gap', question: 'q', options: ['accept-recommended'], recommend: 'accept-recommended', createdAt: '2026-12-21T00:31:00.000Z', items: [{ path: 'budget', reason: 'risk', recommend: { maxTurns: 40 } }, { path: 'goal', reason: 'missing' }] }),
    'decision:d1': ownerCardOfDecision('d1', DecisionMeta.parse(decisionMeta)),
  });
  const cardItems = () => [
    item('ask:rv1', { kind: 'review', title: 'Code work for planners', taskId: 't1', origin: { source: 'ask', askId: 'rv1', askKind: 'result_review', ownerKind: null, ownerId: null, question: 'A run finished', options: ['approve', 'changes', 'continue'] } }),
    item('ask:rv2', { kind: 'review', title: 'English learning app design', taskId: 't2', origin: { source: 'ask', askId: 'rv2', askKind: 'result_review', ownerKind: null, ownerId: null, question: 'A run finished', options: ['approve', 'changes', 'continue'] } }),
    item('ask:sg1', { kind: 'answer', title: 'Market research', taskId: null, input: { type: 'value' }, origin: { source: 'ask', askId: 'sg1', askKind: 'spec_gap', ownerKind: 'milestone', ownerId: 'P-1/M1', question: 'q', options: ['accept-recommended'] } }),
    item('decision:d1', { kind: 'decide', title: 'Engine build download', taskId: 't1', origin: { source: 'decision', decisionId: 'd1', by: 'coordinator:x', question: 'How should the engine-build download be opened?', options: [{ id: 'A', label: 'A. Funnel for 7 days' }, { id: 'B', label: 'B. Relay agent' }], recommend: 'A' } }),
  ];

  it('the list draws the rows of every card as given and the commands that answer it: nothing lost, nothing added', async () => {
    const fake = fresh();
    fake.todoItems = cardItems();
    fake.ownerCards = { cards: cardsFixture(), notes: [] };
    const dom = boot(fake, '#/todo');
    await signIn(dom);
    const d = dom.window.document;
    const cards = [...d.querySelectorAll('#page li.card')];
    expect(cards).toHaveLength(4);
    const fixture = cardsFixture() as Record<string, OwnerCard>;
    const idOf = (href: string): string => (href.startsWith('#/decision/') ? 'decision:' : '') + decodeURIComponent(href.replace(/^#\/(todo|decision)\//, ''));
    for (const c of cards) {
      const id = idOf(c.querySelector('a.q')!.getAttribute('href')!);
      const card = fixture[id]!;
      expect(card, id).toBeDefined();
      const drawn = [...c.querySelectorAll('.kw-card-row')].map((r) => ({ label: r.querySelector('.kw-card-label')!.textContent, text: r.querySelector('.kw-card-text')?.textContent?.trim() ?? null, list: [...r.querySelectorAll('li')].map(lineOf) }));
      expect(drawn, id).toEqual(expectedRows(card));
      const block = c.textContent ?? '';
      for (const line of card.answerWith) expect(block, id).toContain(line.replace(/\s+\[button: .*\]$/, ''));
    }
    // the review without a conclusion heading shows its Missing row first, as the CLI does
    expect(fixture['ask:rv2']!.rows[0]).toMatchObject({ key: 'missing', label: 'Missing', text: 'conclusion, evidence' });
    expect(cards.find((c) => c.querySelector('a.q')!.getAttribute('href')!.includes('rv2'))!.querySelector('.kw-card-row.bad')!.textContent).toContain('the conclusion, the evidence');
    // what the CLI printer prints for a card is in the page text, line for line
    const pageText = d.getElementById('page')!.textContent!;
    for (const card of Object.values(fixture)) for (const r of expectedRows(card)) { expect(pageText).toContain(r.label); for (const l of r.list) for (const part of l.split(' | ')) expect(pageText).toContain(part); if (r.text) expect(pageText).toContain(r.text); }
    expect(renderOwnerCard(fixture['ask:rv1']!).length).toBeGreaterThan(5);
  });

  it('a report without a file time is listed on the todo page and does not break it', async () => {
    const fake = fresh();
    fake.todoItems = cardItems().filter((i) => (i as { kind: string }).kind === 'answer').map((i) => ({ ...(i as object), taskId: 't1' })) as typeof fake.todoItems;
    fake.ownerCards = { cards: {}, notes: [] };
    fake.artifacts = { t1: [{ id: 'r1', taskId: 't1', kind: 'report', path: 'report:t1/a.md', registeredAt: '2026-12-22T00:00:00.000Z', meta: {} }] };
    const dom = boot(fake, '#/todo');
    await signIn(dom);
    const d = dom.window.document;
    expect(d.querySelectorAll('#page li.card')).toHaveLength(1);
    expect(d.querySelector('#page li.card')!.textContent).toContain('Latest report ');
  });

  it('the fixed sentences of an option are shown in the language of the page, an option the asker wrote as it is', async () => {
    const fake = fresh();
    fake.todoItems = cardItems();
    const cards = cardsFixture() as Record<string, any>;
    const parts = [
      { head: 'hold. Put the task on hold', words: { key: 'Put the task on hold' }, notes: [{ word: 'then', text: 'The task becomes on hold.', words: { key: 'The task becomes {status}.', vals: { status: 'on hold' } } }] },
      { head: 'use the cheaper one', notes: [] },
    ];
    cards['ask:rv1'] = { ...cards['ask:rv1'], rows: [{ key: 'options', label: 'Options', list: ['a', 'b'], parts }] };
    fake.ownerCards = { cards, notes: [] };
    const dom = boot(fake, '#/todo', { 'Put the task on hold': 'HOLD-L', then: 'THEN-L', 'The task becomes {status}.': 'BECOMES {status}', 'on hold': 'STATUS-L' });
    await signIn(dom);
    const lines = [...dom.window.document.querySelectorAll('#page .kw-card-list li')].map(lineOf);
    expect(lines).toContain('HOLD-L | THEN-L: BECOMES STATUS-L');
    expect(lines).toContain('use the cheaper one');
  });

  it('a card that cannot be drawn says so in its place, and the other cards are drawn', async () => {
    const fake = fresh();
    fake.todoItems = cardItems();
    const cards = cardsFixture() as Record<string, any>;
    cards['ask:rv1'] = { ...cards['ask:rv1'], rows: [{ key: 'x', label: 'Broken', list: 'not a list' }] };
    fake.ownerCards = { cards, notes: [] };
    const dom = boot(fake, '#/todo');
    await signIn(dom);
    const d = dom.window.document;
    expect(d.querySelectorAll('#page li.card')).toHaveLength(4);
    expect(d.querySelectorAll('#page .kw-card')).toHaveLength(3);
    expect(d.getElementById('page')!.textContent).toContain('This card could not be drawn.');
  });

  it('an item with no card keeps its one-line text, and a server that cannot give cards shows every item as before', async () => {
    const fake = fresh();
    fake.todoItems = cardItems();
    fake.ownerCards = { cards: { 'ask:rv1': (cardsFixture() as Record<string, unknown>)['ask:rv1'] }, notes: [] };
    const dom = boot(fake, '#/todo');
    await signIn(dom);
    const d = dom.window.document;
    expect(d.querySelectorAll('#page .kw-card')).toHaveLength(1);
    expect(d.getElementById('page')!.textContent).toContain('A run finished'); // the other review: its origin text
    const fail = fresh();
    fail.todoItems = cardItems();
    fail.ownerCards = 'fail';
    const dom2 = boot(fail, '#/todo');
    await signIn(dom2);
    expect(dom2.window.document.querySelectorAll('#page .kw-card')).toHaveLength(0);
    expect(dom2.window.document.getElementById('page')!.textContent).toContain('4 open');
  });

  it('an open decision page draws its card, the buttons and the dismiss form; the answer is still one answerTodo call', async () => {
    const fake = fresh();
    fake.todoItems = cardItems();
    fake.ownerCards = { cards: cardsFixture(), notes: [] };
    fake.decisionRow = { id: 'd1', taskId: 't1', kind: 'decision', meta: decisionMeta };
    const dom = boot(fake, '#/decision/d1');
    await signIn(dom);
    await tick(60);
    const d = dom.window.document;
    const drawn = rowsOf(d, '#page');
    expect(drawn).toEqual(expectedRows((cardsFixture() as Record<string, OwnerCard>)['decision:d1']!));
    expect(d.getElementById('page')!.textContent).toContain('Dismiss');
  });

  it('a decision takes an answer in own words: the field keeps the draft and the focus over a refresh, sends it as typed once, and the closed page shows it', async () => {
    const fake = fresh();
    fake.todoItems = cardItems();
    fake.ownerCards = { cards: cardsFixture(), notes: [] };
    fake.decisionRow = { id: 'd1', taskId: 't1', kind: 'decision', meta: decisionMeta };
    const dom = boot(fake, '#/decision/d1');
    await signIn(dom);
    await tick(60);
    const d = dom.window.document;
    const field = () => d.querySelector('#page .kw-todo-actions textarea') as HTMLTextAreaElement;
    expect(field().getAttribute('aria-label')).toBe('Your own answer');
    expect(d.querySelector('#page .kw-todo-dismiss input')).not.toBeNull(); // the reason of a dismissal stays its own field
    expect(byText(d, 'Send my own answer').disabled).toBe(true);
    const words = '  Neither.\nWait <b>a week</b>. ';
    const first = field();
    first.focus();
    first.value = words;
    first.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
    expect(byText(d, 'Send my own answer').disabled).toBe(false);
    fake.todoItems = cardItems().slice(1); // the data changes under the typing
    dom.window.dispatchEvent(new dom.window.Event('hashchange'));
    await tick(80);
    expect(field()).toBe(first);
    expect(d.activeElement).toBe(first);
    fake.answerTodoRes = { ok: false, reason: 'not-open' };
    byText(d, 'Send my own answer').click();
    await tick();
    expect(flash(d)).toContain(CLOSED);
    expect(field().value).toBe(words); // a refusal keeps the draft
    fake.answerTodoRes = undefined;
    fake.todoItems = [];
    fake.decisionRow = { id: 'd1', taskId: 't1', kind: 'decision', meta: { ...decisionMeta, state: 'decided', answer: words, decidedBy: 'user', decidedAt: '2026-12-25T00:00:00.000Z' } };
    const send = byText(d, 'Send my own answer');
    send.click();
    send.click(); // a double tap
    await tick(80);
    const calls = fake.calls.filter((c) => c.op === 'answerTodo');
    expect(calls).toHaveLength(2); // the refused one and one more
    expect(calls[1]!.req).toMatchObject({ commandId: expect.stringMatching(/^web:/), itemId: 'decision:d1', text: words });
    expect(calls[1]!.req.choice).toBeUndefined();
    expect(d.querySelector('#page .kw-own-answer')!.textContent).toBe(words);
    expect(d.querySelector('#page textarea')).toBeNull();
  });

  it.each(['question', 'review', 'wait', 'spec'])('an ordinary question (%s) takes own words alone: one field, one button, one answer with the text as typed', async (words) => {
    const fake = fresh();
    const spec = words === 'spec';
    fake.todoItems = [item('ask:q1', { kind: spec ? 'answer' : 'decide', ...(spec ? { input: { type: 'value' } } : {}), origin: { source: 'ask', askId: 'q1', askKind: 'direction', words, ownerKind: null, ownerId: null, question: 'Which way?', options: ['a', 'b'] } })];
    const dom = boot(fake, '#/todo');
    await signIn(dom);
    const d = dom.window.document;
    const field = d.querySelector('#page .kw-todo-actions textarea') as HTMLTextAreaElement;
    expect(d.querySelectorAll('#page textarea')).toHaveLength(1);
    expect(byText(d, 'Send my own answer').disabled).toBe(true);
    const text = ' Neither,\n do <b>c</b>. ';
    field.value = text;
    field.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
    byText(d, 'Send my own answer').click();
    await tick(40);
    const calls = fake.calls.filter((c) => c.op === 'answerTodo');
    expect(calls).toHaveLength(1);
    expect(calls[0]!.req).toMatchObject({ itemId: 'ask:q1', text });
    expect(calls[0]!.req.choice).toBeUndefined();
  });

  it('a failed todo read shows no list and no buttons, and the status says the refresh failed', async () => {
    const fake = fresh();
    fake.failOps.add('todo');
    const dom = boot(fake, '#/todo');
    await signIn(dom);
    const d = dom.window.document;
    expect(d.querySelectorAll('#page button')).toHaveLength(0);
    expect(d.getElementById('status')!.textContent).not.toBe('Connected');
  });

  it('the actor picker: Everyone reads the list of every actor and the CLI line says so; Me goes back', async () => {
    const fake = fresh();
    fake.todoItems = [item('ask:q1')];
    const dom = boot(fake, '#/todo');
    await signIn(dom);
    const d = dom.window.document;
    expect(fake.calls.filter((c) => c.op === 'todo' && c.req.actor === 'me').length).toBeGreaterThan(0);
    byText(d, 'Everyone').click();
    await tick(80);
    expect(fake.calls.filter((c) => c.op === 'todo' && c.req.actor === 'all')).not.toHaveLength(0);
    expect(d.getElementById('page')!.textContent).toContain('kim todo --actor all');
    expect(byText(d, 'Everyone').getAttribute('aria-pressed')).toBe('true');
    fake.calls.length = 0;
    byText(d, 'Me').click();
    await tick(80);
    expect(fake.calls.filter((c) => c.op === 'todo').map((c) => c.req.actor)).toContain('me');
  });

  it('says how many ready tasks are open to any person, and opens them as a list of their own; a title opens the task', async () => {
    const fake = fresh();
    fake.todoItems = [item('ask:q1'), item('ask:q2')];
    const dom = boot(fake, '#/todo');
    await signIn(dom);
    const d = dom.window.document;
    byText(d, 'Ready for anyone (2)').click();
    await tick(80);
    expect(fake.calls.filter((c) => c.op === 'todo').pop()!.req).toMatchObject({ actor: 'person:*' });
    expect(d.getElementById('page')!.textContent).toContain('kim todo --actor "person:*"');
    expect(byText(d, 'Ready for anyone (2)').getAttribute('aria-pressed')).toBe('true');
    fake.todoItems = [item('work:t1', { kind: 'work', input: { type: 'none' }, origin: { source: 'task', taskId: 't1', state: 'ready' } })];
    byText(d, 'Me').click();
    await tick(80);
    expect(d.querySelector('#page a.q')!.getAttribute('href')).toBe('#/item/t1');
  });

  it('the disarm timer belongs to the page: leaving the page or opening another item removes it and the arm', async () => {
    const fake = fresh();
    fake.todoItems = [item('ask:q1', { reversible: false }), item('ask:q2', { reversible: false })];
    const dom = boot(fake, '#/todo');
    await signIn(dom);
    const d = dom.window.document;
    const setT = dom.window.setTimeout.bind(dom.window);
    // count the timers the page has pending: set minus cleared or fired
    const live = new Set<unknown>();
    (dom.window as any).setTimeout = (fn: () => void, ms: number) => { const id: any = setT(() => { live.delete(id); fn(); }, ms); if (ms >= 5000) live.add(id); return id; };
    const clearT = dom.window.clearTimeout.bind(dom.window);
    (dom.window as any).clearTimeout = (id: unknown) => { live.delete(id); clearT(id as number); };
    byText(d, 'A').click(); // the first tap arms
    await tick();
    expect(live.size).toBe(1);
    dom.window.location.hash = '#/todo/ask%3Aq2'; // another item
    await tick(80);
    expect(live.size).toBe(0);
    dom.window.location.hash = '#/todo';
    await tick(80);
    expect(byText(d, 'A').textContent).not.toContain('Tap again');
    byText(d, 'A').click();
    await tick();
    expect(live.size).toBe(1);
    dom.window.location.hash = '#/board'; // another page
    await tick(80);
    expect(live.size).toBe(0);
    d.getElementById('page')!.textContent = 'MARK';
    await tick(100);
    expect(d.getElementById('page')!.textContent).toBe('MARK'); // nothing draws into the page after it was left
    expect(fake.calls.some((c) => c.op === 'answerTodo')).toBe(false);
  });
});

describe('media on the task page', () => {
  const row = (id: string, mime: string, state: string, extra: Record<string, unknown> = {}) => ({ id, kind: 'media', path: `media:local/t1/${id}/x`, registeredAt: '2030-01-01T00:00:00.000Z', meta: { title: `title of ${id}`, name: `${id}.bin`, mime, bytes: 2048, state, capturedBy: 'person', pinned: false, ...extra } });

  it('lists each clip, opens a player on demand, keeps it across a refresh, and says why a removed one is gone', async () => {
    const fake = fresh();
    fake.artifacts = { t1: [row('v1', 'video/mp4', 'stored'), row('i1', 'image/png', 'stored'), row('old', 'video/webm', 'evicted'), row('cut', 'video/mp4', 'aborted')] };
    const dom = boot(fake, '#/item/t1');
    await signIn(dom);
    const d = dom.window.document;
    const box = d.getElementById('item-media')!;
    expect(box.textContent).toContain('title of v1');
    expect(box.textContent).toContain('Removed to save space.');
    expect(box.textContent).not.toContain('title of cut');
    expect(d.getElementById('item')!.textContent).not.toContain('media:local');
    // Nothing is asked for and nothing is in the page before a player is opened.
    expect(box.querySelector('video, img, a')).toBeNull();
    expect(fake.calls.some((c) => c.op === 'media-ticket')).toBe(false);

    const button = (text: string, nth = 0) => [...box.querySelectorAll('button')].filter((b) => b.textContent === text)[nth]!;
    button('Play').click();
    button('Show').click();
    await tick();
    const video = box.querySelector('video')!;
    expect(video.getAttribute('src')).toBe('/media/t1/v1?e=1&s=sig');
    expect(video.hasAttribute('controls')).toBe(true);
    expect(video.hasAttribute('autoplay')).toBe(false);
    expect(box.querySelector('img')!.getAttribute('src')).toBe('/media/t1/i1?e=1&s=sig');

    dom.window.dispatchEvent(new dom.window.Event('hashchange'));
    await tick();
    expect(box.querySelector('video')).toBe(video);

    // jsdom does not navigate: what the download would follow is noted instead.
    const followed: Array<{ href: string | null; name: string }> = [];
    dom.window.HTMLAnchorElement.prototype.click = function (this: HTMLAnchorElement) { followed.push({ href: this.getAttribute('href'), name: this.download }); };
    button('Download').click();
    await tick();
    expect(followed).toEqual([{ href: '/media/t1/v1?e=1&s=sig', name: 'v1.bin' }]);
    expect(d.querySelectorAll('a[href^="/media/"]')).toHaveLength(0);

    fake.artifacts.t1[0]!.meta.state = 'deleted';
    dom.window.dispatchEvent(new dom.window.Event('hashchange'));
    await tick();
    expect(box.querySelector('video')).toBeNull();
    expect(box.textContent).toContain('Deleted.');

    dom.window.location.hash = '#/board';
    await tick();
    expect(box.textContent).toBe('');
  });
});
