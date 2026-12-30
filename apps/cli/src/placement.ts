import { existsSync, readFileSync, renameSync, unlinkSync, writeFileSync, copyFileSync } from 'node:fs';
import { join } from 'node:path';
import { MachinesFileSchema, QuietHoursSchema, upgradeMachinesDoc, isProjectKey, FORMAT_VERSIONS } from '@kimbiseo/contracts';
import type { MachinesFile } from '@kimbiseo/contracts';
import { findPlainSecrets } from '@kimbiseo/host';

// `kim placement` (docs/architecture/placement.md): the lines of the read view, and the edits of machines.json. The read view is the answer of the
// query dispatcher.placement; the edits change the one file that holds the setting, after the schema has checked the result.

export interface PlacementView {
  providers: Array<{ id: string; maxRuns: number | null; live: number }>;
  machines: Array<{ id: string; local: boolean; via: string | null; maxRuns: number | null; effectiveMax: number | null; live: number; quietHours?: { from: string; to: string; until: string } | null; workspaces: Array<{ key: string; plugin: string }> }>;
}

const cap = (live: number, max: number | null): string => `${live}/${max === null ? 'no limit' : max}`;

/** The text of `kim placement`. */
export function placementLines(p: PlacementView): string[] {
  const out: string[] = ['Providers (live runs / limit, all machines)'];
  for (const x of p.providers) out.push(`  ${x.id}: ${cap(x.live, x.maxRuns)}${x.maxRuns === null ? '' : ' (set in machines.json)'}`);
  if (p.providers.length === 0) out.push('  none loaded');
  out.push('Machines (live runs / limit)');
  for (const m of p.machines) {
    const own = m.maxRuns === null ? (m.effectiveMax === null ? '' : ' (default)') : ' (set)';
    out.push(`  ${m.id}${m.local ? ' (this machine)' : ''}${m.via ? ` via ${m.via}` : ''}: ${cap(m.live, m.effectiveMax)}${own}${m.quietHours ? `, no runs from ${m.quietHours.from} to ${m.quietHours.to}, last on the night of ${m.quietHours.until}` : ''}`);
    if (m.workspaces.length === 0) out.push('    no workspace mapped');
    for (const w of m.workspaces) out.push(`    ${w.key === '*' ? '* (no project)' : w.key} -> ${w.plugin}`);
  }
  return out;
}

/** The summary `kim status` prints from the same answer: one line. */
export function placementSummary(p: PlacementView): string {
  const prov = p.providers.filter((x) => x.maxRuns !== null || x.live > 0).map((x) => `${x.id} ${cap(x.live, x.maxRuns)}`);
  const mach = p.machines.map((m) => `${m.id} ${cap(m.live, m.effectiveMax)}`);
  return `placement: providers ${prov.join(', ') || 'no live runs, no limits'}; machines ${mach.join(', ') || 'none'} (kim placement shows it)`;
}

export class PlacementEditError extends Error {}

/** Reads machines.json (an absent file is an empty one) at the current format, applies the change, validates and writes it, keeping a copy of the old file. */
export function editMachinesFile(configDir: string, change: (doc: Record<string, unknown>) => void, now: () => Date = () => new Date()): { file: string; backup: string | null } {
  const file = join(configDir, 'machines.json');
  let raw: unknown = { schemaVersion: FORMAT_VERSIONS.machines, machines: {} };
  if (existsSync(file)) {
    try {
      raw = JSON.parse(readFileSync(file, 'utf8'));
    } catch (e) {
      throw new PlacementEditError(`${file} cannot be read: ${(e as Error).message}`);
    }
  }
  const doc = JSON.parse(JSON.stringify(upgradeMachinesDoc(file, raw).doc)) as Record<string, unknown>;
  if (!doc.machines || typeof doc.machines !== 'object') doc.machines = {};
  change(doc);
  const parsed = MachinesFileSchema.safeParse(doc);
  if (!parsed.success) {
    throw new PlacementEditError(`the change is refused, nothing was written: ${parsed.error.issues.map((i) => `${i.path.join('.') || '(file)'}: ${i.message}`).join('; ')}`);
  }
  // The host refuses to start with a secret written in plain text in this file: refuse it here, before it is written.
  const secrets = findPlainSecrets(file, parsed.data);
  if (secrets.length > 0) throw new PlacementEditError(`the change is refused, nothing was written: a secret must not be written in machines.json (use {"env": "NAME"}): ${secrets.map((x) => `${x.field}: ${x.reason}`).join('; ')}`);
  let backup: string | null = null;
  if (existsSync(file)) {
    backup = `${file}.bak-${now().toISOString().replace(/[-:]/g, '').replace('.', '')}`;
    copyFileSync(file, backup);
  }
  const tmp = `${file}.${process.pid}.tmp`;
  try {
    writeFileSync(tmp, `${JSON.stringify(parsed.data, null, 2)}\n`, 'utf8');
    renameSync(tmp, file);
  } finally {
    if (existsSync(tmp)) unlinkSync(tmp);
  }
  return { file, backup };
}

