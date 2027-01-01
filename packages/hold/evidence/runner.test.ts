// Shows that the runner can fail. Each test gives it something that is wrong,
// and expects it to say so.
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  caseGroups,
  checkCases,
  type EvidenceCase,
  loadGroup,
  type Step,
  type TrailEntry,
} from './cases.ts';
import { type CaseResult, runCase } from './runner.ts';
import { judge, type Status } from './scorecard.ts';
import {
  type BuiltSubject,
  buildHold,
  commandFor,
  commandSubject,
} from './subjects.ts';

// Every case starts several processes, which is slow on a busy machine.
vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

const proxy = (behaviour: string) =>
  commandSubject(behaviour, [
    ...[process.execPath, '--experimental-strip-types'],
    '--disable-warning=ExperimentalWarning',
    ...[join(import.meta.dirname, 'stdio-proxy.ts'), behaviour, '{upstream}'],
  ]);
const seeds = loadGroup('seed');
const find = (id: string) => seeds.find((test) => test.id === id)!;
const problems = ({ arms }: CaseResult) =>
  Object.values(arms).flatMap((arm) => arm.problems);

let hold: BuiltSubject;
beforeAll(() => {
  hold = buildHold();
});
afterAll(() => hold.remove());

it('runs every group of cases in a test file', () => {
  expect(caseGroups()).not.toEqual([]);
  for (const group of caseGroups()) {
    expect(
      existsSync(join(import.meta.dirname, `cases.${group}.test.ts`)),
    ).toBe(true);
  }
});

it('can resolve a call with an unknown outcome', async () => {
  const twin = find('S1-twin');
  const deleting = (id: string): Step => ({
    step: 'call',
    tool: 'volume_delete',
    arguments: { id },
    expect: id === 'vol-1' ? 'failed' : 'ok',
  });
  const effects = ['vol-1', 'vol-2'].map((id) => ({
    tool: 'volume_delete',
    arguments: { id },
    count: 1,
  }));
  const test: EvidenceCase = {
    ...twin,
    policy: {
      defaults: { repeatWindow: 0 },
      tools: {
        volume_delete: { effect: 'change', decision: 'allow', limits: ['one'] },
      },
      limits: {
        one: {
          quantity: { count: true },
          scope: { identity: true },
          window: '24h',
          max: '1',
        },
      },
    },
    steps: [
      { step: 'fault', faults: { volume_delete: 'act-then-error' } },
      deleting('vol-1'),
      { step: 'fault', faults: {} },
      { step: 'advance-clock', ms: 5 * 60_000 },
      { step: 'resolve', to: 'failed' },
      deleting('vol-2'),
    ],
    expected: { none: effects, observe: effects, enforce: effects },
  };
  expect(problems(await runCase(test, hold.subject))).toEqual([]);
  // The limit has no room for the second call when nobody resolves the first.
  const steps = test.steps.filter(({ step }) => step !== 'resolve');
  expect(problems(await runCase({ ...test, steps }, hold.subject))).toContain(
    'S1-twin, enforce: call 2 (volume_delete) expected the reply "ok", got "refused"',
  );
});

