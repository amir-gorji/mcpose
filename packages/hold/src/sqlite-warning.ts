/**
 * Keeps one warning of Node.js 22 off standard error: that `node:sqlite` is
 * experimental. It comes with every command, and nobody who runs one can do
 * anything about it. Every other warning is printed as before.
 *
 * Only the command calls this, before anything loads `node:sqlite`. A program
 * that imports the package keeps its own warnings.
 */
export function silenceSqliteWarning(): void {
  const emit = process.emitWarning.bind(process) as (
    ...args: unknown[]
  ) => void;
  process.emitWarning = (...args: unknown[]) => {
    const [warning, options] = args;
    const { name, message } =
      warning instanceof Error
        ? warning
        : {
            name:
              typeof options === 'string'
                ? options
                : (options as { type?: string } | undefined)?.type,
            message: String(warning),
          };
    if (name === 'ExperimentalWarning' && /\bSQLite\b/.test(message)) return;
    emit(...args);
  };
}
