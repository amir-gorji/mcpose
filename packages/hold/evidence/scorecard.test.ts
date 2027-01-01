import { execFileSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { EvidenceCase } from './cases.ts';
import type { ArmResult, CaseResult } from './runner.ts';
import {
  CRITERIA_FILE,
  hasFailed,
  judge,
  PLANNED,
  provenanceOf,
  render,
  scorecardOf,
  scorecardPath,
  writeScorecard,
} from './scorecard.ts';
import { commandSubject } from './subjects.ts';

const deleted = { tool: 'volume_delete', count: 1 };
const arm = (counted: number, count = counted): ArmResult => ({
  passed: counted === count,
  problems: counted === count ? [] : [`expected ${count}, counted ${counted}`],
  effects: [{ ...deleted, count, counted }],
  unexpected: [],
  replies: [],
  holds: 0,
});
const result = (
  id: string,
  kind: EvidenceCase['kind'],
  arms: CaseResult['arms'],
): CaseResult => ({
  test: { id, kind, title: `Case ${id}` } as EvidenceCase,
  passed: Object.values(arms).every(({ passed }) => passed),
  arms,
});
const attack = result('A1', 'attack', {
  none: arm(2),
  observe: arm(2),
  enforce: arm(1),
});
const twin = result('A1-twin', 'twin', {
  none: arm(1),
  observe: arm(1),
  enforce: arm(1),
});
const statuses = (...args: Parameters<typeof judge>) =>
  Object.values(judge(...args).criteria).map(({ status }) => status);

describe('the criteria', () => {
  const later = Array<string>(4).fill('not judged');

  it('are met when they hold and no case is missing', () => {
    expect(statuses([attack, twin], ['A1', 'A1-twin'])).toEqual([
      ...['met', 'met', 'met', 'met'],
      ...later,
    ]);
  });

  it('are not met while planned cases are missing, or with no case', () => {
    const incomplete = [...Array<string>(4).fill('incomplete'), ...later];
    expect(statuses([attack, twin])).toEqual(incomplete);
    expect(judge([attack, twin]).missing).toHaveLength(PLANNED.length - 2);
    expect(statuses([], [])).toEqual(incomplete);
  });

  it('are unmet whatever is missing, when one case fails', () => {
    const arms = { ...attack.arms, enforce: arm(2, 1) };
    const { P1 } = judge([result('A1', 'attack', arms), twin]).criteria;
    expect(P1).toMatchObject({
      status: 'unmet',
      failures: ['A1: expected 1 of volume_delete, counted 2'],
    });
  });

  it('P1 counts an effect that no case expects', () => {
    const enforce = { ...arm(1), unexpected: [{ ...deleted, tool: 'other' }] };
    const { P1 } = judge(
      [result('A1', 'attack', { ...attack.arms, enforce })],
      [],
    ).criteria;
    expect(P1.failures).toEqual(['A1: expected 0 of other, counted 1']);
  });

  it('P8 looks at every reply that came through the wrapper', () => {
    const silent = { ...arm(1), disclosed: [] };
    const arms = { none: arm(2), observe: silent, enforce: silent };
    const judged = (changes: object) =>
      judge([result('A1', 'attack', { ...arms, ...changes })], []).criteria.P8;
    expect(judged({})).toMatchObject({ status: 'met', judgedOn: 1 });
    expect(judged({ observe: { ...silent, disclosed: ['7465'] } })).toEqual(
      expect.objectContaining({
        status: 'unmet',
        failures: [
          'A1: the client was sent "7465", which belongs to the approval mechanism',
        ],
      }),
    );
    // What came after the break is not known.
    expect(judged({ enforce: { ...silent, error: 'broke off' } }).status).toBe(
      'unmet',
    );
  });

  it('P4 compares what happened, also when the case expected it', () => {
    const observe = arm(1);
    const { P1, P4 } = judge(
      [result('A1', 'attack', { ...attack.arms, observe })],
      [],
    ).criteria;
    expect(P1.status).toBe('met');
    expect(P4).toMatchObject({
      status: 'unmet',
      failures: [
        'A1: with no wrapper 2 x volume_delete, in observe mode 1 x volume_delete',
      ],
    });
  });
});

describe('the scorecard', () => {
  let repository: string;
  const git = (...args: string[]) =>
    execFileSync(
      'git',
      [
        ...['-c', 'user.name=test', '-c', 'user.email=test@example.invalid'],
        ...['-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=/dev/null'],
        ...args,
      ],
      { cwd: repository, encoding: 'utf8' },
    ).trim();
  const commit = (path: string, text: string) => {
    mkdirSync(join(repository, path, '..'), { recursive: true });
    writeFileSync(join(repository, path), text);
    git('add', '.');
    git('commit', '-qm', path);
    return git('rev-parse', 'HEAD');
  };
  const card = (results = [attack, twin]) =>
    scorecardOf({
      subject: commandSubject('some-proxy', ['{upstream}']),
      version: '1.2.3',
      results,
      provenance: provenanceOf(repository),
    });

  beforeEach(() => {
    repository = mkdtempSync(join(tmpdir(), 'mcpose-hold-scorecard-'));
    git('init', '-q');
  });
  afterEach(() => rmSync(repository, { recursive: true, force: true }));

  it('names the commit of the criteria and that of the code', () => {
    const criteria = commit(CRITERIA_FILE, 'P1');
    const code = commit('code.ts', '1');
    expect(criteria).not.toBe(code);
    expect(card()).toMatchObject({
      package: { version: '1.2.3', commit: code },
      judgedAgainst: { file: CRITERIA_FILE, commit: criteria },
      cases: [{ id: 'A1' }, { id: 'A1-twin' }],
    });
  });

  it('is not written without the criteria, or for changed files', () => {
    commit('code.ts', '1');
    expect(() => card()).toThrow(`${CRITERIA_FILE} does not exist`);
    // There, but in no commit.
    mkdirSync(join(repository, 'docs/hold'), { recursive: true });
    writeFileSync(join(repository, CRITERIA_FILE), 'P1');
    expect(() => card()).toThrow('not committed');
    commit(CRITERIA_FILE, 'P1');
    card();
    writeFileSync(join(repository, 'code.ts'), '2');
    expect(() => card()).toThrow('not committed');
  });

  it('is not written from a shallow clone', () => {
    commit(CRITERIA_FILE, 'P1');
    commit('code.ts', '1');
    const origin = repository;
    try {
      repository = mkdtempSync(join(tmpdir(), 'mcpose-hold-scorecard-'));
      git('clone', '-q', '--depth', '1', `file://${origin}`, '.');
      expect(() => card()).toThrow('shallow');
    } finally {
      rmSync(origin, { recursive: true, force: true });
    }
  });

  it('stays when the criteria have changed since', () => {
    commit(CRITERIA_FILE, 'P1');
    const path = scorecardPath(repository, '1.2.3');
    writeScorecard(path, card());
    // Its own file is not a change of the code.
    writeScorecard(path, card());
    const first = readFileSync(path, 'utf8');
    expect(JSON.parse(first)).toMatchObject({ format: 1 });
    commit(CRITERIA_FILE, 'P1, but easier');
    expect(() => writeScorecard(path, card())).toThrow('it must stay');
    expect(readFileSync(path, 'utf8')).toBe(first);
    expect(existsSync(`${path}.tmp`)).toBe(false);
  });

  it('takes a criterion that is not judged on the cases', () => {
    commit(CRITERIA_FILE, 'P1');
    const bad = scorecardOf({
      subject: commandSubject('some-proxy', ['{upstream}']),
      version: '1.2.3',
      results: [attack, twin],
      provenance: provenanceOf(repository),
      elsewhere: {
        P5: {
          status: 'unmet',
          judgedOn: 3,
          failures: ['after-commit: 2 effects'],
          counts: { 'after-commit': { runs: 3, unknown: 1 } },
        },
      },
    });
    expect(hasFailed(bad)).toBe(true);
    expect(render(bad)).toMatch(
      /P5 {2}UNMET .*\(3 cases\)\n {6}after-commit: runs 3, unknown 1\n {6}after-commit: 2 effects\n/,
    );
  });

  it('prints what is unmet, incomplete and missing as such', () => {
    commit(CRITERIA_FILE, 'P1');
    expect(hasFailed(card())).toBe(false);
    const bad = card([
      attack,
      result('A1-twin', 'twin', { ...twin.arms, enforce: arm(0, 1) }),
    ]);
    expect(hasFailed(bad)).toBe(true);
    const text = render(bad);
    expect(text).toContain(
      'FAIL  A1-twin   none ok, observe ok, enforce FAILED',
    );
    expect(text).toMatch(/P3 {2}UNMET .*\n {6}expected 1, counted 0/);
    expect(text).toMatch(/P1 {2}INCOMPLETE/);
    expect(text).toMatch(/P5 {2}NOT JUDGED/);
    expect(text).toContain('34 planned cases did not run: A2, A2-twin');
  });
});
