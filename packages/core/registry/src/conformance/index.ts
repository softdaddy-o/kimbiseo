import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Transport } from '@kimbiseo/contracts';
import type { Registry } from '../registry.js';
import { readOnlyStorageCases, storageCases } from './storage.js';
import { providerCases } from './provider.js';
import { transportCases } from './transport.js';
import { trackerCases } from './tracker.js';
import { policyCases } from './policy.js';
import { workspaceCases } from './workspace.js';
import { probeDef, resourceCases } from './resource.js';
import type { ResourceDef } from '@kimbiseo/contracts';
import { usageCases } from './usage.js';
import { judgmentCases } from './judgment.js';
import { channelCases, secretsCases } from './channel.js';
import { freshWorkRoot, machineLinkCases, scratchFolder } from './machine-link.js';
import { mediaStoreCases } from './media-store.js';
import type { ConformanceResult } from './types.js';
import { runCases } from './types.js';

export type { ConformanceCase, ConformanceResult, ConformanceStatus } from './types.js';
export { runCases } from './types.js';
export { readOnlyStorageCases, storageCases } from './storage.js';
export type { MakeStorage } from './storage.js';
export { transportCases } from './transport.js';
export { trackerCases } from './tracker.js';
export type { TrackerHarness } from './tracker.js';
export { policyCases } from './policy.js';
export { providerCases } from './provider.js';
export { workspaceCases } from './workspace.js';
export { probeDef, resourceCases } from './resource.js';
export type { ResourceSubject } from './resource.js';
export { usageCases } from './usage.js';
export type { UsageKit } from './usage.js';
export { judgmentCases } from './judgment.js';
export { machineLinkCases } from './machine-link.js';
export { mediaStoreCases } from './media-store.js';
export type { MakeMediaStore } from './media-store.js';
export type { LinkMake } from './machine-link.js';
export type { JudgmentKit } from './judgment.js';

/** A stand-in owner for read-only storages: every read finds nothing. */
const emptyReader: Transport = {
  async call(_module, op) {
    return op === 'get' ? null : [];
  },
};

/**
 * Runs the slot's conformance suite against a loaded plugin. A suite that needs a real external system or a
 * later milestone is reported as skipped, never as passed.
 */
