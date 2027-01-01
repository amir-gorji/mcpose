import { canonicalJson } from '../canonical.js';
import { payloadCommitment } from '../ledger/format.js';
import { formatPointer, resolvePointer } from '../pointer.js';
import { latinJson, quote } from '../text.js';

/** Changes with any change to the text that `renderSummary` returns. */
export const RENDERER_VERSION = '2';

const MAX_LENGTH = 8 * 1024;
const MAX_DEPTH = 64;
const DESCRIPTION_LENGTH = 200;

export interface SummaryInput {
  readonly holdId: string;
  /** Milliseconds since the epoch, like `expiresAt`. */
  readonly openedAt: number;
  readonly expiresAt: number;
  readonly upstream: string;
  readonly tool: string;
  readonly identity: { readonly iss: string; readonly sub: string };
  readonly ruleId: string;
  /** Fixed wording of this package, never an argument value. */
  readonly reason: string;
  /** The arguments that are stored and will be sent. */
  readonly arguments: Readonly<Record<string, unknown>>;
  /** The pointers that the tool's rule declares. */
  readonly identityFields?: readonly string[];
  /** The pointers that the tool's limits read their quantity from. */
  readonly quantityFields?: readonly string[];
  /** The upstream's own words about the tool. */
  readonly description?: string | undefined;
}

export type Summary =
  | {
      /** Printable ASCII and common Latin letters, on lines that end in \n. */
      readonly text: string;
      readonly flags: readonly string[];
      readonly rendererVersion: string;
    }
  | { readonly unshowable: string };

/**
 * The text that an approver reads before saying yes. Every value in it is
 * assumed to be chosen by someone who wants it misread, so it is shown on one
 * line, escaped and in full, or the call is not shown at all.
 *
 * In a value, a run of spaces is escaped too. The layout puts two spaces or
 * more after each label, so a long value that a terminal wraps cannot look
 * like the next field.
 */
export function renderSummary(input: SummaryInput): Summary {
  if (!canBeShown(input.arguments)) {
    return {
      unshowable: `the arguments are nested more than ${MAX_DEPTH} levels deep, or have too many values`,
    };
  }
  // The stored form of the arguments, whatever the object at hand can do.
  const stored = canonicalJson(input.arguments);
  // Escapes only make it longer, so a huge text is not worth the work.
  if (stored.length > MAX_LENGTH) return tooLong(stored.length);
  const args = JSON.parse(stored) as unknown;
  const shownArgs = show(args);
  if (shownArgs.length > MAX_LENGTH) return tooLong(shownArgs.length);
  const { identity } = input;
  const description = serverText(input.description);

  const flags = [
    ...flagsOf('tool', input.tool),
    ...flagsOf('upstream', input.upstream),
    ...flagsOf('identity', identity.iss + identity.sub),
    ...flagsOf('rule', input.ruleId),
    ...argumentFlags(args),
    ...flagsOf('server text', description.start),
  ];
  const fields = new Set([
    ...(input.identityFields ?? []),
    ...(input.quantityFields ?? []),
  ]);

  const text = [
    columns(`HOLD ${input.holdId}`, expiry(input)),
    columns(
      label('tool', name(input.tool)),
      label('upstream', name(input.upstream)),
    ),
    columns(
      label('identity', `${name(identity.iss)}/${name(identity.sub)}`),
      label('rule', name(input.ruleId)),
    ),
    label('reason', show(input.reason).slice(1, -1)),
    ...listed(
      'fields',
      [...fields].map((pointer) => {
        const value = resolvePointer(args, pointer);
        return `${place(pointer)}  ${value === undefined ? '(not in the arguments)' : show(value)}`;
      }),
    ),
    label('arguments', shownArgs),
    ...listed('flags', flags),
    `server text (untrusted)  ${description.line}`,
    '',
  ].join('\n');

  if (text.length > MAX_LENGTH) return tooLong(text.length);
  return { text, flags, rendererVersion: RENDERER_VERSION };
}

function tooLong(length: number): Summary {
  return {
    unshowable: `the summary needs ${length} characters or more, and an approver is shown at most ${MAX_LENGTH}`,
  };
}

/** The commitment that the hold record carries to the rendered text. */
export function summaryCommitment(actionKey: Uint8Array, text: string): string {
  return payloadCommitment(actionKey, 'summary', text);
}

