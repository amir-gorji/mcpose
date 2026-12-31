export interface CliOutput {
  stdout: (text: string) => void;
  stderr: (text: string) => void;
}

/** The command line does not say something that can be done. */
export class UsageError extends Error {
  override name = 'UsageError';
}
