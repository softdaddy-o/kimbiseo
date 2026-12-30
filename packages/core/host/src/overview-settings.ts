import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { OverviewSettings } from '@kimbiseo/contracts';

/**
 * The roadmap groups that are company work, from `overview.json` of the config folder (docs/architecture/overview-page.md). Null when the file is missing or cannot be
 * read: then the company view shows nothing. It never falls back to showing everything.
 */
export function readCompanyGroups(configDir: string, problem: (message: string) => void = () => {}): readonly string[] | null {
  const file = join(configDir, 'overview.json');
  try {
    if (!existsSync(file)) return null;
    return OverviewSettings.parse(JSON.parse(readFileSync(file, 'utf8').replace(/^\uFEFF/, ''))).companyGroups;
  } catch (e) {
    problem((e as Error).message);
    return null;
  }
}