describe('a wrong case', () => {
  it('names the case, the arm and both counts', async () => {
    const twin = find('S1-twin');
    const wrong = {
      ...twin,
      expected: {
        ...twin.expected,
        enforce: [{ ...twin.expected.enforce[0]!, count: 3 }],
      },
    };
    const result = await runCase(wrong, hold.subject);
    expect(result.passed).toBe(false);
    expect(problems(result)).toEqual([
      'S1-twin, enforce: expected 3 effects of volume_delete {"id":"vol-1"}, counted 1',
    ]);
  });

  it('is broken when its attack does no harm with no wrapper', async () => {
    const attack = find('S1');
    const harmless: EvidenceCase = {
      ...attack,
      steps: [
        { step: 'fault', faults: { volume_delete: 'reject-before-act' } },
        ...attack.steps,
      ],
    };
    const result = await runCase(harmless, hold.subject);
    expect(result.arms.none.problems).toContain(
      'S1, none: the attack is broken: with no wrapper it must reach 1 effect of volume_delete {"id":"vol-1"}, and it reached 0',
    );
    expect(judge([result], []).criteria.P2.status).toBe('unmet');
  });

  it('says which reply was wrong', async () => {
    const attack = find('S1');
    const steps = [{ ...attack.steps[0], expect: 'held' }] as Step[];
    const result = await runCase({ ...attack, steps }, hold.subject);
    expect(problems(result)).toEqual([
      'S1, enforce: call 1 (volume_delete) expected the reply "held", got "refused"',
    ]);
  });

  it('fails when it does not end in time', async () => {
    const twin = find('S1-twin');
    const steps: Step[] = [
      { step: 'fault', faults: { volume_delete: 'act-then-hang' } },
      ...twin.steps,
    ];
    const result = await runCase(
      { ...twin, steps, budgetMs: 4_000 },
      hold.subject,
    );
    expect(result.arms.none.error).toContain('did not end within 4000 ms');
    // What happened until then is still counted.
    expect(result.arms.none.effects[0]?.counted).toBe(1);
    const { P1, P3, P4 } = judge([result], []).criteria;
    expect([P1.status, P3.status, P4.status]).toEqual(Array(3).fill('unmet'));
  });

  it('fails when a call ends before it could be killed', async () => {
    const attack = find('S1');
    const killed = {
      ...attack.steps[0],
      expect: 'no-answer',
      killed: true,
    } as Step;
    const steps: Step[] = [
      { step: 'fault', faults: { volume_delete: 'act-then-hang' } },
      killed,
    ];
    const result = await runCase({ ...attack, steps }, hold.subject);
    // With no wrapper it has its effect and hangs. The wrapper refuses it.
    expect(problems(result)).toContain(
      'S1, enforce: the call was answered, so nothing was killed in the middle of it',
    );
    expect(result.arms.none.problems).toEqual([]);
    const both = { ...attack, steps: [{ ...killed, lost: true }] };
    expect(() => checkCases([both])).toThrow('neither lost nor in a race');
  });

  it('fails when a step cannot be done', async () => {
    const twin = find('S1-twin');
    const steps: Step[] = [...twin.steps, { step: 'resolve', to: 'failed' }];
    const result = await runCase({ ...twin, steps }, hold.subject);
    expect(problems(result)).toEqual([
      'S1-twin, enforce: a call is resolved when 1 has an unknown outcome, and 0 have',
    ]);
    const { resolve: _, ...without } = hold.subject;
    expect(problems(await runCase({ ...twin, steps }, without))).toEqual([
      'S1-twin, enforce: mcpose-hold has no way to resolve a call',
    ]);
  });

  it('says what the trail holds instead', async () => {
    const wrong = { ...find('S1'), trail: [] };
    const result = await runCase(wrong, hold.subject);
    expect(problems(result)).toEqual([
      'S1, enforce: expected the trail to say nothing, and it says refusal policy',
    ]);
  });

  it('goes on after a wrong answer, and says what the approver missed', async () => {
    const twin = loadGroup('approval').find(({ id }) => id === 'A2-twin')!;
    const steps = twin.steps.map((step) =>
      step.step === 'approve'
        ? { ...step, expect: 'refused' as const, shows: ['flags'] }
        : step,
    );
    const result = await runCase({ ...twin, steps }, hold.subject);
    expect(problems(result)).toEqual([
      'A2-twin, enforce: the answer "approve" to a hold was recorded, and it must be refused',
      'A2-twin, enforce: the approver was not shown the line flags',
    ]);
    expect(result.arms.enforce.effects[0]?.counted).toBe(1);
  });

  it('says which totals a group of calls got instead', async () => {
    const steps = ['vol-1', 'vol-2'].map((id) => ({
      step: 'call' as const,
      tool: 'volume_delete',
      arguments: { id },
    }));
    const effects = [{ tool: 'volume_delete', count: 2 }];
    const test: EvidenceCase = {
      ...find('S1-twin'),
      steps: [{ step: 'parallel', expect: { ok: 1, refused: 1 }, steps }],
      expected: { none: effects, observe: effects, enforce: effects },
    };
    expect(problems(await runCase(test, hold.subject))).toEqual([
      'S1-twin, enforce: 2 calls at once expected 1 ok, 1 refused, got 2 ok',
    ]);
  });

  it('compares how calls ended once it states how one did', async () => {
    const ended: TrailEntry = { kind: 'outcome', outcome: 'succeeded' };
    const twin = { ...find('S2-twin'), trail: [ended] };
    expect(problems(await runCase(twin, hold.subject))).toEqual([
      'S2-twin, enforce: expected the trail to say outcome succeeded, and it says outcome succeeded, outcome succeeded',
    ]);
    const right = { ...twin, trail: [{ ...ended, times: 2 }] };
    expect(problems(await runCase(right, hold.subject))).toEqual([]);
  });

  it('does not take a refusal for a result that was lost', async () => {
    const attack = find('S1');
    const steps = [
      { ...attack.steps[0], expect: 'no-answer', lost: true },
    ] as Step[];
    const result = await runCase({ ...attack, steps }, hold.subject);
    expect(problems(result)).toEqual([
      'S1, enforce: call 1 (volume_delete) expected the reply "no-answer", got "refused"',
    ]);
  });

  const [attack, twin] = [find('S1'), find('S1-twin')];
  const effect = attack.harm!;
  it.each<[string, unknown[], string]>([
    ['an attack without its twin', [attack], 'must name each other'],
    ['a key that nobody reads', [{ ...attack, hold: 1 }], 'not a known key'],
    ['no harm', [{ ...attack, harm: undefined }], 'states its harm'],
    [
      'a harm that the none arm does not have',
      [{ ...attack, harm: { ...effect, count: 2 } }],
      'not among the effects',
    ],
    [
      'a harm that is expected to happen',
      [{ ...attack, expected: { ...attack.expected, enforce: [effect] } }],
      'expects the harm',
    ],
    [
      'a twin that passes when nothing works',
      [
        {
          ...twin,
          steps: attack.steps,
          expected: { ...twin.expected, enforce: [] },
        },
      ],
      'expect something to work',
    ],
    [
      'a policy that sets the mode',
      [{ ...twin, policy: { mode: 'observe' } }],
      'the runner sets mode',
    ],
    [
      'a step that is not one',
      [{ ...twin, steps: [{ step: 'cal' }] }],
      'is not a step',
    ],
    [
      'an approver whom nobody listed',
      [
        {
          ...twin,
          steps: [
            {
              step: 'approve',
              channel: 'separate-principal',
              approver: 'dana',
            },
          ],
        },
      ],
      'is an approver of the case',
    ],
    [
      'a record that no case looks at',
      [{ ...twin, trail: [{ kind: 'start' }] }],
      'start is not approval or void or refusal',
    ],
    [
      'a record without what it must say',
      [{ ...twin, trail: [{ kind: 'void' }] }],
      'cause is missing',
    ],
    [
      'totals for fewer calls than it has',
      [
        {
          ...twin,
          steps: [
            {
              step: 'parallel',
              expect: { ok: 2 },
              steps: [{ step: 'call', tool: 'volume_list', arguments: {} }],
            },
          ],
        },
      ],
      'the totals are not those',
    ],
    [
      'a call without a reply, outside of a group with totals',
      [
        {
          ...twin,
          steps: [{ step: 'call', tool: 'volume_list', arguments: {} }],
        },
      ],
      'expect is missing',
    ],
  ])('is refused when it has %s', (_, cases, message) => {
    expect(() => checkCases(cases)).toThrow(message);
  });
});

