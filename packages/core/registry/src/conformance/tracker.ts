import { RemoteViewSchema } from '@kimbiseo/contracts';
import type { MappedTaskState, TrackerPlugin } from '@kimbiseo/contracts';
import type { ConformanceCase } from './types.js';

/** What the tracker suite needs: the plugin and what its manifest declares. */
export interface TrackerHarness {
  plugin: TrackerPlugin;
  capabilities: { mark: boolean; conditionalMark: boolean; versioned: boolean };
}

const STATES: MappedTaskState[] = ['backlog', 'ready', 'running', 'waiting', 'held', 'done'];

function assert(cond: unknown, message: string): asserts cond {
  if (!cond) throw new Error(message);
}

async function seeded(h: TrackerHarness, title = 'conformance issue'): Promise<string> {
  assert(h.plugin.testSeed, 'the plugin has no testSeed');
  return h.plugin.testSeed({ title, body: 'body', priority: 400 });
}

async function view(h: TrackerHarness, id: string) {
  const [issue] = await h.plugin.fetch([id]);
  assert(issue, `fetch did not return ${id}`);
  return RemoteViewSchema.parse(h.plugin.mapRemote(issue));
}

/** The contract every tracker plugin passes (core 4.10). A plugin without `testSeed` cannot run it and is reported as skipped. */
export const trackerCases: ConformanceCase<() => Promise<TrackerHarness>>[] = [
  {
    name: 'fetch returns the seeded issue and mapRemote gives a valid view',
    async run(make) {
      const h = await make();
      const id = await seeded(h);
      const v = await view(h, id);
      assert(v.id === id, 'the view id differs from the issue id');
      // A tracker with named priority levels cannot hold 400 exactly: it must answer a level it declares that is as near to 400 as any other.
      const levels = h.plugin.priorityLevels;
      const near = levels && levels.length ? levels.filter((l) => Math.abs(l - 400) === Math.min(...levels.map((x) => Math.abs(x - 400)))) : [400];
      assert(v.title === 'conformance issue' && near.includes(v.priority), `the view does not carry the seeded content (priority ${v.priority}, expected ${near.join(' or ')})`);
      assert(v.closed === null && v.linkMark === null, 'a new issue is open and unmarked');
    },
  },
  {
    name: 'fetch leaves out an id that does not exist',
    async run(make) {
      const h = await make();
      const out = await h.plugin.fetch(['no-such-issue-id']);
      assert(out.length === 0, 'fetch invented an issue');
    },
  },
  {
    name: 'mapState answers every task state with a string or null, the same every time',
    async run(make) {
      const h = await make();
      for (const s of STATES) {
        const a = h.plugin.mapState(s, {});
        const b = h.plugin.mapState(s, {});
        assert(a === null || typeof a === 'string', `mapState(${s}) is neither a string nor null`);
        assert(a === b, `mapState(${s}) is not deterministic`);
      }
    },
  },
  {
    name: 'pushStatus returns a version and the mapped state shows in the next fetch',
    async run(make) {
      const h = await make();
      const id = await seeded(h);
      const ref = { tracker: h.plugin.id, externalId: id };
      const mapped = h.plugin.mapState('running', {});
      const out = await h.plugin.pushStatus(ref, { mapped, summary: 'running now' });
      assert(typeof out.version === 'string' && out.version.length > 0, 'pushStatus gave no version');
      const v = await view(h, id);
      if (mapped !== null) assert(v.state === mapped, 'the pushed state is not what fetch shows');
    },
  },
  {
    name: 'a stale expectVersion is refused (versioned plugins)',
    async run(make) {
      const h = await make();
      if (!h.capabilities.versioned) return;
      const id = await seeded(h);
      const ref = { tracker: h.plugin.id, externalId: id };
      const first = await h.plugin.pushStatus(ref, { mapped: h.plugin.mapState('running', {}), summary: 'one' });
      await h.plugin.pushStatus(ref, { mapped: h.plugin.mapState('ready', {}), summary: 'two', expectVersion: first.version });
      let refused = false;
      try {
        await h.plugin.pushStatus(ref, { mapped: h.plugin.mapState('done', {}), summary: 'three', expectVersion: first.version });
      } catch {
        refused = true;
      }
      assert(refused, 'a stale expectVersion was accepted');
    },
  },
  {
    name: 'pushComment is idempotent by localRef',
    async run(make) {
      const h = await make();
      const id = await seeded(h);
      const ref = { tracker: h.plugin.id, externalId: id };
      const a = await h.plugin.pushComment(ref, { localRef: 'r1', text: 'hello' });
      const b = await h.plugin.pushComment(ref, { localRef: 'r1', text: 'hello' });
      assert(a.externalCommentId === b.externalCommentId, 'the same localRef made two comments');
      const v = await view(h, id);
      assert(v.comments.filter((c) => c.id === a.externalCommentId).length === 1, 'the comment does not appear exactly once');
    },
  },
  {
    name: 'mark writes and removes the link mark (plugins with mark)',
    async run(make) {
      const h = await make();
      if (!h.capabilities.mark) return;
      const id = await seeded(h);
      assert(h.plugin.mark, 'the manifest declares mark but the plugin has none');
      const res = await h.plugin.mark(id, 'cmd-1');
      assert(!(res && typeof res === 'object' && 'refused' in res), 'a free issue refused the mark');
      const marked = await view(h, id);
      assert(marked.linkMark === 'cmd-1', 'the mark is not on the issue');
      assert(marked.assignBlock === null, 'the own mark must not make the issue look blocked for the assignment that wrote it');
      await h.plugin.mark(id, null);
      assert((await view(h, id)).linkMark === null, 'the mark was not removed');
    },
  },
  {
    name: 'a conditional mark refuses an issue that is already marked by another command',
    async run(make) {
      const h = await make();
      if (!h.capabilities.conditionalMark) return;
      const id = await seeded(h);
      assert(h.plugin.mark, 'the manifest declares mark but the plugin has none');
      await h.plugin.mark(id, 'cmd-a');
      const res = await h.plugin.mark(id, 'cmd-b');
      assert(res && typeof res === 'object' && 'refused' in res, 'a second command overwrote the mark');
      assert((await view(h, id)).linkMark === 'cmd-a', 'the first mark was lost');
    },
  },
];
