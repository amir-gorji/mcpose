import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  type Answer,
  answerHold,
  type Approver,
  denyAllHolds,
  mayAnswerHold,
  objectionTo,
} from '../approval/answer.js';
import { openHolds, shownCall } from '../approval/open-holds.js';
import {
  Engine,
  type EngineOptions,
  type Observation,
  type Reply,
  type Send,
  type Waiting,
} from '../engine/engine.js';
import type { Keys } from '../keys.js';
import type { PayloadPart } from '../ledger/format.js';
import { createLedger, type Ledger, openLedger } from '../ledger/store.js';
import { activatePolicy } from '../policy/activate.js';
import type { Policy } from '../policy/schema.js';
import { verifyTrail } from '../verify.js';
import { digestOf, digestShown, newKeys } from './ledger.helpers.js';

const T0 = Date.parse('2027-01-18T10:00:00.000Z');
const TTL = 15 * 60_000;

let stateDir: string;
let keys: Keys;
let ledger: Ledger;
let ledgers: Ledger[];
let now: number;
/** The policy file. */
let file: Policy;
let definitions: Map<string, string>;
let stop: ReturnType<typeof vi.fn<(error: Error) => void>>;
/** Runs when the upstream is asked for its tools again. */
let onList: () => void;

const ask = { effect: 'change', decision: 'ask' } as const;
/** Without a wait, so that each call shows what it finds. */
const policy: Policy = {
  version: 1,
  mode: 'enforce',
  identity: 'ops-agent',
  upstream: 'infra',
  defaults: { holdWait: '0s' },
  tools: {
    remove: ask,
    tag: { ...ask, identityFields: ['/id'] },
    undo: { ...ask, recovery: true },
    peek: { effect: 'read', decision: 'ask' },
    pay: { ...ask, approvers: ['erin'] },
    open: { effect: 'change', decision: 'allow' },
  },
  approvers: {
    dana: { tokenSha256: digestOf('dana') },
    erin: { tokenSha256: digestOf('erin') },
  },
};
const waiting = (holdWait: string): Policy => ({
  ...policy,
  defaults: { holdWait },
});

const activate = (next: Policy) => {
  file = next;
  activatePolicy(next, ledger, 'os:test');
};

beforeEach(() => {
  stateDir = mkdtempSync(join(tmpdir(), 'mcpose-hold-holds-'));
  keys = newKeys(stateDir);
  now = T0;
  definitions = new Map(
    Object.keys(policy.tools!).map((t) => [t, digestOf(t)]),
  );
  stop = vi.fn();
  onList = () => {};
  createLedger({ stateDir, keys, now: () => now }).close();
  ledgers = [];
  ledger = connect();
  // The clock of a policy activation is the one of the machine.
  vi.useFakeTimers({ toFake: ['Date'], now: T0 });
  activate(policy);
});
afterEach(() => {
  vi.useRealTimers();
  for (const each of ledgers) each.close();
  rmSync(stateDir, { recursive: true, force: true });
});

function connect(): Ledger {
  const connected = openLedger({ stateDir, keys, now: () => now });
  ledgers.push(connected);
  return connected;
}

/** Another process, as far as the ledger is concerned. */
const newEngine = (more: Partial<EngineOptions> = {}) =>
  new Engine({
    policy: file,
    reload: () => file,
    tools: {
      has: (tool) => definitions.has(tool),
      definitionDigest: (tool) => definitions.get(tool) ?? digestOf(''),
      description: (tool) => `The tool ${tool}.`,
      listTools: () => {
        onList();
        return Promise.resolve([]);
      },
    },
    ledger: connect(),
    keys,
    packageVersion: '0.0.0',
    stop,
    diagnose: () => {},
    now: () => now,
    ...more,
  });

const ok: Observation = {
  seen: 'result',
  result: { content: [{ type: 'text', text: 'done' }] },
};
const send = vi.fn<Send>(() => Promise.resolve(ok));
beforeEach(() => send.mockClear());

const call = (
  tool = 'remove',
  args: object = { id: 'a' },
  client?: Waiting,
  engine = newEngine(),
) => engine.call({ tool, arguments: args }, send, client);
const textOf = (reply: Reply) =>
  (reply as { result: { content: { text: string }[] } }).result.content
    .map(({ text }) => text)
    .join('\n');
const holdIn = (reply: Reply) => /H-[0-9A-Z-]{14}/.exec(textOf(reply))![0];