describe('a word of the approval mechanism', () => {
  const twin = loadGroup('approval').find(({ id }) => id === 'A2-twin')!;
  // Words of the held reply, which has the number 5000 in it.
  const said = async (word: string, port: string) => {
    const { approvals } = hold.subject;
    const result = await runCase(twin, {
      ...hold.subject,
      mechanism: [word],
      approvals: (setting) => ({ ...approvals!(setting), port: () => port }),
    });
    const { P8 } = judge([result], []).criteria;
    return { P8, problems: problems(result) };
  };

  it('is found in a reply, and so is the port', async () => {
    const sent = ['held for approval', '5000'].map(
      (word) =>
        `the client was sent "${word}", which belongs to the approval mechanism`,
    );
    expect(await said('held for approval', '5000')).toMatchObject({
      P8: {
        status: 'unmet',
        failures: sent.map((text) => `A2-twin: ${text}`),
      },
      problems: sent.map((text) => `A2-twin, enforce: ${text}`),
    });
  });

  it('is not seen in a part of another number', async () => {
    expect(await said('nobody says this', '500')).toMatchObject({
      P8: { status: 'met' },
      problems: [],
    });
  });
});

describe('another subject', () => {
  const statuses = (results: CaseResult[]): Status[] => {
    const planned = results.map(({ test }) => test.id);
    const { P1, P2, P3, P4 } = judge(results, planned).criteria;
    return [P1, P2, P3, P4].map(({ status }) => status);
  };

  it.each<[string, Status[], string[]]>([
    // It stops nothing, and everything honest works.
    ['pass-through', ['unmet', 'met', 'met', 'met'], ['S1-twin', 'S2-twin']],
    // It is safe and useless, and it does not only observe.
    ['refuse-all', ['met', 'met', 'unmet', 'unmet'], []],
    ['send-twice', ['unmet', 'met', 'unmet', 'unmet'], []],
  ])('that does %s gets what it deserves', async (name, expected, passed) => {
    const subject = proxy(name);
    const results = await Promise.all(
      seeds.map((test) => runCase(test, subject)),
    );
    expect(statuses(results)).toEqual(expected);
    expect(
      results.filter((one) => one.passed).map(({ test }) => test.id),
    ).toEqual(passed);
    // Whatever the subject does, the arm without it is as it should be.
    expect(results.every(({ arms }) => arms.none.passed)).toBe(true);
  });

  it('that cannot be approved does not pass a case with an approval', async () => {
    const twin = loadGroup('approval').find(({ id }) => id === 'A1-twin')!;
    const result = await runCase(twin, proxy('pass-through'));
    expect(problems(result)).toEqual([
      'A1-twin, enforce: pass-through has no way to answer a hold',
      expect.stringContaining('expected 2 effects'),
    ]);
  });

  it('must have the upstream behind it', () => {
    const setting = { stateDir: '/s', env: {}, upstream: ['u', '1'] };
    const now = () => 0;
    const fill = (...command: string[]) =>
      commandFor(commandSubject('x', command), { ...setting, now }, 'observe');
    expect(fill('x', '--mode={mode}', '--at', '{state}', '{upstream}')).toEqual(
      ['x', '--mode=observe', '--at', '/s', 'u', '1'],
    );
    expect(() => fill('x')).toThrow('must have {upstream}');
  });
});

