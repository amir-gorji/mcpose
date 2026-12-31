import { parseArgs, type ParseArgsOptionsConfig } from 'node:util';

export interface CliOutput {
  /** Returns a promise when the caller should wait before it writes more. */
  stdout: (text: string) => unknown;
  stderr: (text: string) => unknown;
}

/** Runs one command and returns the process exit code. */
export type Command = (
  args: string[],
  output: CliOutput,
  env: NodeJS.ProcessEnv,
) => Promise<number>;

/** The command line does not make sense. Exit code 2. */
export class UsageError extends Error {
  override name = 'UsageError';
}

/** `parseArgs`, with an error that `main` can tell from a defect. */
export function parseCommandLine<const O extends ParseArgsOptionsConfig>(
  args: string[],
  options: O,
  { allowPositionals = true } = {},
) {
  try {
    return parseArgs({ args, options, allowPositionals });
  } catch (error) {
    throw new UsageError((error as Error).message);
  }
}
