import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { USER } from '@kimbiseo/contracts';
import type { Principal } from '@kimbiseo/contracts';
import { boot, mk, ok } from './helpers.js';
import type { H } from './helpers.js';

// One order for every command that is judged by its caller: judge the caller, THEN look up the command id, then write (`judgedThenReplayed`). A remembered success is the answer to the caller
// who made it. The table runs each such handler: the owner succeeds, a session repeating the same command id is refused (not given the remembered result), and the owner repeating it
// still gets its own remembered answer. A new handler with a caller rule joins this table.

const G1 = '0f8fad5b-d9cb-469f-a165-70867728950e';
const session: Principal = { kind: 'session', id: G1, credentialId: 'c1' };
const declared: Principal = { kind: 'declared', id: G1, credentialId: null };
const G2 = '1a8fad5b-d9cb-469f-a165-70867728950f';
const session2: Principal = { kind: 'session', id: G2, credentialId: 'c3' };
const unknown: Principal = { kind: 'unknown', id: null, credentialId: null };
const coordinator: Principal = { kind: 'coordinator', id: G1, credentialId: 'c2' };

const goal = { title: 'First', goal: 'g', deliverable: 'd', success: 's' };
type Client = H['c'];
interface Row {
  name: string;
  /** The principal that may make the call, and the ones that may not (each is refused with `refusal`). */
  allowed: Principal;
  refused: Principal[];
  refusal: string;
  setup?: (h: H) => Promise<Record<string, string>>;
  call: (c: Client, commandId: string, ctx: Record<string, string>) => Promise<unknown>;
}

async function world(): Promise<H> {
  const h = await boot();
  await ok(h.c.putProject({ commandId: h.cid(), id: 'p', title: 'Project', status: 'active', goal: { text: 'Old goal', order: 5 } }));
  await ok(h.c.putMilestone({ commandId: h.cid(), id: 'p/M1', projectId: 'p', order: 1, goal, dependsOn: [], origin: 'import:roadmap' }));
  return h;
}

const opt = (label: string) => ({ label, pros: ['fast'], cons: ['risky'], effect: 'Does it.' });
const decisionBody = { question: 'Which?', context: 'Why.', options: [opt('Keep'), opt('Change')], recommend: null, recommendWhy: null, reversible: true, whyNow: 'The bake blocks the next build.', waitCost: 'The build stays idle.', undo: 'Change the setting back and rebake.', evidence: [{ label: 'bake report', ref: 'report:r1' }], noImages: 'nothing to compare' };
async function filedDecision(h: H): Promise<string> {
  const t = await mk(h);
  return ((await h.as(session).fileDecision({ commandId: h.cid(), taskId: t.id, by: 'user', decision: decisionBody } as never)) as { id: string }).id;
}

/** A stored media artifact, made by the host. */
async function clip(h: H): Promise<Record<string, string>> {
  const t = await mk(h);
  const hash = 'a'.repeat(64);
  const r = (await h.c.mediaReserve({ commandId: h.cid(), by: 'user', taskId: t.id, store: 'local', name: 'a.mp4', mime: 'video/mp4', bytes: 1, hash, limits: { capBytes: 10, maxFileBytes: 5, headroomBytes: 0, evict: 'off' } })) as { artifactId: string };
  await ok(h.c.mediaCommit({ commandId: h.cid(), artifactId: r.artifactId, bytes: 1, hash }));
  return { artifactId: r.artifactId };
}

