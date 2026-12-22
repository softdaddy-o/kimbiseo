import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { RunActivity } from '@kimbiseo/contracts';

const WRITE_TOOLS = new Set(['Edit', 'Write', 'MultiEdit', 'NotebookEdit']);

/** What a run did, read from the events its provider wrote (both the tool-call and the command-event shape). Null when there is no record to judge by. */
export function runActivity(runDir: string): RunActivity | null {
  let text: string;
  try {
    text = readFileSync(join(runDir, 'stdout.jsonl'), 'utf8');
  } catch {
    return null;
  }
  const sessions = new Set<string>();
  const commands: string[] = [];
  const edited: string[] = [];
  const walk = (v: unknown): void => {
    if (!v || typeof v !== 'object') return;
    const o = v as Record<string, any>;
    for (const id of [o.session_id, o.thread_id]) if (typeof id === 'string') sessions.add(id);
    if (o.type === 'tool_use' && o.input) {
      if (typeof o.input.command === 'string') commands.push(o.input.command);
      if (WRITE_TOOLS.has(o.name)) for (const f of [o.input.file_path, o.input.notebook_path]) if (typeof f === 'string') edited.push(f);
    }
    if (o.type === 'command_execution' && typeof o.command === 'string') commands.push(o.command);
    if (o.type === 'file_change' && Array.isArray(o.changes)) for (const c of o.changes) if (typeof c?.path === 'string') edited.push(c.path);
    for (const x of Object.values(o)) walk(x);
  };
  for (const line of text.split('\n')) {
    try {
      walk(JSON.parse(line));
    } catch {
      // not an event line
    }
  }
  return sessions.size > 0 ? { sessions: [...sessions], commands, edited } : null;
}
