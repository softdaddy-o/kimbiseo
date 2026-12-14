import assert from 'node:assert/strict';
import { existsSync, statSync } from 'node:fs';
import type { WorkspaceInstance } from '@kimbiseo/contracts';
import type { ConformanceCase } from './types.js';

// The contract tests of the `workspace` slot. `make` opens a fresh instance (a plugin that needs git gets a throwaway repository).

export interface WorkspaceMake {
  isolated: boolean;
  /** The plugin's manifest declares `capabilities.conflicts` (vcs-conflicts.md 3.1): it must then implement the four conflict methods. */
  declaresConflicts?: boolean;
  open(): Promise<WorkspaceInstance>;
}

const task = { id: 'conf-task', project: null };

export const workspaceCases: ConformanceCase<WorkspaceMake>[] = [
  {
    name: 'prepare: returns an existing folder to start the run in',
    async run(m) {
      const ws = await m.open();
      const { cwd } = await ws.prepare(task, { id: 'conf-run-1' });
      assert.ok(existsSync(cwd) && statSync(cwd).isDirectory(), `cwd ${cwd} must be a folder`);
    },
  },
  {
    name: 'prepare: an isolated plugin gives each run its own folder',
    async run(m) {
      if (!m.isolated) return;
      const ws = await m.open();
      const a = await ws.prepare(task, { id: 'conf-run-a' });
      const b = await ws.prepare(task, { id: 'conf-run-b' });
      assert.notEqual(a.cwd, b.cwd);
    },
  },
  {
    name: 'finalize: reports whether it kept the workspace and never deletes the folder',
    async run(m) {
      const ws = await m.open();
      for (const outcome of ['done', 'next', 'wait', 'fail', 'conflict'] as const) {
        const p = await ws.prepare(task, { id: `conf-run-${outcome}` });
        const f = await ws.finalize(p.ref, outcome);
        assert.equal(typeof f.kept, 'boolean');
        assert.ok(existsSync(p.cwd), 'finalize must not remove the folder (only a person does that)');
      }
    },
  },
  {
    name: 'classify: answers with known states, and a prepared folder is not an orphan while its run is active',
    async run(m) {
      const ws = await m.open();
      const p = await ws.prepare(task, { id: 'conf-run-live' });
      const states = await ws.classify();
      assert.ok(Array.isArray(states));
      assert.ok(states.every((s) => ['active', 'idle', 'orphan'].includes(s.state)));
      if (m.isolated) assert.ok(states.some((s) => s.state === 'active'), 'the folder of a run that has not ended is active');
      await ws.finalize(p.ref, 'done');
    },
  },
  {
    name: 'conflicts: a plugin that declares the capability implements inspect, recheck, describeUnit and createUnit, and recheck of nothing is nothing',
    async run(m) {
      if (!m.declaresConflicts) return;
      const ws = await m.open();
      for (const method of ['inspect', 'recheck', 'describeUnit', 'createUnit'] as const) assert.equal(typeof ws[method], 'function', `a plugin that declares conflicts must implement ${method}`);
      assert.deepEqual(await ws.recheck!([]), []);
    },
  },
];
