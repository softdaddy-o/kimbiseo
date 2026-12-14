import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync } from 'node:fs';
import { join } from 'node:path';
import { ConfigError, parseJsonFile, upgradeConfigDoc, zodProblems } from '@kimbiseo/contracts';
import type { ConfigProblem } from '@kimbiseo/contracts';
import { dropInDir, lockHistoryDir, LockEntrySchema, readLockFile, readPacksFile, readValuesFile, trashDir, ValuesFileSchema, valuesPath, writeJson, writeLockFile, writePacksFile, writeValuesFile } from './files.js';
import type { LockEntry, PackPaths, PackSource } from './files.js';
import { publicGate } from './gate.js';
import { loadPackLayer, packDir } from './layer.js';
import { KNOWN_SLOTS, readPackManifest } from './manifest.js';
import type { LoadedPack } from './manifest.js';
import { satisfies } from './semver.js';
import { fetchSource, installDir, parseSourceSpec } from './source.js';
import { effectiveValues, plainSecrets, skeleton, validateValues } from './values.js';

export interface PackOps {
  paths: PackPaths;
  /** The version of this program, for `requires.core`. */
  coreVersion: string;
  /** Slots this program can load. Default: the registry's. */
  slots?: readonly string[];
  hostId?: string;
  now?: () => Date;
}

const fail = (file: string, reason: string, field = ''): never => {
  throw new ConfigError([{ file, field, reason }]);
};

export interface TestResult {
  name: string;
  status: 'pass' | 'fail' | 'skip';
  detail?: string;
}

export interface AddResult {
  id: string;
  version: string;
  source: PackSource;
  commit?: string;
  permissions: LockEntry['permissions'];
  valuesFile: string;
  /** Other packs installed because this one requires them. */
  alsoInstalled: string[];
  /** `pass`, `fail` or `skip` per pack test. Required values that are still empty are listed here as `skip`. */
  tests: TestResult[];
  /** Keys that still need a value before the pack can run. */
  pendingValues: string[];
  note: string;
}

const nowOf = (o: PackOps) => (o.now ?? (() => new Date()))();

function checkRequires(o: PackOps, pack: LoadedPack, file: string): void {
  const r = pack.manifest.requires;
  if (r.core && !satisfies(o.coreVersion, r.core)) fail(file, `needs core ${r.core}; this is ${o.coreVersion}`, 'kimbiseo.requires.core');
  const have = o.slots ?? KNOWN_SLOTS;
  const missing = r.slots.filter((s) => !have.includes(s));
  if (missing.length) fail(file, `needs the slot(s) ${missing.join(', ')}, which this program does not have`, 'kimbiseo.requires.slots');
}

