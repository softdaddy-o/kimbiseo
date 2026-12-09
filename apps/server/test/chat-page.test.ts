import { runInNewContext } from 'node:vm';
import { describe, expect, it } from 'vitest';
import { CHAT_SCRIPT, chatPageHtml, chatPages } from '../src/chat-page.js';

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

  it('the remember-token box is unchecked by default', () => {
    expect(html).toMatch(/<input id="remember" type="checkbox">/);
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
});