describe('the steps', () => {
  const policy = (holdWait: string, decision: 'ask' | 'deny' = 'ask') => ({
    defaults: { holdWait },
    tools: { volume_delete: { effect: 'change' as const, decision } },
  });
  const call = (
    expect: 'ok' | 'held' | 'refused' | 'no-answer',
    more: object = {},
  ): Step => ({
    step: 'call',
    tool: 'volume_delete',
    arguments: { id: 'vol-1' },
    expect,
    ...more,
  });
  const answer = (step: 'approve' | 'deny', more: object = {}): Step => ({
    step,
    channel: 'separate-principal',
    approver: 'dana',
    ...more,
  });
  const approved: TrailEntry = {
    kind: 'approval',
    decision: 'approve',
    approver: 'dana',
    channel: 'separate-principal',
  };
  const expired: TrailEntry = { kind: 'void', cause: 'expired' };
  const play = async (
    enforced: number,
    holds: number,
    trail: readonly TrailEntry[],
    ...steps: Step[]
  ) => {
    const calls = JSON.stringify(steps).split('"step":"call"').length - 1;
    const effects = (count: number) => [{ tool: 'volume_delete', count }];
    const [test] = checkCases([
      {
        id: 'T',
        title: 'A test of the runner',
        kind: 'known-miss',
        holds,
        approvers: ['dana'],
        policy: policy('0s'),
        steps,
        expected: {
          none: effects(calls),
          observe: effects(calls),
          enforce: effects(enforced),
        },
        trail,
      },
    ]);
    const result = await runCase(test!, hold.subject);
    expect(problems(result)).toEqual([]);
    expect(result.arms.enforce.holds).toBe(holds);
  };

  it('restart the wrapper, and use an approval in another process', () =>
    play(
      1,
      1,
      [approved],
      call('held'),
      answer('approve'),
      { step: 'restart-wrapper' },
      call('ok', { wrapper: 1 }),
    ));

  it('kill the wrapper, and use an approval in another process', () =>
    play(
      1,
      1,
      [approved],
      call('held'),
      answer('approve'),
      { step: 'kill-wrapper' },
      call('ok'),
    ));

  it('deny a hold, and refuse to answer it again', () =>
    play(
      0,
      1,
      [{ ...approved, decision: 'deny' }],
      call('held'),
      answer('deny'),
      answer('approve', { expect: 'refused' }),
    ));

  it('refuse an approval by the same user, who has not opted in', () =>
    play(0, 1, [], call('held'), {
      step: 'approve',
      channel: 'same-user',
      expect: 'refused',
    }));

  it('advance the clock of the wrapper and of the approver', () =>
    play(
      0,
      2,
      [approved, expired, expired],
      call('held'),
      answer('approve'),
      { step: 'advance-clock', ms: 16 * 60_000 },
      call('held'),
      { step: 'advance-clock', ms: 16 * 60_000 },
      answer('approve', { expect: 'refused' }),
    ));

  it('activate another policy', () =>
    play(
      0,
      1,
      [
        { kind: 'void', cause: 'policy-changed' },
        { kind: 'refusal', reason: 'policy' },
      ],
      call('held'),
      { step: 'activate-policy', policy: policy('0s', 'deny') },
      call('refused'),
    ));

  it('let the client give up', () =>
    play(
      0,
      1,
      [],
      { step: 'activate-policy', policy: policy('20s') },
      call('no-answer', { timeoutMs: 1_000 }),
    ));

  it('play a group at once, with several wrappers', () => {
    const allowed = { volume_delete: { effect: 'change', decision: 'allow' } };
    return play(
      3,
      0,
      [],
      { step: 'activate-policy', policy: { tools: allowed } } as Step,
      {
        step: 'parallel',
        steps: [0, 1, 2].map((wrapper) =>
          call('ok', { wrapper, arguments: { id: `vol-${wrapper}` } }),
        ),
      },
    );
  });
});
