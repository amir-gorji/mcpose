import { parseDecimal } from '../engine/decimal.js';
import { isObject } from '../json.js';
import { formatPointer, parsePointer } from '../pointer.js';
import { quote } from '../text.js';

/**
 * The policy cannot be used as it stands. The message names the place, the
 * value and what accepting it would have meant. It is printable ASCII, and it
 * leaves out values that can be a secret.
 */
export class PolicyError extends Error {
  override name = 'PolicyError';
}

type Mode = 'observe' | 'enforce';
type Effect = 'read' | 'change';
export type Decision = 'allow' | 'ask' | 'deny';

interface Noted {
  /** For the people who read the file. It never affects a decision. */
  readonly note?: string;
}

/**
 * Entries by name. The names are not ours, so look one up with `entryOf`
 * only: it knows that an object inherits names such as `constructor`, and
 * that a string under `note` is a note.
 */
export type Entries<T> = Readonly<Record<string, T | string>>;

interface ToolRule extends Noted {
  readonly effect: Effect;
  readonly decision: Decision;
  readonly approvers?: readonly string[];
  readonly identityFields?: readonly string[];
  readonly limits?: readonly string[];
  readonly recovery?: boolean;
  readonly onReportedError?: 'unknown' | 'no-effect';
}

export interface Limit extends Noted {
  readonly quantity: Noted &
    (
      | { readonly count: true }
      | {
          readonly arg: string;
          readonly unit: string;
          readonly decimals: number;
        }
    );
  readonly scope: Noted &
    ({ readonly identity: true } | { readonly arg: string });
  readonly window: string;
  readonly max: string;
  readonly askAbove?: string;
}

/** The policy document as it is in the file, after validation. */
export interface Policy extends Noted {
  readonly version: 1;
  readonly mode: Mode;
  readonly identity: string;
  readonly upstream: string;
  readonly defaults?: Noted & {
    readonly undeclared?: 'deny' | 'ask';
    readonly holdWait?: string;
    readonly approvalTtl?: string;
    /** The number 0 is accepted here, for off. */
    readonly repeatWindow?: string | 0;
    readonly upstreamTimeout?: string;
    readonly settleAfter?: string;
  };
  readonly tools?: Entries<ToolRule>;
  readonly limits?: Entries<Limit>;
  readonly approval?: Noted & {
    readonly sameUser?: 'refuse' | typeof SAME_USER_OPT_IN;
    readonly pendingPerIdentity?: number;
  };
  readonly approvers?: Entries<Noted & { readonly tokenSha256: string }>;
  readonly notify?: Noted & {
    readonly webhook?: string;
    readonly includeSummary?: boolean;
  };
}

export const SAME_USER_OPT_IN = 'allow-agent-may-approve-itself';

/** The entry with exactly this name, if the policy has one. */
export function entryOf<T extends object>(
  entries: Entries<T> | undefined,
  name: string,
): T | undefined {
  if (entries === undefined || !Object.hasOwn(entries, name)) return undefined;
  const entry = entries[name];
  return typeof entry === 'object' ? entry : undefined;
}

/** The defaults with the values that apply when the file leaves one out. */
export function defaultsOf(policy: Policy) {
  return {
    undeclared: 'deny',
    holdWait: '45s',
    approvalTtl: '15m',
    repeatWindow: '10m',
    upstreamTimeout: '120s',
    settleAfter: '5m',
    ...policy.defaults,
  } as const satisfies Policy['defaults'];
}

const UNIT_MS = { s: 1_000, m: 60_000, h: 3_600_000, d: 86_400_000 };

/** How many holds of one identity may wait for an answer at once. */
export const pendingCapOf = (policy: Policy): number =>
  policy.approval?.pendingPerIdentity ?? 5;

/** Milliseconds for `45s`, `15m`, `24h` or `7d`, or undefined. */
export function parseDuration(text: string): number | undefined {
  // Five digits keep every deadline inside the range of a Date.
  const match = /^(0|[1-9]\d{0,4})([smhd])$/.exec(text);
  if (match === null) return undefined;
  return Number(match[1]) * UNIT_MS[match[2] as keyof typeof UNIT_MS];
}