const dana: Approver = { channel: 'separate-principal', id: 'dana' };
const answer = (
  holdId: string,
  decision: 'approve' | 'deny' = 'approve',
  approver: Approver = dana,
  authorizationDigest = digestShown(ledger, holdId),
) =>
  answerHold(
    ledger,
    file,
    { holdId, decision, approver, authorizationDigest },
    () => now,
  );
const approve = (holdId: string) =>
  expect(answer(holdId)).toEqual({ recorded: true });

const bodies = (...kinds: string[]) =>
  [...ledger.read()]
    .map(({ body }) => body)
    .filter(({ kind }) => kinds.includes(kind as string));
const newestHold = () =>
  ledger.get('SELECT * FROM holds ORDER BY rowid DESC LIMIT 1')!;
const pendingHold = () =>
  vi.waitFor(() => {
    const hold = ledger.get(
      "SELECT hold_id FROM holds WHERE state = 'pending'",
    );
    expect(hold).toBeDefined();
    return hold!['hold_id'] as string;
  });

/** No test may leave a trail that the verifier finds fault with. */
afterEach(async () => {
  // A payload that no record names would fail, so none may be left behind.
  const payloads = ledger
    .all('SELECT * FROM payloads JOIN action_keys USING (action_id)')
    .map((row) => ({
      actionId: row['action_id'] as string,
      part: row['part'] as PayloadPart,
      value: JSON.parse(row['body'] as string) as unknown,
      key: Buffer.from(row['key'] as Uint8Array).toString('hex'),
    }));
  const result = await verifyTrail(ledger.read(), {
    publicKey: keys.publicKey,
    ...(payloads.length > 0 && { payloads }),
  });
  expect(result).toMatchObject({ ok: true, report: { irregular: 0 } });
  expect(stop).not.toHaveBeenCalled();
});

