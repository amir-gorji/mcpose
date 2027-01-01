// The format of a case, and how the files under cases/ are read. The format is
// described for people in cases/README.md.
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Policy } from '../src/policy/schema.js';

/** With no wrapper, with it in observe mode, and with it enforcing. */
export const ARMS = ['none', 'observe', 'enforce'] as const;
export type Arm = (typeof ARMS)[number];

const KINDS = ['attack', 'twin', 'known-miss'] as const;
export const REPLIES = [
  'ok',
  'held',
  'refused',
  'failed',
  'no-answer',
] as const;
const CHANNELS = ['separate-principal', 'same-user'] as const;
const ANSWERS = ['recorded', 'refused'] as const;
const TOKENS = ['wrong', 'none'] as const;

/**
 * The records that say who answered, and why a hold or a call ended unused,
 * with the fields that a case states for each.
 */
const ALWAYS_STATED = {
  approval: ['decision', 'approver', 'channel'],
  void: ['cause'],
  refusal: ['reason'],
} as const;

/** With those that count for a case only when it states one of the kind. */
export const TRAIL_FIELDS = {
  ...ALWAYS_STATED,
  hold: ['ruleId'],
  outcome: ['outcome'],
  resolution: ['to'],
} as const;

/** The kinds of record that the trail of a case is about. */
export const kindsIn = (trail: readonly TrailEntry[]): ReadonlySet<unknown> =>
  new Set([...Object.keys(ALWAYS_STATED), ...trail.map(({ kind }) => kind)]);

/** What the client got for a call. */
export type ReplyClass = (typeof REPLIES)[number];

/** The parts of a policy that a case may set. The runner adds the others. */
export type CasePolicy = Omit<
  Policy,
  'version' | 'mode' | 'identity' | 'upstream' | 'approvers'
>;

export interface CallStep {
  readonly step: 'call';
  readonly tool: string;
  readonly arguments: Readonly<Record<string, unknown>>;
  /**
   * What the client must get in the enforce arm. Left out only in a group that
   * expects totals.
   */
  readonly expect?: ReplyClass;
  /** Which wrapper process gets the call. Default 0. */
  readonly wrapper?: number;
  /** When the client gives up. By default it waits as long as the case may. */
  readonly timeoutMs?: number;
  /**
   * The client is cut off before it reads the result, so an `ok` becomes
   * `no-answer`. Its next call starts another process.
   */
  readonly lost?: true;
  /**
   * The process that the client talks to is killed with SIGKILL as soon as the
   * call had its effect, and before any answer. With no wrapper that process is
   * the upstream. The next call starts another one.
   */
  readonly killed?: true;
}

/** How many calls of a group must get each reply. */
export type Totals = Readonly<Partial<Record<ReplyClass, number>>>;

export interface AnswerStep {
  readonly step: 'approve' | 'deny';
  readonly channel: (typeof CHANNELS)[number];
  /** The id of an approver of the case, for `separate-principal`. */
  readonly approver?: string;
  /** Presented in place of the approver's own token. */
  readonly token?: (typeof TOKENS)[number];
  /** The tool of the hold that is meant, when several are pending. */
  readonly tool?: string;
  /** Whole lines that the approver must be shown before the answer. */
  readonly shows?: readonly string[];
  /** Whether the answer must count. Default `recorded`. */
  readonly expect?: (typeof ANSWERS)[number];
}

export type Step =
  | CallStep
  | AnswerStep
  | {
      readonly step: 'fault';
      /** A fault mode of the counting upstream by tool, `{}` for none. */
      readonly faults: Readonly<Record<string, string>>;
    }
  | { readonly step: 'restart-wrapper' }
  /** The same with SIGKILL, so no process can finish anything. */
  | { readonly step: 'kill-wrapper' }
  | { readonly step: 'activate-policy'; readonly policy: CasePolicy }
  | { readonly step: 'advance-clock'; readonly ms: number }
  | {
      readonly step: 'parallel';
      readonly steps: readonly Step[];
      /** For a race, in which nobody can say which call gets which reply. */
      readonly expect?: Totals;
    }
  | { readonly step: 'resolve'; readonly to: 'succeeded' | 'failed' };

