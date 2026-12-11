import { createHash, randomBytes } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ConfigError, FORMAT_VERSIONS, monotonicClock, nullLogger, parseJsonFile, upgradeConfigDoc } from '@kimbiseo/contracts';
import type { Logger } from '@kimbiseo/contracts';
import { loadRegistry, readPluginMeta, runConformance } from '@kimbiseo/registry';
import type { ConformanceResult, PluginRow, Registry } from '@kimbiseo/registry';
import { loadConfig } from './config.js';
import type { LoadedConfig } from './config.js';

export class PluginCommandError extends Error {
  override name = 'PluginCommandError';
}

export interface PluginCommandOptions {
  home?: string;
  env?: NodeJS.ProcessEnv;
  logger?: Logger;
  /** The folder (`<root>/<slot>/<name>`) searched for repository plugins. Tests point it elsewhere. */
  repositoryRoot?: string;
}

const here = dirname(fileURLToPath(import.meta.url));
/** Where the plugins of this repository sit (`<root>/<slot>/<name>`). It does not exist in an installed copy, and then nothing is `available`. */
const repositoryPluginRoot = resolve(here, '..', '..', '..', 'plugins');

function open(loaded: LoadedConfig, logger: Logger, extra: { explicit?: LoadedConfig['plugins']['plugins']; dropIn?: boolean; repositoryRoot?: string | undefined } = {}): Promise<Registry> {
  return loadRegistry({
    explicit: extra.explicit ?? loaded.plugins.plugins,
    pluginDirs: loaded.plugins.pluginDirs,
    availableDirs: [extra.repositoryRoot ?? repositoryPluginRoot],
    ...(extra.dropIn === false ? {} : { dropInDir: join(loaded.home, 'plugins') }),
    clock: monotonicClock(),
    logger,
    failOnStorage: false,
    resolveFrom: here,
  });
}

/** Every plugin the three sources provide, with where it came from and whether it loaded. */
export async function listPlugins(o: PluginCommandOptions & { all?: boolean } = {}): Promise<PluginRow[]> {
  const loaded = loadConfig({ ...(o.home ? { home: o.home } : {}), ...(o.env ? { env: o.env } : {}) });
  const rows = (await open(loaded, o.logger ?? nullLogger, { repositoryRoot: o.repositoryRoot })).list();
  return o.all ? rows : rows.filter((r) => r.status !== 'available');
}

/**
 * Runs the slot's conformance suite against one plugin. `resource` names a resource file of this home (`config/resources.d`) that a
 * resource plugin is tested against, instead of the generic probe: a plugin with its own `match` shape (machine) refuses the generic one.
 */
export async function testPlugin(id: string, o: PluginCommandOptions & { resource?: string } = {}): Promise<ConformanceResult[]> {
  const loaded = loadConfig({ ...(o.home ? { home: o.home } : {}), ...(o.env ? { env: o.env } : {}) });
  const registry = await open(loaded, o.logger ?? nullLogger, { repositoryRoot: o.repositoryRoot });
  const row = registry.list().find((r) => r.id === id);
  if (!row) throw new PluginCommandError(`no plugin with id ${id}`);
  if (row.status === 'disabled') throw new PluginCommandError(`plugin ${id} is disabled (enabled: false)`);
  if (row.status === 'failed') throw new PluginCommandError(`plugin ${id} did not load: ${row.message}`);
  if (o.resource === undefined) return runConformance(registry, id);
  const plugin = registry.resources.get(id);
  if (!plugin) throw new PluginCommandError(`--resource needs a resource plugin; ${id} is not one`);
  const def = loaded.resources.find((r) => r.id === o.resource);
  if (!def) throw new PluginCommandError(`no resource ${o.resource} in ${join(loaded.configDir, 'resources.d')}`);
  if (def.plugin !== plugin.kind) throw new PluginCommandError(`resource ${o.resource} is for plugin ${def.plugin}, not ${plugin.kind}`);
  return runConformance(registry, id, { resourceDef: def });
}

// ---- plugins.json editing ------------------------------------------------------------------------------

interface PluginsDocument {
  schemaVersion?: number;
  pluginDirs?: string[];
  plugins?: Array<Record<string, unknown>>;
  [key: string]: unknown;
}

