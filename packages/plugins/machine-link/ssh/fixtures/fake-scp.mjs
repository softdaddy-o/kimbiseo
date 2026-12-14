// A stand-in for `scp` in tests, with the same "target is a local folder" idea as fake-ssh.mjs.
//   node fake-scp.mjs --home <folder> [scp options] -- <sources...> <destination>
// An upload has the host in the destination (`host:folder/`), a download in the sources (`host:folder/file`). Paths are relative to the home, as with scp.
import { copyFileSync, existsSync, readFileSync, statSync } from 'node:fs';
import { basename, join } from 'node:path';

const argv = process.argv.slice(2);
if (argv[0] !== '--home') process.exit(2);
const home = argv[1];
const rest = argv.slice(2);
const withArg = new Set(['-o', '-P', '-i', '-F']);
let i = 0;
while (i < rest.length && rest[i] !== '--') i += withArg.has(rest[i]) ? 2 : 1;
const paths = rest.slice(i + 1);
const dest = paths.pop();
let control = {};
try {
  control = JSON.parse(readFileSync(join(home, '.fake-ssh.json'), 'utf8'));
} catch {
  // none
}
if (control.unreachable) {
  process.stderr.write('ssh: connect to host failed: Connection refused\n');
  process.exit(255);
}
const afterHost = (p) => p.slice(p.indexOf(':') + 1);
try {
  if (dest.includes(':') && !/^[A-Za-z]:[\\/]/.test(dest)) {
    const folder = join(home, afterHost(dest).replace(/\/$/, ''));
    if (!existsSync(folder) || !statSync(folder).isDirectory()) throw new Error(`scp: ${afterHost(dest)}: No such file or directory`);
    for (const f of paths) copyFileSync(f, join(folder, basename(f)));
  } else {
    for (const p of paths) copyFileSync(join(home, afterHost(p)), join(dest, basename(p)));
  }
} catch (e) {
  process.stderr.write(`${e.message}\n`);
  process.exit(1);
}
