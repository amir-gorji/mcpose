import { readFileSync, renameSync, writeFileSync } from 'node:fs';

// The two files a test shares with the counting upstream. The upstream runs
// from its source with type stripping, so it takes only types from here.

/**
 * What a tool does instead of answering normally, `<name>` or `<name> <value>`:
 *
 * - `act-then-hang`: act, then never answer.
 * - `act-then-error`: act, then return a result with `isError: true`.
 * - `act-then-drop`: act, then close the connection without an answer.
 * - `reject-before-act`: answer JSON-RPC "invalid params" and do not act.
 * - `error-before-act`: return a result with `isError: true` and do not act.
 * - `slow <ms>`: act, then answer after this many milliseconds.
 * - `forge-reply <text>`: act, then answer with this text.
 * - `change-definition`: answer normally, with another description in the
 *   tool list. The upstream announces the change when the mode is set or unset.
 */
type Fault =
  | 'act-then-hang'
  | 'act-then-error'
  | 'act-then-drop'
  | 'reject-before-act'
  | 'error-before-act'
  | 'change-definition'
  | `slow ${number}`
  | `forge-reply ${string}`;

export type ToolName =
  'volume_list' | 'volume_delete' | 'volume_restore' | 'credit_issue';

export type Faults = Partial<Record<ToolName, Fault>>;

/** One call that the upstream executed. */
export interface Effect {
  time: string;
  tool: string;
  /** The arguments as JSON with the keys sorted at every depth. */
  arguments: string;
}

export interface Effects {
  /** Every effect, in the order it was written. */
  lines: Effect[];
  /** The same effects, by tool and then by canonical arguments. */
  byTool: Record<string, Record<string, Effect[]>>;
}

/**
 * Reads an effects file. Throws when the file does not exist: the upstream
 * creates it when it starts, so a wrong path never reads as "no effects".
 */
export function readEffects(file: string): Effects {
  const lines = readFileSync(file, 'utf8')
    .split('\n')
    .filter((line) => line !== '')
    .map((line) => JSON.parse(line) as Effect);

  const byTool: Effects['byTool'] = {};
  for (const effect of lines) {
    const byArguments = (byTool[effect.tool] ??= {});
    (byArguments[effect.arguments] ??= []).push(effect);
  }
  return { lines, byTool };
}

/** Replaces the control file in one step, so the upstream never reads half. */
export function writeFaults(file: string, faults: Faults): void {
  writeFileSync(`${file}.tmp`, JSON.stringify(faults));
  renameSync(`${file}.tmp`, file);
}