type Machines = Record<string, Record<string, unknown>>;
const machinesOf = (doc: Record<string, unknown>): Machines => doc.machines as Machines;

/** `provider-max <provider> <n|none>`. */
export function setProviderMax(doc: Record<string, unknown>, provider: string, value: number | null): void {
  const limits = { ...((doc.providerLimits as Record<string, unknown> | undefined) ?? {}) };
  if (value === null) delete limits[provider];
  else limits[provider] = { maxRuns: value };
  if (Object.keys(limits).length === 0) delete doc.providerLimits;
  else doc.providerLimits = limits;
}

/** `machine-max <machine> <n|none>`: the machine must be in the file, except that a new local entry may be created by `map` first. */
export function setMachineMax(doc: Record<string, unknown>, machine: string, value: number | null): void {
  const m = machinesOf(doc)[machine];
  if (!m) throw new PlacementEditError(`machine ${machine} is not in machines.json (kim placement shows the machines; map a workspace on it first to add it)`);
  if (value === null) delete m.maxRuns;
  else m.maxRuns = value;
}

/** `machine-quiet <machine> <from-to|none> [until]`: the time of day in which no run is alive there, and the date on which it holds for the last time. Checked here: the file schema reads a wrong value as none. */
export function setMachineQuiet(doc: Record<string, unknown>, machine: string, span: string, until?: string): void {
  const m = machinesOf(doc)[machine];
  if (!m) throw new PlacementEditError(`machine ${machine} is not in machines.json (kim placement shows the machines; map a workspace on it first to add it)`);
  if (span === 'none') {
    delete m.quietHours;
    return;
  }
  const [from, to, more] = span.split('-');
  if (!from || !to || more !== undefined) throw new PlacementEditError(`"${span}" is not a time span such as 23:00-04:30, or none`);
  if (!until) throw new PlacementEditError('the quiet hours need a last day, for example 2030-01-31: the date on which they begin for the last time');
  const parsed = QuietHoursSchema.safeParse({ from, to, until });
  if (!parsed.success) throw new PlacementEditError(`the quiet hours are refused, nothing was written: ${parsed.error.issues.map((i) => `${i.path.join('.') || 'span'}: ${i.message}`).join('; ')}`);
  m.quietHours = parsed.data;
}

/** `map <machine> <key> --plugin <id> --option k=v`: adds the machine when it is new (it is then the local machine, reached directly). */
export function mapWorkspace(doc: Record<string, unknown>, machine: string, key: string, plugin: string, options: Record<string, unknown>, profile?: string): void {
  if (!isProjectKey(key)) throw new PlacementEditError(`"${key}" is not a project id, a prefix pattern ending in one * (P-acme-*), or *`);
  const machines = machinesOf(doc);
  const m = (machines[machine] ??= { workspaces: {} });
  const ws = { ...((m.workspaces as Record<string, unknown> | undefined) ?? {}) };
  ws[key] = { plugin, options, ...(profile !== undefined ? { profile } : {}) };
  m.workspaces = ws;
}

/** `unmap <machine> <key>`. */
export function unmapWorkspace(doc: Record<string, unknown>, machine: string, key: string): void {
  const m = machinesOf(doc)[machine];
  const ws = { ...((m?.workspaces as Record<string, unknown> | undefined) ?? {}) };
  if (!m || !(key in ws)) throw new PlacementEditError(`machine ${machine} has no workspace key ${key}`);
  delete ws[key];
  m.workspaces = ws;
}

/** `k=v` options: a value that is JSON (true, 5, a list) is taken as JSON, anything else as text. */
export function parseOptions(pairs: readonly string[]): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const p of pairs) {
    const i = p.indexOf('=');
    if (i <= 0) throw new PlacementEditError(`--option needs key=value, got "${p}"`);
    const v = p.slice(i + 1);
    try {
      out[p.slice(0, i)] = JSON.parse(v);
    } catch {
      out[p.slice(0, i)] = v;
    }
  }
  return out;
}

export type { MachinesFile };