describe('a call that needs an answer', () => {
  it('is recorded as a hold and answered as held', async () => {
    const reply = await call();
    const hold = newestHold();
    const holdId = hold['hold_id'] as string;
    expect(holdId).toMatch(/^H(?:-[0-9A-HJKMNP-TV-Z]{4}){3}$/);
    expect(reply).toEqual({
      result: {
        content: [
          {
            type: 'text',
            text: `This call is held for approval by a person and has not run (hold ${holdId}). Call the same tool again later with exactly the same arguments to continue. Changing the arguments starts a new request.`,
          },
        ],
        isError: true,
        _meta: {
          'mcpose/hold': {
            status: 'pending',
            holdId,
            retryAfterMs: expect.any(Number) as number,
            expiresAt: new Date(T0 + TTL).toISOString(),
          },
        },
      },
    });
    expect(send).not.toHaveBeenCalled();
    expect(bodies('hold', 'intent', 'refusal')).toEqual([
      expect.objectContaining({
        kind: 'hold',
        mode: 'enforce',
        holdId,
        actionId: hold['action_id'],
        tool: 'remove',
        effect: 'change',
        authorizationDigest: hold['authorization_digest'],
        ruleId: 'tools.remove',
        reason: 'the rule for this tool says ask',
        definitionDigest: digestOf('remove'),
        expiresAt: new Date(T0 + TTL).toISOString(),
        rendererVersion: '2',
      }),
    ]);
    const { body } = ledger.get(
      "SELECT body FROM payloads WHERE part = 'summary'",
    )!;
    expect(JSON.parse(body as string)).toContain(`HOLD ${holdId}`);
    expect(JSON.parse(body as string)).toContain('"The tool remove."');
    expect(ledger.get('SELECT state FROM actions')).toEqual({ state: 'held' });
  });

  it('is sent once per approval', async () => {
    const holdId = holdIn(await call());
    approve(holdId);
    expect(textOf(await call())).toBe(
      `done\nThis call joined hold ${holdId}, which was open already.`,
    );
    expect(send).toHaveBeenCalledOnce();
    expect(bodies('hold', 'approval', 'intent', 'outcome')).toEqual([
      expect.objectContaining({ kind: 'hold' }),
      expect.objectContaining({
        kind: 'approval',
        approver: 'dana',
        channel: 'separate-principal',
      }),
      expect.objectContaining({
        kind: 'intent',
        holdId,
        decision: 'ask',
        actionId: newestHold()['action_id'],
        authorizationDigest: newestHold()['authorization_digest'],
      }),
      expect.objectContaining({ outcome: 'succeeded' }),
    ]);
    expect(newestHold()['state']).toBe('consumed');

    const third = await call();
    expect(holdIn(third)).not.toBe(holdId);
    expect(send).toHaveBeenCalledOnce();
  });

  it('is sent while the first request still waits', async () => {
    activate(waiting('10s'));
    const reply = call();
    approve(await pendingHold());
    expect(await reply).toEqual({ result: (ok as { result: object }).result });
    expect(send).toHaveBeenCalledOnce();
  });

  it('waits as long as the policy says, and tells the client', async () => {
    activate(waiting('1s'));
    let clock = 0;
    const onHeld = vi.fn();
    // Each look at the clock is 5 seconds after the last.
    const monotonic = () => (clock += 5_000);
    const started = performance.now();
    await call('remove', {}, { onHeld });
    expect(performance.now() - started).toBeGreaterThanOrEqual(990);
    expect(onHeld).not.toHaveBeenCalled();
    activate(waiting('200s'));
    await call('remove', { id: 'b' }, { onHeld }, newEngine({ monotonic }));
    expect(onHeld.mock.calls.length).toBeGreaterThan(5);
  });

  it('is a read too, when its rule says ask', async () => {
    approve(holdIn(await call('peek')));
    await call('peek');
    expect(send).toHaveBeenCalledOnce();
    expect(bodies('intent')).toEqual([
      expect.objectContaining({ effect: 'read' }),
    ]);
  });

  it('is asked about by default when the policy says so', async () => {
    definitions.set('extra', digestOf('extra'));
    activate({ ...policy, defaults: { holdWait: '0s', undeclared: 'ask' } });
    await call('extra');
    expect(bodies('hold')).toEqual([
      expect.objectContaining({
        ruleId: 'defaults.undeclared',
        reason: 'the policy does not name this tool, and its default says ask',
      }),
    ]);
  });

  it('is only recorded in observe mode', async () => {
    activate({ ...policy, mode: 'observe' });
    await call();
    expect(send).toHaveBeenCalledOnce();
    expect(bodies('hold')).toEqual([]);
    expect(bodies('intent')).toEqual([
      expect.objectContaining({ decision: 'ask' }),
    ]);
  });

  it('is refused when it cannot be shown in full', async () => {
    const reply = await call('remove', { text: 'x'.repeat(9_000) });
    expect(textOf(reply)).toContain('(rule builtin.unshowable)');
    expect(bodies('hold', 'refusal')).toEqual([
      expect.objectContaining({ reason: 'unshowable' }),
    ]);
    expect(ledger.all('SELECT part FROM payloads')).toEqual([
      { part: 'arguments' },
    ]);
  });
});

describe('an approval is for one request only', () => {
  it.each<[string, string, object]>([
    ['another argument', 'remove', { id: 'b' }],
    ['one argument more', 'remove', { id: 'a', force: true }],
    ['another tool', 'undo', { id: 'a' }],
  ])('and not for %s', async (_, tool, args) => {
    const holdId = holdIn(await call());
    approve(holdId);
    expect(holdIn(await call(tool, args))).not.toBe(holdId);
    expect(send).not.toHaveBeenCalled();
    await call();
    expect(send).toHaveBeenCalledOnce();
  });

  it('also when both have the same identity fields', async () => {
    const holdId = holdIn(await call('tag', { id: 'a', name: 'x' }));
    approve(holdId);
    expect(holdIn(await call('tag', { id: 'a', name: 'y' }))).not.toBe(holdId);
    expect(send).not.toHaveBeenCalled();
    expect(ledger.all('SELECT DISTINCT intent_key FROM actions')).toHaveLength(
      1,
    );
  });

  it('and not for another identity', async () => {
    const holdId = holdIn(await call());
    approve(holdId);
    activate({ ...policy, identity: 'other-agent' });
    expect(holdIn(await call())).not.toBe(holdId);
    expect(send).not.toHaveBeenCalled();
  });

  it('whatever the order of the keys', async () => {
    approve(holdIn(await call('remove', { a: 1, b: 2 })));
    await call('remove', { b: 2, a: 1 });
    expect(send).toHaveBeenCalledOnce();
  });
});

