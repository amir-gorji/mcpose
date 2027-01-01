import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import fc from 'fast-check';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { canonicalJson } from '../canonical.js';
import {
  Engine,
  type EngineOptions,
  type Observation,
  type Send,
} from '../engine/engine.js';
import type { Keys } from '../keys.js';
import {
  createLedger,
  type Ledger,
  LedgerBusy,
  LedgerFatal,
  openLedger,
} from '../ledger/store.js';
import { activatePolicy } from '../policy/activate.js';
import { policyDigest } from '../policy/load.js';
import { type Policy, PolicyError } from '../policy/schema.js';
import { digestOf, newKeys } from './ledger.helpers.js';

let stateDir: string;
let keys: Keys;
let ledger: Ledger;
let now: number;
let monotonic: number;
let definitions: Map<string, string>;
let stop: ReturnType<typeof vi.fn<(error: Error) => void>>;
let diagnose: ReturnType<typeof vi.fn<(text: string) => void>>;

const policy: Policy = {
  version: 1,
  mode: 'enforce',
  identity: 'ops-agent',
  upstream: 'infra',
  // A repeat is what most tests here send, and repeats.test.ts is about them.
  defaults: { upstreamTimeout: '30s', repeatWindow: 0 },
  tools: {
    look: { effect: 'read', decision: 'allow' },
    peek: { effect: 'read', decision: 'deny' },
    remove: { effect: 'change', decision: 'allow' },
    drop: { effect: 'change', decision: 'deny' },
    undo: { effect: 'change', decision: 'allow', recovery: true },
  },
};
const closing = (tool: string): Policy => ({
  ...policy,
  tools: { ...policy.tools, [tool]: { effect: 'change', decision: 'deny' } },
});

beforeEach(() => {
  stateDir = mkdtempSync(join(tmpdir(), 'mcpose-hold-enforce-'));
  keys = newKeys(stateDir);
  now = Date.parse('2027-01-18T10:00:00.000Z');
  monotonic = 0;
  definitions = new Map(
    [...Object.keys(policy.tools!), 'extra'].map((t) => [t, digestOf(t)]),
  );
  stop = vi.fn();
  diagnose = vi.fn();
  createLedger({ stateDir, keys, now: () => now }).close();
  ledger = openLedger({ stateDir, keys, now: () => now });
  activatePolicy(policy, ledger, 'os:test');
});
afterEach(() => {
  ledger.close();
  rmSync(stateDir, { recursive: true, force: true });
});

const newEngine = (more: Partial<EngineOptions> = {}) =>
  new Engine({
    policy,
    reload: () => policy,
    tools: {
      has: (tool) => definitions.has(tool),
      definitionDigest: (tool) => definitions.get(tool) ?? digestOf(''),
      description: () => undefined,
      listTools: () => Promise.resolve([]),
    },
    ledger,
    keys,
    packageVersion: '0.0.0',
    stop,
    diagnose,
    now: () => now,
    monotonic: () => monotonic,
    ...more,
  });

const ok: Observation = { seen: 'result', result: { content: [] } };
const newSend = () => vi.fn<Send>(() => Promise.resolve(ok));
const call = (tool: string, args: unknown = {}) => ({ tool, arguments: args });
const bodies = (...kinds: string[]) =>
  [...ledger.read()]
    .map(({ body }) => body)
    .filter(({ kind }) => kinds.includes(kind as string));

/** The ledger with something that happens just before each transaction. */
const before = (act: () => void): Ledger => ({
  id: ledger.id,
  get: (...query) => ledger.get(...query),
  all: (...query) => ledger.all(...query),
  read: (from) => ledger.read(from),
  close: () => ledger.close(),
  transaction(fn) {
    act();
    return ledger.transaction(fn);
  },
});
/** Once only, however often it is called. */
const once = (act: () => void) => {
  let done = false;
  return () => {
    if (done) return;
    done = true;
    act();
  };
};