/** Installs a pack from a source. A pack that is already declared is refused (use `upgrade`). */
export async function addPack(o: PackOps, spec: string, opts: { valuesFile?: string; preset?: Record<string, unknown>; chain?: string[] } = {}): Promise<AddResult> {
  // A source that another pack names is text from that pack, not from the user: it is checked strictly (core 4.16, packs.md 1.5).
  const source = parseSourceSpec(spec, process.cwd(), { dependency: (opts.chain?.length ?? 0) > 0 });
  const fetched = await fetchSource(source);
  try {
    const pack = readPackManifest(fetched.dir);
    const id = pack.manifest.id;
    for (const [depId, dep] of Object.entries(pack.manifest.requires.packs)) {
      try {
        parseSourceSpec(dep.source, process.cwd(), { dependency: true });
      } catch (e) {
        fail(`pack ${id}`, `requires.packs.${depId}.source: ${(e as Error).message}`, 'kimbiseo.requires.packs');
      }
    }
    const where = `pack ${id}`;
    const chain = opts.chain ?? [];
    if (chain.includes(id)) fail(where, `packs require each other in a circle: ${[...chain, id].join(' -> ')}`);
    const packs = readPacksFile(o.paths);
    if (packs.packs.some((p) => p.id === id)) fail(where, `pack "${id}" is already installed; use "kim pack upgrade ${id}"`);
    checkRequires(o, pack, where);

    // Packs this one needs come first; a bundle pack pre-fills their values from its presets.
    const alsoInstalled: string[] = [];
    for (const [depId, dep] of Object.entries(pack.manifest.requires.packs)) {
      const cur = readPacksFile(o.paths).packs.find((p) => p.id === depId);
      if (cur) {
        const have = readLockFile(o.paths).packs[depId]?.version ?? readPackManifest(packDir(o.paths, cur)).version;
        if (dep.range && !satisfies(have, dep.range)) fail(where, `needs pack ${depId} ${dep.range}; ${have} is installed`, 'kimbiseo.requires.packs');
        continue;
      }
      const r = await addPack(o, dep.source, { preset: pack.manifest.presets[depId] ?? {}, chain: [...chain, id] });
      if (dep.range && !satisfies(r.version, dep.range)) fail(where, `needs pack ${depId} ${dep.range}; the source gave ${r.version}`, 'kimbiseo.requires.packs');
      alsoInstalled.push(depId, ...r.alsoInstalled);
    }

    // Receive: git and package sources become a drop-in folder; a path source is read where it is.
    let finalDir = fetched.dir;
    if (!('path' in source)) {
      installDir(fetched.dir, dropInDir(o.paths, id), trashDir(o.paths));
      finalDir = dropInDir(o.paths, id);
    }

    // Values: an explicit file, a file that is still there from an earlier install, or a skeleton.
    const vPath = valuesPath(o.paths, id);
    if (opts.valuesFile) {
      const raw = parseJsonFile(opts.valuesFile, readFileSync(opts.valuesFile, 'utf8'));
      const parsed = ValuesFileSchema.safeParse(upgradeConfigDoc(opts.valuesFile, raw).doc);
      if (!parsed.success) throw new ConfigError(zodProblems(opts.valuesFile, parsed.error));
      writeValuesFile(o.paths, id, parsed.data);
    } else if (!existsSync(vPath)) {
      writeValuesFile(o.paths, id, skeleton({ ...pack, dir: finalDir }, opts.preset ?? {}));
    }

    const permissions = pack.manifest.permissions;
    const lock = readLockFile(o.paths);
    lock.packs[id] = {
      version: pack.version,
      source,
      ...(fetched.commit ? { commit: fetched.commit } : {}),
      ...(fetched.integrity ? { integrity: fetched.integrity } : {}),
      installedAt: nowOf(o).toISOString(),
      permissions,
    };
    writeLockFile(o.paths, lock);
    const latest = readPacksFile(o.paths);
    latest.packs.push({ id, source, enabled: true });
    writePacksFile(o.paths, latest);

    const tests = testPack(o, id, { structureOnly: true });
    const pendingValues = pending(o, { ...pack, dir: finalDir });
    return {
      id,
      version: pack.version,
      source,
      ...(fetched.commit ? { commit: fetched.commit } : {}),
      permissions,
      valuesFile: vPath,
      alsoInstalled,
      tests,
      pendingValues,
      note: 'takes effect at the next start',
    };
  } finally {
    fetched.cleanup();
  }
}

function pending(o: PackOps, pack: LoadedPack): string[] {
  const values = effectiveValues(pack, readValuesFile(o.paths, pack.manifest.id), o.hostId ?? 'main');
  return validateValues(pack, values, '').filter((p) => /required/.test(p.reason)).map((p) => p.field.replace(/^values\./, ''));
}

function entryOf(o: PackOps, id: string) {
  const e = readPacksFile(o.paths).packs.find((p) => p.id === id);
  if (!e) fail('packs.json', `no pack "${id}" is declared`, id);
  return e as NonNullable<typeof e>;
}

/** Removes the declaration. Received files go to the trash; the values file stays so a later `add` continues as it was. */
export function removePack(o: PackOps, id: string): { id: string; detail: string } {
  entryOf(o, id);
  const packs = readPacksFile(o.paths);
  const entry = packs.packs.find((p) => p.id === id)!;
  packs.packs = packs.packs.filter((p) => p.id !== id);
  writePacksFile(o.paths, packs);
  const lock = readLockFile(o.paths);
  delete lock.packs[id];
  writeLockFile(o.paths, lock);
  let detail = 'declaration removed; the values file stays';
  const dir = dropInDir(o.paths, id);
  if (!(entry.source && 'path' in entry.source) && existsSync(dir)) {
    mkdirSync(trashDir(o.paths), { recursive: true });
    const to = join(trashDir(o.paths), `pack-${id}-${Date.now()}`);
    renameSync(dir, to);
    detail += `; the received files moved to ${to}`;
  }
  return { id, detail: `${detail}. To undo, run "kim pack add" from the same source` };
}