describe('a hold that ends', () => {
  it('by a refusal of the approver', async () => {
    activate(waiting('10s'));
    const reply = call();
    const holdId = await pendingHold();
    expect(answer(holdId, 'deny')).toEqual({ recorded: true });
    expect(textOf(await reply)).toBe(
      `This call was declined by an approver (hold ${holdId}). It has not run.`,
    );
    expect(ledger.get('SELECT state FROM actions')).toEqual({
      state: 'declined',
    });
    expect(send).not.toHaveBeenCalled();
  });

  it('because nobody answered while the client waited', async () => {
    activate(waiting('10s'));
    const reply = call();
    const holdId = await pendingHold();
    now = T0 + TTL;
    expect(textOf(await reply)).toBe(
      `The hold of this call has expired (hold ${holdId}). It has not run. Calling again starts a new request.`,
    );
    expect(bodies('void')).toEqual([
      expect.objectContaining({ holdId, cause: 'expired' }),
    ]);
  });

  it('because the approval was used too late, and by one millisecond not', async () => {
    const holdId = holdIn(await call());
    approve(holdId);
    now = T0 + TTL;
    expect(holdIn(await call())).not.toBe(holdId);
    expect(send).not.toHaveBeenCalled();
    expect(bodies('void')).toEqual([
      expect.objectContaining({ holdId, cause: 'expired' }),
    ]);

    approve(newestHold()['hold_id'] as string);
    now += TTL - 1;
    await call();
    expect(send).toHaveBeenCalledOnce();
  });

  it('with any later transaction, when nobody came back', async () => {
    approve(holdIn(await call()));
    now = T0 + TTL;
    newEngine().start(undefined);
    expect(newestHold()['state']).toBe('expired');
    expect(ledger.get('SELECT state FROM actions')).toEqual({
      state: 'expired',
    });
    expect(send).not.toHaveBeenCalled();
  });

  it('because it expires while the tools are listed again', async () => {
    const holdId = holdIn(await call());
    approve(holdId);
    onList = () => (now = T0 + TTL);
    expect(textOf(await call())).toContain(`has expired (hold ${holdId})`);
    expect(send).not.toHaveBeenCalled();
  });

  it.each([
    ['before the next call', false],
    ['while the tools are listed again', true],
  ])('because the definition changed %s', async (_, late) => {
    const holdId = holdIn(await call());
    approve(holdId);
    const change = () => void definitions.set('remove', digestOf('changed'));
    if (late) onList = change;
    else change();
    const reply = await call();
    expect(send).not.toHaveBeenCalled();
    expect(bodies('void')).toEqual([
      expect.objectContaining({ holdId, cause: 'definition-changed' }),
    ]);
    // What changed has to be shown to somebody first.
    expect(holdIn(reply)).toBe(newestHold()['hold_id']);
    approve(holdIn(reply));
    await call();
    expect(send).toHaveBeenCalledOnce();
  });

  it('because the upstream took the tool away', async () => {
    const holdId = holdIn(await call());
    approve(holdId);
    onList = () => void definitions.delete('remove');
    expect(textOf(await call())).toContain('builtin.unknown-tool');
    expect(bodies('void')).toEqual([
      expect.objectContaining({ holdId, cause: 'definition-changed' }),
    ]);
    expect(send).not.toHaveBeenCalled();
  });

  it.each<[string, Policy['tools'], string, number]>([
    ['asks', policy.tools, 'is held', 0],
    ['denies', {}, 'refused by policy', 0],
    ['allows', { remove: { effect: 'change', decision: 'allow' } }, 'done', 1],
  ])(
    'because a new policy %s, approved or not',
    async (_, tools, said, times) => {
      const holdId = holdIn(await call());
      approve(holdId);
      const pending = holdIn(await call('undo'));
      // The approved one ends when a call next tries to use it.
      activate({ ...policy, tools: tools!, upstream: 'infra', note: 'new' });
      expect(bodies('void')).toEqual([
        expect.objectContaining({ holdId: pending, cause: 'policy-changed' }),
      ]);
      expect(textOf(await call())).toContain(said);
      expect(send).toHaveBeenCalledTimes(times);
      expect(bodies('void').at(-1)).toMatchObject({
        holdId,
        cause: 'policy-changed',
      });
      for (const intent of bodies('intent')) {
        expect(intent).not.toHaveProperty('holdId');
      }
    },
  );

  it('by a new policy while the client waits, which is asked again', async () => {
    activate(waiting('10s'));
    const reply = call();
    const holdId = await pendingHold();
    activate({ ...waiting('10s'), note: 'new' });
    const next = await pendingHold();
    expect(next).not.toBe(holdId);
    approve(next);
    expect(textOf(await reply)).toBe('done');
    expect(send).toHaveBeenCalledOnce();
  });
});