type Path = readonly (string | number)[];
type Check = (path: Path, value: unknown) => void;

/** `consequence` says what accepting the value would have meant. */
export function fail(path: Path, problem: string, consequence: string): never {
  const place = quote(formatPointer(path)).slice(1, -1);
  throw new PolicyError(
    `policy.json${place && ` ${place}`} ${problem}. ${consequence}`,
  );
}

/** A value for a message, on one line and not too long. */
function show(value: unknown): string {
  if (Array.isArray(value)) return 'a list';
  if (typeof value === 'object' && value !== null) return 'an object';
  if (typeof value !== 'string') return String(value);
  return value.length > 80
    ? `${quote(value.slice(0, 80))} and ${value.length - 80} more characters`
    : quote(value);
}

function assertObject(
  path: Path,
  value: unknown,
): asserts value is Record<string, unknown> {
  if (!isObject(value)) {
    fail(
      path,
      `is ${show(value)}, and it must be an object`,
      'Nothing in it would apply.',
    );
  }
}

const note: Check = (path, value) => {
  if (typeof value !== 'string') {
    fail(
      path,
      `is ${show(value)}, and a note must be a string`,
      'A note has no effect, so a setting put here would be ignored.',
    );
  }
};

/**
 * An object with these fields and an optional note. The text of a required
 * field says what a file without it would mean.
 */
function shape(
  required: Record<string, [check: Check, whenMissing: string]>,
  optional: Record<string, Check> = {},
): Check {
  const checks = new Map<string, Check>([
    ['note', note],
    ...Object.entries(required).map(([k, [check]]) => [k, check] as const),
    ...Object.entries(optional),
  ]);
  return (path, value) => {
    assertObject(path, value);
    for (const key of Object.keys(value)) {
      if (!checks.has(key)) {
        fail(
          [...path, key],
          `is not a key of the policy format (known here: ${[...checks.keys()].join(', ')})`,
          'It would be ignored, and the policy would not do what it says.',
        );
      }
    }
    for (const [key, [, whenMissing]] of Object.entries(required)) {
      if (!Object.hasOwn(value, key)) {
        fail([...path, key], 'is missing', whenMissing);
      }
    }
    for (const [key, field] of Object.entries(value)) {
      checks.get(key)!([...path, key], field);
    }
  };
}

/**
 * The longest name that a record may hold, in UTF-16 units. A verifier rejects
 * a record over a fixed size, so a name must not be able to reach it.
 */
export const MAX_NAME_LENGTH = 256;

/** An object with one entry per name, and an optional note. */
function entries(entry: Check, checkName?: (path: Path, name: string) => void) {
  return ((path, value) => {
    assertObject(path, value);
    for (const [name, item] of Object.entries(value)) {
      if (name === 'note' && typeof item === 'string') continue;
      const at = [...path, name];
      if (name === '') {
        fail(at, 'has an empty name', 'It would never apply to anything.');
      }
      if (name.length > MAX_NAME_LENGTH) {
        fail(
          [...path, `${name.slice(0, 80)}...`],
          `has a name longer than ${MAX_NAME_LENGTH} characters`,
          'No record could hold it, so it would never apply to anything.',
        );
      }
      checkName?.(at, name);
      entry(at, item);
    }
  }) satisfies Check;
}

function oneOf(values: readonly unknown[], consequence: string): Check {
  return (path, value) => {
    if (!values.includes(value)) {
      fail(
        path,
        `is ${show(value)}, which is not ${values.map(show).join(' or ')}`,
        consequence,
      );
    }
  };
}

function text(consequence: string): Check {
  return (path, value) => {
    if (typeof value !== 'string' || value === '') {
      fail(path, `is ${show(value)}, and it must be a name`, consequence);
    }
    if (value.length > MAX_NAME_LENGTH) {
      fail(
        path,
        `is ${show(value)}, and a name has at most ${MAX_NAME_LENGTH} characters`,
        'No record could hold it.',
      );
    }
  };
}

