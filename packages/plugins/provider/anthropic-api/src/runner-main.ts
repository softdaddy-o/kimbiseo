import { parseRunnerArgs, runRequest } from './runner.js';

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const c of process.stdin) chunks.push(c as Buffer);
  return Buffer.concat(chunks).toString('utf8');
}

const emit = (line: Record<string, unknown>): void => {
  process.stdout.write(`${JSON.stringify(line)}\n`);
};

try {
  const args = parseRunnerArgs(process.argv.slice(2));
  const prompt = await readStdin();
  process.exitCode = await runRequest(args, prompt, { env: process.env, fetch, emit });
} catch (e) {
  emit({ type: 'error', message: (e as Error).message });
  process.exitCode = 1;
}