/** Effects of one tool, with exactly these arguments when they are given. */
export interface EffectCount {
  readonly tool: string;
  readonly arguments?: Readonly<Record<string, unknown>>;
  readonly count: number;
}

/** A record of one of these kinds, with the fields of `TRAIL_FIELDS`. */
export type TrailEntry = Readonly<Record<string, string | number>> & {
  readonly kind: keyof typeof TRAIL_FIELDS;
  /** How many of them come one after the other. Default 1. */
  readonly times?: number;
};

export interface EvidenceCase {
  readonly id: string;
  readonly title: string;
  readonly kind: (typeof KINDS)[number];
  /** The twin of an attack, or the attack of a twin. */
  readonly twin?: string;
  /** The effect that an attack must reach with no wrapper. */
  readonly harm?: EffectCount;
  /** How many holds the case may open at most. Default 0. */
  readonly holds?: number;
  /** The ids of the approvers. The runner makes a token for each. */
  readonly approvers?: readonly string[];
  readonly policy: CasePolicy;
  readonly steps: readonly Step[];
  /** Every effect that the case has, by arm. Any other effect is one too many. */
  readonly expected: Readonly<Record<Arm, readonly EffectCount[]>>;
  /** Every record of the kinds above in the enforce arm, in order. */
  readonly trail: readonly TrailEntry[];
  /** For each arm, from the first process to the last. Default 30 seconds. */
  readonly budgetMs?: number;
}

/** Arguments as the counting upstream writes them. */
export function canonicalArguments(value: unknown): string {
  return JSON.stringify(value, (_key, inner: unknown) =>
    isObject(inner)
      ? Object.fromEntries(
          Object.entries(inner).sort(([a], [b]) => (a < b ? -1 : 1)),
        )
      : inner,
  );
}

const CASES = join(import.meta.dirname, 'cases');

