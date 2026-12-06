#!/usr/bin/env node
// Prints the memory and disk figures of this machine as health signals, one JSON document on stdout.
//   node collect.mjs --machine <id> --paths <folder,folder,...> [--warn-memory 15] [--critical-memory 5]
//                    [--warn-disk 15] [--critical-disk 5]
// A figure is "percent free". The level is `critical` at or below the critical threshold, `warn` at or below the warn
// threshold, otherwise `ok`. A disk that cannot be read gives no figure for it and a note, never a guess.
import { freemem, totalmem } from 'node:os';
import { statfsSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

export const FORMAT_VERSION = 1;

export function level(freePct, warn, critical) {
  if (freePct <= critical) return 'critical';
  if (freePct <= warn) return 'warn';
  return 'ok';
}

export function collect({ machine, paths, warnMemory = 15, criticalMemory = 5, warnDisk = 15, criticalDisk = 5, read = {} }) {
  const free = read.freemem ?? freemem;
  const total = read.totalmem ?? totalmem;
  const fs = read.statfs ?? statfsSync;
  const signals = [];
  const notes = [];
  const memPct = (free() / total()) * 100;
  signals.push({ name: 'machine.memory_free_pct', machine, value: round(memPct), level: level(memPct, warnMemory, criticalMemory) });
  const seen = new Set();
  for (const p of paths) {
    try {
      const s = fs(p);
      const key = `${s.blocks}:${s.bsize}:${s.bfree}`;
      const pct = (Number(s.bavail) / Number(s.blocks)) * 100;
      // two folders on one disk give one figure: the first one named wins
      const id = `${Number(s.blocks)}:${Number(s.bsize)}`;
      if (seen.has(id)) continue;
      seen.add(id);
      void key;
      signals.push({ name: 'machine.disk_free_pct', machine, path: p, value: round(pct), level: level(pct, warnDisk, criticalDisk) });
    } catch (e) {
      notes.push({ path: p, error: String(e.code ?? e.message) });
    }
  }
  return { formatVersion: FORMAT_VERSION, machine, signals, notes };
}

const round = (n) => Math.round(n * 10) / 10;

function arg(argv, name, fallback) {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 && argv[i + 1] !== undefined ? argv[i + 1] : fallback;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const argv = process.argv.slice(2);
  const machine = arg(argv, 'machine');
  const paths = (arg(argv, 'paths', '') ?? '').split(',').map((s) => s.trim()).filter(Boolean);
  if (!machine || paths.length === 0) {
    console.error('usage: collect.mjs --machine <id> --paths <folder,folder,...>');
    process.exit(2);
  }
  const num = (name, d) => {
    const v = Number(arg(argv, name, d));
    return Number.isFinite(v) ? v : d;
  };
  const out = collect({ machine, paths, warnMemory: num('warn-memory', 15), criticalMemory: num('critical-memory', 5), warnDisk: num('warn-disk', 15), criticalDisk: num('critical-disk', 5) });
  process.stdout.write(JSON.stringify(out) + '\n');
}
