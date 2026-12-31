import {
  closeSync,
  fchmodSync,
  fsyncSync,
  openSync,
  writeFileSync,
} from 'node:fs';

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

/** Creates a file with exactly this mode. It never overwrites one. */
export function writeDurably(
  path: string,
  content: string | Uint8Array,
  mode: number,
): void {
  const fd = openSync(path, 'wx', mode);
  try {
    fchmodSync(fd, mode);
    writeFileSync(fd, content);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}
