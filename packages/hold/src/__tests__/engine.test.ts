import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  Engine,
  type EngineOptions,
  type Observation,
  type Proposal,
  type Send,
} from '../engine/engine.js';
import { intentKey } from '../engine/digests.js';
import type { Keys } from '../keys.js';
import {
  createLedger,
  type Ledger,
  LedgerBusy,
  type LedgerOptions,
  openLedger,
} from '../ledger/store.js';
import { activatePolicy } from '../policy/activate.js';
import type { Policy } from '../policy/schema.js';
import { digestOf, newKeys } from './ledger.helpers.js';

let stateDir: string;
let keys: Keys;
let ledger: Ledger;
let now: number;
let stop: ReturnType<typeof vi.fn<(error: Error) => void>>;

const policy: Policy = {
  version: 1,
  mode: 'observe',
  identity: 'ops-agent',
  upstream: 'infra',
  defaults: { upstreamTimeout: '30s' },
  tools: {
    look: { effect: 'read', decision: 'allow' },
    peek: { effect: 'read', decision: 'deny' },
    remove: { effect: 'change', decision: 'allow', identityFields: ['/id'] },
  },
};

beforeEach(() => {
  stateDir = mkdtempSync(join(tmpdir(), 'mcpose-hold-engine-'));
  keys = newKeys(stateDir);
  now = Date.parse('2027-01-18T10:00:00.000Z');
  stop = vi.fn();
  createLedger(options()).close();
  ledger = openLedger(options());
});

afterEach(() => {
  ledger.close();
  rmSync(stateDir, { recursive: true, force: true });
});

const options = (more: Partial<LedgerOptions> = {}): LedgerOptions => ({
  stateDir,
  keys,
  now: () => now,
  ...more,
});

const newEngine = (more: Partial<EngineOptions> = {}) => {
  activatePolicy(more.policy ?? policy, ledger, 'os:test');
  return new Engine({
    policy,
    reload: () => more.policy ?? policy,
    tools: {
      has: () => true,
      definitionDigest: digestOf,
      description: () => undefined,
      listTools: () => Promise.resolve([]),
    },
    ledger,
    keys,
    packageVersion: '0.0.0',
    stop,
    diagnose: () => {},
    now: () => now,
    ...more,
  });
};

const propose = (tool: string, args: Proposal['arguments'] = {}): Proposal => ({
  tool,
  arguments: args,
});

const seeing = (observation: Observation) =>
  vi.fn<Send>(() => Promise.resolve(observation));
const ok: Observation = {
  seen: 'result',
  result: { content: [{ type: 'text', text: 'done' }] },
};

const bodies = (kind: string) =>
  [...ledger.read()].map(({ body }) => body).filter((b) => b['kind'] === kind);

describe('a call with an intent', () => {
  it('is in the ledger, state and trail, when it is sent', async () => {
    const send = vi.fn<Send>(({ cancellable }) => {
      expect(cancellable).toBe(false);
      expect(bodies('intent')).toEqual([
        expect.objectContaining({ deadline: '2027-01-18T10:00:35.000Z' }),
      ]);
      expect(ledger.get('SELECT * FROM actions')).toMatchObject({
        state: 'committed',
        mode: 'observe',
        effect: 'change',
        committed_at: now,
        deadline: now + 35_000,
        settled_at: null,
      });
      return Promise.resolve(ok);
    });
    const reply = await newEngine().call(propose('remove', { id: 'a' }), send);
    expect(send).toHaveBeenCalledOnce();
    expect(reply).toEqual({ result: (ok as { result: object }).result });
    expect(ledger.get('SELECT * FROM actions')).toMatchObject({
      state: 'succeeded',
      settled_at: now,
    });
  });

  it('is also a read that the policy would not have allowed', async () => {
    await newEngine().call(propose('peek'), seeing(ok));
    expect(bodies('intent')).toEqual([
      expect.objectContaining({ effect: 'read', decision: 'deny' }),
    ]);
    expect(bodies('read')).toEqual([]);
  });

  it('is not sent when free space is below the reserve', async () => {
    ledger.close();
    ledger = openLedger(options({ reserveBytes: Number.MAX_SAFE_INTEGER }));
    const send = seeing(ok);
    expect(await newEngine().call(propose('remove'), send)).toMatchObject({
      result: { isError: true },
    });
    expect(send).not.toHaveBeenCalled();
    expect(stop).not.toHaveBeenCalled();
  });

  it('keeps its outcome when the ledger is busy for a while', async () => {
    let busy = 0;
    const send = vi.fn<Send>(() => {
      busy = 3;
      return Promise.resolve(ok);
    });
    const stubborn: Ledger = {
      id: ledger.id,
      get: (...query) => ledger.get(...query),
      all: (...query) => ledger.all(...query),
      read: (from) => ledger.read(from),
      close: () => ledger.close(),
      transaction(fn) {
        if (busy-- > 0) throw new LedgerBusy('locked');
        return ledger.transaction(fn);
      },
    };
    await newEngine({ ledger: stubborn }).call(propose('remove'), send);
    expect(send).toHaveBeenCalledOnce();
    expect(bodies('outcome')).toEqual([
      expect.objectContaining({ outcome: 'succeeded' }),
    ]);
  });

  it.each(['remove', 'look'])(
    'stops the process when the end of %s cannot be recorded',
    async (tool) => {
      const send = vi.fn<Send>(() => {
        ledger.close();
        return Promise.resolve(ok);
      });
      const reply = await newEngine().call(propose(tool), send);
      expect(stop).toHaveBeenCalledOnce();
      expect(JSON.stringify(reply)).toContain('could not be recorded');
      expect(JSON.stringify(reply)).not.toContain('done');
    },
  );
});