describe('a refused call is not sent and has one record', () => {
  it.each<[string, string, object, string, string]>([
    ['denied', 'drop', call('drop'), 'tools.drop', 'policy'],
    ['a denied read', 'peek', call('peek'), 'tools.peek', 'policy'],
    [
      'to a tool that the policy does not name',
      'extra',
      call('extra'),
      'defaults.undeclared',
      'policy',
    ],
    [
      'to a tool that the upstream does not list',
      'missing',
      call('missing'),
      'builtin.unknown-tool',
      'unknown-tool',
    ],
    ...[['a'], 'a', 1, null, true].map(
      (args): [string, string, object, string, string] => [
        `with the arguments ${JSON.stringify(args)}`,
        'remove',
        call('remove', args),
        'builtin.malformed',
        'malformed',
      ],
    ),
    [
      'a read with arguments that are a list',
      'look',
      call('look', []),
      'builtin.malformed',
      'malformed',
    ],
    [
      'with parameters that are not passed on',
      'remove',
      { ...call('remove'), hasMore: true },
      'builtin.malformed',
      'malformed',
    ],
  ])('%s', async (_, tool, proposal, ruleId, reason) => {
    const send = newSend();
    const reply = await newEngine().call(proposal as never, send);
    expect(send).not.toHaveBeenCalled();
    expect(bodies('refusal', 'intent', 'outcome', 'read')).toEqual([
      expect.objectContaining({
        kind: 'refusal',
        mode: 'enforce',
        tool,
        ruleId,
        reason,
        policyDigest: policyDigest(policy),
      }),
    ]);
    expect(reply).toMatchObject({ result: { isError: true } });
    expect(JSON.stringify(reply)).toContain(`(rule ${ruleId})`);
    expect(JSON.stringify(reply)).toContain('has not run.');
  });

  it('and says so in the words of the design', async () => {
    expect(await newEngine().call(call('drop'), newSend())).toEqual({
      result: {
        content: [
          {
            type: 'text',
            text: 'This call was refused by policy (rule tools.drop). It has not run.',
          },
        ],
        isError: true,
      },
    });
  });

  it('but a read may have parameters that are not passed on', async () => {
    const send = newSend();
    await newEngine().call({ ...call('look'), hasMore: true }, send);
    expect(send).toHaveBeenCalledOnce();
  });

  it('when free space is low', async () => {
    ledger.close();
    ledger = openLedger({
      stateDir,
      keys,
      now: () => now,
      reserveBytes: Number.MAX_SAFE_INTEGER,
    });
    const send = newSend();
    await newEngine().call(call('remove'), send);
    expect(send).not.toHaveBeenCalled();
    expect(bodies('refusal', 'intent')).toEqual([
      expect.objectContaining({ reason: 'low-space' }),
    ]);
    expect(stop).not.toHaveBeenCalled();
  });
});

it('offers every tool that is open and no other', () => {
  const tools = [...definitions.keys()].map((name) => ({ name }));
  expect(
    newEngine()
      .offered(tools)
      .map(({ name }) => name),
  ).toEqual(['look', 'remove', 'undo']);
});

it('lets a call pass in observe mode that it would refuse', async () => {
  const observing: Policy = { ...policy, mode: 'observe' };
  activatePolicy(observing, ledger, 'os:test');
  const engine = newEngine({ policy: observing });
  const send = newSend();
  for (const proposal of [
    call('drop'),
    call('missing'),
    { ...call('remove', ['a']), hasMore: true },
  ]) {
    await engine.call(proposal, send);
  }
  expect(send).toHaveBeenCalledTimes(3);
  expect(send).toHaveBeenLastCalledWith(
    expect.objectContaining({ arguments: ['a'] }),
  );
  expect(bodies('intent').map(({ decision }) => decision)).toEqual([
    'deny',
    'deny',
    'allow',
  ]);
  for (const intent of bodies('intent')) {
    expect(intent).not.toHaveProperty('authorizationDigest');
  }
  expect(bodies('refusal')).toEqual([]);
  expect(engine.offered([{ name: 'drop' }])).toHaveLength(1);
});

describe('a gate that changes between the decision and the commit', () => {
  it('is the policy: the call is decided again, and refused', async () => {
    const next = closing('remove');
    const reload = vi.fn(() => next);
    const engine = newEngine({
      reload,
      ledger: before(once(() => activatePolicy(next, ledger, 'os:test'))),
    });
    const send = newSend();
    await engine.call(call('remove'), send);
    expect(reload).toHaveBeenCalledOnce();
    expect(send).not.toHaveBeenCalled();
    expect(bodies('intent', 'refusal')).toEqual([
      expect.objectContaining({
        kind: 'refusal',
        policyDigest: policyDigest(next),
      }),
    ]);
  });

  it('is the definition: the call is decided again, and sent once', async () => {
    const engine = newEngine({
      ledger: before(once(() => definitions.set('remove', digestOf('new')))),
    });
    const send = newSend();
    await engine.call(call('remove'), send);
    expect(send).toHaveBeenCalledOnce();
    expect(bodies('intent')).toEqual([
      expect.objectContaining({ definitionDigest: digestOf('new') }),
    ]);
  });

  it('is the tool itself, which the upstream took away', async () => {
    const engine = newEngine({
      ledger: before(once(() => definitions.delete('remove'))),
    });
    const send = newSend();
    await engine.call(call('remove'), send);
    expect(send).not.toHaveBeenCalled();
    expect(bodies('refusal')).toEqual([
      expect.objectContaining({ reason: 'unknown-tool' }),
    ]);
  });

  it('changes again each time: the call is not sent', async () => {
    let version = 0;
    const engine = newEngine({
      ledger: before(() => definitions.set('remove', digestOf(`${version++}`))),
    });
    const send = newSend();
    const reply = await engine.call(call('remove'), send);
    expect(send).not.toHaveBeenCalled();
    expect(JSON.stringify(reply)).toContain('was not sent');
    expect(version).toBe(2);
  });
});

