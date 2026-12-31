import { setTimeout as delay } from 'node:timers/promises';
import { randomId } from '../ids.js';
import { isNestedAtMost } from '../json.js';
import type { Keys } from '../keys.js';
import {
  type Ledger,
  LedgerBusy,
  LedgerLowSpace,
  type LedgerTransaction,
} from '../ledger/store.js';
import { evaluate, type Ruling } from '../policy/evaluate.js';
import { policyDigest } from '../policy/load.js';
import {
  defaultsOf,
  entryOf,
  MAX_NAME_LENGTH,
  parseDuration,
  type Policy,
} from '../policy/schema.js';
import { intentKey } from './intent-key.js';
import { classify } from './outcome.js';
import { recordLateAnswer, settleOverdue } from './recovery.js';

/** One call that a client proposes. */
export interface Proposal {
  readonly tool: string;
  /** Exactly what will be sent, and undefined when the client gave none. */
  readonly arguments: Readonly<Record<string, unknown>> | undefined;
  /** Of the tool as the upstream last listed it. */
  readonly definitionDigest: string;
}

/** A tool result, as the client may see it. */
type ToolResult = Readonly<Record<string, unknown>> & {
  readonly isError?: boolean | undefined;
  readonly content?: readonly unknown[] | undefined;
};

/** A JSON-RPC error. */
interface RpcError {
  readonly code: number;
  readonly message: string;
  readonly data?: unknown;
}

/** How a call that was handed to the upstream ended, as far as can be seen. */
export type Observation =
  | { readonly seen: 'result'; readonly result: ToolResult }
  | { readonly seen: 'error'; readonly error: RpcError }
  /** The upstream asks for more input instead of a result. */
  | { readonly seen: 'input-required' }
  /** The request was provably never written to the connection. */
  | { readonly seen: 'not-written' }
  | { readonly seen: 'timeout' }
  | { readonly seen: 'disconnect' }
  /** The client gave up, and the request was cancelled for it. */
  | { readonly seen: 'cancelled' }
  /** An answer came that is not a valid tool result. */
  | { readonly seen: 'unreadable' };

/**
 * Sends the call once and reports what was seen. It does not throw.
 * `cancellable` says whether the client may still call it off.
 */
export type Send = (options: { cancellable: boolean }) => Promise<Observation>;

/** What the client is told. */
export type Reply =
  { readonly result: ToolResult } | { readonly error: RpcError };

export interface EngineOptions {
  readonly policy: Policy;
  readonly ledger: Ledger;
  readonly keys: Pick<Keys, 'subkey'>;
  readonly packageVersion: string;
  /**
   * Called when the ledger can no longer be used. The process must not take
   * more calls.
   */
  readonly stop: (error: Error) => void;
  /** The same clock as the ledger's, in milliseconds since the epoch. */
  readonly now?: () => number;
}

/** How long the owner of a call has, after its timeout, to record the end. */
const SETTLE_MARGIN_MS = 5_000;
/** Each attempt has already waited for the lock of the ledger. */
const RECORD_ATTEMPTS = 12;
const RECORD_PAUSE_MS = 50;
/** Far above any real value, and far below what exhausts the stack. */
const MAX_DEPTH = 1_000;

/**
 * Decides, records and sends calls. It knows nothing of the protocol: it is
 * given a proposal and a function that sends it.
 */
export class Engine {
  /** Names this process in the trail. */
  readonly writer = randomId('w');
  /** How long the upstream has for one call. */
  readonly upstreamTimeoutMs: number;
  readonly #options: EngineOptions;
  readonly #identity: { readonly iss: 'local'; readonly sub: string };
  readonly #policyDigest: string;
  readonly #intentSubkey: Uint8Array;
  readonly #now: () => number;

  constructor(options: EngineOptions) {
    const { policy, keys, now = Date.now } = options;
    this.#options = options;
    this.#identity = { iss: 'local', sub: policy.identity };
    this.#policyDigest = policyDigest(policy);
    this.#intentSubkey = keys.subkey('intent');
    this.#now = now;
    this.upstreamTimeoutMs = parseDuration(defaultsOf(policy).upstreamTimeout)!;
  }