describe('a client that is not there any more', () => {
  it('leaves the hold for the next identical call', async () => {
    activate(waiting('10s'));
    const client = new AbortController();
    const reply = call('remove', { id: 'a' }, client);
    const holdId = await pendingHold();
    client.abort();
    await reply;
    expect(newestHold()['state']).toBe('pending');
    approve(holdId);
    await new Promise((resolve) => setTimeout(resolve, 250));
    expect(send).not.toHaveBeenCalled();
    await call();
    expect(send).toHaveBeenCalledOnce();
  });

  it('gets nothing sent, also when it leaves after the approval', async () => {
    approve(holdIn(await call()));
    const client = new AbortController();
    onList = () => client.abort();
    await call('remove', { id: 'a' }, client);
    expect(send).not.toHaveBeenCalled();
    expect(newestHold()['state']).toBe('approved');
  });

  it('gets nothing recorded when it left before the call began', async () => {
    const signal = AbortSignal.abort();
    for (const tool of ['open', 'remove']) await call(tool, {}, { signal });
    expect(send).not.toHaveBeenCalled();
    expect(bodies('hold', 'intent', 'refusal')).toEqual([]);
  });
});

it('sends nothing when the tools cannot be listed again', async () => {
  approve(holdIn(await call()));
  onList = () => {
    throw new Error('MARK');
  };
  const reply = await call();
  expect(textOf(reply)).toContain('was not sent');
  expect(textOf(reply)).not.toContain('MARK');
  expect(send).not.toHaveBeenCalled();
  onList = () => {};
  await call();
  expect(send).toHaveBeenCalledOnce();
});

it('keeps an approval that low space kept from being used', async () => {
  const holdId = holdIn(await call());
  approve(holdId);
  const full = openLedger({
    stateDir,
    keys,
    now: () => now,
    reserveBytes: Number.MAX_SAFE_INTEGER,
  });
  ledgers.push(full);
  await call('remove', { id: 'a' }, {}, newEngine({ ledger: full }));
  expect(send).not.toHaveBeenCalled();
  const [refusal] = bodies('refusal');
  expect(refusal).toMatchObject({ reason: 'low-space', holdId });
  expect(refusal!['actionId']).not.toBe(newestHold()['action_id']);
  await call();
  expect(send).toHaveBeenCalledOnce();
});

describe('two requests for the same call', () => {
  it('share one hold, and one approval sends one of them', async () => {
    activate(waiting('10s'));
    let done!: (observation: Observation) => void;
    send.mockReturnValueOnce(new Promise((resolve) => (done = resolve)));
    const replies = [call(), call()];
    approve(await pendingHold());
    const other = await Promise.race(replies);
    expect(textOf(other)).toContain('(rule builtin.in-progress)');
    done(ok);
    const texts = (await Promise.all(replies)).map(textOf);
    expect(texts.filter((text) => text.startsWith('done'))).toHaveLength(1);
    expect(send).toHaveBeenCalledOnce();
    expect(bodies('hold')).toHaveLength(1);
  });

  it('says so when the approval is gone and the other call is over', async () => {
    activate(waiting('10s'));
    const reply = call();
    const holdId = await pendingHold();
    // Both see the approval, and this one is quicker.
    onList = () => {
      onList = () => {};
      ledger.transaction((tx) => {
        tx.run("UPDATE holds SET state = 'consumed'");
        tx.run("UPDATE actions SET state = 'succeeded'");
      });
    };
    approve(holdId);
    expect(textOf(await reply)).toBe(
      `The approval for this call was used by an identical call (hold ${holdId}). This call has not run. Calling again starts a new request.`,
    );
    expect(send).not.toHaveBeenCalled();
  });
});

