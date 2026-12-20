#!/usr/bin/env node
import * as nodeModule from 'node:module';

// The CLI is a fresh Node process for every command. Persisting V8's module
// compilation result removes repeated parse/compile work while preserving the
// existing command and error paths. Node versions without this API simply use
// the normal loader.
nodeModule.enableCompileCache?.();

const { CommanderError } = await import('commander');
const { main } = await import('./main.js');

main(process.argv.slice(2)).catch((e: unknown) => {
  if (e instanceof CommanderError) {
    process.exitCode = e.exitCode;
    return;
  }
  process.stderr.write(`error: ${(e as Error).message}\n`);
  process.exitCode = 1;
});
