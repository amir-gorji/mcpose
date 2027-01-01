import { createInterface } from 'node:readline';
import type { CliOutput } from './command.js';

/** Asks on the terminal. Only a line that says yes is a yes. */
export async function confirm(
  question: string,
  output: CliOutput,
): Promise<boolean> {
  await output.stdout(`${question} [y/N] `);
  const lines = createInterface({ input: process.stdin });
  for await (const line of lines) return /^\s*y(?:es)?\s*$/i.test(line);
  // The input ended without an answer, and without the line break of one.
  await output.stdout('\n');
  return false;
}
