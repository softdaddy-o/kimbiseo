#!/usr/bin/env node
// The PreToolUse guard hook that every Claude run of KimBiseo loads. Claude Code sends the tool call as JSON on
// stdin; exit code 2 refuses it and stderr tells the model why. The folders the run may work in come from the
// environment the provider set (`KIM_GUARD_ROOTS`), not from anything the model can change.
//
// Advisory: it catches the obvious mistake early (a clean or a cd out of the run folder) and tells the model why. It is not the
// boundary. The boundary is the workspace: a run in `workspace-git-clone` has its own repository, HOME and git configuration, and
// its work reaches the source only through the dispatcher's landing fetch. So a call the hook cannot check passes (fail-open).
import { realpathSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { confineCommand } from '@kimbiseo/contracts';

import { GUARD_ROOTS_ENV, SHELL_TOOLS } from './index.js';

function refuse(reason: string): never {
  process.stderr.write(`KimBiseo guard refused this command: ${reason}. Work only inside your own folder; a person does clean-ups and merges.\n`);
  process.exit(2);
}

/** A call this advisory check cannot read passes: the workspace, not this hook, keeps the run in its own repository. */
function pass(): never {
  process.exit(0);
}

let raw = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (d) => (raw += d));
process.stdin.on('end', () => {
  let input: { tool_name?: unknown; tool_input?: { command?: unknown }; cwd?: unknown };
  try {
    input = JSON.parse(raw) as typeof input;
  } catch {
    pass();
  }
  if (typeof input.tool_name !== 'string' || !SHELL_TOOLS.includes(input.tool_name)) process.exit(0);
  const command = input.tool_input?.command;
  if (typeof command !== 'string') pass();
  let roots: unknown;
  try {
    roots = JSON.parse(process.env[GUARD_ROOTS_ENV] ?? '');
  } catch {
    roots = undefined;
  }
  if (!Array.isArray(roots) || roots.length === 0 || !roots.every((r) => typeof r === 'string' && r.length > 0)) pass();
  // The shell may report a resolved form of a root (a junction, a short name): each root also counts in its real form.
  const real = (r: string): string[] => {
    try {
      const p = realpathSync.native(r);
      return p === r ? [r] : [r, p];
    } catch {
      return [r];
    }
  };
  const all = (roots as string[]).flatMap(real);
  const dialect = input.tool_name === 'PowerShell' ? 'powershell' : 'bash';
  const verdict = confineCommand(command, { roots: all, ...(typeof input.cwd === 'string' && input.cwd ? { cwd: input.cwd } : {}), home: homedir(), tmp: tmpdir(), dialect });
  if (verdict) refuse(verdict.reason);
  process.exit(0);
});