export async function runConformance(registry: Registry, id: string, extra: { resourceDef?: ResourceDef; linkOptions?: () => Record<string, unknown> } = {}): Promise<ConformanceResult[]> {
  const manifest = registry.manifestOf(id);
  if (!manifest) return [{ suite: 'load', name: 'plugin is loaded', status: 'fail', message: `no loaded plugin with id ${id}` }];
  if (manifest.slot === 'storage') {
    const make = async () => (await registry.openStorage(id, { dataDir: 'memory://', transport: emptyReader })).storage;
    return runCases('storage', manifest.capabilities.readOnly ? readOnlyStorageCases : storageCases, make);
  }
  if (manifest.slot === 'transport') {
    const { kit } = await registry.openTransport(id);
    return runCases('transport', transportCases, kit);
  }
  if (manifest.slot === 'tracker') {
    const plugin = registry.trackers.get(id);
    if (!plugin) return [{ suite: 'tracker', name: 'plugin is loaded', status: 'fail', message: `no loaded tracker plugin with id ${id}` }];
    if (!plugin.testSeed) return [{ suite: 'tracker', name: 'conformance suite', status: 'skip', message: 'the suite needs a real external system; the plugin offers no testSeed' }];
    return runCases('tracker', trackerCases, async () => ({ plugin, capabilities: manifest.capabilities }));
  }
  if (manifest.slot === 'policy') {
    const plugin = registry.policies.get(id);
    if (!plugin) return [{ suite: 'policy', name: 'plugin is loaded', status: 'fail', message: `no loaded policy plugin with id ${id}` }];
    return runCases('policy', policyCases, async () => plugin);
  }
  if (manifest.slot === 'provider') {
    const provider = registry.providers.get(id);
    if (!provider) return [{ suite: 'provider', name: 'plugin is loaded', status: 'fail', message: `provider ${id} is not loaded` }];
    return runCases('provider', providerCases, provider);
  }
  if (manifest.slot === 'resource') {
    const plugin = registry.resources.get(id);
    if (!plugin) return [{ suite: 'resource', name: 'plugin is loaded', status: 'fail', message: `no resource plugin ${id}` }];
    return runCases('resource', resourceCases, { plugin, def: extra.resourceDef ?? probeDef(plugin.kind) });
  }
  if (manifest.slot === 'usage') {
    const reader = registry.usage.get(id);
    if (!reader) return [{ suite: 'load', name: 'plugin is loaded', status: 'fail', message: `no loaded usage reader with id ${id}` }];
    return runCases('usage', usageCases, { reader, providers: manifest.capabilities.providers, windows: manifest.capabilities.windows });
  }
  if (manifest.slot === 'judgment') {
    const engine = registry.judgment.get(id);
    if (!engine) return [{ suite: 'load', name: 'plugin is loaded', status: 'fail', message: `no loaded judgment engine with id ${id}` }];
    return runCases('judgment', judgmentCases, { engine, llm: manifest.capabilities.llm });
  }
  if (manifest.slot === 'channel') {
    const kit = registry.channels.get(id);
    if (!kit) return [{ suite: 'load', name: 'plugin is loaded', status: 'fail', message: `no loaded channel plugin with id ${id}` }];
    return runCases('channel', channelCases, { kit, capabilities: manifest.capabilities });
  }
  if (manifest.slot === 'secrets') return runCases('secrets', secretsCases, registry.secrets);
  if (manifest.slot === 'machine-link') {
    // A local link gets a fresh work folder per link (an absolute folder); a remote kind passes `linkOptions` with its own settings.
    const folders: string[] = [];
    const make = {
      open: async () => {
        const options = extra.linkOptions?.() ?? { workRoot: freshWorkRoot() };
        if (!extra.linkOptions && typeof options.workRoot === 'string') folders.push(options.workRoot);
        const link = await registry.links.open(id, options);
        if (!link) throw new Error(`machine-link plugin ${id} is not loaded`);
        return link;
      },
      scratch: () => {
        const dir = scratchFolder();
        folders.push(dir);
        return dir;
      },
    };
    const results = await runCases('machine-link', machineLinkCases, make);
    for (const f of folders) {
      try {
        rmSync(f, { recursive: true, force: true, maxRetries: 3 });
      } catch {
        // a folder in use is left in the temp folder
      }
    }
    return results;
  }
  if (manifest.slot === 'media-store') {
    const folders: string[] = [];
    const results = await runCases('media-store', mediaStoreCases, async () => {
      const dir = mkdtempSync(join(tmpdir(), 'kb-conf-media-'));
      folders.push(dir);
      const store = await registry.mediaStores.open(id, { id: 'conformance', options: { dir, installationId: 'conformance' } });
      if (!store) throw new Error(`media-store plugin ${id} is not loaded`);
      return store;
    });
    for (const f of folders) {
      try {
        rmSync(f, { recursive: true, force: true, maxRetries: 3 });
      } catch {
        // a folder in use is left in the temp folder
      }
    }
    return results;
  }
  // The remaining slot is `workspace`. A plugin that needs git gets a throwaway repository and worktree folder.
  const caps = manifest.capabilities;
  let options: Record<string, unknown> = { dir: mkdtempSync(join(tmpdir(), 'kb-conf-ws-')) };
  if (caps.needsGit) {
    const repo = mkdtempSync(join(tmpdir(), 'kb-conf-repo-'));
    try {
      const git = (...a: string[]) => execFileSync('git', ['-c', 'user.name=conformance', '-c', 'user.email=conformance@example.invalid', ...a], { cwd: repo, stdio: 'ignore', windowsHide: true });
      git('init', '-q');
      writeFileSync(join(repo, 'README.md'), 'conformance\n');
      git('add', '.');
      git('commit', '-q', '-m', 'init');
    } catch (e) {
      return [{ suite: 'workspace', name: 'git is available', status: 'skip', message: `cannot prepare a repository: ${(e as Error).message}` }];
    }
    options = { repo, root: mkdtempSync(join(tmpdir(), 'kb-conf-wt-')) };
  }
  return runCases('workspace', workspaceCases, {
    isolated: caps.isolated,
    declaresConflicts: caps.conflicts !== undefined,
    open: async () => {
      const ws = await registry.workspaces.open(id, options);
      if (!ws) throw new Error(`workspace plugin ${id} is not loaded`);
      return ws;
    },
  });
}
