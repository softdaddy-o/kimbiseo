import { runInNewContext } from 'node:vm';
import { JSDOM } from 'jsdom';
import { describe, expect, it } from 'vitest';
import { CHAT_SCRIPT, chatPageHtml, chatPages, chatPagesFor } from '../src/chat-page.js';
import { WEB_STRING_KEYS } from '../src/web/string-keys.js';
import { webStringUses } from './web-string-uses.js';

// The page as text (no socket): nothing external, a phone viewport, and the script that the page runs parses and exposes its core.

const html = chatPageHtml('NONCE123', 2);

describe('the chat page', () => {
  it('loads nothing from outside: no external address, no script or style file, no font, no image, no frame, no inline event attribute', () => {
    expect(html).not.toMatch(/https?:\/\//i);
    expect(html).not.toMatch(/<script[^>]*\ssrc=/i);
    expect(html).not.toMatch(/<link\b/i);
    expect(html).not.toMatch(/<img\b|<iframe\b|<object\b|<embed\b|<form[^>]*\saction=/i);
    expect(html).not.toMatch(/@import|url\(/i);
    expect(html).not.toMatch(/\son[a-z]+\s*=/i);
    // every inline script and style carries the nonce of the response, so the content-security-policy lets exactly these run
    for (const tag of html.match(/<(script|style)\b[^>]*>/gi) ?? []) expect(tag).toContain('nonce="NONCE123"');
  });

  it('is made for a phone: a viewport, no fixed width wider than the screen, long words wrap, and the page never scrolls sideways', () => {
    expect(html).toMatch(/<meta name="viewport" content="width=device-width, initial-scale=1">/);
    expect(html).toMatch(/overflow-x:\s*hidden/);
    expect(html).toMatch(/box-sizing:\s*border-box/);
    expect(html).toMatch(/overflow-wrap:\s*anywhere/);
    // no pixel width above 360 on any rule (max-width is in rem, the rest is relative)
    for (const m of html.matchAll(/(?<![-\w])(?:min-)?width:\s*(\d+)px/g)) expect(Number(m[1])).toBeLessThanOrEqual(360);
    // buttons are large enough to tap
    expect(html).toMatch(/min-height:\s*44px/);
  });

  it('shows what the user or the ledger wrote only as text, never as markup', () => {
    expect(CHAT_SCRIPT).not.toMatch(/innerHTML|outerHTML|insertAdjacentHTML|document\.write|eval\(|new Function/);
  });

  it('the script parses and exposes the core without a document', () => {
    const ctx: Record<string, unknown> = {};
    runInNewContext(CHAT_SCRIPT, { window: ctx, globalThis: ctx });
    expect(typeof (ctx.KimChat as { makeCore: unknown }).makeCore).toBe('function');
  });

  it('the page is served at / and gets the ledger major from the server', () => {
    const body = chatPages['/']!.body({ nonce: 'n', contractMajor: (m) => (m === 'ledger' ? 7 : undefined) });
    expect(body).toContain('window.KIM_LEDGER_MAJOR = 7;');
    expect(chatPages['/']!.contentType).toMatch(/^text\/html/);
  });

  it('the remember-token box is checked by default', () => {
    expect(html).toMatch(/<input id="remember" type="checkbox" checked>/);
  });

  it('keeps a saved token after a transient unauthorized response, but forgets a token after an explicit reauthentication failure', async () => {
    const unauthorized = () => ({ ok: false, status: 401, json: async () => ({ ok: false, error: { message: 'Unauthorized' } }) });
    const wait = () => new Promise((resolve) => setTimeout(resolve, 25));
    const auto = new JSDOM(chatPageHtml('N', 2), {
      runScripts: 'dangerously', pretendToBeVisual: true, url: 'http://page.invalid/',
      beforeParse(win) {
        win.localStorage.setItem('kim.token', 'saved-token');
        (win as any).fetch = async () => unauthorized();
      },
    });
    await wait();
    expect(auto.window.localStorage.getItem('kim.token')).toBe('saved-token');
    expect((auto.window.document.getElementById('login') as HTMLElement).hidden).toBe(false);
    auto.window.close();

    const explicit = new JSDOM(chatPageHtml('N', 2), {
      runScripts: 'dangerously', pretendToBeVisual: true, url: 'http://page.invalid/',
      beforeParse(win) { (win as any).fetch = async () => unauthorized(); },
    });
    const d = explicit.window.document;
    (d.getElementById('token') as HTMLInputElement).value = 'bad-token';
    d.getElementById('login-form')!.dispatchEvent(new explicit.window.Event('submit', { cancelable: true, bubbles: true }));
    await wait();
    expect(explicit.window.localStorage.getItem('kim.token')).toBeNull();
    explicit.window.close();
  });

  it('a send that failed on the network is repeated with the same command id, and a new text or a success starts a new one', async () => {
    const ctx: Record<string, unknown> = {};
    runInNewContext(CHAT_SCRIPT, { window: ctx, globalThis: ctx });
    const seen: string[] = [];
    let failNext = true;
    const fetch = async (_p: string, init: { body: string }) => {
      const req = JSON.parse(init.body) as { commandId: string };
      seen.push(req.commandId);
      if (failNext) {
        failNext = false;
        throw new Error('network down');
      }
      return { ok: true, json: async () => ({ ok: true, res: { id: 'in-1' } }) };
    };
    const core = (ctx.KimChat as { makeCore(env: unknown): { send(t: string, task: string | null): Promise<unknown> } }).makeCore({ fetch, token: 't', major: 1, now: Date.now, random: Math.random });
    await expect(core.send('hello', null)).rejects.toThrow(/network down/);
    await core.send('hello', null);
    expect(seen).toHaveLength(2);
    expect(seen[1]).toBe(seen[0]);
    await core.send('hello', null); // the earlier one finished: a new entry
    expect(seen[2]).not.toBe(seen[0]);
    failNext = true;
    await expect(core.send('one', null)).rejects.toThrow();
    await core.send('another', null); // other text: another id
    expect(seen[4]).not.toBe(seen[3]);
  });
  it('a result question shows its task, the result summary and the files; its task stands in the review group; a task opens up with runs and thread; changes carries the reason', async () => {
    const ctx: Record<string, unknown> = {};
    runInNewContext(CHAT_SCRIPT, { window: ctx, globalThis: ctx });
    const calls: string[] = [];
    const task = { id: 'T1', title: 'Fix the parser', project: 'docs-code', state: 'running', rev: 3, updatedAt: '2026-12-10T00:00:00Z' };
    const ask = { id: 'A1', taskId: 'T1', kind: 'result_review', decision: 'accept-result', subject: 'result-review:R1', question: 'A run finished with a result. Do you accept it?', options: ['approve', 'changes'], recommend: 'approve', status: 'open', createdAt: '2026-12-10T00:00:00Z' };
    const answers: Record<string, unknown> = {
      'ledger/asks': [ask],
      'ledger/todo': [{ taskId: 'T1', kind: 'review' }],
      'ledger/inbox': [],
      'ledger/recentExchanges': [],
      'ledger/find': [task, { id: 'T2', title: 'Other', project: null, state: 'ready', rev: 1, updatedAt: '2026-12-09T00:00:00Z' }],
      'ledger/get': task,
      'ledger/artifactsList': [{ kind: 'file', path: 'out/summary.txt', runId: 'R1' }],
      'ledger/thread': [{ by: 'user', kind: 'comment', text: 'go', at: 'x' }],
      'sessions/byTask': [{ id: 'R1', status: 'ended', outcome: 'result', result: { summary: 'Fixed it in two files.' } }],
    };
    const fetch = async (p: string, init: { body: string }) => {
      const m = /^\/api\/(\w+)\/v(\d+)\/(\w+)$/.exec(p)!;
      calls.push(m[1] + '/' + m[3]);
      const states = (JSON.parse(init.body) as { states?: string[] }).states;
      if (m[3] === 'find' && states?.[0] === 'done') return { ok: true, json: async () => ({ ok: true, res: [{ id: 'T3', title: 'Old', project: null, state: 'done', rev: 1, updatedAt: 'x' }] }) };
      return { ok: true, json: async () => ({ ok: true, res: answers[m[1] + '/' + m[3]] ?? { ok: true, taskId: 'T1', state: 'done', body: init.body } }) };
    };
    type Core = { load(): Promise<any>; detail(id: string): Promise<any>; answer(a: unknown, typed: string, reason?: string): Promise<string>; answerFor(a: unknown, typed: string, reason?: string, own?: boolean): any };
    const core = (ctx.KimChat as { makeCore(env: unknown): Core }).makeCore({ fetch, token: 't', major: 2, sessionsMajor: 1, now: Date.now, random: Math.random });
    const state = await core.load();
    expect(state.questions[0]).toMatchObject({ title: 'Fix the parser', project: 'docs-code', summary: 'Fixed it in two files.', artifacts: [{ path: 'out/summary.txt' }] });
    expect(state.tasks.review.map((x: { id: string }) => x.id)).toEqual(['T1']);
    expect(state.tasks.ready.map((x: { id: string }) => x.id)).toEqual(['T2']);
    expect(state.tasks.running).toEqual([]);
    expect(state.tasks.done.map((x: { id: string }) => x.id)).toEqual(['T3']);
    const d = await core.detail('T1');
    expect(d.runs[0]).toMatchObject({ summary: 'Fixed it in two files.' });
    expect(d.thread).toHaveLength(1);
    expect(d.artifacts[0].path).toBe('out/summary.txt');
    expect(core.answerFor(ask, 'changes', ' split it ')).toEqual({ ok: true, answer: { choice: 'changes', text: 'split it' } });
    expect(core.answerFor(ask, ' my\nown ', undefined, true)).toEqual({ ok: true, answer: { text: ' my\nown ' } });
    expect(core.answerFor(ask, '  ', undefined, true)).toMatchObject({ ok: false });
    expect(core.answerFor(ask, 'approve')).toEqual({ ok: true, answer: { choice: 'approve' } });
    // a button gives the option itself: it is never read as a number in the list, nor as another option in other capital letters
    const of = (options: string[]) => ({ ...ask, kind: 'direction', decision: null, options });
    for (const options of [['A', '1'], ['2', '1'], ['a', 'A'], ['A', '1 '], ['A', ' ']]) for (const o of options) expect(core.answerFor(of(options), o)).toEqual({ ok: true, answer: { choice: o } });
    expect(core.answerFor(of(['A', 'B']), '1')).toMatchObject({ ok: false });
  });

  it('without the sessions major the page still works and shows no result summary', async () => {
    const ctx: Record<string, unknown> = {};
    runInNewContext(CHAT_SCRIPT, { window: ctx, globalThis: ctx });
    const fetch = async (p: string) => ({ ok: true, json: async () => ({ ok: true, res: p.includes('/ledger/') && p.endsWith('/get') ? { id: 'T1', title: 't', project: null, state: 'running' } : p.endsWith('/asks') ? [{ id: 'A1', taskId: 'T1', kind: 'result_review', subject: 'result-review:R1', question: 'q', options: ['approve', 'changes'], recommend: null }] : [] }) });
    const core = (ctx.KimChat as { makeCore(env: unknown): { load(): Promise<any> } }).makeCore({ fetch, token: 't', major: 2, now: Date.now, random: Math.random });
    const state = await core.load();
    expect(state.questions[0].summary).toBeNull();
  });

  it('sends the tag of the last answer and takes a 304 as that answer; a changed answer is told by takeChanged', async () => {
    const ctx: Record<string, unknown> = {};
    runInNewContext(CHAT_SCRIPT, { window: ctx, globalThis: ctx });
    const seen: Array<string | undefined> = [];
    let version = 1;
    const fetch = async (_p: string, init: { headers: Record<string, string> }) => {
      const sent = init.headers['if-none-match'];
      seen.push(sent);
      const text = JSON.stringify({ ok: true, res: [{ v: version }] });
      if (sent === `"v${version}"`) return { ok: false, status: 304 };
      return { ok: true, status: 200, headers: { get: (n: string) => (n === 'etag' ? `"v${version}"` : null) }, text: async () => text };
    };
    const core = (ctx.KimChat as { makeCore(env: unknown): { call(op: string, r: unknown): Promise<any>; takeChanged(): boolean } }).makeCore({ fetch, token: 't', major: 2, now: Date.now, random: Math.random });
    expect(await core.call('find', { a: 1 })).toEqual([{ v: 1 }]);
    expect(core.takeChanged()).toBe(true);
    expect(await core.call('find', { a: 1 })).toEqual([{ v: 1 }]);
    expect(core.takeChanged()).toBe(false);
    version = 2;
    expect(await core.call('find', { a: 1 })).toEqual([{ v: 2 }]);
    expect(core.takeChanged()).toBe(true);
    expect(seen).toEqual([undefined, '"v1"', '"v1"']);
  });

  it('a failed call after a held answer throws instead of returning the held copy, and a server without a tag sends no if-none-match', async () => {
    const ctx: Record<string, unknown> = {};
    runInNewContext(CHAT_SCRIPT, { window: ctx, globalThis: ctx });
    const seen: Array<string | undefined> = [];
    let fail = false;
    const fetch = async (_p: string, init: { headers: Record<string, string> }) => {
      seen.push(init.headers['if-none-match']);
      if (fail) return { ok: false, status: 500, text: async () => JSON.stringify({ ok: false, error: { message: 'boom' } }) };
      return { ok: true, status: 200, headers: { get: () => null }, text: async () => JSON.stringify({ ok: true, res: [] }) };
    };
    const core = (ctx.KimChat as { makeCore(env: unknown): { call(op: string, r: unknown): Promise<any> } }).makeCore({ fetch, token: 't', major: 2, now: Date.now, random: Math.random });
    await core.call('find', {});
    await core.call('find', {});
    expect(seen).toEqual([undefined, undefined]);
    fail = true;
    await expect(core.call('find', {})).rejects.toThrow('boom');
  });

  it('every element the script looks up exists in the page, and no hash can stop the page', () => {
    const body = html.slice(html.indexOf('<body>'), html.indexOf('<script', html.indexOf('<body>')));
    const made = new Set([...CHAT_SCRIPT.matchAll(/\.id = '([\w-]+)'/g)].map((m) => m[1]));
    for (const m of CHAT_SCRIPT.matchAll(/\$\('([\w-]+)'\)/g)) expect(body.includes(`id="${m[1]}"`) || made.has(m[1]!), m[1]).toBe(true);
    expect(CHAT_SCRIPT).toMatch(/try \{ return \{ name: 'item', id: decodeURIComponent/);
    expect(CHAT_SCRIPT).toMatch(/\.then\(loop, loop\)/);
  });

  it('every text the page translates is listed for the dictionary check, and no listed one is unused', () => {
    const { keys, unknown } = webStringUses();
    // a T() call with a computed argument must say where its texts come from (web-string-uses.ts)
    expect(unknown).toEqual([]);
    expect(keys.filter((k) => !WEB_STRING_KEYS.includes(k))).toEqual([]);
    expect(WEB_STRING_KEYS.filter((k) => !keys.includes(k))).toEqual([]);
  });

  it('the page text is English; a translation map from the config folder is the only other language, put in as safe JSON', () => {
    const ctx: Record<string, unknown> = { KIM_STRINGS: { 'Sent': 'X', '{n} min ago': '{n} m' } };
    runInNewContext(CHAT_SCRIPT, { window: ctx, globalThis: ctx });
    const T = (ctx.KimChat as { T(en: string, v?: Record<string, unknown>): string }).T;
    expect(T('Sent')).toBe('X');
    expect(T('{n} min ago', { n: 5 })).toBe('5 m');
    expect(T('Not translated')).toBe('Not translated');
    const evil = chatPageHtml('n', 2, 1, { a: '</script><img src=x>', b: '\u2028' });
    expect(evil).not.toMatch(/<\/script><img/);
    expect(evil).toContain('window.KIM_STRINGS = ');
    const served = chatPagesFor(() => ({ Sent: 'Y' }))['/']!.body({ nonce: 'n', contractMajor: () => 1 });
    expect(served).toContain('"Sent":"Y"');
    expect(chatPageHtml('n', 2)).toContain('window.KIM_STRINGS = {};');
  });

  it('a result that is only a tool call (the old broken summaries) is shown as no summary', () => {
    const ctx: Record<string, unknown> = {};
    runInNewContext(CHAT_SCRIPT, { window: ctx, globalThis: ctx });
    const core = (ctx.KimChat as { makeCore(env: unknown): { cleanSummary(t: unknown): string | null } }).makeCore({ fetch: async () => ({}), token: 't', major: 2, now: Date.now, random: Math.random });
    expect(core.cleanSummary('<invoke name="Read">')).toBeNull();
    expect(core.cleanSummary('<parameter name="Read">')).toBeNull();
    expect(core.cleanSummary('\n<invoke name="Read">\n<parameter name="file_path">x</parameter>')).toBeNull();
    expect(core.cleanSummary('Fixed it in two files.')).toBe('Fixed it in two files.');
    expect(core.cleanSummary(null)).toBeNull();
  });

  it('labels a question by the kind of act it asks for, from the one table of action kinds', () => {
    expect(CHAT_SCRIPT).toContain('{"direction":"Decision","decision":"Decision","spec_gap":"Specification gap","result_review":"Result check","user_action":"Your action","notice":"To read"}');
  });
});