describe('the end of a call', () => {
  const WARNING =
    /The outcome of this call is unknown \(action a-[0-9A-Z]{16}\)\. It may have taken effect\. Do not call it again; a person needs to check\.$/;
  const reserve = () =>
    ledger.transaction((tx) => {
      const { action_id } = tx.get('SELECT action_id FROM actions')!;
      tx.run(
        `INSERT INTO reservations
           (action_id, limit_id, scope_tag, amount, decimals, committed_at)
         VALUES (?, 'l', 't', '1', 0, 0)`,
        action_id as string,
      );
    });
  const failure: Observation = {
    seen: 'result',
    result: { content: [{ type: 'text', text: 'no space' }], isError: true },
  };

  it.each<[Observation, string, string]>([
    [failure, 'reported-error', 'no space'],
    [
      { seen: 'error', error: { code: -32603, message: 'boom' } },
      'internal-error',
      'boom',
    ],
    [{ seen: 'timeout' }, 'timeout', 'did not answer in time'],
    [{ seen: 'disconnect' }, 'disconnect', 'closed before it answered'],
    [{ seen: 'input-required' }, 'input-required', 'are not supported'],
  ])('tells the client that %j is unknown', async (seen, detail, said) => {
    const reply = await newEngine().call(propose('remove'), (options) => {
      reserve();
      return seeing(seen)(options);
    });
    const { content, isError } = (
      reply as { result: { content: { text: string }[]; isError: boolean } }
    ).result;
    expect(isError).toBe(true);
    expect(content[0]!.text).toContain(said);
    expect(content.at(-1)!.text).toMatch(WARNING);
    expect(bodies('outcome')).toEqual([
      expect.objectContaining({ outcome: 'unknown', detail }),
    ]);
    const { actionId } = bodies('intent')[0]!;
    expect(content.at(-1)!.text).toContain(actionId as string);
    expect(ledger.get('SELECT released FROM reservations')).toEqual({
      released: 0,
    });
  });

  it.each<[Observation, object]>([
    [
      { seen: 'error', error: { code: -32602, message: 'bad id' } },
      { error: { code: -32602, message: 'bad id' } },
    ],
    [{ seen: 'not-written' }, { result: { isError: true } }],
    [failure, { result: (failure as { result: object }).result }],
  ])('releases the reservation when %j is a failure', async (seen, reply) => {
    const engine = newEngine({
      policy: {
        ...policy,
        tools: {
          remove: {
            effect: 'change',
            decision: 'allow',
            onReportedError: 'no-effect',
          },
        },
      },
    });
    const got = await engine.call(propose('remove'), (options) => {
      reserve();
      return seeing(seen)(options);
    });
    expect(got).toMatchObject(reply);
    expect(JSON.stringify(got)).not.toContain('unknown');
    expect(bodies('outcome')).toEqual([
      expect.objectContaining({ outcome: 'failed' }),
    ]);
    expect(ledger.get('SELECT released FROM reservations')).toEqual({
      released: 1,
    });
  });
});

describe('the record of a read', () => {
  it.each<[Observation, string]>([
    [ok, 'ok'],
    [{ seen: 'result', result: { content: [], isError: true } }, 'error'],
    [{ seen: 'error', error: { code: -32603, message: 'boom' } }, 'error'],
    [{ seen: 'timeout' }, 'no-answer'],
    [{ seen: 'cancelled' }, 'no-answer'],
    [{ seen: 'unreadable' }, 'no-answer'],
  ])('says for %j: %s', async (seen, result) => {
    const send = vi.fn<Send>(({ cancellable, isLate }) => {
      expect(cancellable).toBe(true);
      expect(isLate()).toBe(false);
      return Promise.resolve(seen);
    });
    await newEngine().call(propose('look'), send);
    expect(send).toHaveBeenCalledOnce();
    const [record, ...more] = bodies('read');
    expect(more).toEqual([]);
    expect(record).toMatchObject({ result });
    expect('resultCommitment' in record!).toBe(seen.seen === 'result');
  });
});

