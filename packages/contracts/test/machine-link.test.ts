import { describe, expect, it } from 'vitest';
import {
  ACTIVE_RUN_STATUSES,
  LinkError,
  ManifestSchema,
  PluginSlot,
  RunStatus,
  SCHEMA_VERSIONS,
  checkLinkFileName,
  checkLinkRunId,
  checkRemoteRel,
  checkRemoteWorkRoot,
  checkRemovableRunId,
  combineProcessState,
  newId,
  withoutNames,
} from '@kimbiseo/contracts';

const kind = (fn: () => unknown): string | null => {
  try {
    fn();
    return null;
  } catch (e) {
    return e instanceof LinkError ? e.kind : `other:${String(e)}`;
  }
};

describe('paths of the machine link (machine-transport.md, 1.1)', () => {
  it('accepts a plain relative folder for workRoot and remoteRel', () => {
    for (const ok of ['runs', '.kimbiseo-runs', 'runs/01ARZ3NDEKTSV4RRFFQ69G5FAV', 'a.b/c_d/e-f']) {
      expect(checkRemoteRel(ok)).toBe(ok);
      expect(checkRemoteWorkRoot(ok)).toBe(ok);
    }
  });

  it('refuses a drive, a leading slash, backslashes, empty segments and dot segments, as a failure', () => {
    const drive = `${String.fromCharCode(67)}:/x`;
    for (const bad of ['', '/abs', drive, 'a\\b', 'a//b', 'a/', './a', '../a', 'a/..', 'a/./b', 'a b', 'a;b', '~/x', '$HOME', 'a\nb']) {
      expect(kind(() => checkRemoteRel(bad)), JSON.stringify(bad)).toBe('failed');
      expect(kind(() => checkRemoteWorkRoot(bad)), JSON.stringify(bad)).toBe('failed');
    }
    expect(kind(() => checkRemoteRel(7))).toBe('failed');
  });

  it('a file name or run id is one safe segment; removeRun takes a ULID only', () => {
    expect(checkLinkFileName('receipt.json')).toBe('receipt.json');
    expect(checkLinkRunId('run-0001')).toBe('run-0001');
    for (const bad of ['', '.', '..', 'a/b', 'a\\b', 'a b', 'x'.repeat(129)]) {
      expect(kind(() => checkLinkFileName(bad)), JSON.stringify(bad)).toBe('failed');
      expect(kind(() => checkLinkRunId(bad)), JSON.stringify(bad)).toBe('failed');
    }
    const id = newId();
    expect(checkRemovableRunId(id)).toBe(id);
    for (const bad of ['run-0001', id.toLowerCase(), `${id}x`, `../${id}`, '']) expect(kind(() => checkRemovableRunId(bad)), bad).toBe('failed');
  });

  it('a link error keeps the kind and the code, and bounds the excerpt', () => {
    const e = new LinkError('failed', 'x', 'y'.repeat(2000), 'lock-held');
    expect(e).toMatchObject({ kind: 'failed', code: 'lock-held' });
    expect(e.excerpt).toHaveLength(500);
  });
});

describe('the process state of a run (section 4.5)', () => {
  it('is dead only when wrapper and child are dead, or the wrapper is dead and the run has no receipt', () => {
    expect(combineProcessState('dead', 'dead', true)).toBe('dead');
    expect(combineProcessState('dead', null, false)).toBe('dead');
    expect(combineProcessState('dead', null, true)).toBe('dead'); // a receipt that named no child
  });
  it('a dead wrapper with a live child is alive; an undecided child leaves it undecided', () => {
    expect(combineProcessState('dead', 'alive', true)).toBe('alive');
    expect(combineProcessState('dead', 'unknown', true)).toBe('unknown');
    expect(combineProcessState('alive', 'dead', true)).toBe('alive');
    expect(combineProcessState('unknown', 'dead', true)).toBe('unknown');
    expect(combineProcessState('unknown', 'alive', true)).toBe('alive');
    expect(combineProcessState(null, 'alive', true)).toBeNull();
  });
});

describe('the run statuses', () => {
  it('`unknown` is a status and a live one; every live status is in the one list', () => {
    expect(RunStatus.options).toContain('unknown');
    expect(ACTIVE_RUN_STATUSES).toEqual(['reserved', 'launching', 'running', 'unknown']);
    for (const s of ACTIVE_RUN_STATUSES) expect(RunStatus.options).toContain(s);
  });
  it('the sessions data version was bumped for them', () => {
    expect(SCHEMA_VERSIONS.sessions).toBeGreaterThanOrEqual(3);
  });
});

describe('the machine-link slot', () => {
  it('is a plugin slot with its own manifest', () => {
    expect(PluginSlot.options).toContain('machine-link');
    expect(ManifestSchema.safeParse({ slot: 'machine-link', apiVersion: '1.0.0', capabilities: { remote: false } }).success).toBe(true);
    expect(ManifestSchema.safeParse({ slot: 'machine-link', apiVersion: '1.0.0', capabilities: {} }).success).toBe(false);
  });
});

describe('withoutNames', () => {
  it('drops names and prefixes without regard to case and keeps the rest', () => {
    const out = withoutNames({ Kim_Token: 'a', KIM_TELEGRAM_CHAT: 'b', PATH: '/bin' }, ['KIM_TOKEN', 'KIM_TELEGRAM_*']);
    expect(Object.keys(out)).toEqual(['PATH']);
  });
});
