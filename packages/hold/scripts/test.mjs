// Runs the test suite, or skips it with a notice on a Node.js version this
// package does not support. The rest of the workspace supports Node.js 20, so
// CI runs there too; this package needs node:sqlite, hence 22.13.
import { spawnSync } from 'node:child_process';

const [major, minor] = process.versions.node.split('.').map(Number);

if (major < 22 || (major === 22 && minor < 13)) {
  console.log(
    `@mcpose/hold: tests skipped, Node.js 22.13 or newer is required (this is ${process.versions.node}).`,
  );
  process.exit(0);
}

const { status, error } = spawnSync(
  'vitest',
  ['run', '--coverage', ...process.argv.slice(2)],
  { stdio: 'inherit', shell: process.platform === 'win32' },
);
if (error) console.error(error);
// A null status means vitest did not start or was killed: never a pass.
process.exit(status ?? 1);
