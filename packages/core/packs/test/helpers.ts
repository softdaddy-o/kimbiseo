import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { PackOps } from '@kimbiseo/packs';

export const tmp = (prefix: string) => mkdtempSync(join(tmpdir(), `kb-${prefix}-`));

export function write(root: string, files: Record<string, unknown>): void {
  for (const [rel, content] of Object.entries(files)) {
    const f = join(root, rel);
    mkdirSync(dirname(f), { recursive: true });
    writeFileSync(f, typeof content === 'string' ? content : JSON.stringify(content, null, 2));
  }
}

const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', '-c', 'commit.gpgsign=false', ...args], { cwd, stdio: 'pipe', encoding: 'utf8', windowsHide: true }).trim();

export interface PackRepo {
  dir: string;
  url: string;
  commit(files: Record<string, unknown>, tag: string): string;
}

/** A local git repository that stands in for a pack's git address. */
export function packRepo(initial: Record<string, unknown>, tag: string): PackRepo {
  const dir = tmp('packrepo');
  git(dir, 'init', '--quiet');
  const repo: PackRepo = {
    dir,
    url: pathToFileURL(dir).href,
    commit(files, t) {
      write(dir, files);
      git(dir, 'add', '-A');
      git(dir, 'commit', '--quiet', '-m', `release ${t}`);
      git(dir, 'tag', t);
      return git(dir, 'rev-parse', 'HEAD');
    },
  };
  repo.commit(initial, tag);
  return repo;
}

export function manifest(over: Record<string, unknown> = {}, version = '0.4.0', name = '@kimbiseo-packs/reports'): Record<string, unknown> {
  return {
    name,
    version,
    kimbiseo: {
      kind: 'pack',
      id: 'reports',
      apiVersion: '1.0',
      requires: { core: '>=0.0.0 <2', slots: ['provider'] },
      provides: { schedules: ['schedules/*.json'], profiles: ['profiles/*.json'], messages: ['messages/*.json'], plugins: ['plugins/*'] },
      configSchema: 'config.schema.json',
      permissions: { exec: ['node'], network: [], files: ['${values.reportDir}/**'] },
      secrets: ['REPORTS_WEBHOOK_URL'],
      ...over,
    },
  };
}

export const reportsFiles = (version = '0.4.0', extraSchema: Record<string, unknown> = {}, extraRequired: string[] = []): Record<string, unknown> => ({
  'package.json': manifest({}, version),
  'config.schema.json': {
    type: 'object',
    properties: {
      reportDir: { type: 'string', description: 'Folder the reports are written into' },
      title: { type: 'string', default: 'Daily report', description: 'Title of the report task' },
      every: { type: 'string', default: '15m' },
      ...extraSchema,
    },
    required: ['reportDir', ...extraRequired],
  },
  'schedules/daily.json': { id: 'daily', every: '${values.every}', template: { title: '${values.title}', body: { prompt: 'Write the report into ${values.reportDir}' }, lane: 'normal' } },
  'profiles/reporter.json': { model: 'report-model', timeoutSec: 120, prefer: ['fake-llm'] },
  'messages/en.json': { 'task.done': 'Finished: ${values.title}' },
  'plugins/demo/README.md': 'A placeholder plugin folder.\n',
});

export function ops(): { o: PackOps; home: string; configDir: string } {
  const home = tmp('home');
  const configDir = join(home, 'config');
  mkdirSync(configDir, { recursive: true });
  return { o: { paths: { home, configDir }, coreVersion: '0.0.0' }, home, configDir };
}
