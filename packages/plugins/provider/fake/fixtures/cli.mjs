// A stand-in for the provider CLI used by tests. It reads the prompt from stdin and speaks the same
// line-delimited JSON dialect as the real CLI. Prompt markers control its behaviour:
//   [mark=<file>]   append a line to <file> when the process starts (counts executions)
//   [sleep=<ms>]    wait before answering
//   [waitfile=<file>] wait until <file> exists before answering (a run that lives until its test lets it go, not for a fixed time). The wait is bounded: it ends
//                   as a failed run (exit 1) after [waitmax=<ms>] (default 600000) or as soon as the process that started it is gone, so a test that fails before it
//                   writes the file leaves no process behind
//   [waitmax=<ms>]  the bound of [waitfile=...]
//   [sleepfirst=<ms>] wait before answering, but only on the first start recorded by [mark=...]
//   [fail]          report a failed run and exit 1
//   [rate]          report a rate limit error and exit 1
//   [crash]         exit 3 without any output
//   [claim]         answer with a conflict claim (the run says the VCS refused it)
//   [claim=prose]   answer with a sentence that quotes a claim (an ordinary result)
//   [claim=bad]     answer with a claim that does not fit (no paths or units)
//   [nocap]         answer with a capability claim (the run says a tool is missing)
//   [nocap=bad]     answer with a capability claim that does not fit (nothing missing)
import { appendFileSync, existsSync, readFileSync } from 'node:fs';

const args = process.argv.slice(2);
const modelAt = args.indexOf('--model');
const model = modelAt >= 0 ? (args[modelAt + 1] ?? 'unknown') : 'unknown';

let prompt = '';
process.stdin.setEncoding('utf8');
for await (const chunk of process.stdin) prompt += chunk;

const marker = /\[mark=([^\]]+)\]/.exec(prompt);
let startsBefore = 0;
if (marker) {
  startsBefore = existsSync(marker[1]) ? readFileSync(marker[1], 'utf8').split('\n').filter(Boolean).length : 0;
  appendFileSync(marker[1], `${process.pid} ${Date.now()}\n`);
}
const sleepMs = /\[sleep=(\d+)\]/.exec(prompt);
if (sleepMs) await new Promise((r) => setTimeout(r, Number(sleepMs[1])));
const waitFile = /\[waitfile=([^\]]+)\]/.exec(prompt);
if (waitFile) {
  const waitMax = /\[waitmax=(\d+)\]/.exec(prompt);
  const until = Date.now() + (waitMax ? Number(waitMax[1]) : 600_000);
  const parentAlive = () => {
    try {
      process.kill(process.ppid, 0);
      return true;
    } catch (e) {
      return e?.code === 'EPERM'; // a parent we may not signal still exists
    }
  };
  while (!existsSync(waitFile[1])) {
    if (Date.now() > until || !parentAlive()) {
      process.stderr.write(Date.now() > until ? 'waitfile: the release file never came\n' : 'waitfile: the process that started this run is gone\n');
      process.exit(1);
    }
    await new Promise((r) => setTimeout(r, 50));
  }
}
const sleepFirst = /\[sleepfirst=(\d+)\]/.exec(prompt);
if (sleepFirst && startsBefore === 0) await new Promise((r) => setTimeout(r, Number(sleepFirst[1])));

const emit = (o) => process.stdout.write(JSON.stringify(o) + '\n');

if (prompt.includes('[crash]')) process.exit(3);

emit({ type: 'system', subtype: 'init', model, session_id: 'fake-session-1' });
emit({ type: 'assistant', message: { model, content: [{ type: 'text', text: 'working' }] }, session_id: 'fake-session-1' });

if (prompt.includes('[fail]') || prompt.includes('[rate]')) {
  emit({
    type: 'result',
    subtype: 'error_during_execution',
    is_error: true,
    result: prompt.includes('[rate]') ? 'rate limit exceeded' : 'something went wrong',
    api_error_status: prompt.includes('[rate]') ? 429 : null,
    session_id: 'fake-session-1',
  });
  process.exit(1);
}

// A prompt that asks for the verdict line gets it, as a real worker would.
// `[notdone]` states the opposite and `[noverdict]` forgets the line.
const verdict = !prompt.includes('KIM-OUTCOME:') || prompt.includes('[noverdict]') ? '' : `\nKIM-OUTCOME: ${prompt.includes('[notdone]') ? 'not-done' : 'done'}`;
emit({
  type: 'result',
  subtype: 'success',
  is_error: false,
  result: prompt.includes('[nocap=bad]') ? JSON.stringify({ outcome: 'capability', capability: { missing: [] } }) : prompt.includes('[nocap]') ? JSON.stringify({ outcome: 'capability', capability: { missing: ['shell', 'jk'], note: 'cannot run jk' } }) : prompt.includes('[claim=prose]') ? 'The format is {"outcome":"conflict","conflict":{"paths":["//depot/a.cpp"]}} as in the design.' + verdict : prompt.includes('[claim=bad]') ? JSON.stringify({ outcome: 'conflict', conflict: { paths: [], units: [] } }) : prompt.includes('[claim]') ? JSON.stringify({ outcome: 'conflict', conflict: { paths: ['//depot/a.cpp'], units: [], note: 'held' } }) : 'hello' + verdict,
  session_id: 'fake-session-1',
  total_cost_usd: 0.0012,
  usage: { input_tokens: 10, output_tokens: 3, cache_read_input_tokens: 5, cache_creation_input_tokens: 2 },
  modelUsage: { [model]: {} },
});
