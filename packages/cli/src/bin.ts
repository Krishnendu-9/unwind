#!/usr/bin/env node
import { userInfo } from 'node:os';
import { askAt } from './ask.js';
import type { Io } from './command.js';
import { run } from './run.js';

// The reader may stop early, as in `unwind log | head`. That is not an error.
process.stdout.on('error', (error: NodeJS.ErrnoException) => {
  if (error.code !== 'EPIPE') {
    throw error;
  }
});

function userName(): string | undefined {
  try {
    return userInfo().username;
  } catch {
    // Some containers have no user with a name.
    return undefined;
  }
}

const io: Io = {
  env: process.env,
  user: userName(),
  out: (text) => process.stdout.write(text),
  err: (text) => process.stderr.write(text),
  ...(process.stdin.isTTY && process.stdout.isTTY
    ? { ask: askAt(process.stdin, process.stdout) }
    : {}),
};

process.exitCode = await run(process.argv.slice(2), io);
