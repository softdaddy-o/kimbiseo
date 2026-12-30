import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { OverviewSettings } from '@kimbiseo/contracts';

/**
 * Which roadmap groups are company work and which are personal, from `overview.json` of the config folder (docs/architecture/overview-page.md). Null when the file is missing or cannot be
 * read: then the company view shows nothing. It never falls back to showing everything.
 */
export function readOverviewSettings(configDir: string, problem: (message: string) => void = () => {}): OverviewSettings | null {
  const file = join(configDir, 'overview.json');
  try {
    if (!existsSync(file)) return null;
    return OverviewSettings.parse(JSON.parse(readFileSync(file, 'utf8').replace(/^\uFEFF/, '')));
  } catch (e) {
    problem((e as Error).message);
    return null;
  }
}
