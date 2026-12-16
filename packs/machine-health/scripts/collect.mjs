#!/usr/bin/env node
// Prints the free disk space of this machine as external health measurements (`health.signal`), one JSON document on stdout.
//   node collect.mjs --machine <id> --paths <folder,folder,...> [--source <id>]
// One figure per distinct disk, in GiB, under the id `machine.disk_free_gib:<machine>:<drive>` (the drive is the Windows drive letter of the first
// folder on that disk; elsewhere `mountDrive` of its mount point, as the `disk-free` op names it). Thresholds are not here: they are `health.json` values of the same id. A disk that cannot be read gives no
// figure and a note, never a guess. The document is sent with `kim health signal --from-json -` (docs/architecture/packs.md, `emits: health.signal`).
import { execFileSync } from 'node:child_process';
import { statfsSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

export const FORMAT_VERSION = 2;
export const SOURCE = 'machine-health';
const GIB = 1024 ** 3;

/** A short stable tag of a mount path (FNV-1a, 4 hex digits). The same rule as the `disk-free` op of the machine link, so both name a drive alike. */
export function mountTag(mount) {
  let h = 0x811c9dc5;
  for (const ch of mount) h = Math.imul(h ^ ch.codePointAt(0), 0x01000193) >>> 0;
  return h.toString(16).padStart(8, '0').slice(0, 4);
}

/** The drive name of a mount point. The same rule as `mountDrive` of the `disk-free` op (machine-link), so pack and op give one disk one id: `root` for `/`, else `<last part>_<tag>`, always tagged. */
export function mountDrive(mount) {
  if (mount === '/') return 'root';
  const base = (mount.split('/').filter(Boolean).pop() ?? '').replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 9);
  return `${base === '' ? 'mnt' : base}_${mountTag(mount)}`;
}

/** The mount points of this machine (`df -kP` once, no path), or null when it cannot be read. Windows does not use it. */
export function readMounts() {
  try {
    const out = execFileSync('df', ['-kP'], { encoding: 'utf8', timeout: 10_000, windowsHide: true });
    const mounts = [];
    for (const line of out.split(/\r?\n/).slice(1)) {
      const m = /^\S+\s+\d+\s+\d+\s+\d+\s+\S+\s+(\/.*)$/.exec(line.trim());
      if (m) mounts.push(m[1]);
    }
    return mounts.length > 0 ? mounts : null;
  } catch {
    return null;
  }
}

/** The mount point that holds a path: the longest mount point that is the path or a parent of it. Null when none is known. */
export function mountOfPath(path, mounts) {
  let best = null;
  for (const m of mounts) {
    const inside = m === '/' || path === m || path.startsWith(`${m}/`);
    if (inside && (best === null || m.length > best.length)) best = m;
  }
  return best;
}

/** The drive of a path: a Windows drive letter in capitals, else the `mountDrive` of its mount point. Null when the mount point is not known. */
export function driveOf(path, mounts = null) {
  const m = /^([A-Za-z]):[\\/]?/.exec(path);
  if (m) return m[1].toUpperCase();
  const where = mounts ? mountOfPath(path, mounts) : null;
  return where ? mountDrive(where) : null;
}

export function collect({ machine, paths, at = new Date().toISOString(), source = SOURCE, read = {} }) {
  const fs = read.statfs ?? statfsSync;
  const signals = [];
  const notes = [];
  const seen = new Set();
  let mounts;
  for (const p of paths) {
    try {
      const s = fs(p);
      // two folders on one disk give one figure: the first one named wins
      const disk = `${Number(s.blocks)}:${Number(s.bsize)}`;
      if (seen.has(disk)) continue;
      if (!/^[A-Za-z]:/.test(p) && mounts === undefined) mounts = (read.mounts ?? readMounts)();
      const drive = driveOf(p, mounts ?? null);
      if (drive === null) {
        // no guess: a wrong name would be a drive with no threshold, silently never alerting
        notes.push({ path: p, error: 'mount point unknown' });
        continue;
      }
      seen.add(disk);
      const gib = (Number(s.bavail) * Number(s.bsize)) / GIB;
      signals.push({ id: `machine.disk_free_gib:${machine}:${drive}`, value: Math.round(gib * 100) / 100, at, source });
    } catch (e) {
      notes.push({ path: p, error: String(e.code ?? e.message) });
    }
  }
  return { formatVersion: FORMAT_VERSION, machine, signals, notes };
}

function arg(argv, name, fallback) {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 && argv[i + 1] !== undefined ? argv[i + 1] : fallback;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const argv = process.argv.slice(2);
  const machine = arg(argv, 'machine');
  const paths = (arg(argv, 'paths', '') ?? '').split(',').map((s) => s.trim()).filter(Boolean);
  if (!machine || paths.length === 0) {
    console.error('usage: collect.mjs --machine <id> --paths <folder,folder,...> [--source <id>]');
    process.exit(2);
  }
  process.stdout.write(JSON.stringify(collect({ machine, paths, source: arg(argv, 'source', SOURCE) })) + '\n');
}
