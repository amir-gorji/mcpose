import { closeSync, fsyncSync, openSync } from 'node:fs';

/** Makes the names of new files in a directory survive a power loss. */
export function syncDirectory(path: string): void {
  if (process.platform === 'win32') return;
  const fd = openSync(path, 'r');
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}