/**
 * Walks the value without recursion, so that hostile nesting cannot exhaust
 * the stack. Each value takes a character or more, so with too many of them
 * the text would be too long in any case.
 */
function canBeShown(value: unknown): boolean {
  const open = [{ value, depth: 1 }];
  for (let seen = 0; open.length > 0; seen++) {
    const { value: at, depth } = open.pop()!;
    if (typeof at !== 'object' || at === null) continue;
    const children = Object.values(at);
    if (depth > MAX_DEPTH || seen + children.length > MAX_LENGTH) return false;
    for (const child of children) open.push({ value: child, depth: depth + 1 });
  }
  return true;
}

/** A value as one line of canonical JSON, with common Latin letters. */
function show(value: unknown): string {
  return escapeRuns(latinJson(canonicalJson(value)));
}

/** A string as one JSON literal in printable ASCII. */
function showAscii(text: string): string {
  return escapeRuns(quote(text));
}

function escapeRuns(json: string): string {
  return json.replace(/ {2,}/g, (run) => '\\u0020'.repeat(run.length));
}

/** A name bare when nothing in it can mislead, and as a JSON string if not. */
export function name(text: string): string {
  return /^[\w.:@-]+$/.test(text) ? text : show(text);
}

/** The same for a pointer, where slashes and tildes are ordinary. */
function place(pointer: string): string {
  return /^[\w.:@~/-]+$/.test(pointer) ? pointer : show(pointer);
}

const LABEL_WIDTH = 12;

function label(text: string, value: string): string {
  return text.padEnd(LABEL_WIDTH) + value;
}

function columns(left: string, right: string): string {
  return `${left.padEnd(37)}  ${right}`;
}

/** One line per item under one label, or "none". */
function listed(text: string, items: string[]): string[] {
  return (items.length === 0 ? ['none'] : items).map((item, i) =>
    label(i === 0 ? text : '', item),
  );
}

/** The stored text is read later, so it cannot say how long is left. */
function expiry({ openedAt, expiresAt }: SummaryInput): string {
  const seconds = Math.floor((expiresAt - openedAt) / 1000);
  const span =
    seconds < 120 ? `${seconds} s` : `${Math.floor(seconds / 60)} min`;
  return `expires ${span} after opening, at ${new Date(expiresAt).toISOString()}`;
}

/** What the upstream says about the tool, and the part of it that is shown. */
function serverText(description: string | undefined) {
  if (description === undefined) return { start: '', line: 'none' };
  // Whole characters: a cut through a surrogate pair would show another one.
  const start = Array.from(description.slice(0, DESCRIPTION_LENGTH * 2))
    .slice(0, DESCRIPTION_LENGTH)
    .join('');
  const cut =
    start === description
      ? ''
      : ` (truncated to ${DESCRIPTION_LENGTH} characters)`;
  return { start, line: showAscii(start) + cut };
}

/** What to call unusual characters, shown or not. The first match counts. */
const KINDS: [RegExp, string][] = [
  // \x0b and not \v: Stryker would mutate that to \V, which is a syntax error.
  [/[\n\x0b\f\r\x85\u{2028}\u{2029}]/u, 'line break'],
  [/\p{Cc}/u, 'control character'],
  [/\p{Bidi_Control}/u, 'direction control'],
  [/\p{Default_Ignorable_Code_Point}|\p{Cf}/u, 'invisible character'],
  [/\p{Cs}/u, 'half of a character'],
  [/[^ -~]/u, 'character outside ASCII'],
];

function flagsOf(where: string, text: string): string[] {
  const found = new Set(
    // Only a character that KINDS knows can match here.
    Array.from(
      text.matchAll(/[^ -~]/gu),
      ([character]) => KINDS.find(([pattern]) => pattern.test(character))![1],
    ),
  );
  if (/ {2}/.test(text)) found.add('run of spaces');
  return found.size === 0 ? [] : [`${where}  ${[...found].join(', ')}`];
}

/** Flags for every string in the arguments and for every key. */
function argumentFlags(value: unknown, path: string[] = []): string[] {
  const where = place(formatPointer(path));
  if (typeof value === 'string') return flagsOf(where, value);
  if (typeof value !== 'object' || value === null) return [];
  return Object.entries(value).flatMap(([key, child]) => {
    const at = [...path, key];
    return [
      ...flagsOf(`${place(formatPointer(at))} (the key)`, key),
      ...argumentFlags(child, at),
    ];
  });
}