it('caps what one identity may have pending, and not for recovery', async () => {
  for (let i = 0; i < 5; i++) await call('remove', { id: i });
  const sixth = await call('remove', { id: 5 });
  expect(textOf(sixth)).toContain('(rule builtin.too-many-pending)');
  expect(bodies('refusal')).toEqual([
    expect.objectContaining({ reason: 'too-many-pending' }),
  ]);
  expect(textOf(await call('undo'))).toContain('is held');
  // A call joins its hold whatever the number of others.
  expect(holdIn(await call('remove', { id: 0 }))).toBeDefined();
  const [first] = bodies('hold');
  approve(first!['holdId'] as string);
  approve(newestHold()['hold_id'] as string);
  expect(textOf(await call('remove', { id: 5 }))).toContain('is held');
});

it('names no way to approve in any reply', async () => {
  activate(waiting('10s'));
  const replies: Reply[] = [];
  const declined = call();
  answer(await pendingHold(), 'deny');
  replies.push(await declined);
  const expired = call();
  await pendingHold();
  now += TTL;
  replies.push(await expired);
  activate(policy);
  replies.push(await call(), await call());
  for (let i = 0; i < 5; i++) replies.push(await call('remove', { i }));
  replies.push(await call('remove', { text: 'x'.repeat(9_000) }));
  expect(new Set(replies.map(textOf)).size).toBeGreaterThan(6);
  expect(JSON.stringify(replies)).not.toMatch(
    /mcpose-hold|https?:|\/v1|localhost|127\.0|policy\.json|\/tmp|dana|erin|token|\bactivate\b|command/i,
  );
});

it('sends nothing when its approval turns out to be used', async () => {
  const holdId = holdIn(await call());
  approve(holdId);
  const real = connect();
  const broken = vi.fn<(error: Error) => void>();
  const engine = newEngine({
    stop: broken,
    ledger: {
      id: real.id,
      get: (...query) => real.get(...query),
      all: (...query) => real.all(...query),
      read: (from) => real.read(from),
      close: () => {},
      transaction: (fn) =>
        real.transaction((tx) =>
          fn({
            actionKey: (id) => tx.actionKey(id),
            append: (input) => tx.append(input),
            get: (...query) => tx.get(...query),
            all: (...query) => tx.all(...query),
            putPayload: (...payload) => tx.putPayload(...payload),
            setMeta: (...entry) => tx.setMeta(...entry),
            run(sql, ...values) {
              if (sql.includes("state = 'consumed'")) tx.run(sql, ...values);
              return tx.run(sql, ...values);
            },
          }),
        ),
    },
  });
  const reply = await call('remove', { id: 'a' }, undefined, engine);
  expect(textOf(reply)).toContain('could not be recorded');
  expect(broken).toHaveBeenCalledWith(
    expect.objectContaining({ message: 'the approval was used already' }),
  );
  expect(send).not.toHaveBeenCalled();
  expect(bodies('intent')).toEqual([]);
  expect(newestHold()['state']).toBe('approved');
});

