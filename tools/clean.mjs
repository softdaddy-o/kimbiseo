// Removes build output (dist folders and tsbuildinfo files). Uses fs, no shell.
import { readdirSync, rmSync, existsSync, statSync } from 'node:fs';
import { join } from 'node:path';

function walk(dir, depth) {
  if (!existsSync(dir) || depth > 4) return;
  for (const name of readdirSync(dir)) {
    if (name === 'node_modules') continue;
    const p = join(dir, name);
    if (!statSync(p).isDirectory()) continue;
    if (name === 'dist') {
      rmSync(p, { recursive: true, force: true });
    } else {
      walk(p, depth + 1);
    }
  }
}

walk('packages', 0);
walk('apps', 0);
