import { describe, expect, it } from 'vitest';
import { answerHold } from '../approval/answer.js';
import type { Observation, Reply } from '../engine/engine.js';
import { resolveUnknown } from '../engine/resolve.js';
import type { Policy } from '../policy/schema.js';
import {
  done,
  failed,
  holdIn,
  isDone,
  MINUTE,
  rejected,
  T0,
  textOf,
  timeout,
  useSetup,
} from './engine.helpers.js';
import { digestOf } from './ledger.helpers.js';

const change = { effect: 'change', decision: 'allow' } as const;
const policy: Policy = {
  version: 1,
  mode: 'enforce',
  identity: 'ops-agent',
  upstream: 'infra',
  defaults: { holdWait: '0s' },
  tools: {
    remove: change,
    other: change,
    tag: { ...change, identityFields: ['/id'] },
    sure: { ...change, onReportedError: 'no-effect' },
    signed: { ...change, decision: 'ask' },
    closed: { ...change, decision: 'deny' },
    undo: { ...change, recovery: true },
    look: { effect: 'read', decision: 'allow' },
    peek: { effect: 'read', decision: 'ask' },
  },
  approvers: { dana: { tokenSha256: digestOf('dana') } },
};
const withDefaults = (defaults: Policy['defaults']): Policy => ({
  ...policy,
  defaults: { ...policy.defaults, ...defaults },
});

const setup = useSetup(policy);
const call = (tool: string, args: object = { id: 'a' }, seen?: Observation) =>
  setup().call(tool, args, seen);
const isHeld = (reply: Reply) => textOf(reply).includes('is held for approval');
const holds = () => setup().bodies('hold');
const lastAction = () => setup().bodies('intent').at(-1)!['actionId'] as string;
const resolve = (to: 'succeeded' | 'failed') =>
  expect(
    resolveUnknown(
      setup().ledger,
      { actionId: lastAction(), to, note: 'x', by: 'os:dana' },
      { settleAfterMs: 0, now: setup().now },
    ),
  ).toEqual({ recorded: true });

describe('while an outcome is unknown', () => {
  it.each<[string, object]>([
    ['the same call', { id: 'a', note: 'x' }],
    ['the call in other words', { id: 'a', note: 'y' }],
    ['another call to the tool', { id: 'b' }],
  ])('%s is sent only after approval', async (_, args) => {
    await call('remove', { id: 'a', note: 'x' }, timeout);
    const actionId = lastAction();
    setup().send.mockClear();
    const held = await call('remove', args);
    expect(isHeld(held)).toBe(true);
    expect(setup().send).not.toHaveBeenCalled();
    expect(holds()).toEqual([
      expect.objectContaining({
        ruleId: 'builtin.unknown-open',
        reason: expect.stringContaining(
          `the outcome of action ${actionId} to this tool is unknown since 2027-01-18T10:00:00.000Z`,
        ) as string,
      }),
    ]);
    setup().approve(holdIn(held));
    expect(isDone(await call('remove', args))).toBe(true);
    expect(setup().send).toHaveBeenCalledOnce();
    expect(setup().bodies('intent').at(-1)).toMatchObject({
      decision: 'ask',
      ruleId: 'builtin.unknown-open',
    });
  });

  it('the client is not told how to clear it, and the operator is', async () => {
    await call('remove', {}, timeout);
    const actionId = lastAction();
    const reply = await call('remove', { id: 'b' });
    expect(JSON.stringify(reply)).not.toMatch(/resolve|mcpose-hold|unknown/);
    expect(setup().diagnose).toHaveBeenCalledTimes(2);
    expect(setup().diagnose).toHaveBeenLastCalledWith(
      expect.stringContaining(`mcpose-hold resolve ${actionId}`),
    );
    // Once for each hold, and not for each call that joins it.
    await call('remove', { id: 'b' });
    expect(setup().diagnose).toHaveBeenCalledTimes(2);
  });

  it('a new policy does not make the ledger forget it', async () => {
    await call('tag', { id: 'a' }, timeout);
    setup().activate({
      ...withDefaults({ repeatWindow: 0 }),
      upstream: 'renamed',
      tools: { tag: change },
    });
    expect(isHeld(await call('tag', { id: 'a' }))).toBe(true);
  });

  it('other tools, reads and recovery go on', async () => {
    for (const tool of ['remove', 'undo', 'peek']) {
      const reply = await call(tool, {}, timeout);
      if (!isHeld(reply)) continue;
      setup().approve(holdIn(reply));
      await call(tool, {}, timeout);
    }
    const before = holds().length;
    for (const tool of ['other', 'undo', 'look']) {
      expect(isDone(await call(tool, {}))).toBe(true);
    }
    expect(isDone(await call('undo', {}))).toBe(true);
    expect(holds()).toHaveLength(before);
    // It asks because its rule does, and for no other reason.
    await call('peek', {});
    expect(holds().at(-1)).toMatchObject({
      reason: 'the rule for this tool says ask',
    });
  });

  it('it holds for a call whose wrapper died', async () => {
    const never = new Promise<Observation>(() => {});
    void setup()
      .newEngine()
      .call({ tool: 'remove', arguments: { id: 'a' } }, () => never);
    setup().now += 10 * MINUTE;
    expect(isHeld(await call('remove', { id: 'b' }))).toBe(true);
  });

  it('it holds again and again, until somebody resolves it', async () => {
    await call('remove', { id: 'a' }, timeout);
    setup().now += 24 * 60 * MINUTE;
    const held = holdIn(await call('remove', { id: 'b' }));
    resolve('succeeded');
    expect(textOf(await call('remove', { id: 'b' }))).toBe('done');
    expect(setup().bodies('void')).toEqual([
      expect.objectContaining({ holdId: held, cause: 'not-needed' }),
    ]);
    expect(isDone(await call('remove', { id: 'c' }))).toBe(true);
  });

  it('it is one of several that the approver reads about', async () => {
    await call('remove', { id: 'a' }, timeout);
    setup().approve(holdIn(await call('remove', { id: 'b' })));
    setup().now += MINUTE;
    await call('remove', { id: 'b' }, timeout);
    const newest = lastAction();
    await call('remove', { id: 'c' });
    expect(holds().at(-1)!['reason']).toBe(
      `the outcome of action ${newest} to this tool is unknown since 2027-01-18T10:01:00.000Z, and 1 more`,
    );
  });
});