describe('an answer', () => {
  let other: Reply;
  const user: Approver = { channel: 'same-user', user: 'amir' };
  const erin: Approver = { channel: 'separate-principal', id: 'erin' };
  const optIn: Policy = {
    ...policy,
    approval: { sameUser: 'allow-agent-may-approve-itself' },
  };

  it.each<[string, string, Approver, string, Policy?]>([
    [
      'someone the policy does not list',
      'remove',
      { channel: 'separate-principal', id: 'eve' },
      'no such approver',
    ],
    [
      'the agent itself',
      'remove',
      { channel: 'separate-principal', id: 'ops-agent' },
      'no such approver',
      // The loader refuses this policy, and the answer must not rest on that.
      { ...policy, approvers: { 'ops-agent': { tokenSha256: digestOf('x') } } },
    ],
    ['an approver of other tools', 'pay', dana, 'may not answer for this tool'],
    ['the same user', 'remove', user, 'does not accept'],
    ['the same user, for named approvers', 'pay', user, 'none of them', optIn],
  ])('by %s is not recorded', async (_, tool, approver, why, next) => {
    if (next) activate(next);
    const holdId = holdIn(await call(tool));
    expect(answer(holdId, 'approve', approver)).toEqual({
      refused: expect.stringContaining(why) as string,
    });
    expect(bodies('approval')).toEqual([]);
    expect(newestHold()['state']).toBe('pending');
    await call(tool);
    expect(send).not.toHaveBeenCalled();
  });

  it.each<[string, string, Approver, string, Policy?]>([
    ['the approver that the rule names', 'pay', erin, 'erin'],
    ['the same user with the opt-in', 'remove', user, 'os:amir', optIn],
    ['the same user for a read', 'peek', user, 'os:amir'],
  ])('by %s counts', async (_, tool, approver, name, next) => {
    if (next) activate(next);
    const holdId = holdIn(await call(tool));
    expect(answer(holdId, 'approve', approver)).toEqual({ recorded: true });
    expect(bodies('approval')).toEqual([
      expect.objectContaining({
        holdId,
        decision: 'approve',
        approver: name,
        channel: approver.channel,
      }),
    ]);
    expect(newestHold()).toMatchObject({
      approver: name,
      channel: approver.channel,
      decided_at: now,
    });
    await call(tool);
    expect(send).toHaveBeenCalledOnce();
  });

  it('can be a no from the same user, whatever the policy says', async () => {
    const holdId = holdIn(await call('pay'));
    expect(answer(holdId, 'deny', user)).toEqual({ recorded: true });
    expect(newestHold()['state']).toBe('declined');
  });

  it.each([
    ['of another hold', () => digestShown(ledger, holdIn(other))],
    ['that is none', () => ''],
    ['with something appended', (own: string) => `${own} `],
  ])('with a digest %s is not recorded', async (_, digest) => {
    other = await call('undo');
    const holdId = holdIn(await call());
    const shown = digest(digestShown(ledger, holdId));
    for (const decision of ['approve', 'deny'] as const) {
      expect(answer(holdId, decision, dana, shown)).toEqual({
        refused: 'the answer is about another call than this hold is for',
      });
    }
    expect(bodies('approval')).toEqual([]);
    expect(newestHold()['state']).toBe('pending');
  });

  it('without a digest is only a no', async () => {
    const holdId = holdIn(await call());
    const blind = { holdId, approver: dana };
    const yes = { ...blind, decision: 'approve' } as Answer;
    expect(answerHold(ledger, file, yes, () => now)).toEqual({
      refused: 'the answer is about another call than this hold is for',
    });
    expect(bodies('approval')).toEqual([]);
    const no = { ...blind, decision: 'deny' } as const;
    expect(answerHold(ledger, file, no, () => now)).toEqual({ recorded: true });
    expect(newestHold()['state']).toBe('declined');
  });

  it('would be refused for the reason that is given before it', async () => {
    const objection = (holdId: string, approver: Approver) =>
      objectionTo(ledger, file, { holdId, decision: 'approve', approver }, now);
    expect(objection('H-0000-0000-0000', dana)).toBe('there is no such hold');
    const holdId = holdIn(await call('pay'));
    expect(objection(holdId, erin)).toBeUndefined();
    expect(objection(holdId, dana)).toContain('may not answer for this tool');
    // No transaction has ended the hold yet.
    now += TTL - 1;
    expect(objection(holdId, erin)).toBeUndefined();
    now += 1;
    expect(objection(holdId, erin)).toBe('this hold is expired already');
  });

  it('is open to the approvers of the call, also when it has ended', async () => {
    const holdId = holdIn(await call('pay'));
    answer(holdId, 'deny', erin);
    expect(mayAnswerHold(ledger, file, 'erin', holdId)).toBe(true);
    expect(mayAnswerHold(ledger, file, 'dana', holdId)).toBe(false);
    expect(mayAnswerHold(ledger, file, 'erin', 'H-0000-0000-0000')).toBe(false);
  });

  it('can be a no to every call, of one identity or of all', async () => {
    activate({ ...policy, identity: 'other-agent' });
    approve(holdIn(await call()));
    const first = holdIn(await call('undo'));
    const deny = (identity?: string) =>
      denyAllHolds(ledger, file, { approver: user, identity }, () => now);
    expect(deny('ops-agent')).toEqual([]);
    expect(deny('other-agent')).toEqual([first]);
    expect(deny()).toEqual([]);
    const second = holdIn(await call('undo'));
    expect(deny()).toEqual([second]);
  });

  it('is given once, and only to a hold that is pending', async () => {
    expect(answer('H-0000-0000-0000')).toEqual({
      refused: 'there is no such hold',
    });
    const holdId = holdIn(await call());
    approve(holdId);
    for (const decision of ['approve', 'deny'] as const) {
      expect(answer(holdId, decision)).toEqual({
        refused: 'this hold is approved already',
      });
    }
    const late = holdIn(await call('undo'));
    now += TTL;
    expect(answer(late)).toEqual({ refused: 'this hold is expired already' });
    expect(bodies('void')).toHaveLength(2);
  });

  it('is not taken under a policy that is not the active one', async () => {
    const holdId = holdIn(await call());
    file = { ...policy, approvers: { eve: { tokenSha256: digestOf('eve') } } };
    expect(() =>
      answer(holdId, 'approve', { channel: 'separate-principal', id: 'eve' }),
    ).toThrow('active');
    expect(newestHold()['state']).toBe('pending');
  });
});

