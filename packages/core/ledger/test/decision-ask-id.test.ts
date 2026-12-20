import { describe, expect, it } from 'vitest';
import { boot, mk } from './helpers.js';

// decision-requests.md 11.3: the move of a decision into `asks` keeps the artifact id as the Ask id. This pins that the two tables accept the same id, each returns its own row, and the same id twice in `asks` is refused.

const G1 = '0f8fad5b-d9cb-469f-a165-70867728950e';
const opt = (label: string) => ({ label, pros: ['p'], cons: ['c'] });
const decision = { question: 'Which?', context: 'c', options: [opt('Keep'), opt('Change')], recommend: 'B', recommendWhy: 'w', reversible: true };

describe('the Ask id may equal the id of a decision artifact', () => {
  it('both rows exist under one id, each table reads its own, and a second Ask with the id is refused', async () => {
    const h = await boot();
    const t = await mk(h);
    const filed = (await h.as({ kind: 'session', id: G1, credentialId: 'c1' }).fileDecision({ commandId: h.cid(), taskId: t.id, by: 'user', decision } as never)) as { ok: true; id: string };
    expect(filed.ok).toBe(true);
    const ask = (id: string) => ({ id, taskId: t.id, kind: 'notice', decision: null, subject: 'moved', noticeKey: null, question: 'Which?', options: ['A', 'B'], recommend: 'B', reversible: true, status: 'open', createdAt: h.iso(), answeredAt: null, answer: null, answeredBy: null, fromWait: null });
    const ledger = h.storage.namespace('ledger');
    await ledger.transaction((tx) => tx.insert('asks', ask(filed.id)));
    expect((await h.c.artifactsGet({ id: filed.id }))?.kind).toBe('decision');
    expect((await h.c.asks({ taskId: t.id, includeNotices: true })).map((a) => a.id)).toContain(filed.id);
    await expect(ledger.transaction((tx) => tx.insert('asks', ask(filed.id)))).rejects.toThrow();
    expect((await h.c.asks({ taskId: t.id, includeNotices: true })).filter((a) => a.id === filed.id).length).toBe(1);
  });
});
