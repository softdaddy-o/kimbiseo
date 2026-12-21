/**
 * `kim grant run <key> <command...>`: everything from the command on belongs to the command, even an argument that starts with `-`
 * (Unreal's `-ExecutePythonScript=...`). The parser would take such an argument for an option of kim, so a `--` is put before the
 * command when the caller did not write one. Options of `grant run` itself may stand anywhere before the command.
 */
const WITH_VALUE = new Set(['--session', '--timeout', '--interval']);
const FLAGS = new Set(['--keep', '--json']);

export function grantRunArgv(argv: string[]): string[] {
  const g = argv.indexOf('grant');
  if (g < 0 || argv[g + 1] !== 'run') return argv;
  let i = g + 2;
  let haveKey = false;
  for (; i < argv.length; i++) {
    const a = argv[i] as string;
    if (a === '--') return argv;
    if (WITH_VALUE.has(a)) {
      i++;
      continue;
    }
    if (FLAGS.has(a) || /^--(session|timeout|interval)=/.test(a)) continue;
    if (a === '--help' || a === '-h') return argv;
    if (!haveKey) {
      if (a.startsWith('-')) return argv; // an unknown option before the key: left to the parser to refuse
      haveKey = true;
      continue;
    }
    // the first token that is not an option of `grant run` is the start of the command
    return [...argv.slice(0, i), '--', ...argv.slice(i)];
  }
  return argv;
}