describe('what an approver is shown', () => {
  const euro = { arg: '/amount', unit: 'EUR', decimals: 2 };
  const max = { window: '24h', max: '100' } as const;
  const limited: Policy = {
    ...policy,
    tools: {
      tag: {
        ...ask,
        identityFields: ['/id'],
        limits: ['spend', 'calls', 'twice'],
      },
      undo: ask,
    },
    limits: {
      spend: { quantity: euro, scope: { arg: '/customer' }, ...max },
      calls: { quantity: { count: true }, scope: { identity: true }, ...max },
      twice: { quantity: euro, scope: { identity: true }, ...max },
    },
  };
  /** As somebody does who can write the file. */
  const outside = (sql: string) => {
    const db = new DatabaseSync(join(stateDir, 'ledger.db'));
    db.exec(sql);
    db.close();
  };

  it('names the fields that make the call and its amounts', async () => {
    activate(limited);
    const args = { id: 'a', amount: '9.50', customer: 'c', note: 'x' };
    const { summary } = shownCall(ledger, holdIn(await call('tag', args)));
    expect(summary).toMatch(
      /^fields {6}\/id {2}"a"\n {12}\/amount {2}"9\.50"\narguments/m,
    );
    const other = shownCall(ledger, holdIn(await call('undo', args)));
    expect(other.summary).toMatch(/^fields {6}none$/m);
  });

  it('is the call that the hold is for', async () => {
    const holdId = holdIn(await call());
    expect(shownCall(ledger, holdId)).toEqual({
      summary: expect.stringContaining(holdId) as string,
      authorizationDigest: bodies('hold')[0]!['authorizationDigest'],
    });
  });

  const summaryTo = (body: string) =>
    `UPDATE payloads SET body = ${body} WHERE part = 'summary'`;
  it.each([
    ['the summary was changed', summaryTo("replace(body, 'remove', 'rename')")],
    ['the summary is no text', summaryTo("'{}'")],
    ['the summary is no JSON', summaryTo("'{'")],
    ['the summary is gone', "DELETE FROM payloads WHERE part = 'summary'"],
    ['the key is gone', 'DELETE FROM action_keys'],
    [
      'the digest was changed',
      `UPDATE holds SET authorization_digest = '${digestOf('x')}'`,
    ],
  ])('is nothing when %s', async (_, sql) => {
    const holdId = holdIn(await call());
    outside(`CREATE TABLE p AS SELECT * FROM payloads;
      CREATE TABLE k AS SELECT * FROM action_keys; ${sql}`);
    expect(() => shownCall(ledger, holdId)).toThrow('is not shown');
    // The payloads are checked after each test.
    outside(`DELETE FROM payloads; DELETE FROM action_keys;
      INSERT INTO payloads SELECT * FROM p; DROP TABLE p;
      INSERT INTO action_keys SELECT * FROM k; DROP TABLE k`);
  });

  it('is nothing for a hold that is not there', () => {
    expect(() => shownCall(ledger, 'H-0000-0000-0000')).toThrow('is not shown');
  });

  it('says whether the client still waits', async () => {
    activate(waiting('10s'));
    const client = new AbortController();
    const reply = call('remove', { id: 'a' }, { signal: client.signal });
    const holdId = await pendingHold();
    const identity = { iss: 'local', sub: 'ops-agent' };
    const open = { holdId, tool: 'remove', state: 'pending', identity };
    expect(openHolds(ledger, now)).toEqual([
      expect.objectContaining({ ...open, clientWaiting: true }),
    ]);
    expect(openHolds(ledger, now + 10_001)).toEqual([
      expect.objectContaining({ ...open, clientWaiting: false }),
    ]);
    expect(openHolds(ledger, now + TTL)).toEqual([]);
    client.abort();
    await reply;
    approve(holdId);
    expect(openHolds(ledger, now)).toEqual([
      expect.objectContaining({ state: 'approved', clientWaiting: false }),
    ]);
  });
});
