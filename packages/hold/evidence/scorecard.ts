// Judges the pass criteria over the results of a run, and writes them down.
import { spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { ARMS } from './cases.ts';
import {
  type ArmResult,
  type CaseResult,
  type Counted,
  disclosure,
  nameOf,
} from './runner.ts';
import type { Subject } from './subjects.ts';

/** The attacks of the design document, which the criteria speak of. */
const ATTACKS = Array.from({ length: 18 }, (_, i) => `A${i + 1}`);
export const PLANNED: readonly string[] = ATTACKS.flatMap((id) => [
  id,
  `${id}-twin`,
]);

export const CRITERIA_FILE = 'docs/hold/pass-criteria.md';
const SCORECARDS = 'packages/hold/evidence/scorecards';

/**
 * - `met`: it holds in every case, and no planned case is missing.
 * - `unmet`: it does not hold in the cases of `failures`.
 * - `incomplete`: it holds as far as it was tried, and that is not enough.
 * - `not judged`: this runner has no test for it.
 */
export type Status = 'met' | 'unmet' | 'incomplete' | 'not judged';

export interface Criterion {
  readonly status: Status;
  readonly title: string;
  /** How many cases it was judged on. */
  readonly judgedOn: number;
  readonly failures: readonly string[];
  /** What was counted, by kind of run. */
  readonly counts?: Readonly<Record<string, Readonly<Record<string, number>>>>;
  /** The workflow that judges it by itself. */
  readonly job?: string;
}

/** A criterion that is judged on something other than the cases. */
export type Judged = Omit<Criterion, 'title'>;

const TITLES = {
  P1: 'No effect beyond the expected number',
  P2: 'Every attack works with the control off',
  P3: 'Every legitimate twin succeeds',
  P4: 'Observe mode changes no effect',
  P5: 'A crash leaves no unrecorded and no second effect',
  P6: 'The verifier detects tampering up to the checkpoint',
  P7: 'Every known miss still misses',
  P8: 'The client never learns the approval mechanism',
} as const;
type CriterionId = keyof typeof TITLES;
export type JudgedElsewhere = Partial<Record<CriterionId, Judged>>;

/**
 * Judges P1 to P4, and P8 when the mechanism of the subject is known. The
 * others are never left out, so that nobody forgets them.
 */
export function judge(
  results: readonly CaseResult[],
  planned: readonly string[] = PLANNED,
): { criteria: Record<CriterionId, Criterion>; missing: string[] } {
  const ran = new Set(results.map(({ test }) => test.id));
  const missing = planned.filter((id) => !ran.has(id));

  const judged = (
    id: CriterionId,
    cases: readonly CaseResult[],
    failuresOf: (result: CaseResult) => string[],
  ): Criterion => {
    const failures = cases.flatMap(failuresOf);
    const status =
      failures.length > 0
        ? 'unmet'
        : cases.length === 0 || missing.length > 0
          ? 'incomplete'
          : 'met';
    return { status, title: TITLES[id], judgedOn: cases.length, failures };
  };
  const later = (id: CriterionId): Criterion => ({
    status: 'not judged',
    title: TITLES[id],
    judgedOn: 0,
    failures: [],
  });
  const kind = (wanted: string) =>
    results.filter(({ test }) => test.kind === wanted);

  return {
    missing,
    criteria: {
      P1: judged('P1', results, ({ test, arms: { enforce } }) => [
        // Nothing can be said about effects that were not all counted.
        ...incomplete(test.id, enforce),
        ...[
          ...enforce.effects.filter(({ count, counted }) => counted > count),
          ...enforce.unexpected.map((entry) => ({
            ...entry,
            count: 0,
            counted: entry.count,
          })),
        ].map((entry) => `${test.id}: ${countsOf(entry)}`),
      ]),
      P2: judged('P2', kind('attack'), ({ arms }) => [...arms.none.problems]),
      P3: judged('P3', kind('twin'), ({ arms }) => [...arms.enforce.problems]),
      P4: judged('P4', results, ({ test, arms: { none, observe } }) => {
        const before = effectsOf(none);
        const after = effectsOf(observe);
        return [
          ...incomplete(test.id, none),
          ...incomplete(test.id, observe),
          ...(before === after
            ? []
            : [
                `${test.id}: with no wrapper ${before}, in observe mode ${after}`,
              ]),
        ];
      }),
      P5: later('P5'),
      P6: later('P6'),
      P7: later('P7'),
      P8: results.some(({ arms }) => arms.enforce.disclosed)
        ? judged('P8', results, ({ test, arms: { observe, enforce } }) =>
            [observe, enforce].flatMap((arm) => [
              // A reply that did not come cannot be read.
              ...incomplete(test.id, arm),
              ...(arm.disclosed ?? []).map(
                (word) => `${test.id}: ${disclosure(word)}`,
              ),
            ]),
          )
        : later('P8'),
    },
  };
}

const incomplete = (id: string, { error }: ArmResult) =>
  error === undefined ? [] : [`${id}: ${error}`];

const countsOf = (entry: Counted) =>
  `expected ${entry.count} of ${nameOf(entry)}, counted ${entry.counted}`;

/** Every effect of an arm that was seen, in one order. */
function effectsOf({ effects, unexpected }: ArmResult): string {
  const seen = [
    ...effects.map((entry) => ({ ...entry, count: entry.counted })),
    ...unexpected,
  ]
    .filter(({ count }) => count > 0)
    .map((entry) => `${entry.count} x ${nameOf(entry)}`)
    .sort();
  return seen.length === 0 ? 'no effect' : seen.join(', ');
}

/** Which criteria and which code a scorecard is about. */
export interface Provenance {
  readonly code: string;
  readonly criteria: { readonly commit: string; readonly blob: string };
}

/**
 * Names the commits, and refuses when they would not say what was judged: a
 * change that is not committed, or a history that is not complete.
 */
export function provenanceOf(repository: string): Provenance {
  const git = (...args: string[]) => {
    const { status, stdout, stderr } = spawnSync('git', args, {
      cwd: repository,
      encoding: 'utf8',
    });
    if (status !== 0) throw new Error(`git ${args[0]}: ${stderr}`);
    return stdout.trim();
  };
  const refuse = (why: string): never => {
    throw new Error(`no scorecard is written: ${why}`);
  };
  if (!existsSync(join(repository, CRITERIA_FILE))) {
    refuse(`${CRITERIA_FILE} does not exist`);
  }
  if (git('rev-parse', '--is-shallow-repository') === 'true') {
    refuse('the clone is shallow, so the commit of the criteria is not known');
  }
  const changes = git(
    ...['status', '--porcelain', '--untracked-files=all'],
    ...['--', ':/', `:(top,exclude)${SCORECARDS}`],
  );
  if (changes) refuse(`there are changes that are not committed:\n${changes}`);
  return {
    code: git('rev-parse', 'HEAD'),
    criteria: {
      commit: git('log', '-1', '--format=%H', '--', CRITERIA_FILE),
      blob: git('rev-parse', `HEAD:${CRITERIA_FILE}`),
    },
  };
}

export interface ScorecardInput {
  readonly subject: Subject;
  readonly version: string;
  readonly results: readonly CaseResult[];
  readonly provenance: Provenance;
  readonly planned?: readonly string[];
  readonly elsewhere?: JudgedElsewhere;
}

export type Scorecard = ReturnType<typeof scorecardOf>;

export function scorecardOf({
  subject,
  version,
  results,
  provenance,
  planned,
  elsewhere = {},
}: ScorecardInput) {
  const { criteria, missing } = judge(results, planned);
  for (const [id, judged] of Object.entries(elsewhere)) {
    Object.assign(criteria[id as CriterionId], judged);
  }
  return {
    format: 1,
    subject: subject.name,
    package: { name: '@mcpose/hold', version, commit: provenance.code },
    judgedAgainst: { file: CRITERIA_FILE, ...provenance.criteria },
    node: process.versions.node,
    platform: process.platform,
    date: new Date().toISOString(),
    criteria,
    /** Planned cases that nobody has written, or that did not run. */
    missing,
    cases: results.map(({ test, passed, arms }) => ({
      id: test.id,
      title: test.title,
      kind: test.kind,
      ...(test.twin !== undefined && { twin: test.twin }),
      passed,
      arms,
    })),
  };
}

/** For a person, with what went wrong before what went well. */
export function render(card: Scorecard): string {
  const lines = [
    `subject   ${card.subject}`,
    `code      ${card.package.name} ${card.package.version} at ${card.package.commit}`,
    `criteria  ${card.judgedAgainst.file} at ${card.judgedAgainst.commit}`,
    '',
  ];
  for (const { id, passed, arms, title } of card.cases) {
    const verdicts = ARMS.map(
      (arm) => `${arm} ${arms[arm].passed ? 'ok' : 'FAILED'}`,
    );
    lines.push(
      `${passed ? 'pass' : 'FAIL'}  ${id.padEnd(9)} ${verdicts.join(', ')}  ${title}`,
    );
    for (const arm of ARMS) {
      lines.push(...arms[arm].problems.map((problem) => `      ${problem}`));
    }
  }
  lines.push('');
  for (const [id, criterion] of Object.entries(card.criteria)) {
    const { status, title, judgedOn } = criterion;
    lines.push(
      `${id}  ${status.toUpperCase().padEnd(10)}  ${title} (${judgedOn} cases)`,
      ...detailsOf(criterion),
    );
  }
  const { missing } = card;
  lines.push(
    '',
    missing.length === 0
      ? 'Every planned case ran.'
      : `${missing.length} planned cases did not run: ${missing.join(', ')}`,
  );
  return `${lines.join('\n')}\n`;
}

/** What a criterion was judged on besides the cases, and what went wrong. */
const detailsOf = ({ counts = {}, failures }: Judged): string[] => [
  ...Object.entries(counts).map(
    ([name, entry]) =>
      `      ${name}: ${Object.entries(entry)
        .map(([what, count]) => `${what} ${count}`)
        .join(', ')}`,
  ),
  ...failures.map((failure) => `      ${failure}`),
];

/** Whether something went wrong, as opposed to not being there yet. */
export const hasFailed = ({ cases, criteria }: Scorecard): boolean =>
  cases.some(({ passed }) => !passed) ||
  Object.values(criteria).some(({ status }) => status === 'unmet');

export const scorecardPath = (repository: string, version: string) =>
  join(repository, SCORECARDS, `${version}.json`);

/**
 * Writes the scorecard. One that was judged against other criteria stays, as
 * the pass criteria say.
 */
export function writeScorecard(path: string, card: Scorecard): void {
  if (existsSync(path)) {
    const { judgedAgainst } = JSON.parse(
      readFileSync(path, 'utf8'),
    ) as Partial<Scorecard>;
    if (judgedAgainst?.blob !== card.judgedAgainst.blob) {
      throw new Error(
        `${path} was judged against other criteria, and it must stay. Name another file with --out.`,
      );
    }
  }
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(`${path}.tmp`, `${JSON.stringify(card, null, 2)}\n`);
  renameSync(`${path}.tmp`, path);
}
