import { describe, expect, it } from 'vitest';
import { SYSTEM_CONTEXT, UNKNOWN, USER } from '@kimbiseo/contracts';
import type { CallContext, Principal } from '@kimbiseo/contracts';
import { bindResourceCaller } from '@kimbiseo/resources';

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

  it('a run holder is the module own and stays; the user, a coordinator, an unknown caller and the host keep the names they give', async () => {
    const s = spy();
    await s.handlers.request({ commandId: 'q', requestKey: 'k', holder: { key: 'run-key', taskId: 't', kind: 'run', runId: 'run-1' } } as never, ctx({ kind: 'session', id: GUID, credentialId: 'c' }));
    for (const c of [ctx(USER), ctx({ kind: 'coordinator', id: GUID, credentialId: 'c' }), ctx(UNKNOWN), SYSTEM_CONTEXT]) {
      await s.handlers.release({ commandId: 'r', leaseId: 'l1', caller: { sessionId: OTHER } } as never, c);
    }
    expect((s.seen[0]!.holder as { key: string }).key).toBe('run-key');
    expect(s.seen.slice(1).map((r) => (r.caller as { sessionId: string }).sessionId)).toEqual([OTHER, OTHER, OTHER, OTHER]);
    expect(s.logged).toEqual([]);
  });
});