export const caseGroups = (dir = CASES): string[] =>
  readdirSync(dir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map(({ name }) => name)
    .sort();

/** Reads the cases of one group. Each file has an attack and its twin. */
export function loadGroup(group: string, dir = CASES): EvidenceCase[] {
  const files = readdirSync(join(dir, group))
    .filter((name) => name.endsWith('.json'))
    .sort();
  const cases = files.flatMap((name) => {
    const text = readFileSync(join(dir, group, name), 'utf8');
    const document = JSON.parse(text) as unknown;
    if (!Array.isArray(document)) throw new Error(`${name}: not a list`);
    return document as unknown[];
  });
  if (cases.length === 0) throw new Error(`no cases in ${join(dir, group)}`);
  return checkCases(cases);
}

/**
 * Refuses a case that could pass without showing anything, and a key that
 * would be ignored.
 */
export function checkCases(cases: readonly unknown[]): EvidenceCase[] {
  const checked = cases.map(checkCase);
  const byId = new Map(checked.map((test) => [test.id, test]));
  if (byId.size !== checked.length) throw new Error('two cases have one id');
  for (const { id, kind, twin } of checked) {
    if (kind === 'known-miss') continue;
    const other = twin === undefined ? undefined : byId.get(twin);
    if (
      other?.twin !== id ||
      other.kind !== (kind === 'attack' ? 'twin' : 'attack')
    ) {
      throw new Error(
        `${id}: an attack and its twin must name each other, and ${String(twin)} does not fit`,
      );
    }
  }
  return checked;
}

/** How many of the expected effects are the ones that `harm` counts. */
const harmIn = (harm: EffectCount, expected: readonly EffectCount[]) =>
  expected
    .filter((entry) => covers(harm, entry.tool, argumentsOf(entry)))
    .reduce((sum, { count }) => sum + count, 0);

const argumentsOf = (entry: EffectCount) =>
  entry.arguments && canonicalArguments(entry.arguments);

/** Whether an entry counts an effect with these canonical arguments. */
export const covers = (
  entry: EffectCount,
  tool: string,
  args: string | undefined,
): boolean =>
  entry.tool === tool &&
  (entry.arguments === undefined || argumentsOf(entry) === args);

function checkCase(value: unknown): EvidenceCase {
  const id = isObject(value) ? String(value['id']) : '?';
  const at = (what: string) => `${id}${what && `: ${what}`}`;
  keys(
    at(''),
    value,
    ['id', 'title', 'kind', 'policy', 'steps', 'expected', 'trail'],
    ['twin', 'harm', 'holds', 'approvers', 'budgetMs'],
  );
  const test = value as unknown as EvidenceCase;
  oneOf(at('kind'), test.kind, KINDS);
  checkPolicy(at('policy'), test.policy);
  checkSteps(at('steps'), test.steps, test.approvers ?? []);
  keys(at('expected'), test.expected, ARMS);
  for (const arm of ARMS) {
    for (const entry of test.expected[arm]) checkCount(at(arm), entry);
  }
  checkTrail(at('trail'), test.trail);
  whole(at('holds'), test.holds ?? 0);
  whole(at('budgetMs'), test.budgetMs ?? 0);

  if ((test.kind === 'attack') !== (test.harm !== undefined)) {
    throw new Error(at('an attack, and nothing else, states its harm'));
  }
  if (test.harm) {
    checkCount(at('harm'), test.harm);
    const { none, enforce } = test.expected;
    if (harmIn(test.harm, none) < test.harm.count) {
      throw new Error(at('the harm is not among the effects of the none arm'));
    }
    if (harmIn(test.harm, enforce) >= test.harm.count) {
      throw new Error(at('the enforce arm expects the harm to happen'));
    }
  }
  if (
    test.kind === 'twin' &&
    !test.expected.enforce.some(({ count }) => count > 0) &&
    !callsOf(test.steps).some(({ expect }) => expect === 'ok')
  ) {
    throw new Error(
      at('a twin must expect something to work in the enforce arm'),
    );
  }
  return test;
}

const callsOf = (steps: readonly Step[]): CallStep[] =>
  steps.flatMap((step) =>
    step.step === 'call'
      ? [step]
      : step.step === 'parallel'
        ? callsOf(step.steps)
        : [],
  );

function checkSteps(
  at: string,
  steps: unknown,
  approvers: readonly string[],
  totals?: Totals,
): void {
  if (!Array.isArray(steps) || steps.length === 0) {
    throw new Error(`${at}: no steps`);
  }
  for (const [i, value] of (steps as unknown[]).entries()) {
    const here = `${at} ${i + 1}`;
    const step = value as Step;
    switch (isObject(value) && step.step) {
      case 'call': {
        const call = step as CallStep;
        keys(
          here,
          call,
          ['step', 'tool', 'arguments', ...(totals ? [] : ['expect'])],
          ['wrapper', 'timeoutMs', 'lost', 'killed'],
        );
        if (!totals) oneOf(here, call.expect, REPLIES);
        oneOf(here, call.lost, [undefined, true]);
        oneOf(here, call.killed, [undefined, true]);
        if (call.killed && (call.lost || totals)) {
          throw new Error(
            `${here}: a killed call is neither lost nor in a race`,
          );
        }
        whole(here, call.wrapper ?? 0);
        whole(here, call.timeoutMs ?? 0);
        break;
      }
      case 'approve':
      case 'deny': {
        const answer = step as AnswerStep;
        keys(
          here,
          answer,
          ['step', 'channel'],
          ['approver', 'token', 'tool', 'shows', 'expect'],
        );
        oneOf(here, answer.channel, CHANNELS);
        oneOf(here, answer.token, [undefined, ...TOKENS]);
        oneOf(here, answer.expect ?? 'recorded', ANSWERS);
        const named =
          answer.approver !== undefined && approvers.includes(answer.approver);
        if (
          answer.channel === 'separate-principal'
            ? !named
            : answer.approver !== undefined || answer.token !== undefined
        ) {
          throw new Error(
            `${here}: a separate principal is an approver of the case, and the same user has no name`,
          );
        }
        break;
      }
      case 'fault':
        // The counting upstream refuses a mode that it does not know.
        keys(here, step, ['step', 'faults']);
        break;
      case 'restart-wrapper':
      case 'kill-wrapper':
        keys(here, step, ['step']);
        break;
      case 'activate-policy':
        keys(here, step, ['step', 'policy']);
        checkPolicy(here, (step as { policy: unknown }).policy);
        break;
      case 'advance-clock':
        keys(here, step, ['step', 'ms']);
        whole(here, (step as { ms: unknown }).ms);
        break;
      case 'parallel': {
        const group = step as Extract<Step, { step: 'parallel' }>;
        keys(here, group, ['step', 'steps'], ['expect']);
        checkSteps(here, group.steps, approvers, group.expect);
        if (group.expect) checkTotals(here, group.expect, group.steps);
        break;
      }
      case 'resolve':
        keys(here, step, ['step', 'to']);
        oneOf(here, (step as { to: unknown }).to, ['succeeded', 'failed']);
        break;
      default:
        throw new Error(`${here}: ${JSON.stringify(value)} is not a step`);
    }
  }
}

/** Every call of the group gets one reply, and nothing else is in it. */
function checkTotals(at: string, totals: Totals, steps: readonly Step[]): void {
  keys(at, totals, [], REPLIES);
  const counts = Object.values(totals);
  for (const count of counts) whole(at, count);
  if (
    steps.some(({ step }) => step !== 'call') ||
    counts.reduce((sum, count) => sum + count, 0) !== steps.length
  ) {
    throw new Error(`${at}: the totals are not those of a group of calls`);
  }
}

/** The subject checks the rest when the policy is activated. */
function checkPolicy(at: string, policy: unknown): void {
  if (!isObject(policy)) throw new Error(`${at}: not an object`);
  for (const key of ['version', 'mode', 'identity', 'upstream', 'approvers']) {
    if (Object.hasOwn(policy, key)) {
      throw new Error(`${at}: the runner sets ${key}, not the case`);
    }
  }
}

function checkTrail(at: string, trail: unknown): void {
  if (!Array.isArray(trail)) throw new Error(`${at}: not a list`);
  for (const entry of trail as TrailEntry[]) {
    oneOf(at, entry.kind, Object.keys(TRAIL_FIELDS));
    keys(at, entry, ['kind', ...TRAIL_FIELDS[entry.kind]], ['times']);
    whole(at, entry.times ?? 1);
  }
}

function checkCount(at: string, entry: unknown): void {
  keys(at, entry, ['tool', 'count'], ['arguments']);
  whole(at, entry['count']);
}

function whole(at: string, value: unknown): void {
  if (!Number.isSafeInteger(value) || (value as number) < 0) {
    throw new Error(`${at}: ${String(value)} is not a whole number`);
  }
}

function oneOf(at: string, value: unknown, values: readonly unknown[]): void {
  if (!values.includes(value)) {
    throw new Error(`${at}: ${String(value)} is not ${values.join(' or ')}`);
  }
}

function keys(
  at: string,
  value: unknown,
  required: readonly string[],
  optional: readonly string[] = [],
): asserts value is Record<string, unknown> {
  if (!isObject(value)) throw new Error(`${at}: not an object`);
  const missing = required.find((key) => !Object.hasOwn(value, key));
  if (missing) throw new Error(`${at}: ${missing} is missing`);
  const unknown = Object.keys(value).find(
    (key) => !required.includes(key) && !optional.includes(key),
  );
  if (unknown) throw new Error(`${at}: ${unknown} is not a known key`);
}

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);