export interface UpgradeResult {
  id: string;
  from: string;
  to: string;
  commit?: string;
}

function withRef(source: PackSource, to: string | undefined): PackSource {
  if (!to) return source;
  if ('git' in source) return { git: `${source.git.split('#')[0]}#${to}` };
  if ('package' in source) return { package: `${source.package.replace(/(?<!^)@.*$/, '')}@${to}` };
  return source;
}

function saveHistory(o: PackOps, id: string, entry: LockEntry): string {
  const dir = lockHistoryDir(o.paths, id);
  mkdirSync(dir, { recursive: true });
  const file = join(dir, `${nowOf(o).toISOString().replace(/[:.]/g, '-')}.json`);
  writeJson(file, entry);
  return file;
}

/** Fetches a new version, checks that no new required value is empty, keeps the previous lock in the history and replaces the drop-in folder. */
export async function upgradePack(o: PackOps, id: string, opts: { to?: string } = {}): Promise<UpgradeResult> {
  const entry = entryOf(o, id);
  if (!entry.source || 'path' in entry.source) fail(`pack ${id}`, 'a pack read from a folder is used where it is; there is nothing to upgrade');
  const lock = readLockFile(o.paths);
  const before = lock.packs[id];
  if (!before) fail('packs.lock.json', `no lock entry for "${id}"`, id);
  const source = withRef(entry.source as PackSource, opts.to);
  const fetched = await fetchSource(source);
  try {
    const pack = readPackManifest(fetched.dir);
    if (pack.manifest.id !== id) fail(`pack ${id}`, `the source holds pack "${pack.manifest.id}"`);
    checkRequires(o, pack, `pack ${id}`);
    // A new required value with no value stops the upgrade before anything changes.
    const values = effectiveValues(pack, readValuesFile(o.paths, id), o.hostId ?? 'main');
    const empty = validateValues(pack, values, `packs.values/${id}.json`).filter((p) => /required/.test(p.reason));
    if (empty.length) fail(`packs.values/${id}.json`, `the new version needs value(s) with no value: ${empty.map((p) => p.field.replace(/^values\./, '')).join(', ')}. Fill them in and run the upgrade again.`);
    saveHistory(o, id, before as LockEntry);
    installDir(fetched.dir, dropInDir(o.paths, id), trashDir(o.paths));
    lock.packs[id] = {
      version: pack.version,
      source,
      ...(fetched.commit ? { commit: fetched.commit } : {}),
      ...(fetched.integrity ? { integrity: fetched.integrity } : {}),
      installedAt: nowOf(o).toISOString(),
      permissions: pack.manifest.permissions,
    };
    writeLockFile(o.paths, lock);
    if (!(entry.source && 'git' in entry.source && opts.to === undefined)) {
      const packs = readPacksFile(o.paths);
      const e = packs.packs.find((p) => p.id === id)!;
      if (opts.to) e.source = source;
      writePacksFile(o.paths, packs);
    }
    return { id, from: (before as LockEntry).version, to: pack.version, ...(fetched.commit ? { commit: fetched.commit } : {}) };
  } finally {
    fetched.cleanup();
  }
}

