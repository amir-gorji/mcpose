import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type BuiltSubject, buildHold } from '../subjects.ts';
import {
  type Body,
  type Observed,
  problemsOf,
  type Snapshot,
} from './check.ts';
import { POINTS, UPSTREAM_POINTS } from './faults.ts';
import { judgeCrashes, sweep } from './harness.ts';

const ALL = [...POINTS, ...UPSTREAM_POINTS];

describe('the shipped command', () => {
  let hold: BuiltSubject & { dist: string };
  beforeAll(() => {
    hold = buildHold();
  }, 60_000);
  afterAll(() => hold.remove());

  it('has no fault point, and nothing to reach one with', () => {
    const files = readdirSync(hold.dist, { recursive: true, encoding: 'utf8' });
    expect(files).toContain('cli.js');
    const text = files
      .filter((path) => path.endsWith('.js'))
      .map((path) => readFileSync(join(hold.dist, path), 'utf8'))
      .join('\n');
    for (const word of [...ALL, 'CRASH_', 'SIGKILL', 'withFaults']) {
      expect(text).not.toContain(word);
    }
  });

  // One run for each point. Five seconds on a fast machine, and the full sweep
  // is a workflow of its own.
  it('survives a crash at every point', { timeout: 300_000 }, async () => {
    const size = { perPoint: 1, random: 6 };
    const { status, failures, counts } = judgeCrashes(
      await sweep(hold.dist, size, 2),
    );
    expect(failures).toEqual([]);
    expect(status).toBe('incomplete');
    expect(Object.keys(counts!)).toEqual(['no-kill', ...ALL, 'random-delay']);
    const unknown = ALL.filter((point) => counts![point]!['unknown'] === 1);
    expect(unknown).toEqual([
      'after-commit',
      'after-write',
      'after-answer',
      'upstream-before-answer',
    ]);
  });
});

describe('the check', () => {
  const at = (second: number) =>
    new Date(Date.UTC(2027, 0, 18, 10, 0, second)).toISOString();
  const record = (kind: string, second: number, more: Body = {}): Body => ({
    kind,
    at: at(second),
    actionId: 'a-1',
    ...more,
  });
  const effect = (second: number) => ({
    time: at(second),
    tool: 'volume_delete',
    arguments: '{}',
  });
  const again = { actionId: 'a-2' };
  const approved = [record('hold', 1), record('approval', 2)];
  const intent = record('intent', 3);
  const late = record('outcome', 130, {
    outcome: 'unknown',
    detail: 'deadline',
  });
  const held = record('hold', 131, {
    ...again,
    reason: 'the outcome of action a-1 to this tool is unknown since 10:02',
  });
  const rest = [
    record('intent', 132, again),
    record('outcome', 134, { ...again, outcome: 'succeeded' }),
  ];

  /** A crash after the effect and before its outcome, all as it must be. */
  const crashed: Snapshot = {
    records: [...approved, intent],
    effects: [effect(4)],
  };
  const good: Observed = {
    crashed,
    retry: 'held',
    retried: { ...crashed, records: [...crashed.records, late, held] },
    ended: {
      records: [...crashed.records, late, held, ...rest],
      effects: [effect(4), effect(133)],
    },
    verifyFailure: undefined,
  };
  const without = (snapshot: Snapshot, ...gone: Body[]): Snapshot => ({
    ...snapshot,
    records: snapshot.records.filter((body) => !gone.includes(body)),
  });

  it('has nothing to say about a good run', () => {
    expect(problemsOf(good)).toEqual([]);
  });

  it('finds an effect whose intent was written after it', () => {
    const swapped = [{ ...intent, at: at(5) }, ...good.ended.records.slice(3)];
    expect(
      problemsOf({
        ...good,
        ended: { ...good.ended, records: [...approved, ...swapped] },
      }),
    ).toEqual([`the effect at ${at(4)} has no earlier intent`]);
  });

  it('finds an effect that no intent is for', () => {
    expect(
      problemsOf({
        ...good,
        crashed: without(crashed, intent),
        ended: without(good.ended, intent, late),
      }),
    ).toContain(`the effect at ${at(4)} has no earlier intent`);
  });

  it('finds a second effect of one action', () => {
    const twice = [effect(4), effect(5)];
    expect(
      problemsOf({
        ...good,
        crashed: { ...crashed, effects: twice },
        retried: { ...good.retried, effects: twice },
        ended: { ...good.ended, effects: [...twice, effect(133)] },
      }),
    ).toEqual(['action a-1 has 2 effects']);
  });

  it('finds an intent with no outcome, and one with two', () => {
    expect(problemsOf({ ...good, ended: without(good.ended, late) })).toEqual([
      'action a-1 has 0 outcomes',
    ]);
    const records = [...good.ended.records, late];
    expect(problemsOf({ ...good, ended: { ...good.ended, records } })).toEqual([
      'action a-1 has 2 outcomes',
    ]);
  });

  it('finds a retry that was sent with no approval', () => {
    const effects = [effect(4), effect(131)];
    expect(
      problemsOf({
        ...good,
        retry: 'ok',
        retried: { ...good.retried, effects },
      }),
    ).toEqual([
      'after a crash that left it committed, the retry must be held, and it was ok',
      'after a crash that left it committed, the retry had 1 effects before anybody approved it',
    ]);
  });

  it('finds a hold that does not say what is unknown', () => {
    const plain = { ...held, reason: 'the rule for this tool says ask' };
    const records = [...crashed.records, late, plain];
    expect(
      problemsOf({ ...good, retried: { ...good.retried, records } }),
    ).toEqual([
      'after a crash that left it committed, the hold must name that action',
    ]);
  });

  it('passes on that the trail does not verify', () => {
    expect(problemsOf({ ...good, verifyFailure: 'seal mismatch' })).toEqual([
      'the trail does not verify: seal mismatch',
    ]);
  });
});