describe('an identical call after one that took effect', () => {
  it('is asked about inside the window, and not after it', async () => {
    await call('remove');
    const actionId = lastAction();
    setup().now += 10 * MINUTE - 1;
    const held = await call('remove');
    expect(isHeld(held)).toBe(true);
    expect(holds()).toEqual([
      expect.objectContaining({
        ruleId: 'builtin.repeat',
        reason: `identical to action ${actionId}, succeeded at 2027-01-18T10:00:00.000Z. Send again?`,
      }),
    ]);
    const { body } = setup().ledger.get(
      "SELECT body FROM payloads WHERE part = 'summary'",
    )!;
    expect(body).toContain(`identical to action ${actionId}, succeeded`);
    setup().now = T0 + 10 * MINUTE;
    expect(textOf(await call('remove'))).toBe('done');
  });

  it('is sent once for each approval', async () => {
    await call('remove');
    setup().approve(holdIn(await call('remove')));
    expect(isDone(await call('remove'))).toBe(true);
    expect(isHeld(await call('remove'))).toBe(true);
    expect(setup().send).toHaveBeenCalledTimes(2);
  });

  it('does not find an approval that was not needed any more', async () => {
    await call('remove');
    setup().approve(holdIn(await call('remove')));
    setup().now += 10 * MINUTE;
    expect(isDone(await call('remove'))).toBe(true);
    // That call used the approval up, so this one has none.
    expect(isHeld(await call('remove'))).toBe(true);
  });

  it.each<[string, string, Observation]>([
    ['the server refused', 'remove', rejected],
    ['was not sent', 'remove', { seen: 'too-late' }],
    ['failed with no effect', 'sure', failed],
  ])('is not asked about when the first %s', async (_, tool, seen) => {
    await call(tool, {}, seen);
    expect(isDone(await call(tool, {}))).toBe(true);
  });

  it.each([
    ['failed', false],
    ['succeeded', true],
  ] as const)('that was resolved as %s: held %s', async (to, asks) => {
    await call('remove', {}, timeout);
    resolve(to);
    expect(isHeld(await call('remove', {}))).toBe(asks);
    if (asks) expect(holds()[0]!['reason']).toContain(', succeeded at');
  });

  it('is one with the same declared fields, when the tool has them', async () => {
    await call('tag', { id: 'a', note: 'x' });
    expect(isHeld(await call('tag', { id: 'a', note: 'y' }))).toBe(true);
    expect(isDone(await call('tag', { id: 'b', note: 'x' }))).toBe(true);
    // Without them, any argument makes another call.
    await call('remove', { id: 'a', note: 'x' });
    expect(isDone(await call('remove', { id: 'a', note: 'y' }))).toBe(true);
  });

  it('is never held for a read or for recovery', async () => {
    for (const tool of ['look', 'undo']) {
      for (let i = 0; i < 3; i++) expect(isDone(await call(tool))).toBe(true);
    }
  });

  it.each([0, '0s'] as const)('passes with a window of %j', async (window) => {
    setup().activate(withDefaults({ repeatWindow: window }));
    await call('remove');
    expect(isDone(await call('remove'))).toBe(true);
  });

  it('is still known when the clock went back', async () => {
    await call('remove');
    setup().now -= 60 * MINUTE;
    expect(isHeld(await call('remove'))).toBe(true);
  });

  it('is still known when a policy with a shorter window was active', async () => {
    await call('remove');
    setup().activate(withDefaults({ repeatWindow: 0 }));
    setup().now += MINUTE;
    await call('other');
    setup().activate(policy);
    expect(isHeld(await call('remove'))).toBe(true);
  });
});