it.each([
  ['remove', 'outcome'],
  ['look', 'read'],
])('commits to the result of %s and keeps it', async (tool, kind) => {
  await newEngine().call(propose(tool), seeing(ok));
  expect(bodies(kind)).toEqual([
    expect.objectContaining({
      resultCommitment: expect.stringMatching(/^[0-9a-f]{64}$/) as string,
    }),
  ]);
  const { body } = ledger.get(
    "SELECT body FROM payloads WHERE part = 'result'",
  )!;
  expect(JSON.parse(body as string)).toEqual((ok as { result: object }).result);
});

it('sends no arguments when the client gave none', async () => {
  const send = seeing(ok);
  await newEngine().call({ tool: 'remove', arguments: undefined }, send);
  expect(send.mock.calls[0]![0].arguments).toBeUndefined();
  await newEngine().call(propose('remove', {}), send);
  expect(send.mock.calls[1]![0].arguments).toEqual({});
});

describe('a call that cannot be recorded', () => {
  let deep: unknown = 1;
  for (let i = 0; i < 1_001; i++) deep = [deep];

  it.each<[string, Proposal]>([
    ['its name is too long', propose('x'.repeat(257))],
    ['its arguments are too deep', propose('remove', { deep })],
  ])('is not sent: %s', async (_, proposal) => {
    const send = seeing(ok);
    const reply = await newEngine().call(proposal, send);
    expect(JSON.stringify(reply)).toContain('This call was not sent');
    expect(send).not.toHaveBeenCalled();
    expect(bodies('intent')).toEqual([]);
    expect(stop).not.toHaveBeenCalled();
  });

  it('is none with the longest name', async () => {
    const send = seeing(ok);
    await newEngine().call(propose('x'.repeat(256)), send);
    expect(send).toHaveBeenCalledOnce();
  });
});

it('sends a second identical call in observe mode', async () => {
  const engine = newEngine();
  const never = new Promise<Observation>(() => {});
  void engine.call(propose('remove', { id: 'a' }), () => never);
  const send = seeing(ok);
  await engine.call(propose('remove', { id: 'a' }), send);
  expect(send).toHaveBeenCalledOnce();
  expect(bodies('refusal')).toEqual([]);
});

it.each(['remove', 'look'])(
  'passes on a result of %s that is nested too deeply to be stored',
  async (tool) => {
    let deep: unknown = 1;
    for (let i = 0; i < 100_000; i++) deep = [deep];
    const result = { content: [], structuredContent: deep };
    const reply = await newEngine().call(
      propose(tool),
      seeing({ seen: 'result', result }),
    );
    expect((reply as { result: unknown }).result).toBe(result);
    const [record] = [...bodies('outcome'), ...bodies('read')];
    expect(record).not.toHaveProperty('resultCommitment');
    expect(stop).not.toHaveBeenCalled();
  },
);

it('cuts the name that the upstream gives itself', () => {
  newEngine().start('n'.repeat(10_000));
  expect(bodies('start')).toEqual([
    expect.objectContaining({ upstreamServer: 'n'.repeat(256) }),
  ]);
});

describe('the intent key', () => {
  const key = (args: object, identityFields?: string[], tool = 'remove') =>
    intentKey(Buffer.alloc(32, 1), {
      upstream: 'infra',
      tool,
      identity: { iss: 'local', sub: 'ops-agent' },
      arguments: args,
      identityFields,
    });

  it('is the same for the same call only', () => {
    expect(key({ a: 1, b: 2 })).toBe(key({ b: 2, a: 1 }));
    expect(key({ a: 1 })).not.toBe(key({ a: 2 }));
    expect(key({ a: 1 })).not.toBe(key({ a: 1 }, undefined, 'other'));
  });

  it('looks at the declared fields alone', () => {
    expect(key({ id: 1, why: 'x' }, ['/id'])).toBe(
      key({ id: 1, why: 'y' }, ['/id']),
    );
    expect(key({ id: 1 }, ['/id'])).not.toBe(key({ id: 2 }, ['/id']));
    expect(key({}, ['/id'])).not.toBe(key({ id: null }, ['/id']));
  });

  it('is stored with the action', async () => {
    await newEngine().call(propose('remove', { id: 1, why: 'x' }), seeing(ok));
    await newEngine().call(propose('remove', { id: 1, why: 'y' }), seeing(ok));
    const rows = ledger.all('SELECT DISTINCT intent_key FROM actions');
    expect(rows).toHaveLength(1);
    expect(JSON.stringify([...ledger.read()])).not.toContain(
      rows[0]!['intent_key'],
    );
  });
});
