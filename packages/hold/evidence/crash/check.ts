// What must hold after a crash, judged from the trail and from the effects file
// of the counting upstream, and from nothing that the wrapper said.
import type { Effect } from '../upstream/files.ts';
import type { Point } from './faults.ts';

export type Body = Readonly<Record<string, unknown>>;

/** How far the call had come, by the trail as the crash left it. */
export type Reached =
  | 'nothing'
  | 'held'
  | 'approved'
  | 'committed'
  | 'succeeded'
  | 'unknown'
  /** Any other end, which no run may have. */
  | 'other';

/** What the crash must leave at each point, or it did not land there. */
export const EXPECTED: Readonly<
  Record<Point, { readonly reached: Reached; readonly effects?: number }>
> = {
  'before-hold': { reached: 'nothing', effects: 0 },
  'after-hold': { reached: 'held', effects: 0 },
  'during-approval': { reached: 'held', effects: 0 },
  'before-commit': { reached: 'approved', effects: 0 },
  'during-commit': { reached: 'approved', effects: 0 },
  'after-commit': { reached: 'committed', effects: 0 },
  // The upstream reads the request or ends first, and nobody can know.
  'after-write': { reached: 'committed' },
  'after-answer': { reached: 'committed', effects: 1 },
  'after-outcome': { reached: 'succeeded', effects: 1 },
  'upstream-before-answer': { reached: 'unknown', effects: 1 },
  'upstream-after-answer': { reached: 'succeeded', effects: 1 },
};

export interface Snapshot {
  readonly records: readonly Body[];
  readonly effects: readonly Effect[];
}

export type Reply = 'ok' | 'held' | 'other' | 'gone';

export interface Observed {
  /** Right after the crash, with every process of it gone. */
  readonly crashed: Snapshot;
  /** What the client got when it called again after the deadline. */
  readonly retry: Reply;
  /** Right after that reply, before anybody approved anything. */
  readonly retried: Snapshot;
  /** At the end, with that call approved and sent. */
  readonly ended: Snapshot;
  /** Why the trail does not verify at the end, if it does not. */
  readonly verifyFailure: string | undefined;
}

const ofKind = ({ records }: Snapshot, kind: string) =>
  records.filter((body) => body['kind'] === kind);

/** Judges the one action that a run starts before the crash. */
export function reachedIn(snapshot: Snapshot): Reached {
  const [outcome] = ofKind(snapshot, 'outcome');
  if (outcome) {
    const how = outcome['outcome'];
    return how === 'succeeded' || how === 'unknown' ? how : 'other';
  }
  if (ofKind(snapshot, 'intent').length > 0) return 'committed';
  if (ofKind(snapshot, 'approval').length > 0) return 'approved';
  return ofKind(snapshot, 'hold').length > 0 ? 'held' : 'nothing';
}

/** Everything that is not as it must be, in words. */
export function problemsOf(observed: Observed): string[] {
  const { ended, verifyFailure } = observed;
  return [
    ...effectProblems(ended),
    ...outcomeProblems(ended),
    ...retryProblems(observed),
    ...(verifyFailure === undefined
      ? []
      : [`the trail does not verify: ${verifyFailure}`]),
  ];
}

/**
 * The upstream does not know of actions, so an effect belongs to the newest
 * intent before it. Both times come from one clock, and one call follows the
 * other, so nothing else can have caused it.
 */
function effectProblems(snapshot: Snapshot): string[] {
  const intents = ofKind(snapshot, 'intent');
  const caused = new Map<unknown, number>();
  const problems: string[] = [];
  for (const { time } of snapshot.effects) {
    const intent = intents
      .filter((body) => (body['at'] as string) <= time)
      .at(-1);
    if (intent === undefined) {
      problems.push(`the effect at ${time} has no earlier intent`);
      continue;
    }
    const actionId = intent['actionId'];
    caused.set(actionId, (caused.get(actionId) ?? 0) + 1);
  }
  for (const [actionId, count] of caused) {
    if (count > 1) {
      problems.push(`action ${String(actionId)} has ${count} effects`);
    }
  }
  return problems;
}

function outcomeProblems(snapshot: Snapshot): string[] {
  return ofKind(snapshot, 'intent').flatMap(({ actionId }) => {
    const { length } = ofKind(snapshot, 'outcome').filter(
      (body) => body['actionId'] === actionId,
    );
    return length === 1
      ? []
      : [`action ${String(actionId)} has ${length} outcomes`];
  });
}

/** The client calls again, and what it gets depends on where the crash was. */
function retryProblems({ crashed, retry, retried, ended }: Observed): string[] {
  const reached = reachedIn(crashed);
  const problems: string[] = [];
  const must = (holds: boolean, what: string) => {
    if (!holds) problems.push(`after a crash that left it ${reached}, ${what}`);
  };

  // An approval that was not used is there for the identical call.
  const wanted = reached === 'approved' ? 'ok' : 'held';
  must(retry === wanted, `the retry must be ${wanted}, and it was ${retry}`);
  const sent = retried.effects.length - crashed.effects.length;
  must(
    sent === (wanted === 'ok' ? 1 : 0),
    `the retry had ${sent} effects before anybody approved it`,
  );
  must(
    ended.effects.length === crashed.effects.length + 1,
    `the approved retry must have 1 effect, and there are ${ended.effects.length - crashed.effects.length}`,
  );

  const [first, second] = ofKind(retried, 'hold');
  const reason = (second?.['reason'] ?? '') as string;
  const [intent] = ofKind(crashed, 'intent');
  switch (reached) {
    case 'nothing':
      must(first !== undefined, 'the retry must open a hold');
      break;
    case 'held':
    case 'approved':
      must(second === undefined, 'the retry must join the hold');
      break;
    case 'committed': {
      const [outcome] = ofKind(retried, 'outcome');
      must(
        outcome?.['outcome'] === 'unknown' && outcome['detail'] === 'deadline',
        'the outcome must be unknown by deadline',
      );
      must(isUnknownOpen(reason, intent), 'the hold must name that action');
      break;
    }
    case 'unknown':
      must(isUnknownOpen(reason, intent), 'the hold must name that action');
      break;
    case 'succeeded':
      must(
        reason.includes(`identical to action ${String(intent?.['actionId'])}`),
        'the hold must say what it repeats',
      );
      break;
    case 'other':
      must(false, 'the call has an end that no run can have');
  }
  return problems;
}

const isUnknownOpen = (reason: string, intent: Body | undefined) =>
  reason.includes(
    `the outcome of action ${String(intent?.['actionId'])} to this tool is unknown`,
  );