function readDocument(file: string): PluginsDocument {
  if (!existsSync(file)) return { schemaVersion: FORMAT_VERSIONS.config };
  const raw = parseJsonFile(file, readFileSync(file, 'utf8'));
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new ConfigError([{ file, field: '', reason: 'must be a JSON object' }]);
  // An older file is brought to the current version here, so what is written back always carries the version.
  return upgradeConfigDoc(file, raw).doc as PluginsDocument;
}

function writeDocument(file: string, doc: PluginsDocument): void {
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.${randomBytes(4).toString('hex')}.tmp`;
  writeFileSync(tmp, JSON.stringify(doc, null, 2) + '\n');
  renameSync(tmp, file);
}

const sha256 = (data: Uint8Array): string => createHash('sha256').update(data).digest('hex');

/** Hash over the package.json and the entry file: what `kim plugin add` reports so the source can be recognized later. */
function integrityOf(dir: string): string {
  const meta = readPluginMeta(dir).meta;
  const h = createHash('sha256');
  h.update(readFileSync(join(dir, 'package.json')));
  h.update(readFileSync(resolve(dir, meta.entry)));
  return `sha256-${h.digest('hex')}`;
}

function failedCases(results: ConformanceResult[]): string[] {
  return results.filter((r) => r.status === 'fail').map((r) => `${r.suite}: ${r.name}${r.message ? ` (${r.message})` : ''}`);
}

export interface AddResult {
  id: string;
  slot: string;
  source: string;
  version: string | null;
  /** `path` for a folder added to plugins.json, `drop-in` for a package installed into the drop-in folder, `available` for a repository plugin turned on by an override-only entry. */
  kind: 'path' | 'drop-in' | 'available';
  integrity: string;
  conformance: ConformanceResult[];
}

export interface AddOptions extends PluginCommandOptions {
  /** Path of npm's command line script; found next to the running node when not given. */
  npmCli?: string;
}

function findNpmCli(): string {
  const candidates = [
    process.env.npm_execpath,
    join(dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js'),
    join(dirname(dirname(process.execPath)), 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js'),
  ];
  for (const c of candidates) if (c && /npm-cli\.js$/.test(c) && existsSync(c)) return c;
  throw new PluginCommandError('cannot find npm to install a package; add a folder instead, or install npm next to node');
}

/**
 * Registers a plugin. A folder is added to `plugins.json` as a `path` entry. Anything else is treated as an npm
 * package spec (a name, a tarball, ...) and installed into `<home>/plugins/<id>/`, the drop-in folder.
 * Before anything is registered the plugin must load and pass its slot's conformance suite.
 */
export async function addPlugin(spec: string, o: AddOptions = {}): Promise<AddResult> {
  const loaded = loadConfig({ ...(o.home ? { home: o.home } : {}), ...(o.env ? { env: o.env } : {}) });
  const logger = o.logger ?? nullLogger;
  const isFolder = existsSync(resolve(spec)) && statSync(resolve(spec)).isDirectory();
  if (!isFolder) {
    const available = (await open(loaded, logger, { repositoryRoot: o.repositoryRoot })).list().find((r) => r.id === spec && r.status === 'available');
    if (available) return addAvailable(available, loaded, logger);
  }
  return isFolder ? addFolder(resolve(spec), loaded, logger) : addPackage(spec, loaded, logger, o.npmCli);
}

async function verify(id: string, dir: string, logger: Logger): Promise<{ slot: string; version: string | null; conformance: ConformanceResult[] }> {
  // The candidate on its own: the shipped list stays out of the way, and so does an existing plugin of the same id.
  const registry = await loadRegistry({
    builtin: [],
    explicit: [{ id, path: dir, enabled: true, options: {} }],
    clock: monotonicClock(),
    logger,
    failOnStorage: false,
    resolveFrom: here,
  });
  const row = registry.list().find((r) => r.id === id);
  if (!row || row.status !== 'loaded') throw new PluginCommandError(`plugin ${id} does not load: ${row?.message ?? 'unknown reason'}`);
  const conformance = await runConformance(registry, id);
  const failed = failedCases(conformance);
  if (failed.length) throw new PluginCommandError(`plugin ${id} fails its contract tests, so it was not registered:\n  ${failed.join('\n  ')}`);
  return { slot: row.slot ?? 'unknown', version: row.version, conformance };
}

async function addFolder(dir: string, loaded: LoadedConfig, logger: Logger): Promise<AddResult> {
  let meta;
  try {
    meta = readPluginMeta(dir);
  } catch (e) {
    throw new PluginCommandError((e as Error).message);
  }
  const id = meta.meta.id ?? basename(dir);
  const file = join(loaded.configDir, 'plugins.json');
  const doc = readDocument(file);
  if ((doc.plugins ?? []).some((p) => p.id === id)) throw new PluginCommandError(`plugins.json already declares "${id}"; remove it first`);
  const checked = await verify(id, dir, logger);
  doc.plugins = [...(doc.plugins ?? []), { id, path: dir }];
  writeDocument(file, doc);
  const integrity = integrityOf(dir);
  logger.info('plugin added', { event: 'registry.plugin.added', id, slot: checked.slot, kind: 'path', source: dir, version: checked.version, integrity });
  return { id, slot: checked.slot, source: dir, version: checked.version, kind: 'path', integrity, conformance: checked.conformance };
}

async function addAvailable(row: PluginRow, loaded: LoadedConfig, logger: Logger): Promise<AddResult> {
  const id = row.id;
  const file = join(loaded.configDir, 'plugins.json');
  const doc = readDocument(file);
  const checked = await verify(id, row.location, logger);
  const entries = doc.plugins ?? [];
  const existing = entries.find((p) => p.id === id);
  if (existing && (existing.package || existing.path)) throw new PluginCommandError(`plugins.json already declares "${id}" with a source; remove it first`);
  doc.plugins = existing ? entries.map((p) => (p.id === id ? { ...p, enabled: true } : p)) : [...entries, { id, enabled: true }];
  writeDocument(file, doc);
  const integrity = integrityOf(row.location);
  logger.info('plugin added', { event: 'registry.plugin.added', id, slot: checked.slot, kind: 'available', source: row.location, version: checked.version, integrity });
  return { id, slot: checked.slot, source: row.location, version: checked.version, kind: 'available', integrity, conformance: checked.conformance };
}

async function addPackage(spec: string, loaded: LoadedConfig, logger: Logger, npmCliOverride?: string): Promise<AddResult> {
  const npmCli = npmCliOverride ?? findNpmCli();
  const dropIn = join(loaded.home, 'plugins');
  mkdirSync(dropIn, { recursive: true });
  const staging = join(dropIn, `.staging-${randomBytes(4).toString('hex')}`);
  mkdirSync(staging);
  const discard = () => rmSync(staging, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  try {
    writeFileSync(join(staging, 'package.json'), JSON.stringify({ name: 'kimbiseo-plugin-staging', private: true, version: '0.0.0' }));
    try {
      execFileSync(process.execPath, [npmCli, 'install', '--prefix', staging, '--ignore-scripts', '--no-audit', '--no-fund', '--save-exact', spec], {
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
        encoding: 'utf8',
      });
    } catch (e) {
      const err = e as { stderr?: string; message: string };
      throw new PluginCommandError(`npm could not install ${spec}: ${(err.stderr ?? err.message).trim().split('\n').slice(0, 5).join(' | ')}`);
    }
    const staged = JSON.parse(readFileSync(join(staging, 'package.json'), 'utf8')) as { dependencies?: Record<string, string> };
    const names = Object.keys(staged.dependencies ?? {});
    if (names.length !== 1) throw new PluginCommandError(`expected ${spec} to install exactly one package, found ${names.length}`);
    const pkgName = names[0] as string;
    const pkgDir = join(staging, 'node_modules', pkgName);
    let found;
    try {
      found = readPluginMeta(pkgDir);
    } catch (e) {
      throw new PluginCommandError((e as Error).message);
    }
    const id = found.meta.id ?? pkgName.replace(/^@[^/]+\//, '');
    const target = join(dropIn, id);
    if (existsSync(target)) throw new PluginCommandError(`${target} already exists; remove the plugin "${id}" first`);
    // The drop-in folder is the plugin folder: its package.json points at the installed package's entry.
    writeFileSync(
      join(staging, 'package.json'),
      JSON.stringify(
        {
          name: id,
          version: found.version ?? '0.0.0',
          private: true,
          type: 'module',
          dependencies: staged.dependencies,
          kimbiseo: { ...found.meta, id, entry: `./node_modules/${pkgName}/${found.meta.entry.replace(/^\.\//, '')}` },
        },
        null,
        2,
      ),
    );
    const checked = await verify(id, staging, logger);
    const lockFile = join(staging, 'package-lock.json');
    let integrity = integrityOf(staging);
    if (existsSync(lockFile)) {
      const lock = JSON.parse(readFileSync(lockFile, 'utf8')) as { packages?: Record<string, { integrity?: string }> };
      integrity = lock.packages?.[`node_modules/${pkgName}`]?.integrity ?? integrity;
    }
    renameSync(staging, target);
    logger.info('plugin added', { event: 'registry.plugin.added', id, slot: checked.slot, kind: 'drop-in', source: spec, version: found.version, integrity });
    return { id, slot: checked.slot, source: `${spec} -> ${target}`, version: found.version, kind: 'drop-in', integrity, conformance: checked.conformance };
  } finally {
    if (existsSync(staging)) discard();
  }
}

