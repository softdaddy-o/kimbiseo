#!/usr/bin/env node
import { CommanderError } from 'commander';
import { main } from './main.js';

main(process.argv.slice(2)).catch((e: unknown) => {
  if (e instanceof CommanderError) {
    process.exitCode = e.exitCode;
    return;
  }
  process.stderr.write(`error: ${(e as Error).message}\n`);
  process.exitCode = 1;
});
