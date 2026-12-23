#!/usr/bin/env node
// Records the screen (or one window) with ffmpeg as H.264 MP4 and attaches it with `kim media attach` (media.md sections 3 and 5).
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const INSTALL = {
  win32: 'winget install Gyan.FFmpeg',
  darwin: 'brew install ffmpeg',
  linux: 'install the ffmpeg package of your distribution (for example: apt install ffmpeg)',
};

/** The input options of ffmpeg for this system, or a reason why it cannot record it. */
export function captureInput({ platform, window, env }) {
  if (platform === 'win32') return { args: ['-f', 'gdigrab', '-framerate', '30', '-i', window ? `title=${window}` : 'desktop'] };
  if (window) return { reason: 'window-unsupported', hint: 'one window can be recorded on Windows only; leave --window out to record the screen' };
  if (platform === 'darwin') return { args: ['-f', 'avfoundation', '-framerate', '30', '-i', 'Capture screen 0:none'] };
  if (platform === 'linux') {
    return env.DISPLAY ? { args: ['-f', 'x11grab', '-framerate', '30', '-i', env.DISPLAY] } : { reason: 'no-display', hint: 'there is no X display (DISPLAY is not set)' };
  }
  return { reason: 'platform-unsupported', hint: `screen recording is not known for ${platform}` };
}

/** H.264 that browsers play: even sizes, 4:2:0, and the index at the front so it can be sought at once. */
const OUTPUT = ['-vf', 'crop=trunc(iw/2)*2:trunc(ih/2)*2', '-c:v', 'libx264', '-preset', 'veryfast', '-pix_fmt', 'yuv420p', '-movflags', '+faststart'];

function parse(argv) {
  const o = { task: null, seconds: 10, window: null, title: null, ffmpeg: 'ffmpeg' };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--seconds') o.seconds = Number(argv[++i]);
    else if (a === '--window') o.window = argv[++i] ?? null;
    else if (a === '--title') o.title = argv[++i] ?? null;
    else if (a === '--ffmpeg') o.ffmpeg = argv[++i] || 'ffmpeg';
    else if (o.task === null) o.task = a;
    else return null;
  }
  return o.task !== null && Number.isInteger(o.seconds) && o.seconds >= 1 && o.seconds <= 600 ? o : null;
}

export function main(argv, deps = {}) {
  const { run = spawnSync, platform = process.platform, env = process.env, out = (l) => console.log(l), err = (l) => console.error(l) } = deps;
  const o = parse(argv);
  if (!o) {
    err('usage: record <task> [--seconds 1..600] [--window <title>] [--title <text>] [--ffmpeg <path>]');
    return 2;
  }
  const input = captureInput({ platform, window: o.window, env });
  if (!input.args) {
    err(`${input.reason}: ${input.hint}`);
    return 2;
  }
  // Looked at before anything is recorded.
  if (run(o.ffmpeg, ['-version'], { stdio: 'ignore', windowsHide: true }).status !== 0) {
    err(`ffmpeg-missing: "${o.ffmpeg}" cannot be run; nothing was recorded. To install it: ${INSTALL[platform] ?? INSTALL.linux}`);
    return 2;
  }
  const cli = env.KIM_CLI;
  if (!cli) {
    err('kim-missing: KIM_CLI is not set; run this as `kim capture-basic record`');
    return 2;
  }
  const folder = mkdtempSync(join(tmpdir(), 'kim-capture-'));
  const file = join(folder, `capture-${new Date().toISOString().replace(/[:.]/g, '-')}.mp4`);
  let keep = false;
  try {
    const recorded = run(o.ffmpeg, ['-hide_banner', '-loglevel', 'error', '-y', ...input.args, '-t', String(o.seconds), ...OUTPUT, file], { stdio: ['ignore', 'inherit', 'inherit'], windowsHide: true });
    let size = 0;
    try {
      size = statSync(file).size;
    } catch {
      /* ffmpeg wrote nothing */
    }
    if (recorded.status !== 0 || size === 0) {
      err('capture-failed: ffmpeg did not record; nothing was attached');
      return 1;
    }
    const attached = run(process.execPath, [cli, 'media', 'attach', o.task, file, '--by', 'capture-basic', ...(o.title ? ['--title', o.title] : [])], { stdio: 'inherit', windowsHide: true });
    keep = attached.status !== 0;
    if (keep) err(`the recording was not attached and is kept at ${file}`);
    else out(`recorded ${o.seconds} s`);
    return attached.status ?? 1;
  } finally {
    if (!keep) rmSync(folder, { recursive: true, force: true });
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) process.exitCode = main(process.argv.slice(2));