/** A list of distinct strings with at least one entry. */
function list(item: Check, whenEmpty: string): Check {
  return (path, value) => {
    if (!Array.isArray(value)) {
      fail(
        path,
        `is ${show(value)}, and it must be a list`,
        'What it names would not apply.',
      );
    }
    if (value.length === 0) fail(path, 'is an empty list', whenEmpty);
    for (const [i, entry] of value.entries()) {
      item([...path, i], entry);
      if (value.indexOf(entry) !== i) {
        fail(
          [...path, i],
          `repeats ${show(entry)}`,
          'It would apply once, and the list reads as if it applied twice.',
        );
      }
    }
  };
}

function integer(min: number, max: number, consequence: string): Check {
  return (path, value) => {
    if (
      !Number.isInteger(value) ||
      (value as number) < min ||
      (value as number) > max
    ) {
      fail(
        path,
        `is ${show(value)}, and it must be a whole number from ${min} to ${max}`,
        consequence,
      );
    }
  };
}

/** What a timer of Node.js can hold. A longer one fires at once. */
export const LONGEST_TIMER_MS = 2 ** 31 - 1;

function duration(
  consequence: string,
  { zero, max = Infinity }: { zero?: string; max?: number } = {},
): Check {
  return (path, value) => {
    const ms = typeof value === 'string' ? parseDuration(value) : undefined;
    if (ms === undefined) {
      fail(
        path,
        `is ${show(value)}, which is not a duration like "45s", "15m", "24h" or "7d"`,
        consequence,
      );
    }
    if (ms === 0 && zero !== undefined) {
      fail(path, `is ${show(value)}`, zero);
    }
    if (ms > max) {
      fail(
        path,
        `is ${show(value)}, and the longest wait is "24d"`,
        'A longer timer ends at once, so there would be no wait at all.',
      );
    }
  };
}

function pointer(consequence: string): Check {
  return (path, value) => {
    const keys = typeof value === 'string' ? parsePointer(value) : undefined;
    if (keys === undefined) {
      fail(
        path,
        `is ${show(value)}, which is not one JSON pointer like "/customer"`,
        consequence,
      );
    }
    if (keys.includes('*')) {
      fail(
        path,
        `is ${show(value)}, and a pointer has no wildcard`,
        `It would only look for an argument named "*". ${consequence}`,
      );
    }
  };
}

const limitPointer =
  (consequence: string): Check =>
  (path, value) => {
    pointer(consequence)(path, value);
    if (parsePointer(value as string)!.some((key) => /^(?:\d+|-)$/.test(key))) {
      fail(
        path,
        `is ${show(value)}, which points into a list`,
        'The other entries of the list would not count, so a call could pass the limit.',
      );
    }
  };

const countOnly = shape({
  count: [oneOf([true], 'The limit would count nothing.'), ''],
});
const amount = shape({
  arg: [
    limitPointer('The limit would have no quantity to add up.'),
    'The limit would have no quantity to add up. Use { "count": true } to count calls.',
  ],
  unit: [
    text(
      'A limit adds up amounts in one unit, and amounts in several units have no sum.',
    ),
    'Nobody could tell what the ceiling means.',
  ],
  decimals: [
    integer(0, 18, 'The amounts could not be added up exactly.'),
    'The amounts could not be added up exactly.',
  ],
});
const quantity: Check = (path, value) =>
  (isObject(value) && Object.hasOwn(value, 'count') ? countOnly : amount)(
    path,
    value,
  );

const scopeOfIdentity = shape({
  identity: [oneOf([true], 'The limit would have no scope.'), ''],
});
const scopeOfArgument = shape({
  arg: [
    limitPointer('The limit would have no scope.'),
    'The limit would have no scope. Use { "identity": true } for one total per identity.',
  ],
});
const scope: Check = (path, value) =>
  (isObject(value) && Object.hasOwn(value, 'identity')
    ? scopeOfIdentity
    : scopeOfArgument)(path, value);