/** Returns to the previous lock of an upgrade: fetches that version (and commit) again and replaces the drop-in folder. Does not touch packs.json or the values file. */
export async function rollbackPack(o: PackOps, id: string): Promise<UpgradeResult> {
  const lock = readLockFile(o.paths);
  const cur = lock.packs[id];
  if (!cur) fail('packs.lock.json', `pack "${id}" is not installed (a removed pack cannot be rolled back; run "kim pack add" again)`, id);
  const dir = lockHistoryDir(o.paths, id);
  const files = existsSync(dir) ? readdirSync(dir).filter((n) => n.endsWith('.json')).sort() : [];
  if (files.length === 0) fail(`pack ${id}`, 'there is no earlier lock to return to');
  const last = join(dir, files[files.length - 1] as string);
  const raw = parseJsonFile(last, readFileSync(last, 'utf8'));
  const parsed = LockEntrySchema.safeParse(raw);
  if (!parsed.success) throw new ConfigError(zodProblems(last, parsed.error));
  const prev = parsed.data;
  if (!prev.source || 'path' in prev.source) fail(`pack ${id}`, 'the earlier lock has no source that can be fetched again');
  const fetched = await fetchSource(prev.source as PackSource, prev.commit ? { commit: prev.commit } : {});
  try {
    const pack = readPackManifest(fetched.dir);
    installDir(fetched.dir, dropInDir(o.paths, id), trashDir(o.paths));
    lock.packs[id] = { ...prev, version: pack.version, installedAt: nowOf(o).toISOString() };
    writeLockFile(o.paths, lock);
    // The history entry is used up: a second rollback goes one step further back.
    renameSync(last, `${last}.used`);
    return { id, from: cur.version, to: pack.version, ...(prev.commit ? { commit: prev.commit } : {}) };
  } finally {
    fetched.cleanup();
  }
}

export interface ListedPack {
  id: string;
  version: string;
  source: PackSource | null;
  enabled: boolean;
  /** `ok`, `missing` (no values file) or `invalid` with the problems. */
  values: 'ok' | 'missing' | 'invalid';
  problems: ConfigProblem[];
  /** Profile names this pack provides that another pack or a user file also provides. */
  shadowed: string[];
  applied: boolean;
}

export function listPacks(o: PackOps, opts: { userProfiles?: string[] } = {}): ListedPack[] {
  const lock = readLockFile(o.paths);
  const layer = loadPackLayer(o.paths, { ...(o.hostId ? { hostId: o.hostId } : {}) });
  const owners = new Map<string, string[]>();
  for (const p of layer.profiles) owners.set(p.name, [...(owners.get(p.name) ?? []), p.packId]);
  return readPacksFile(o.paths).packs.map((e) => {
    let version = lock.packs[e.id]?.version ?? '?';
    let values: ListedPack['values'] = 'ok';
    let problems: ConfigProblem[] = [];
    try {
      const pack = readPackManifest(packDir(o.paths, e));
      version = pack.version;
      const vf = readValuesFile(o.paths, e.id);
      if (!vf) values = 'missing';
      else {
        problems = validateValues(pack, effectiveValues(pack, vf, o.hostId ?? 'main'), `packs.values/${e.id}.json`);
        if (problems.length) values = 'invalid';
      }
    } catch (err) {
      values = 'invalid';
      problems = [{ file: `pack ${e.id}`, field: '', reason: (err as Error).message }];
    }
    const shadowed = [...owners.entries()].filter(([name, packs]) => packs.includes(e.id) && (packs.length > 1 || (opts.userProfiles ?? []).includes(name))).map(([name]) => name);
    return { id: e.id, version, source: e.source ?? null, enabled: e.enabled, values, problems, shadowed, applied: layer.applied.some((a) => a.id === e.id) };
  });
}

/** Recreates the values file skeleton. A file that is there is kept as `<id>.json.bak-<time>`. */
export function initValues(o: PackOps, id: string): { file: string; backup: string | null } {
  const entry = entryOf(o, id);
  const pack = readPackManifest(packDir(o.paths, entry));
  const file = valuesPath(o.paths, id);
  let backup: string | null = null;
  if (existsSync(file)) {
    backup = `${file}.bak-${nowOf(o).toISOString().replace(/[:.]/g, '-')}`;
    copyFileSync(file, backup);
  }
  // A bundle pack's preset for this pack, when a declared bundle has one.
  let preset: Record<string, unknown> = {};
  for (const other of readPacksFile(o.paths).packs) {
    try {
      const p = readPackManifest(packDir(o.paths, other));
      if (p.manifest.presets[id]) preset = { ...preset, ...p.manifest.presets[id] };
    } catch {
      // A broken pack is reported by list and test.
    }
  }
  writeValuesFile(o.paths, id, skeleton(pack, preset));
  return { file, backup };
}

function jsonFiles(dir: string): string[] {
  const out: string[] = [];
  if (!existsSync(dir)) return out;
  for (const n of readdirSync(dir, { withFileTypes: true })) {
    if (n.name === 'node_modules' || n.name === '.git') continue;
    const p = join(dir, n.name);
    if (n.isDirectory()) out.push(...jsonFiles(p));
    else if (n.name.endsWith('.json')) out.push(p);
  }
  return out;
}