it('never makes a denied tool less closed', async () => {
  setup().activate({ ...policy, tools: { ...policy.tools, closed: change } });
  await call('closed', {}, timeout);
  setup().activate(policy);
  const reply = textOf(await call('closed', {}));
  expect(reply).toContain('refused by policy (rule tools.closed)');
  expect(holds()).toEqual([]);
});

it('tells the approver of a tool that always asks about the repeat too', async () => {
  setup().approve(holdIn(await call('signed')));
  await call('signed');
  await call('signed');
  expect(holds().at(-1)).toMatchObject({
    ruleId: 'tools.signed',
    reason: `the rule for this tool says ask; identical to action ${lastAction()}, succeeded at 2027-01-18T10:00:00.000Z. Send again?`,
  });
});

it('checks again in the transaction that would send the call', async () => {
  const { ledger } = setup();
  let first = true;
  const engine = setup().newEngine({
    ledger: {
      id: ledger.id,
      get: (...query) => ledger.get(...query),
      all: (...query) => ledger.all(...query),
      read: (from) => ledger.read(from),
      close: () => {},
      transaction(fn) {
        if (first) {
          first = false;
          // Another process sends the same call after this one was decided.
          void call('remove').catch(() => {});
        }
        return ledger.transaction(fn);
      },
    },
  });
  const reply = await engine.call(
    { tool: 'remove', arguments: { id: 'a' } },
    setup().send,
  );
  expect(textOf(reply)).toContain('builtin.in-progress');
  expect(setup().diagnose).toHaveBeenLastCalledWith(
    expect.stringMatching(
      /no outcome yet, and gets one by \S+Z at the latest$/,
    ),
  );
});

describe('the ledger', () => {
  it('forgets calls that nobody can repeat, and no other', async () => {
    await call('remove', { id: 'a' });
    await call('other', { id: 'b' }, timeout);
    await call('signed', { id: 'c' });
    setup().now += 10 * MINUTE;
    await call('undo');
    expect(
      setup().ledger.all('SELECT tool, state FROM actions ORDER BY rowid'),
    ).toEqual([
      { tool: 'other', state: 'unknown' },
      { tool: 'signed', state: 'held' },
      { tool: 'undo', state: 'succeeded' },
    ]);
  });

  it('still knows how a hold ended', async () => {
    const { ledger } = setup();
    const holdId = holdIn(await call('signed'));
    setup().now += 30 * MINUTE;
    await call('undo');
    await call('undo');
    setup().now += 30 * MINUTE;
    await call('undo');
    expect(ledger.all("SELECT 1 FROM actions WHERE tool = 'signed'")).toEqual(
      [],
    );
    const approver = { channel: 'same-user', user: 'x' } as const;
    expect(
      answerHold(ledger, policy, { holdId, decision: 'deny', approver }),
    ).toEqual({ refused: 'this hold is expired already' });
  });

  it('keeps a resolved call for an answer that comes late', async () => {
    let answer!: (observation: Observation) => void;
    const answered = new Promise<Observation>((r) => (answer = r));
    const owner = setup()
      .newEngine()
      .call({ tool: 'remove', arguments: {} }, () => answered);
    setup().now += 20 * MINUTE;
    await call('undo');
    resolveUnknown(
      setup().ledger,
      {
        actionId: setup().bodies('intent')[0]!['actionId'] as string,
        to: 'failed',
        note: 'x',
        by: 'os:dana',
      },
      { settleAfterMs: 0, now: setup().now },
    );
    setup().now += 60 * MINUTE;
    await call('undo');
    answer(done);
    await owner;
    expect(setup().bodies('conflict')).toHaveLength(1);
  });
});

it('asks nobody in observe mode, and says what it would have done', async () => {
  setup().activate({ ...policy, mode: 'observe' });
  await call('remove');
  await call('remove', { id: 'a' }, timeout);
  await call('remove', { id: 'b' });
  await call('undo');
  await call('undo');
  expect(setup().send).toHaveBeenCalledTimes(5);
  expect(holds()).toEqual([]);
  expect(
    setup()
      .bodies('intent')
      .map(({ decision, ruleId }) => [decision, ruleId]),
  ).toEqual([
    ['allow', 'tools.remove'],
    ['ask', 'builtin.repeat'],
    ['ask', 'builtin.unknown-open'],
    ['allow', 'tools.undo'],
    ['allow', 'tools.undo'],
  ]);
});