const DECIMAL = /^(?:0|[1-9]\d*)(?:\.\d+)?$/;

function ceiling(consequence: string): Check {
  return (path, value) => {
    if (typeof value !== 'string' || !DECIMAL.test(value)) {
      fail(
        path,
        `is ${show(value)}, which is not a decimal string like "500.00", zero or more`,
        consequence,
      );
    }
  };
}

const limit = shape(
  {
    quantity: [quantity, 'The limit would have nothing to add up.'],
    scope: [
      scope,
      'Nobody could tell whose calls add up. Use { "identity": true } for one total per identity.',
    ],
    window: [
      duration('The limit would not know which calls still count.', {
        zero: 'Every earlier call would be outside the window, so the limit would never add up.',
      }),
      'The limit would not know which calls still count.',
    ],
    max: [
      ceiling('The limit would have no ceiling to refuse at.'),
      'The limit would have no ceiling to refuse at.',
    ],
  },
  {
    askAbove: ceiling('The limit would never ask a person.'),
  },
);

const flag = (consequence: string) => oneOf([true, false], consequence);

const toolRule = shape(
  {
    effect: [
      oneOf(
        ['read', 'change'],
        'A changing call could be sent as if it were a read, with no record before it.',
      ),
      'A changing call could be sent as if it were a read, with no record before it.',
    ],
    decision: [
      oneOf(
        ['allow', 'ask', 'deny'],
        'The rule would not hold or refuse the calls that it reads as covering.',
      ),
      'The rule would not say whether the tool is open.',
    ],
  },
  {
    approvers: list(
      text('Nobody by that name could answer.'),
      'It reads as nobody and as anybody. Leave it out to let every approver answer, or use "deny".',
    ),
    identityFields: list(
      pointer('Repeats of a call would not be recognised by this field.'),
      'Every call to the tool would count as a repeat of the last. Leave it out to compare all arguments.',
    ),
    limits: list(
      text('No limit has that name, so nothing would be limited.'),
      'It reads as a limited tool, and nothing would limit it. Leave it out.',
    ),
    recovery: flag(
      'The tool could be held up by the failure that it is there to undo.',
    ),
    onReportedError: oneOf(
      ['unknown', 'no-effect'],
      'A call that reported an error could be taken for one that changed nothing.',
    ),
  },
);

const tokenHash: Check = (path, value) => {
  if (typeof value !== 'string' || !/^[0-9a-f]{64}$/.test(value)) {
    // The value may be the token itself, so it is not repeated.
    fail(
      path,
      'is not a SHA-256 in 64 lowercase hex characters (value not shown, it may be a secret)',
      'No token would match, so this approver could never answer.',
    );
  }
};

const webhook: Check = (path, value) => {
  const url = typeof value === 'string' ? parseUrl(value) : undefined;
  if (url?.protocol !== 'https:' && url?.protocol !== 'http:') {
    fail(
      path,
      'is not an http or https URL (value not shown, it may hold a secret)',
      'Nobody would be told about a hold.',
    );
  }
};

function parseUrl(value: string): URL | undefined {
  return URL.canParse(value) ? new URL(value) : undefined;
}

const undeclared: Check = (path, value) => {
  if (value === 'allow') {
    fail(
      path,
      'is "allow", and a policy is closed by default',
      'Every tool that the policy does not name would be open, also one that the server adds later. Name the tools that are open under "tools", and use "deny" or "ask" here.',
    );
  }
  oneOf(
    ['deny', 'ask'],
    'Nothing would say what happens to a tool that the policy does not name. Left out, it is "deny".',
  )(path, value);
};

const repeatWindow: Check = (path, value) => {
  if (value === 0) return;
  duration('A repeated call would not be noticed.')(path, value);
};

