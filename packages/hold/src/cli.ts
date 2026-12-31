#!/usr/bin/env node
import { once } from 'node:events';
import { main } from './main.js';
import { silenceSqliteWarning } from './sqlite-warning.js';

// `main` loads `node:sqlite` only when a command needs it, which is later.
silenceSqliteWarning();

process.exitCode = await main(process.argv.slice(2), {
  // A long export waits here until the reader has caught up.
  stdout: (text) => process.stdout.write(text) || once(process.stdout, 'drain'),
  stderr: (text) => process.stderr.write(text),
});
