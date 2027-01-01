import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, vi } from 'vitest';
import { answerHold } from '../approval/answer.js';
import {
  Engine,
  type EngineOptions,
  type Observation,
  type Reply,
  type Send,
} from '../engine/engine.js';
import type { Keys } from '../keys.js';
import { createLedger, type Ledger, openLedger } from '../ledger/store.js';
import { activatePolicy } from '../policy/activate.js';
import type { Policy } from '../policy/schema.js';
import { verifyTrail } from '../verify.js';
import { digestOf, digestShown, newKeys } from './ledger.helpers.js';

export const T0 = Date.parse('2027-01-18T10:00:00.000Z');
export const MINUTE = 60_000;
export const HOUR = 60 * MINUTE;

const result = { content: [{ type: 'text', text: 'done' }] };
export const done: Observation = { seen: 'result', result };
/** The server says that something went wrong. */
export const failed: Observation = {
  seen: 'result',
  result: { ...result, isError: true },
};
export const timeout: Observation = { seen: 'timeout' };
/** The server says that it did not run the call. */
export const rejected: Observation = {
  seen: 'error',
  error: { code: -32602, message: 'no' },
};

export const textOf = (reply: Reply): string =>
  'error' in reply
    ? reply.error.message
    : (reply.result.content as { text: string }[])
        .map(({ text }) => text)
        .join('\n');
export const isDone = (reply: Reply): boolean =>
  textOf(reply).startsWith('done');
export const holdIn = (reply: Reply): string =>
  /H-[0-9A-Z-]{14}/.exec(textOf(reply))![0];

/** One ledger with a clock that the test sets, and wrappers without a server. */
class Setup {
  readonly stateDir = mkdtempSync(join(tmpdir(), 'mcpose-hold-engine-'));
  readonly keys: Keys = newKeys(this.stateDir);
  now = T0;
  /** The policy file. */
  file: Policy;
  readonly send = vi.fn<Send>();
  readonly diagnose = vi.fn<(text: string) => void>();
  readonly stop = vi.fn<(error: Error) => void>();
  readonly ledger: Ledger;
  readonly #ledgers: Ledger[] = [];

  constructor(policy: Policy) {
    this.file = policy;
    const { stateDir, keys } = this;
    createLedger({ stateDir, keys, now: () => this.now }).close();
    this.ledger = this.connect();
    this.activate(policy);
  }

  /** Another process, as far as the ledger is concerned. */
  connect(reserveBytes = 0): Ledger {
    const { stateDir, keys } = this;
    const now = () => this.now;
    const ledger = openLedger({ stateDir, keys, now, reserveBytes });
    this.#ledgers.push(ledger);
    return ledger;
  }

  activate(policy: Policy): void {
    this.file = policy;
    // It takes the time from the machine.
    vi.useFakeTimers({ toFake: ['Date'], now: this.now });
    activatePolicy(policy, this.ledger, 'os:test');
    vi.useRealTimers();
  }

  newEngine(more: Partial<EngineOptions> = {}): Engine {
    return new Engine({
      policy: this.file,
      reload: () => this.file,
      tools: {
        has: () => true,
        definitionDigest: digestOf,
        description: () => undefined,
        listTools: () => Promise.resolve([]),
      },
      ledger: this.ledger,
      keys: this.keys,
      packageVersion: '0.0.0',
      stop: this.stop,
      diagnose: this.diagnose,
      now: () => this.now,
      ...more,
    });
  }

  /** One call through a wrapper that knows of no other call. */
  async call(tool: string, args: unknown, seen = done): Promise<Reply> {
    return await this.newEngine().call({ tool, arguments: args }, (options) => {
      void this.send(options);
      return Promise.resolve(seen);
    });
  }

  approve(holdId: string): void {
    const approver = { channel: 'separate-principal', id: 'dana' } as const;
    const authorizationDigest = digestShown(this.ledger, holdId);
    const answer = {
      holdId,
      decision: 'approve',
      approver,
      authorizationDigest,
    } as const;
    expect(answerHold(this.ledger, this.file, answer, () => this.now)).toEqual({
      recorded: true,
    });
  }

  /** The bodies of the records of these kinds, in order. */
  bodies(...kinds: string[]): Record<string, unknown>[] {
    return [...this.ledger.read()]
      .map(({ body }) => body)
      .filter(({ kind }) => kinds.includes(kind as string));
  }

  async close(): Promise<void> {
    const { publicKey } = this.keys;
    const verified = await verifyTrail(this.ledger.read(), { publicKey });
    for (const each of this.#ledgers) each.close();
    rmSync(this.stateDir, { recursive: true, force: true });
    expect(verified).toMatchObject({ ok: true, report: { irregular: 0 } });
    expect(this.stop).not.toHaveBeenCalled();
  }
}

/** A new setup for each test. Every trail is verified when its test ends. */
export function useSetup(policy: Policy): () => Setup {
  let setup: Setup;
  beforeEach(() => {
    setup = new Setup(policy);
  });
  afterEach(() => setup.close());
  return () => setup;
}
