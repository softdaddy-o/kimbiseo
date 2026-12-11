// The one-request runner. The provider plugin starts it as the run's command; it sends one Messages API request,
// streams the answer as JSON lines on stdout and exits. It never writes the key anywhere.

export interface RunnerArgs {
  baseUrl: string;
  model: string;
  maxTokens: number;
  keyEnv: string;
  authHeader: 'x-api-key' | 'bearer';
  anthropicVersion: string;
  /** Extra headers by reference: header name and the environment variable that holds the value. */
  headers: Array<{ name: string; env: string }>;
  timeoutSec: number;
}

export interface RunnerDeps {
  env: Record<string, string | undefined>;
  fetch: typeof fetch;
  /** Writes one JSON line. */
  emit: (line: Record<string, unknown>) => void;
}

export function parseRunnerArgs(argv: string[]): RunnerArgs {
  const a: RunnerArgs = { baseUrl: '', model: '', maxTokens: 8192, keyEnv: '', authHeader: 'x-api-key', anthropicVersion: '2023-06-01', headers: [], timeoutSec: 0 };
  for (let i = 0; i < argv.length; i += 2) {
    const k = argv[i];
    const v = argv[i + 1];
    if (v === undefined) throw new Error(`missing value for ${k}`);
    if (k === '--base-url') a.baseUrl = v;
    else if (k === '--model') a.model = v;
    else if (k === '--max-tokens') a.maxTokens = Number(v);
    else if (k === '--key-env') a.keyEnv = v;
    else if (k === '--auth-header') a.authHeader = v === 'bearer' ? 'bearer' : 'x-api-key';
    else if (k === '--anthropic-version') a.anthropicVersion = v;
    else if (k === '--timeout-sec') a.timeoutSec = Number(v);
    else if (k === '--header') {
      const eq = v.indexOf('=');
      if (eq <= 0) throw new Error('--header needs Name=ENVVAR');
      a.headers.push({ name: v.slice(0, eq), env: v.slice(eq + 1) });
    } else throw new Error(`unknown argument ${k}`);
  }
  if (!a.baseUrl || !a.model || !a.keyEnv) throw new Error('--base-url, --model and --key-env are required');
  return a;
}

export function messagesUrl(baseUrl: string): string {
  const b = baseUrl.replace(/\/+$/, '');
  return b.endsWith('/v1') ? `${b}/messages` : `${b}/v1/messages`;
}

function redactor(secrets: string[]): (s: string) => string {
  const list = secrets.filter((s) => s.length >= 4);
  return (s) => list.reduce((acc, secret) => acc.split(secret).join('[redacted]'), s);
}

function statusOfErrorType(type: string | undefined): number | undefined {
  if (type === 'overloaded_error') return 529;
  if (type === 'rate_limit_error') return 429;
  if (type === 'authentication_error') return 401;
  if (type === 'permission_error') return 403;
  if (type === 'api_error') return 500;
  return undefined;
}

interface SseData {
  type?: string;
  message?: { id?: string; model?: string; usage?: Usage };
  delta?: { type?: string; text?: string; stop_reason?: string };
  usage?: Usage;
  error?: { type?: string; message?: string };
}
interface Usage {
  input_tokens?: number;
  output_tokens?: number;
  cache_read_input_tokens?: number;
  cache_creation_input_tokens?: number;
}