describe('a policy that another process activated', () => {
  it.each([
    ['closes a read before it is sent', 'look', 0],
    ['leaves the others open', 'undo', 1],
  ])('%s', async (_, tool, times) => {
    const next = closing('look');
    const engine = newEngine({ reload: () => next });
    activatePolicy(next, ledger, 'os:test');
    const send = newSend();
    await engine.call(call(tool), send);
    expect(send).toHaveBeenCalledTimes(times);
    expect(engine.offered([{ name: 'look' }])).toEqual([]);
  });

  it('sends nothing when its file cannot be read or is another one', async () => {
    activatePolicy(closing('drop'), ledger, 'os:test');
    activatePolicy(closing('look'), ledger, 'os:test');
    for (const reload of [
      () => policy,
      (): Policy => {
        throw new PolicyError('cannot read /state/policy.json');
      },
    ]) {
      const engine = newEngine({ reload });
      const send = newSend();
      for (const tool of ['look', 'remove']) {
        const reply = JSON.stringify(await engine.call(call(tool), send));
        expect(reply).toContain('was not sent');
        expect(reply).not.toMatch(/policy\.json|activate|\/state/);
      }
      expect(send).not.toHaveBeenCalled();
      expect(() => engine.offered([{ name: 'look' }])).toThrow(
        /^The tools cannot be listed now\.$/,
      );
    }
    expect(diagnose).toHaveBeenCalledWith(
      expect.stringContaining('policy.json'),
    );
    expect(stop).not.toHaveBeenCalled();
  });
});

describe('the time between the commit and the send', () => {
  /** Time that passes after the first transaction has ended. */
  const pausing = (pause: () => void): Ledger => {
    const wrapped = before(() => {});
    return {
      ...wrapped,
      transaction(fn) {
        const result = ledger.transaction(fn);
        pause();
        return result;
      },
    };
  };

  it.each([
    ['2 seconds on the clock that nobody can set', () => (monotonic += 2_001)],
    ['the deadline of the call', () => (now += 35_001)],
  ])('is over %s: the call is not sent', async (_, pass) => {
    const engine = newEngine({ ledger: pausing(once(pass)) });
    const send = newSend();
    const reply = await engine.call(call('remove'), send);
    expect(send).not.toHaveBeenCalled();
    expect(JSON.stringify(reply)).toContain('was not sent');
    expect(bodies('outcome')).toEqual([
      expect.objectContaining({ outcome: 'not-sent' }),
    ]);
    // It is over, so the same call is free to come again.
    await engine.call(call('remove'), send);
    expect(send).toHaveBeenCalledOnce();
  });

  it('is over while the connection is made ready: nothing is written', async () => {
    const written = vi.fn();
    const reply = await newEngine().call(call('remove'), async ({ isLate }) => {
      expect(isLate()).toBe(false);
      await Promise.resolve();
      monotonic += 2_001;
      if (isLate()) return { seen: 'too-late' };
      written();
      return ok;
    });
    expect(written).not.toHaveBeenCalled();
    expect(JSON.stringify(reply)).toContain('was not sent');
    expect(bodies('outcome')).toEqual([
      expect.objectContaining({ outcome: 'not-sent' }),
    ]);
  });

  it('is short enough up to 2 seconds, whatever the other clock does', async () => {
    const engine = newEngine({
      ledger: pausing(
        once(() => {
          monotonic += 2_000;
          now -= 86_400_000;
        }),
      ),
    });
    const send = newSend();
    await engine.call(call('remove'), send);
    expect(send).toHaveBeenCalledOnce();
  });

  it('frees what the call had reserved', async () => {
    const engine = newEngine({
      ledger: pausing(
        once(() => {
          monotonic += 3_000;
          ledger.transaction((tx) =>
            tx.run(
              `INSERT INTO reservations (action_id, limit_id, scope_tag, amount,
                 decimals, committed_at)
               SELECT action_id, 'l', 't', '1', 0, 0 FROM actions`,
            ),
          );
        }),
      ),
    });
    await engine.call(call('remove'), newSend());
    expect(ledger.get('SELECT released FROM reservations')).toEqual({
      released: 1,
    });
  });

  it('was so long that another process settled the call', async () => {
    const engine = newEngine({
      ledger: pausing(
        once(() => {
          now += 35_001;
          newEngine().start(undefined);
        }),
      ),
    });
    const send = newSend();
    await engine.call(call('remove'), send);
    expect(send).not.toHaveBeenCalled();
    expect(bodies('outcome', 'late-answer', 'conflict')).toEqual([
      expect.objectContaining({ outcome: 'unknown', detail: 'deadline' }),
      expect.objectContaining({ kind: 'late-answer', observed: 'not-sent' }),
    ]);
  });
});

