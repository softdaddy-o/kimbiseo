import { ConfigError, isAbsoluteTargetPath } from '@kimbiseo/contracts';
import type { Clock, ConfigProblem, MachineLink, MachinesFile, Manifest } from '@kimbiseo/contracts';

/** How old the last probe of a linked machine may be before a placement asks again (machine-transport.md, 4.1). */
export const PROBE_MAX_AGE_MS = 10 * 60 * 1000;

/** What the registry can say about a loaded plugin: its manifest (for `remote`). */
export interface PluginManifests {
  manifestOf(id: string): Manifest | undefined;
}

const remoteOf = (m: Manifest | undefined): boolean => (m?.capabilities as { remote?: unknown } | undefined)?.remote === true;

/**
 * The checks of `machines.json` that need the loaded plugins. A linked machine needs a loaded machine-link plugin that reaches other machines, and
 * every workspace mapped on it a plugin that works through a link; anything else is refused at start, with the file and field, so a run can never
 * be placed where its plugin would act on the server's own folders.
 */
export function checkMachines(file: string, machines: MachinesFile, localMachineId: string, plugins: PluginManifests): ConfigProblem[] {
  const problems: ConfigProblem[] = [];
  for (const [id, m] of Object.entries(machines.machines)) {
    if (!m.link) continue;
    if (id === localMachineId) {
      problems.push({ file, field: `machines.${id}.link`, reason: 'this is the machine the server runs on; it is reached directly and has no link' });
      continue;
    }
    const manifest = plugins.manifestOf(m.link.plugin);
    if (!manifest || manifest.slot !== 'machine-link') problems.push({ file, field: `machines.${id}.link.plugin`, reason: `"${m.link.plugin}" is not a loaded machine-link plugin` });
    else if (!remoteOf(manifest)) problems.push({ file, field: `machines.${id}.link.plugin`, reason: `"${m.link.plugin}" does not reach other machines (capabilities.remote is not true)` });
    for (const [project, entry] of Object.entries(m.workspaces)) {
      const ws = plugins.manifestOf(entry.plugin);
      if (!ws || ws.slot !== 'workspace') problems.push({ file, field: `machines.${id}.workspaces.${project}.plugin`, reason: `"${entry.plugin}" is not a loaded workspace plugin` });
      else if (!remoteOf(ws)) problems.push({ file, field: `machines.${id}.workspaces.${project}.plugin`, reason: `"${entry.plugin}" cannot work on a linked machine (capabilities.remote is not true)` });
    }
  }
  return problems;
}

/** Throws a ConfigError when `checkMachines` finds anything. */
export function requireValidMachines(file: string, machines: MachinesFile, localMachineId: string, plugins: PluginManifests): void {
  const problems = checkMachines(file, machines, localMachineId, plugins);
  if (problems.length > 0) throw new ConfigError(problems);
}

/**
 * The last probe of each linked machine, asked again when it is older than `PROBE_MAX_AGE_MS`. A machine is ready when the probe reached it, found `node`
 * and a writable work folder, and showed that a detached process can be started. A probe that fails for any reason makes the machine not ready, never
 * an error: the dispatcher simply does not place there.
 */
export function createProbeCache(links: ReadonlyMap<string, MachineLink>, clock: Clock, maxAgeMs = PROBE_MAX_AGE_MS, retryFailedMs = 60_000): { ready(machineId: string): Promise<boolean> } {
  const last = new Map<string, { at: number; ok: boolean }>();
  return {
    async ready(machineId) {
      const link = links.get(machineId);
      if (!link) return false;
      const now = clock.now().getTime();
      const seen = last.get(machineId);
      // A good answer holds for the full age; a bad one is asked again soon, so a machine that came back is used without a ten minute wait.
      if (seen && now - seen.at <= (seen.ok ? maxAgeMs : retryFailedMs)) return seen.ok;
      let ok = false;
      try {
        const p = await link.probe();
        ok = p.reachable && p.node !== null && p.workRootWritable && p.canSpawnDetached && isAbsoluteTargetPath(p.workRoot);
      } catch {
        ok = false;
      }
      last.set(machineId, { at: now, ok });
      return ok;
    },
  };
}