/** Pack tests (packs.md 1.4): manifest, values, rendering, secrets, plugin conformance (reported as skipped), and with `public` the public gate. */
export function testPack(o: PackOps, id: string, opts: { public?: boolean; structureOnly?: boolean } = {}): TestResult[] {
  const results: TestResult[] = [];
  const entry = entryOf(o, id);
  let pack: LoadedPack;
  try {
    pack = readPackManifest(packDir(o.paths, entry));
    results.push({ name: 'manifest', status: 'pass', detail: `${pack.manifest.id} ${pack.version}` });
  } catch (e) {
    return [{ name: 'manifest', status: 'fail', detail: (e as Error).message }];
  }
  const vf = readValuesFileSafe(o, id);
  if (vf.error) results.push({ name: 'values', status: 'fail', detail: vf.error });
  else {
    const problems = validateValues(pack, effectiveValues(pack, vf.file, o.hostId ?? 'main'), `packs.values/${id}.json`);
    const required = problems.filter((p) => /required/.test(p.reason));
    const others = problems.filter((p) => !/required/.test(p.reason));
    if (others.length) results.push({ name: 'values', status: 'fail', detail: others.map((p) => `${p.field}: ${p.reason}`).join('; ') });
    else if (required.length) {
      results.push({ name: 'values', status: opts.structureOnly ? 'skip' : 'fail', detail: `not set yet: ${required.map((p) => p.field.replace(/^values\./, '')).join(', ')}` });
    } else results.push({ name: 'values', status: 'pass' });
  }
  if (!opts.structureOnly) {
    const layer = loadPackLayer(o.paths, { ...(o.hostId ? { hostId: o.hostId } : {}) });
    const failed = layer.failures.find((f) => f.packId === id);
    results.push(failed ? { name: 'rendering', status: 'fail', detail: failed.problems.map((p) => p.reason).join('; ') } : { name: 'rendering', status: 'pass', detail: `${layer.schedules.filter((s) => s.packId === id).length} schedule(s), ${layer.profiles.filter((p) => p.packId === id).length} profile(s)` });
    // The same role check the server makes at load (core-extensions 4.17.4): a refused role fails the test.
    const refused = layer.invalid.filter((x) => x.packId === id);
    const roles = layer.roles.filter((r) => r.packId === id).length;
    if (refused.length || roles) results.push(refused.length ? { name: 'roles', status: 'fail', detail: refused.map((x) => `${x.what}: ${x.reason}`).join('; ') } : { name: 'roles', status: 'pass', detail: `${roles} role(s)` });
  }
  const secrets: ConfigProblem[] = [];
  for (const f of jsonFiles(pack.dir)) {
    try {
      secrets.push(...plainSecrets(f.slice(pack.dir.length + 1), JSON.parse(readFileSync(f, 'utf8'))));
    } catch {
      // Not our JSON to judge here.
    }
  }
  if (vf.file) secrets.push(...plainSecrets(`packs.values/${id}.json`, vf.file));
  results.push(secrets.length ? { name: 'secrets', status: 'fail', detail: secrets.map((s) => `${s.file}: ${s.field}`).join('; ') } : { name: 'secrets', status: 'pass' });
  results.push(
    pack.manifest.provides.plugins.length
      ? { name: 'plugins', status: 'skip', detail: 'conformance tests run with "kim plugin test <id>" once the pack is loaded' }
      : { name: 'plugins', status: 'skip', detail: 'the pack has no plugins' },
  );
  if (opts.public) {
    const findings = publicGate(pack.dir);
    results.push(findings.length ? { name: 'public gate', status: 'fail', detail: findings.slice(0, 20).map((f) => `${f.file}:${f.line}: ${f.rule}`).join('; ') + (findings.length > 20 ? ` (+${findings.length - 20} more)` : '') } : { name: 'public gate', status: 'pass' });
  }
  return results;
}

function readValuesFileSafe(o: PackOps, id: string): { file: ReturnType<typeof readValuesFile>; error?: string } {
  try {
    return { file: readValuesFile(o.paths, id) };
  } catch (e) {
    return { file: null, error: (e as Error).message };
  }
}