const rows: Row[] = [
  { name: 'mediaPin', allowed: USER, refused: [session, declared, unknown], refusal: 'not-owner', setup: clip, call: (c, id, x) => c.mediaPin({ commandId: id, by: 'user', artifactId: x.artifactId as string, pinned: true }) },
  { name: 'mediaDelete', allowed: USER, refused: [session, declared, unknown], refusal: 'not-owner', setup: clip, call: (c, id, x) => c.mediaDelete({ commandId: id, by: 'user', artifactId: x.artifactId as string }) },
  { name: 'mediaEvict', allowed: { kind: 'system', id: 'host', credentialId: null }, refused: [USER, coordinator, session], refusal: 'server-only', call: (c, id) => c.mediaEvict({ commandId: id, store: 'local', limits: { capBytes: 10, headroomBytes: 0, evict: 'off' } }) },
  { name: 'releaseImported', allowed: USER, refused: [session, declared, unknown], refusal: 'not-owner', call: (c, id) => c.releaseImported({ commandId: id, actor: 'user', projectIds: ['p'] }) },
  { name: 'insertMilestone', allowed: USER, refused: [session, declared, unknown], refusal: 'not-owner', call: (c, id) => c.insertMilestone({ commandId: id, id: 'p/M2', projectId: 'p', after: 'p/M1', goal, dependsOn: [], actor: 'user' } as never) },
  // putMilestones and putMilestone are judged by the stored row (a write that changes nothing but the status is for everyone), so after the owner's write a session repeating the same
  // values is a status-only write the rule allows; their order is pinned in milestone-caller.test.ts.
  { name: 'editProject', allowed: USER, refused: [session, declared, unknown, coordinator], refusal: 'not-owner', call: (c, id) => c.editProject({ commandId: id, actor: 'user', id: 'p', set: { title: 'Renamed' } }) },
  { name: 'editMilestone', allowed: USER, refused: [session, declared, unknown, coordinator], refusal: 'not-owner', call: (c, id) => c.editMilestone({ commandId: id, actor: 'user', id: 'p/M1', set: { goal: 'new goal' }, expect: { goal: 'g' } } as never) },
  {
    name: 'applyDirect',
    allowed: USER,
    refused: [session, declared, unknown],
    refusal: 'not-owner',
    setup: async (h) => ({ taskId: (await mk(h)).id }),
    call: (c, id, x) => c.applyDirect({ commandId: id, taskId: x.taskId as string, by: 'user', op: 'milestone.set', args: { id: 'p/M1', set: { goal: 'direct goal' }, expect: { goal: 'g' } } } as never),
  },
  {
    name: 'applyRequest',
    allowed: USER,
    refused: [session, declared, unknown],
    refusal: 'not-owner',
    setup: async (h) => {
      const t = await mk(h);
      const filed = (await h.as(session).fileRequest({ commandId: h.cid(), taskId: t.id as string, by: 'user', op: 'milestone.set', args: { id: 'p/M1', set: { goal: 'asked goal' }, expect: { goal: 'g' } } } as never)) as { id: string };
      return { requestId: filed.id };
    },
    call: (c, id, x) => c.applyRequest({ commandId: id, id: x.requestId as string, by: 'user' } as never),
  },
  {
    name: 'rejectRequest',
    allowed: USER,
    refused: [session, declared, unknown],
    refusal: 'not-owner',
    setup: async (h) => {
      const t = await mk(h);
      const filed = (await h.as(session).fileRequest({ commandId: h.cid(), taskId: t.id as string, by: 'user', op: 'milestone.set', args: { id: 'p/M1', set: { goal: 'asked goal' }, expect: { goal: 'g' } } } as never)) as { id: string };
      return { requestId: filed.id };
    },
    call: (c, id, x) => c.rejectRequest({ commandId: id, id: x.requestId as string, by: 'user', reason: 'no' } as never),
  },
  {
    // the requester withdraws its own request; another session repeating the id is refused
    name: 'withdrawRequest',
    allowed: session,
    refused: [session2, unknown],
    refusal: 'not-owner',
    setup: async (h) => {
      const t = await mk(h);
      const filed = (await h.as(session).fileRequest({ commandId: h.cid(), taskId: t.id as string, by: 'user', op: 'milestone.set', args: { id: 'p/M1', set: { goal: 'asked goal' }, expect: { goal: 'g' } } } as never)) as { id: string };
      return { requestId: filed.id };
    },
    call: (c, id, x) => c.withdrawRequest({ commandId: id, id: x.requestId as string, by: 'user' } as never),
  },
  {
    name: 'decideDecision',
    allowed: USER,
    refused: [session, declared, unknown, coordinator],
    refusal: 'not-owner',
    setup: async (h) => ({ decisionId: await filedDecision(h) }),
    call: (c, id, x) => c.decideDecision({ commandId: id, id: x.decisionId as string, by: 'user', choice: 'A' } as never),
  },
  {
    name: 'withdrawDecision',
    allowed: session,
    refused: [session2, unknown],
    refusal: 'not-owner',
    setup: async (h) => ({ decisionId: await filedDecision(h) }),
    call: (c, id, x) => c.withdrawDecision({ commandId: id, id: x.decisionId as string, by: 'user' } as never),
  },
  {
    name: 'fileDecision by an unnamed caller after the owner filed',
    allowed: USER,
    refused: [unknown],
    refusal: 'identity-required',
    setup: async (h) => ({ taskId: (await mk(h)).id }),
    call: (c, id, x) => c.fileDecision({ commandId: id, taskId: x.taskId as string, by: 'user', decision: decisionBody } as never),
  },
  ...(['sendFeedback', 'closeFeedback', 'withdrawFeedback'] as const).map((op): Row => ({
    name: op,
    allowed: USER,
    refused: op === 'sendFeedback' ? [session, declared, unknown, coordinator] : [session2, unknown, coordinator],
    refusal: 'not-owner',
    setup: async (h) => ({ feedbackId: ((await h.as(session).fileFeedback({ commandId: h.cid(), taskId: (await mk(h)).id, by: 'user', feedback: { title: 'Read', items: [{ title: 'A' }] } })) as { id: string }).id }),
    call: (c, id, x) => (op === 'sendFeedback' ? c.sendFeedback({ commandId: id, id: x.feedbackId as string, by: 'user', items: [{ item: '1', text: 'w', rev: 0 }] }) : c[op]({ commandId: id, id: x.feedbackId as string, by: 'user' })),
  })),
  { name: 'fileFeedback by an unnamed caller after the owner filed', allowed: USER, refused: [unknown], refusal: 'identity-required', setup: async (h) => ({ taskId: (await mk(h)).id }), call: (c, id, x) => c.fileFeedback({ commandId: id, taskId: x.taskId as string, by: 'user', feedback: { title: 'Read', items: [{ title: 'A' }] } }) },
  { name: 'fileRequest by an unnamed caller after the owner filed', allowed: USER, refused: [unknown], refusal: 'identity-required', setup: async (h) => ({ taskId: (await mk(h)).id }), call: (c, id, x) => c.fileRequest({ commandId: id, taskId: x.taskId as string, by: 'user', op: 'milestone.set', args: { id: 'p/M1', set: { goal: 'filed goal' }, expect: { goal: 'g' } } } as never) },
];