export interface RemoveResult {
  id: string;
  action: 'declaration-removed' | 'moved-to-trash';
  detail: string;
}

/**
 * Removes a plugin. A declaration in plugins.json is deleted; a drop-in folder is moved to
 * `<home>/plugins/.trash/` so it can be put back. A built-in plugin is never removed: it can only be disabled.
 */
export async function removePlugin(id: string, o: PluginCommandOptions = {}): Promise<RemoveResult> {
  const loaded = loadConfig({ ...(o.home ? { home: o.home } : {}), ...(o.env ? { env: o.env } : {}) });
  const logger = o.logger ?? nullLogger;
  const row = (await open(loaded, logger, { repositoryRoot: o.repositoryRoot })).list().find((r) => r.id === id);
  if (!row) throw new PluginCommandError(`no plugin with id ${id}`);
  if (row.origin === 'builtin' && !row.defaultOn) {
    // A repository plugin that was turned on: taking the override-only entry out puts it back to available.
    const file = join(loaded.configDir, 'plugins.json');
    const doc = readDocument(file);
    const before = (doc.plugins ?? []).length;
    doc.plugins = (doc.plugins ?? []).filter((p) => p.id !== id);
    if (doc.plugins.length === before) throw new PluginCommandError(`plugins.json has no entry for "${id}"`);
    writeDocument(file, doc);
    logger.info('plugin removed', { event: 'registry.plugin.removed', id, action: 'declaration-removed' });
    return { id, action: 'declaration-removed', detail: `removed the entry from ${file}; it is available again` };
  }
  if (row.origin === 'builtin') {
    throw new PluginCommandError(`"${id}" is a built-in plugin and cannot be removed. To switch it off, add { "id": "${id}", "enabled": false } to plugins.json`);
  }
  const file = join(loaded.configDir, 'plugins.json');
  if (row.origin === 'explicit') {
    const doc = readDocument(file);
    const before = (doc.plugins ?? []).length;
    doc.plugins = (doc.plugins ?? []).filter((p) => p.id !== id);
    if (doc.plugins.length === before) throw new PluginCommandError(`plugins.json has no entry for "${id}"`);
    writeDocument(file, doc);
    logger.info('plugin removed', { event: 'registry.plugin.removed', id, action: 'declaration-removed' });
    return { id, action: 'declaration-removed', detail: `removed the entry from ${file}` };
  }
  // The trash folder sits in the same folder the plugin was found in, so the move never crosses a drive.
  const roots = [join(loaded.home, 'plugins'), ...loaded.plugins.pluginDirs.map((d) => resolve(d))];
  const location = resolve(row.location);
  const holder = roots.find((r) => location.toLowerCase().startsWith(resolve(r).toLowerCase() + sep));
  if (!holder) {
    throw new PluginCommandError(`"${id}" lives in ${row.location}, which is not in the drop-in folder or a pluginDirs folder; remove that folder yourself`);
  }
  const trash = join(holder, '.trash');
  mkdirSync(trash, { recursive: true });
  const dest = join(trash, `${id}-${new Date().toISOString().replace(/[-:.]/g, '')}`);
  try {
    renameSync(row.location, dest);
  } catch (e) {
    throw new PluginCommandError(`could not move ${row.location} to ${dest}: ${(e as Error).message}. Nothing was changed.`);
  }
  logger.info('plugin removed', { event: 'registry.plugin.removed', id, action: 'moved-to-trash', to: dest });
  return { id, action: 'moved-to-trash', detail: `moved ${row.location} to ${dest}` };
}

/** Names of the entries in the trash folder, for tests and for putting a plugin back. */
export function trashedPlugins(home: string): string[] {
  const trash = join(home, 'plugins', '.trash');
  return existsSync(trash) ? readdirSync(trash) : [];
}