  /** Records that this process starts to take calls. */
  start(upstreamServer: string | undefined): void {
    const { policy, packageVersion } = this.#options;
    this.#transaction((tx) =>
      tx.append({
        kind: 'start',
        mode: policy.mode,
        writer: this.writer,
        packageVersion,
        upstream: policy.upstream,
        // The upstream chooses this name, so it is cut like any other.
        ...(upstreamServer !== undefined && {
          upstreamServer: upstreamServer.slice(0, MAX_NAME_LENGTH),
        }),
      }),
    );
  }

  /** Takes one call from proposal to reply. It does not throw. */
  async call(proposal: Proposal, send: Send): Promise<Reply> {
    const { tool } = proposal;
    const { policy } = this.#options;
    // The trail holds the name in clear, and a verifier limits the length of a
    // record, so a name of any length could make the whole trail unreadable.
    if (tool.length > MAX_NAME_LENGTH) {
      return notSent(
        `the tool name is longer than ${MAX_NAME_LENGTH} characters`,
      );
    }
    const effect = entryOf(policy.tools, tool)?.effect ?? 'change';
    const ruling = evaluate(policy, { tool });
    return effect === 'read' && ruling.decision === 'allow'
      ? this.#read(proposal, send)
      : this.#govern(proposal, effect, ruling, send);
  }

  /** The short path: send, and then one record. */
  async #read(proposal: Proposal, send: Send): Promise<Reply> {
    const args = proposal.arguments ?? {};
    if (!isStorable(args)) return notSent(UNSTORABLE);

    const actionId = randomId('a');
    const observation = await send({ cancellable: true });
    const result =
      observation.seen === 'result' ? observation.result : undefined;
    const storable = result !== undefined && isStorable(result);
    try {
      await this.#record((tx) =>
        tx.append({
          kind: 'read',
          ...this.#onCall(actionId, proposal.tool),
          result:
            result === undefined
              ? observation.seen === 'error'
                ? 'error'
                : 'no-answer'
              : result.isError === true
                ? 'error'
                : 'ok',
          argumentsCommitment: tx.putPayload(actionId, 'arguments', args),
          ...(storable && {
            resultCommitment: tx.putPayload(actionId, 'result', result),
          }),
        }),
      );
    } catch (error) {
      this.#options.stop(error as Error);
      return toolError(
        'The answer to this call could not be recorded, so it is not passed on.',
      );
    }
    return replyTo(observation);
  }

  /** The full path: a durable intent, then the call, then its outcome. */
  async #govern(
    proposal: Proposal,
    effect: 'read' | 'change',
    ruling: Ruling,
    send: Send,
  ): Promise<Reply> {
    const args = proposal.arguments ?? {};
    if (!isStorable(args)) return notSent(UNSTORABLE);

    const actionId = randomId('a');
    try {
      this.#transaction((tx) =>
        this.#commit(tx, actionId, proposal, args, effect, ruling),
      );
    } catch (error) {
      const harmless =
        error instanceof LedgerBusy || error instanceof LedgerLowSpace;
      if (!harmless) this.#options.stop(error as Error);
      return notSent('it could not be recorded');
    }

    // From here on the client cannot call it off: its timeout says nothing
    // about whether the call takes effect.
    const observation = await send({ cancellable: false });
    const { outcome, detail } = classify(
      observation,
      entryOf(this.#options.policy.tools, proposal.tool)?.onReportedError,
    );
    try {
      await this.#record(
        (tx) => this.#settle(tx, actionId, observation, outcome, detail),
        actionId,
      );
    } catch (error) {
      this.#options.stop(error as Error);
      return toolError(
        `The outcome of this call could not be recorded (action ${actionId}). It may have taken effect. Do not call it again; a person needs to check.`,
      );
    }
    return outcome === 'unknown'
      ? unknownReply(observation, actionId)
      : replyTo(observation);
  }

  #commit(
    tx: LedgerTransaction,
    actionId: string,
    { tool, definitionDigest }: Proposal,
    args: Readonly<Record<string, unknown>>,
    effect: 'read' | 'change',
    { decision, ruleId }: Ruling,
  ): void {
    const { policy } = this.#options;
    // Read inside the transaction, because the wait for it can be long.
    const committedAt = this.#now();
    const deadline = committedAt + this.upstreamTimeoutMs + SETTLE_MARGIN_MS;
    const onCall = this.#onCall(actionId, tool);
    tx.append({
      kind: 'intent',
      ...onCall,
      leg: 0,
      effect,
      decision,
      ruleId,
      policyDigest: this.#policyDigest,
      definitionDigest,
      stopEpoch: 0,
      deadline: new Date(deadline).toISOString(),
      writer: this.writer,
      argumentsCommitment: tx.putPayload(actionId, 'arguments', args),
    });
    const { identity, mode, upstream } = onCall;
    tx.run(
      `INSERT INTO actions (action_id, state, mode, effect, upstream, tool, iss,
         sub, intent_key, policy_digest, definition_digest, writer, created_at,
         committed_at, deadline)
       VALUES (?, 'committed', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      actionId,
      mode,
      effect,
      upstream,
      tool,
      identity.iss,
      identity.sub,
      intentKey(this.#intentSubkey, {
        upstream,
        tool,
        identity,
        arguments: args,
        identityFields: entryOf(policy.tools, tool)?.identityFields,
      }),
      this.#policyDigest,
      definitionDigest,
      this.writer,
      committedAt,
      committedAt,
      deadline,
    );
  }

  #settle(
    tx: LedgerTransaction,
    actionId: string,
    observation: Observation,
    outcome: 'succeeded' | 'failed' | 'unknown',
    detail: string | undefined,
  ): void {
    const { mode } = this.#options.policy;
    const result =
      observation.seen === 'result' && isStorable(observation.result)
        ? observation.result
        : undefined;
    const { state } = tx.get(
      'SELECT state FROM actions WHERE action_id = ?',
      actionId,
    )!;
    // This process was paused past the deadline, and another one settled it.
    if (state !== 'committed') {
      const observed = outcome;
      recordLateAnswer(tx, { mode, actionId, observed, detail, result });
      return;
    }
    tx.append({
      kind: 'outcome',
      mode,
      actionId,
      leg: 0,
      outcome,
      ...(detail !== undefined && { detail }),
      settledBy: this.writer,
      ...(result !== undefined && {
        resultCommitment: tx.putPayload(actionId, 'result', result),
      }),
    });
    tx.run(
      'UPDATE actions SET state = ?, detail = ?, settled_at = ? WHERE action_id = ?',
      outcome,
      detail ?? null,
      this.#now(),
      actionId,
    );
    if (outcome === 'failed') {
      tx.run(
        'UPDATE reservations SET released = 1 WHERE action_id = ?',
        actionId,
      );
    }
  }

  /** The fields that every record about a call carries. */
  #onCall(actionId: string, tool: string) {
    const { mode, upstream } = this.#options.policy;
    return { mode, actionId, identity: this.#identity, upstream, tool };
  }

  /** `own` is the call that `fn` settles, if it settles one. */
  #transaction(fn: (tx: LedgerTransaction) => void, own?: string): void {
    this.#options.ledger.transaction((tx) => {
      settleOverdue(tx, this.#now(), this.writer, own);
      fn(tx);
    });
  }

  /**
   * Records what happened to a call that was sent already. Another process
   * may keep the ledger locked, and that must not lose the outcome.
   */
  async #record(
    write: (tx: LedgerTransaction) => void,
    own?: string,
  ): Promise<void> {
    for (let attempt = 1; ; attempt++) {
      try {
        this.#transaction(write, own);
        return;
      } catch (error) {
        if (!(error instanceof LedgerBusy) || attempt === RECORD_ATTEMPTS) {
          throw error;
        }
      }
      await delay(RECORD_PAUSE_MS);
    }
  }
}

const UNSTORABLE = 'its arguments are nested too deeply to be recorded';

/** Whether a value from JSON can be written to the ledger and read back. */
const isStorable = (value: unknown) => isNestedAtMost(MAX_DEPTH, value);

function replyTo(observation: Observation): Reply {
  if (observation.seen === 'error') return { error: observation.error };
  return { result: resultOf(observation) };
}

/**
 * What the server said, if anything, and then that nobody knows. The client
 * must not take an error for proof that it can try again.
 */
function unknownReply(observation: Observation, actionId: string): Reply {
  const said =
    observation.seen === 'error'
      ? errorResult(observation.error.message)
      : resultOf(observation);
  const warning = `The outcome of this call is unknown (action ${actionId}). It may have taken effect. Do not call it again; a person needs to check.`;
  const content = [...(said.content ?? []), { type: 'text', text: warning }];
  return { result: { ...said, content, isError: true } };
}

function resultOf(
  observation: Exclude<Observation, { seen: 'error' }>,
): ToolResult {
  switch (observation.seen) {
    case 'result':
      return observation.result;
    case 'not-written':
      return errorResult(
        'This call was not sent: the connection to the server is closed.',
      );
    case 'input-required':
      return errorResult(
        'The server asked for more input. Tools that need input in mid-call are not supported.',
      );
    case 'timeout':
      return errorResult('The server did not answer in time.');
    case 'disconnect':
      return errorResult(
        'The connection to the server closed before it answered.',
      );
    case 'cancelled':
      return errorResult('The call was cancelled.');
    case 'unreadable':
      return errorResult(
        'The server sent an answer that is not a tool result.',
      );
  }
}

const errorResult = (text: string): ToolResult => ({
  content: [{ type: 'text', text }],
  isError: true,
});
const toolError = (text: string): Reply => ({ result: errorResult(text) });
const notSent = (why: string): Reply =>
  toolError(`This call was not sent: ${why}.`);
