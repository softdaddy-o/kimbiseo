import { describe, expect, it } from 'vitest';
import { createSubmitLinks, submitPageOf } from '../src/submit-links.js';

const PAGE = { link: 'https://host/submit/{change}?workspace={workspace}', list: 'http://page/workspaces', check: 'http://page/ready/{change}?workspace={workspace}' };

/** A submit page: which change list each workspace holds. `null` for a workspace: it cannot be read. */
function submitPage(holds: Record<string, string[] | null>, o: { listStatus?: number; waitFor?: Promise<void> } = {}) {
  const asked: string[] = [];
  const get = (async (url: string) => {
    asked.push(url);
    await o.waitFor;
    const u = new URL(url);
    const answer = (status: number, body: unknown) => new Response(JSON.stringify(body), { status });
    if (u.pathname === '/workspaces') return o.listStatus ? answer(o.listStatus, {}) : answer(200, { workspaces: Object.keys(holds).map((id) => ({ id })) });
    const change = u.pathname.split('/').pop()!;
    const held = holds[u.searchParams.get('workspace')!];
    if (held === null) return answer(503, { detail: 'not reachable' });
    return held?.includes(change) ? answer(200, { change, ready: true }) : answer(409, { detail: 'another client' });
  }) as unknown as typeof fetch;
  return { get, asked };
}
function linksOf(get: typeof fetch, waitMs = 1000) {
  const clock = { at: 0 };
  const warnings: string[] = [];
  const s = createSubmitLinks({ now: () => clock.at, warn: (m, f) => void warnings.push(`${m}: ${String(f.error)}`), fetch: get, waitMs });
  return { clock, warnings, links: (changes: string[]) => s.links(changes.map((change) => ({ change, page: PAGE }))), link: async (change: string, page = PAGE) => (await s.links([{ change, page }]))[0] };
}

describe('the submit link of a change list on a page with several workspaces', () => {
  it('a change list of the default workspace gets the default workspace', async () => {
    const { get } = submitPage({ default: ['5'], other: ['6'] });
    expect(await linksOf(get).link('5')).toBe('https://host/submit/5?workspace=default');
  });

  it('a change list of another workspace gets that workspace, also when a third one cannot be read', async () => {
    const { get } = submitPage({ default: ['5'], gone: null, 'check-6': ['6'] });
    expect(await linksOf(get).link('6')).toBe('https://host/submit/6?workspace=check-6');
  });

  it('a change list that no workspace holds gets no link; neither does one that two claim', async () => {
    const { get } = submitPage({ default: ['5', '8'], other: ['8'], gone: null });
    const l = linksOf(get);
    expect(await l.link('7')).toBeNull();
    expect(await l.link('8')).toBeNull();
  });

  it('a page that does not answer, and an incomplete setting, give no link and one line in the log', async () => {
    const down = linksOf(submitPage({}, { listStatus: 503 }).get);
    expect(await down.link('5')).toBeNull();
    expect(await down.link('5')).toBeNull();
    expect(down.warnings).toEqual([expect.stringContaining('status 503')]);
    const half = linksOf(submitPage({ default: ['5'] }).get);
    expect(await half.link('5', { ...PAGE, check: undefined as never })).toBeNull();
    expect(half.warnings).toHaveLength(1);
  });

  it('asks nothing for a ref that is no change number, and nothing for a link without {workspace}', async () => {
    const { get, asked } = submitPage({ default: ['5'] });
    const l = linksOf(get);
    expect(await l.link('5&workspace=x')).toBeNull();
    expect(await l.link('../5', { link: 'https://host/{change}' } as never)).toBeNull();
    expect(await l.link('5', { link: 'https://host/{change}' } as never)).toBe('https://host/5');
    expect(asked).toEqual([]);
  });

  it('keeps an answer for a while, asks once for callers at the same time, and looks again later', async () => {
    const holds: Record<string, string[]> = { default: ['5'], other: [] };
    const { get, asked } = submitPage(holds);
    const l = linksOf(get);
    await Promise.all([l.link('5'), l.link('5')]);
    await l.link('5');
    expect(asked).toHaveLength(3); // the list and two workspaces, once
    holds.default = [];
    holds.other = ['5'];
    l.clock.at = 10 * 60_000;
    expect(await l.link('5')).toBe('https://host/submit/5?workspace=other');
  });

  it('does not hold up the page: a slow answer gives no link now and the link at the next load', async () => {
    let go = (): void => {};
    const { get } = submitPage({ default: ['5'] }, { waitFor: new Promise<void>((r) => { go = r; }) });
    const l = linksOf(get, 20);
    expect(await l.link('5')).toBeNull();
    go();
    await new Promise((r) => setTimeout(r, 50));
    expect(await l.link('5')).toBe('https://host/submit/5?workspace=default');
  });

  it('a page that is down is asked once a minute, not once per change list', async () => {
    const { get, asked } = submitPage({}, { listStatus: 503 });
    const l = linksOf(get);
    expect(await l.links(['1', '2', '3', '4'])).toEqual([null, null, null, null]);
    expect(asked).toHaveLength(1);
    expect(l.warnings).toHaveLength(1);
    l.clock.at = 60_000;
    await l.links(['1', '2']);
    expect(asked).toHaveLength(2);
  });

  it('a workspace that does not answer is left out for a minute, not waited for with every change list', async () => {
    const page = submitPage({ default: ['1', '2', '3'], silent: [] });
    let waited = 0;
    const get = (async (url: string) => {
      if (url.endsWith('workspace=silent')) { waited++; throw new Error('timeout'); }
      return page.get(url);
    }) as unknown as typeof fetch;
    const l = linksOf(get);
    expect(await l.links(['1', '2', '3'])).toEqual(['1', '2', '3'].map((c) => `https://host/submit/${c}?workspace=default`));
    expect(waited).toBe(1);
    l.clock.at = 60_000;
    await l.link('9');
    expect(waited).toBe(2);
  });

  it('a slow page does not build a queue: a search that waited half a minute is given up, and a later load asks again', async () => {
    const all = Array.from({ length: 1000 }, (_, i) => String(i + 1));
    const page = submitPage({ default: all });
    let tick = (): void => {};
    const l = linksOf((async (url: string) => { tick(); return page.get(url); }) as unknown as typeof fetch);
    tick = () => { l.clock.at += 5000; };
    const found = (await l.links(all)).filter((x) => x !== null).length;
    expect(found).toBeGreaterThan(0);
    expect(found).toBeLessThan(10);
    expect(page.asked.length).toBeLessThan(10);
    tick = () => {};
    l.clock.at += 60_000;
    expect(await l.link('1000')).toBe('https://host/submit/1000?workspace=default');
  });

  it('reads the page from the options of a workspace entry', () => {
    expect(submitPageOf(undefined)).toBeNull();
    expect(submitPageOf({ submitLink: 'a' })).toEqual({ link: 'a', list: undefined, check: undefined });
    expect(submitPageOf({ submitLink: PAGE.link, submitWorkspaces: { list: PAGE.list, check: PAGE.check } })).toEqual(PAGE);
  });
});