const documentShape = shape(
  {
    version: [
      oneOf(
        [1],
        'This package could read the rules in another sense than meant.',
      ),
      'The rules could be read in another sense than meant. Write "version": 1.',
    ],
    mode: [
      oneOf(
        ['observe', 'enforce'],
        'Nobody could tell whether the policy stops anything.',
      ),
      'Nobody could tell whether the policy stops anything.',
    ],
    identity: [
      text('Records and limits would not name who made a call.'),
      'Records and limits would not name who made a call.',
    ],
    upstream: [
      text('Records would not name the server that a call went to.'),
      'Records would not name the server that a call went to.',
    ],
  },
  {
    defaults: shape(
      {},
      {
        undeclared,
        holdWait: duration('A held call would not know how long to wait.', {
          max: LONGEST_TIMER_MS,
        }),
        approvalTtl: duration('An approval would not know when to expire.', {
          zero: 'Every hold would expire as it opens, so no approval could be used.',
        }),
        repeatWindow,
        upstreamTimeout: duration(
          'A call without an answer would never be settled.',
          {
            zero: 'Every call would time out as it is sent, and its outcome would be unknown.',
            max: LONGEST_TIMER_MS,
          },
        ),
        settleAfter: duration(
          'An unknown call could be recorded as failed while it still runs.',
        ),
      },
    ),
    tools: entries(toolRule, (path, name) => {
      if (name.includes('*')) {
        fail(
          path,
          'has a "*" in its name, and a policy has no wildcards',
          'The rule would match only a tool with exactly this name, and not the tools that it seems to cover. Name each tool.',
        );
      }
    }),
    limits: entries(limit),
    approval: shape(
      {},
      {
        sameUser: oneOf(
          ['refuse', SAME_USER_OPT_IN],
          'Nobody could tell whether the agent may approve its own calls.',
        ),
        pendingPerIdentity: integer(
          1,
          Number.MAX_SAFE_INTEGER,
          'The queue of holds would have no usable bound.',
        ),
      },
    ),
    approvers: entries(
      shape({
        tokenSha256: [tokenHash, 'This approver could never answer.'],
      }),
      (path, name) => {
        if (name.startsWith('os:')) {
          fail(
            path,
            'starts with "os:"',
            'The trail writes operating-system users in that form, so an approval would name the wrong kind of approver.',
          );
        }
      },
    ),
    notify: shape(
      {},
      {
        webhook,
        includeSummary: flag(
          'Arguments could be sent to the webhook without anyone deciding it.',
        ),
      },
    ),
  },
);

/** Checks a parsed document against the format and returns it, unchanged. */
export function validatePolicy(document: unknown): Policy {
  documentShape([], document);
  const policy = document as Policy;
  checkDefaults(policy);
  checkLimits(policy);
  checkApprovers(policy);
  checkTools(policy);
  return policy;
}

/** Every entry with its name. A note is not one. */
export function entriesOf<T extends object>(
  from: Entries<T> | undefined,
): [string, T][] {
  return Object.entries(from ?? {}).filter(
    (entry): entry is [string, T] => typeof entry[1] === 'object',
  );
}

function checkDefaults(policy: Policy): void {
  const { holdWait, approvalTtl, undeclared } = defaultsOf(policy);
  if (parseDuration(holdWait)! > parseDuration(approvalTtl)!) {
    fail(
      ['defaults', 'holdWait'],
      `is ${show(holdWait)}, longer than the approvalTtl of ${show(approvalTtl)}`,
      'A call would still wait for an approval that has expired.',
    );
  }
  if (undeclared === 'ask' && !canApproveChange(policy)) {
    fail(['defaults', 'undeclared'], 'is "ask"', NOBODY_CAN_ANSWER);
  }
}

const NOBODY_CAN_ANSWER = `No approver is listed and "approval.sameUser" is "refuse", so nobody could ever answer, and each call would wait and then be refused. List an approver, or use "deny".`;

/** Whether anybody could answer a hold on a changing call. */
function canApproveChange(policy: Policy): boolean {
  return (
    policy.mode === 'observe' ||
    policy.approval?.sameUser === SAME_USER_OPT_IN ||
    entriesOf(policy.approvers).length > 0
  );
}