/** Sends the request and writes JSON lines. Returns the exit code: 0 for an answer, 1 for any failure. */
export async function runRequest(args: RunnerArgs, prompt: string, deps: RunnerDeps): Promise<number> {
  const key = deps.env[args.keyEnv];
  const extra: Array<[string, string]> = [];
  for (const h of args.headers) {
    const val = deps.env[h.env];
    if (!val) {
      deps.emit({ type: 'error', message: `the environment variable named for header ${h.name} is not set` });
      return 1;
    }
    extra.push([h.name, val]);
  }
  if (!key) {
    deps.emit({ type: 'error', message: 'the environment variable named in keyEnv is not set' });
    return 1;
  }
  // A value with spaces, line breaks or control characters is not a valid header, and the HTTP library would quote it in its error.
  const headerSafe = /^[\x21-\x7e]+$/;
  if (!headerSafe.test(key)) {
    deps.emit({ type: 'error', message: 'the key in the environment variable named in keyEnv has characters a header cannot carry (spaces, line breaks)' });
    return 1;
  }
  for (const [n, v] of extra) {
    if (!/^[\x20-\x7e]+$/.test(v)) {
      deps.emit({ type: 'error', message: `the value for header ${n} has characters a header cannot carry` });
      return 1;
    }
  }
  const redact = redactor([key, ...extra.map(([, v]) => v)]);
  const fail = (message: string, status?: number): number => {
    deps.emit({ type: 'error', ...(status ? { status } : {}), message: redact(message).slice(0, 500) });
    return 1;
  };
  const headers: Record<string, string> = { 'content-type': 'application/json', 'anthropic-version': args.anthropicVersion, accept: 'text/event-stream' };
  if (args.authHeader === 'bearer') headers.authorization = `Bearer ${key}`;
  else headers['x-api-key'] = key;
  for (const [n, v] of extra) headers[n] = v;
  const body = JSON.stringify({ model: args.model, max_tokens: args.maxTokens, stream: true, messages: [{ role: 'user', content: prompt }] });
  let res: Response;
  try {
    // No redirects: a redirect would carry the key to another address, possibly without encryption.
    res = await deps.fetch(messagesUrl(args.baseUrl), { method: 'POST', headers, body, redirect: 'error', ...(args.timeoutSec > 0 ? { signal: AbortSignal.timeout(args.timeoutSec * 1000) } : {}) });
  } catch (e) {
    return fail(`request failed: ${(e as Error).message}`);
  }
  if (!res.ok) {
    let msg = `HTTP ${res.status}`;
    try {
      const j = JSON.parse(await res.text()) as SseData;
      if (j.error?.message) msg = `${j.error.type ?? 'error'}: ${j.error.message}`;
    } catch {
      // keep the status line
    }
    return fail(msg, res.status);
  }
  if (!res.body) return fail('the response has no body', res.status);
  if (!/text\/event-stream/i.test(res.headers.get('content-type') ?? '')) return fail('the server did not stream the answer (content-type is not text/event-stream); check that the address is a Messages API', res.status);

  let model: string | undefined;
  let input = 0;
  let cacheRead = 0;
  let cacheWrite = 0;
  let output = 0;
  let stop: string | undefined;
  let ended = false;
  const handle = (d: SseData): number | undefined => {
    if (d.type === 'message_start') {
      model = d.message?.model ?? model;
      const u = d.message?.usage;
      input = u?.input_tokens ?? input;
      cacheRead = u?.cache_read_input_tokens ?? cacheRead;
      cacheWrite = u?.cache_creation_input_tokens ?? cacheWrite;
      output = u?.output_tokens ?? output;
      if (model) deps.emit({ type: 'start', model });
    } else if (d.type === 'content_block_delta' && d.delta?.type === 'text_delta' && typeof d.delta.text === 'string') {
      deps.emit({ type: 'text', text: redact(d.delta.text) });
    } else if (d.type === 'message_delta') {
      stop = d.delta?.stop_reason ?? stop;
      if (d.usage?.output_tokens !== undefined) output = d.usage.output_tokens;
      if (d.usage?.input_tokens !== undefined) input = d.usage.input_tokens;
      if (d.usage?.cache_read_input_tokens !== undefined) cacheRead = d.usage.cache_read_input_tokens;
      if (d.usage?.cache_creation_input_tokens !== undefined) cacheWrite = d.usage.cache_creation_input_tokens;
    } else if (d.type === 'message_stop') ended = true;
    else if (d.type === 'error') return fail(`${d.error?.type ?? 'error'}: ${d.error?.message ?? 'stream error'}`, statusOfErrorType(d.error?.type));
    return undefined;
  };
  const decoder = new TextDecoder();
  let buf = '';
  const block = (raw: string): number | undefined => {
    const data = raw.split(/\r?\n/).filter((l) => l.startsWith('data:')).map((l) => l.slice(5).trim()).join('');
    if (!data) return undefined;
    try {
      return handle(JSON.parse(data) as SseData);
    } catch {
      return undefined;
    }
  };
  try {
    const reader = res.body.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (value) buf += decoder.decode(value, { stream: !done });
      let at: number;
      while ((at = buf.search(/\r?\n\r?\n/)) >= 0) {
        const code = block(buf.slice(0, at));
        buf = buf.slice(at).replace(/^\r?\n\r?\n/, '');
        if (code !== undefined) return code;
      }
      if (done) break;
    }
    if (buf.trim()) {
      const code = block(buf);
      if (code !== undefined) return code;
    }
  } catch (e) {
    return fail(`stream failed: ${(e as Error).message}`);
  }
  if (!ended) return fail('the stream ended before the message was complete');
  // Without a reported model the allowed-model check would pass on an empty list: a run that cannot say what ran is not a result.
  if (!model) return fail('the response did not report the model that ran');
  deps.emit({ type: 'result', ...(model ? { model } : {}), ...(stop ? { stopReason: stop } : {}), usage: { input, cacheRead, cacheWrite, output } });
  return 0;
}