describe('the caller is judged before the command id is looked up', () => {
  for (const row of rows) {
    for (const who of row.refused) {
      it(`${row.name}: the owner succeeds, then ${who.kind} repeating its command id is refused, and the owner still gets its own answer`, async () => {
        const h = await world();
        const ctx = row.setup ? await row.setup(h) : {};
        const cid = h.cid();
        const first = await row.call(h.as(row.allowed), cid, ctx);
        expect(first).toMatchObject({ ok: true });
        const again = await row.call(h.as(who), cid, ctx);
        expect(again).toMatchObject({ ok: false, reason: row.refusal });
        expect(again).not.toEqual(first);
        expect(await row.call(h.as(row.allowed), cid, ctx)).toEqual(first);
      });
    }
  }
});

describe('no handler reaches the command lookup except through the one path', () => {
  const src = readFileSync(new URL('../src/index.ts', import.meta.url), 'utf8').split('\n');
  /** The handler (or helper) each line belongs to: the last method or helper declaration above it. */
  const owners = (needle: string): string[] => {
    const out: string[] = [];
    let cur = '';
    for (const l of src) {
      const m = /^(?: {4}async (\w+)\(| {4}(\w+)\(req| {2}async function (\w+)| {2,4}const (\w+) = async)/.exec(l);
      if (m) cur = m[1] ?? m[2] ?? m[3] ?? m[4] ?? cur;
      if (l.includes(needle)) out.push(cur);
    }
    return [...new Set(out)].sort();
  };
  it('the raw lookup is called only by the two helpers, and the old name is gone', () => {
    expect(src.filter((l) => /\blookupCommand\(/.test(l)).length).toBe(3); // the definition and the two helpers
    expect(src.filter((l) => /(?<![A-Za-z])replayed\(/.test(l))).toEqual([]);
  });
  // A handler that looks the command id up BEFORE it judges the caller must be named here, with the reason; a new one fails this test until it is.
  it('the handlers that judge the caller after the lookup are exactly the known exceptions', () => {
    expect(owners('replayedBeforeJudging(').filter((n) => n !== 'replayedBeforeJudging')).toEqual(['answerSpecGap', 'answerTodo', 'assignTodo', 'fireCore', 'transitionCore']);
  });
  // A handler that says it has no caller rule must be named here too, so that a handler with a rule cannot hide behind it.
  it('the handlers with no caller rule are exactly the known ones', () => {
    expect(owners('NO_CALLER_RULE)').filter((n) => n !== 'replayedBeforeJudging')).toEqual(['addInbox', 'addThread', 'create', 'importTask', 'judgmentAction', 'openNotice', 'putProject', 'registerArtifact', 'rejectJudgment', 'reopenJudgment', 'settleJudgment', 'viaTransition', 'writeMilestone']);
  });
});
