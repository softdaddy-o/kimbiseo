// A stand-in for `ssh` in tests: "the target" is a local folder (its home), and the command runs there with that folder as the user's home.
//   node fake-ssh.mjs --home <folder> [ssh options] -- <host> <command words>
// Control file `<home>/.fake-ssh.json` (read at every call):
//   { "unreachable": true }                          every call ends with 255, as ssh does when it cannot connect
//   { "dropAfterOp": { "op": "spawn", "times": 1 } } runs the operation to its end, then drops the answer and ends with 255 (the connection broke)
import { spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const argv = process.argv.slice(2);
if (argv[0] !== '--home') process.exit(2);
const home = argv[1];
const rest = argv.slice(2);
const withArg = new Set(['-o', '-p', '-i', '-l', '-F']);
let i = 0;
while (i < rest.length && rest[i] !== '--') i += withArg.has(rest[i]) ? 2 : 1;
const host = rest[i + 1];
const command = rest.slice(i + 2).join(' ');
const controlFile = join(home, '.fake-ssh.json');
const readControl = () => {
  try {
    return JSON.parse(readFileSync(controlFile, 'utf8'));
  } catch {
    return {};
  }
};
const control = readControl();
// The names (never the values) of the environment this call was started with, for the test of the allowlist.
try {
  writeFileSync(join(home, '.fake-ssh-env.json'), JSON.stringify(Object.keys(process.env)));
} catch {
  // a test aid only
}
if (!host || control.unreachable) {
  process.stderr.write('ssh: connect to host failed: Connection refused\n');
  process.exit(255);
}
const words = command.trim().split(/\s+/);
if (words.includes('mkdir')) {
  mkdirSync(join(home, words[words.length - 1].replace(/\\/g, '/')), { recursive: true });
  process.exit(0);
}
if (words[0] === 'node') {
  let op = null;
  try {
    op = JSON.parse(readFileSync(join(home, words[2]), 'utf8')).op;
  } catch {
    // the script reports it
  }
  const r = spawnSync(process.execPath, words.slice(1), { cwd: home, env: { ...process.env, HOME: home, USERPROFILE: home }, stdio: ['ignore', 'pipe', 'pipe'], encoding: 'utf8' });
  const drop = control.dropAfterOp;
  if (drop && drop.op === op && drop.times > 0) {
    writeFileSync(controlFile, JSON.stringify({ ...control, dropAfterOp: { ...drop, times: drop.times - 1 } }));
    process.stderr.write('client_loop: send disconnect: Broken pipe\n');
    process.exit(255);
  }
  process.stdout.write(r.stdout ?? '');
  process.stderr.write(r.stderr ?? '');
  process.exit(r.status ?? 1);
}
process.stderr.write('fake ssh: unsupported command\n');
process.exit(127);
