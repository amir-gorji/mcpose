import { createReadStream } from 'node:fs';

/**
 * The lines of a file, one at a time, so that only the longest line has to fit
 * in memory. A line that is longer than `maxBytes` or is not UTF-8 comes back
 * as `null`: replacing its bad bytes would hide that the file was changed.
 */
export async function* readLines(
  path: string,
  maxBytes: number,
): AsyncGenerator<string | null, void, undefined> {
  const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
  let parts: Buffer[] = [];
  let size = 0;

  const add = (part: Buffer) => {
    size += part.length;
    if (size > maxBytes) parts = [];
    else parts.push(part);
  };
  const end = (): string | null => {
    const bytes = size > maxBytes ? undefined : Buffer.concat(parts);
    parts = [];
    size = 0;
    try {
      return bytes ? decoder.decode(bytes) : null;
    } catch {
      return null;
    }
  };

  for await (const chunk of createReadStream(path) as AsyncIterable<Buffer>) {
    let from = 0;
    for (let to; (to = chunk.indexOf(10, from)) !== -1; from = to + 1) {
      add(chunk.subarray(from, to));
      yield end();
    }
    add(chunk.subarray(from));
  }
  if (size > 0) yield end();
}