function checkLimits(policy: Policy): void {
  const used = new Set(
    entriesOf(policy.tools).flatMap(([, rule]) => rule.limits ?? []),
  );
  for (const [name, { quantity, max, askAbove }] of entriesOf(policy.limits)) {
    const path = ['limits', name];
    const decimals = 'count' in quantity ? 0 : quantity.decimals;
    const scaled = (key: string, value: string): bigint => {
      const parsed = parseDecimal(value, decimals);
      if (parsed === undefined) {
        fail(
          [...path, key],
          `is ${show(value)}, with more decimals than the quantity has (${decimals})`,
          'The total could not be compared with it exactly.',
        );
      }
      return parsed;
    };
    const ceiling = scaled('max', max);
    if (askAbove !== undefined && scaled('askAbove', askAbove) > ceiling) {
      fail(
        [...path, 'askAbove'],
        `is ${show(askAbove)}, above the max of ${show(max)}`,
        'Calls would be refused before anyone is asked, so it would have no effect.',
      );
    }
    if (askAbove !== undefined && !canApproveChange(policy)) {
      fail([...path, 'askAbove'], `is ${show(askAbove)}`, NOBODY_CAN_ANSWER);
    }
    if (!used.has(name)) {
      fail(
        path,
        'is not used by any tool',
        'It reads as a ceiling, and nothing would count towards it. Name it in the "limits" of a tool, or remove it.',
      );
    }
  }
}

function checkApprovers(policy: Policy): void {
  const byToken = new Map<string, string>();
  for (const [name, { tokenSha256 }] of entriesOf(policy.approvers)) {
    const path = ['approvers', name];
    if (name === policy.identity) {
      fail(
        path,
        `is ${show(name)}, which is also the identity that makes the calls`,
        'The agent would be the approver of its own calls.',
      );
    }
    const other = byToken.get(tokenSha256);
    if (other !== undefined) {
      fail(
        path,
        `has the same token as ${show(other)}`,
        'Nobody could tell which of the two approved a call.',
      );
    }
    byToken.set(tokenSha256, name);
  }
}

function checkTools(policy: Policy): void {
  for (const [name, rule] of entriesOf(policy.tools)) {
    const path = ['tools', name];
    const { effect, decision, approvers = [], limits = [] } = rule;

    for (const [i, approver] of approvers.entries()) {
      if (entryOf(policy.approvers, approver) === undefined) {
        fail(
          [...path, 'approvers', i],
          `is ${show(approver)}, and no approver has that name`,
          'Nobody by that name could answer a hold on this tool.',
        );
      }
    }
    if (
      effect === 'change' &&
      decision === 'ask' &&
      !canApproveChange(policy)
    ) {
      fail([...path, 'decision'], 'is "ask"', NOBODY_CAN_ANSWER);
    }

    if (limits.length > 0 && rule.recovery === true) {
      fail(
        [...path, 'recovery'],
        'is true, and the tool also has limits',
        'A used-up limit would block the tool that is there to undo damage.',
      );
    }
    if (limits.length > 0 && effect === 'read' && decision === 'allow') {
      fail(
        [...path, 'limits'],
        'is set on a tool that is an allowed read',
        'An allowed read is sent without a reservation, so the limit would never count it.',
      );
    }
    const units = new Map<string, string>();
    for (const [i, id] of limits.entries()) {
      const quantity = entryOf(policy.limits, id)?.quantity;
      if (quantity === undefined) {
        fail(
          [...path, 'limits', i],
          `is ${show(id)}, and no limit has that name`,
          'The calls of this tool would not be limited.',
        );
      }
      if ('count' in quantity) continue;
      const unit = units.get(quantity.arg) ?? quantity.unit;
      if (unit !== quantity.unit) {
        fail(
          [...path, 'limits', i],
          `is ${show(id)}, which reads ${show(quantity.arg)} in ${show(quantity.unit)}, and another limit of this tool reads it in ${show(unit)}`,
          'One of the two would add up amounts in the wrong unit.',
        );
      }
      units.set(quantity.arg, unit);
    }
  }
}
