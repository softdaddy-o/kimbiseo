// A stand-in for the Codex and Gemini CLIs used by tests: `node fake-dialect-cli.mjs <codex|gemini> [args...]`.
// It reads the prompt from stdin and speaks the line-delimited JSON of the chosen CLI. Prompt markers:
//   [answer=<text>]  the answer text (default: hello). May contain no `]`.
//   [badjson]        answer with prose that is not JSON the first time, and {"ok":true} when the run is resumed to correct it
//                    (the first pass leaves .fake-dialect-state.json in the folder it runs in, which the resumed pass reads)
//   [fail]           report a failed run and exit 1
//   [rate]           report a 429 error and exit 1
//   [crash]          exit 3 without any output
//   [model=<name>]   the model the Gemini dialect reports in its statistics
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { argv, cwd, stdin, stdout, exit } from 'node:process';

const dialect = argv[2];
let prompt = '';
stdin.setEncoding('utf8');
for await (const chunk of stdin) prompt += chunk;
const emit = (o) => stdout.write(JSON.stringify(o) + '\n');
const marker = (name) => new RegExp(`\\[${name}=([^\\]]*)\\]`).exec(prompt)?.[1];

if (prompt.includes('[crash]')) exit(3);

const statePath = `${cwd()}/.fake-dialect-state.json`;
const resumed = argv.includes('resume') || argv.includes('-r') || prompt.includes('did not match the required schema');
let answer = marker('answer') ?? 'hello';
if (!resumed) {
  writeFileSync(statePath, JSON.stringify({ badjson: prompt.includes('[badjson]'), answer }));
  if (prompt.includes('[badjson]')) answer = 'Sure, here you go, no JSON though.';
} else if (existsSync(statePath)) {
  const st = JSON.parse(readFileSync(statePath, 'utf8'));
  answer = st.badjson ? '{"ok":true}' : st.answer;
}
const model = marker('model') ?? 'fake-model';
const failing = prompt.includes('[fail]') || prompt.includes('[rate]');
const message = prompt.includes('[rate]') ? 'exceeded retry limit, last status: 429 Too Many Requests' : 'something went wrong';

if (dialect === 'codex') {
  emit({ type: 'thread.started', thread_id: 'fake-thread-1' });
  emit({ type: 'turn.started' });
  if (failing) {
    emit({ type: 'error', message });
    emit({ type: 'turn.failed', error: { message } });
    exit(1);
  }
  emit({ type: 'item.completed', item: { id: 'item_0', type: 'agent_message', text: answer } });
  emit({ type: 'turn.completed', usage: { input_tokens: 1200, cached_input_tokens: 1000, output_tokens: 20, reasoning_output_tokens: 0 } });
} else if (dialect === 'gemini') {
  emit({ type: 'init', session_id: 'fake-gemini-session', model });
  emit({ type: 'message', role: 'user', content: prompt });
  if (failing) {
    emit({ type: 'result', status: 'error', error: { type: 'Error', message } });
    exit(1);
  }
  emit({ type: 'message', role: 'assistant', content: answer, delta: true });
  emit({ type: 'result', status: 'success', stats: { total_tokens: 330, input_tokens: 300, output_tokens: 30, cached: 200, input: 100, duration_ms: 5, tool_calls: 0, models: { [model]: { total_tokens: 330, input_tokens: 300, output_tokens: 30, cached: 200, input: 100 } } } });
} else {
  process.stderr.write(`unknown dialect ${dialect}\n`);
  exit(2);
}