describe('an identical call while the first has no outcome', () => {
  it.each(['remove', 'undo'])('to %s is refused', async (tool) => {
    let answer!: (observation: Observation) => void;
    const first = newSend().mockReturnValueOnce(
      new Promise((resolve) => (answer = resolve)),
    );
    const pending = newEngine().call(call(tool, { a: 1, b: 2 }), first);
    const send = newSend();
    // Another process, and another order of the keys.
    const other = newEngine();
    const reply = await other.call(call(tool, { b: 2, a: 1 }), send);
    expect(send).not.toHaveBeenCalled();
    expect(JSON.stringify(reply)).toContain('builtin.in-progress');
    expect(bodies('refusal')).toEqual([
      expect.objectContaining({ reason: 'in-progress' }),
    ]);
    await other.call(call(tool, { a: 2, b: 2 }), send);
    expect(send).toHaveBeenCalledOnce();

    answer(ok);
    await pending;
    await other.call(call(tool, { a: 1, b: 2 }), send);
    expect(send).toHaveBeenCalledTimes(2);
  });
});

describe('what is sent', () => {
  it('is the stored form of the arguments, for any JSON object', async () => {
    const engine = newEngine();
    await fc.assert(
      fc.asyncProperty(
        fc.dictionary(fc.string(), fc.jsonValue()),
        async (args) => {
          // As they come from the wire.
          const given = JSON.parse(JSON.stringify(args)) as object;
          let sent: unknown;
          const reply = await engine.call(call('remove', given), (options) => {
            sent = options.arguments;
            return Promise.resolve(ok);
          });
          // It failed once with no known cause, and then the reply says why.
          expect(sent, JSON.stringify(reply)).toBeDefined();
          const { body } = ledger.get(
            `SELECT body FROM payloads WHERE part = 'arguments'
              ORDER BY rowid DESC LIMIT 1`,
          )!;
          expect(canonicalJson(JSON.parse(JSON.stringify(sent)))).toBe(body);
          expect(sent).toEqual(given);
        },
      ),
      { numRuns: 200 },
    );
  });

  it('cannot be changed by anyone who holds the request', async () => {
    const given = { list: [{ id: 'a' }] };
    const engine = newEngine({
      ledger: before(() => {
        given.list[0]!.id = 'b';
      }),
    });
    await engine.call(call('remove', given), (options) => {
      const sent = options.arguments as typeof given;
      expect(sent).toEqual({ list: [{ id: 'a' }] });
      expect(() => (sent.list[0]!.id = 'c')).toThrow(TypeError);
      expect(() => sent.list.push({ id: 'c' })).toThrow(TypeError);
      return Promise.resolve(ok);
    });
    expect(ledger.get('SELECT body FROM payloads')).toEqual({
      body: '{"list":[{"id":"a"}]}',
    });
  });
});

it('keeps the intent key over a new policy, and not the authorization', async () => {
  const next = closing('drop');
  const other: Policy = {
    ...next,
    defaults: { ...policy.defaults, upstreamTimeout: '31s' },
  };
  const engine = newEngine({ reload: () => other });
  const key = () => ledger.all('SELECT DISTINCT intent_key FROM actions');
  await engine.call(call('remove', { a: 1 }), newSend());
  const first = key();
  activatePolicy(other, ledger, 'os:test');
  await engine.call(call('remove', { a: 1 }), newSend());
  expect(first).toHaveLength(1);
  expect(key()).toEqual(first);
  const digests = bodies('intent').map((b) => b['authorizationDigest']);
  expect(new Set(digests).size).toBe(2);
  expect(digests[0]).toMatch(/^[0-9a-f]{64}$/);
});

it.each([
  ['is busy', () => new LedgerBusy('locked'), 0],
  ['has failed', () => new LedgerFatal('gone'), 1],
  ['has a defect', () => new TypeError('defect'), 1],
])('sends nothing when the ledger %s', async (_, error, stops) => {
  const engine = newEngine({
    ledger: before(() => {
      throw error();
    }),
  });
  const send = newSend();
  for (const tool of ['remove', 'drop']) {
    stop.mockClear();
    const reply = await engine.call(call(tool), send);
    expect(JSON.stringify(reply)).toContain('was not sent');
    expect(stop).toHaveBeenCalledTimes(stops);
  }
  expect(send).not.toHaveBeenCalled();
});
