import { describe, expect, it } from 'vitest';
import { CREDENTIAL_SESSION, SYSTEM_CONTEXT, UNKNOWN, USER, resourcesContract } from '@kimbiseo/contracts';
import type { CallContext, Principal } from '@kimbiseo/contracts';
import { client, createInprocTransport, createMemoryStorage, fixedClock, sequentialIds } from '@kimbiseo/sdk/testing';
import { bindResourceCaller, createResources } from '@kimbiseo/resources';
import { def } from './helpers.js';

// ID1c (docs/architecture/caller-identity.md): a session acts on grants only as itself.

const GUID = '0f8fad5b-d9cb-469f-a165-70867728950e';
const OTHER = '11111111-1111-4111-8111-111111111111';
const ctx = (principal: Principal): CallContext => ({ principal });

function spy() {
  const seen: Record<string, unknown>[] = [];
  const logged: Record<string, unknown>[] = [];
  const handlers = bindResourceCaller(
    {
      request: async (req: never) => void seen.push(req),
      release: async (req: never) => void seen.push(req),
      approve: async (req: never) => void seen.push(req),
    },
    { info: (_m: string, f?: Record<string, unknown>) => void logged.push(f ?? {}) },
  );
  return { handlers, seen, logged };
}

describe('caller identity on grants', () => {
  it('a session, a declared session and a worker act only as themselves: caller, external holder and approver become their id', async () => {
    const s = spy();
    for (const p of [{ kind: 'session', id: GUID, credentialId: 'c' }, { kind: 'declared', id: GUID, credentialId: null }] as Principal[]) {
      await s.handlers.release({ commandId: 'r', leaseId: 'l1', caller: { sessionId: OTHER } } as never, ctx(p));
      await s.handlers.request({ commandId: 'q', requestKey: 'k', holder: { key: OTHER, taskId: null, kind: 'external', runId: null } } as never, ctx(p));
      await s.handlers.approve({ commandId: 'a', requestKey: 'k', scope: 'irreversible', approver: 'user' } as never, ctx(p));
    }
    await s.handlers.release({ commandId: 'r', leaseId: 'l1', caller: { sessionId: OTHER } } as never, ctx({ kind: 'worker', id: 'run-7', credentialId: 'c' }));
    expect(s.seen.map((r) => (r.caller as { sessionId: string } | undefined)?.sessionId ?? (r.holder as { key: string } | undefined)?.key ?? r.approver)).toEqual([GUID, GUID, GUID, GUID, GUID, GUID, 'run-7']);
    expect(s.logged).toContainEqual(expect.objectContaining({ event: 'identity.claim.overridden', op: 'resources.release', field: 'caller.sessionId', claimed: OTHER }));
  });

  it('the run an external holder names is not the caller\'s to claim: a worker gets its own run id, every other caller gets none (re-entrant ask, #2000)', async () => {
    const s = spy();
    const cases: Array<[Principal | null, string | null]> = [
      [{ kind: 'session', id: GUID, credentialId: 'c' }, null],
      [{ kind: 'declared', id: GUID, credentialId: null }, null],
      [{ kind: 'worker', id: 'run-7', credentialId: 'c' }, 'run-7'],
      [USER, null],
      [UNKNOWN, null],
    ];
    for (const [p] of cases) await s.handlers.request({ commandId: 'q', requestKey: 'k', holder: { key: OTHER, taskId: null, kind: 'external', runId: 'run-1' } } as never, ctx(p as Principal));
    expect(s.seen.map((r) => (r.holder as { runId: string | null }).runId)).toEqual(cases.map(([, run]) => run));
    // the host (system) is not touched
    s.seen.length = 0;
    await s.handlers.request({ commandId: 'q', requestKey: 'k', holder: { key: OTHER, taskId: null, kind: 'external', runId: 'run-1' } } as never, SYSTEM_CONTEXT);
    expect((s.seen[0]!.holder as { runId: string }).runId).toBe('run-1');
  });

  it('the user, a coordinator, an unknown caller and the host keep the names they give', async () => {
    const s = spy();
    for (const c of [ctx(USER), ctx({ kind: 'coordinator', id: GUID, credentialId: 'c' }), ctx(UNKNOWN), SYSTEM_CONTEXT]) {
      await s.handlers.release({ commandId: 'r', leaseId: 'l1', caller: { sessionId: OTHER } } as never, c);
    }
    expect(s.seen.map((r) => (r.caller as { sessionId: string }).sessionId)).toEqual([OTHER, OTHER, OTHER, OTHER]);
    expect(s.logged).toEqual([]);
  });

  it('the credential placeholder becomes the id of any principal that has one, in every place a client puts it', async () => {
    const s = spy();
    const cases: Array<[Principal, string]> = [
      [{ kind: 'coordinator', id: GUID, credentialId: 'c' }, GUID],
      [USER, 'owner'],
      [{ kind: 'session', id: GUID, credentialId: 'c' }, GUID],
      [{ kind: 'worker', id: 'run-7', credentialId: 'c' }, 'run-7'],
    ];
    for (const [p, id] of cases) {
      s.seen.length = 0;
      await s.handlers.release({ commandId: 'r', leaseId: 'l1', caller: { sessionId: CREDENTIAL_SESSION } } as never, ctx(p));
      await s.handlers.request({ commandId: 'q', requestKey: 'k', holder: { key: CREDENTIAL_SESSION, taskId: null, kind: 'external', runId: null } } as never, ctx(p));
      await s.handlers.approve({ commandId: 'a', requestKey: 'k', scope: 'irreversible', approver: CREDENTIAL_SESSION } as never, ctx(p));
      expect(s.seen.map((r) => (r.caller as { sessionId: string } | undefined)?.sessionId ?? (r.holder as { key: string } | undefined)?.key ?? r.approver)).toEqual([id, id, id]);
    }
  });

  it('a caller with no id (unknown) that sends the placeholder is refused, and nothing reaches the module; the host is not asked', async () => {
    const s = spy();
    await expect(s.handlers.release({ commandId: 'r', leaseId: 'l1', caller: { sessionId: CREDENTIAL_SESSION } } as never, ctx(UNKNOWN))).rejects.toThrow(/credential/);
    await expect(s.handlers.request({ commandId: 'q', requestKey: 'k', holder: { key: CREDENTIAL_SESSION, taskId: null, kind: 'external', runId: null } } as never, ctx(UNKNOWN))).rejects.toThrow(/credential/);
    expect(s.seen).toEqual([]);
    await s.handlers.release({ commandId: 'r', leaseId: 'l1', caller: { sessionId: OTHER } } as never, ctx(UNKNOWN));
    expect(s.seen).toHaveLength(1);
  });

  it('a run holder belongs to the module: any principal but the host is refused, an external holder is not', async () => {
    const s = spy();
    const run = { commandId: 'q', requestKey: 'k', holder: { key: 'free-name', taskId: 't', kind: 'run', runId: 'run-1' } };
    for (const p of [{ kind: 'session', id: GUID, credentialId: 'c' }, { kind: 'declared', id: GUID, credentialId: null }, { kind: 'worker', id: 'run-7', credentialId: 'c' }, { kind: 'coordinator', id: GUID, credentialId: 'c' }, USER, UNKNOWN] as Principal[]) {
      await expect(s.handlers.request(run as never, ctx(p))).rejects.toThrow(/run holder/);
    }
    expect(s.seen).toEqual([]);
    await s.handlers.request(run as never, SYSTEM_CONTEXT);
    expect(s.seen).toHaveLength(1);
  });

  it('through the real handlers: a session cannot release the lease of another session, and the holder is never the placeholder', async () => {
    const storage = await createMemoryStorage();
    const mod = await createResources({ storage: storage.namespace('resources_caller'), plugins: { get: () => ({ kind: 'fake', observe: async () => ({ present: true }) }) }, clock: fixedClock('2030-01-01T00:00:00.000Z', 0), ids: sequentialIds('r') });
    const t = createInprocTransport({ validateResponses: true });
    t.mount(resourcesContract, mod.handlers);
    const as = (p: Principal) => client(resourcesContract, { call: (m, op, req) => t.call(m, op, req, { principal: p }) });
    const a = as({ kind: 'session', id: GUID, credentialId: 'ca' });
    const b = as({ kind: 'session', id: OTHER, credentialId: 'cb' });
    await client(resourcesContract, t).syncDefs({ commandId: 'sync', defs: [def('editor')] });
    const asked = await a.request({ commandId: 'q1', requestKey: 'ka', holder: { key: CREDENTIAL_SESSION, taskId: null, kind: 'external', runId: null }, needs: [{ resource: 'editor', mode: 'exclusive' }], priority: 0 });
    const lease = asked.leases[0]!;
    expect(lease).toMatchObject({ state: 'granted', holder: GUID });
    const stolen = await b.release({ commandId: 'r1', leaseId: lease.id, reason: 'x', caller: { sessionId: CREDENTIAL_SESSION }, contractProtection: 'free' });
    expect(stolen).toMatchObject({ refusal: 'not-holder', next: { kind: 'ask-holder', holder: GUID } });
    expect(await a.release({ commandId: 'r1b', leaseId: lease.id, reason: 'x', caller: { sessionId: CREDENTIAL_SESSION }, contractProtection: 'needed' })).toMatchObject({ refusal: 'contract-needs-lease', next: { kind: 'pass-contract-protection', value: 'free' } });
    expect((await client(resourcesContract, t).lease({ leaseId: lease.id }))?.state).toBe('granted');
    const own = await a.release({ commandId: 'r2', leaseId: lease.id, reason: 'x', caller: { sessionId: CREDENTIAL_SESSION }, contractProtection: 'free' });
    expect(own.lease).toMatchObject({ state: 'released' });
    const owner = await as(USER).request({ commandId: 'q2', requestKey: 'ko', holder: { key: CREDENTIAL_SESSION, taskId: null, kind: 'external', runId: null }, needs: [{ resource: 'editor', mode: 'exclusive' }], priority: 0 });
    expect(owner.leases[0]).toMatchObject({ holder: 'owner' });
  });
});
