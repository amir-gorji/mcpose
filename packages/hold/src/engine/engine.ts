import { setTimeout as delay } from 'node:timers/promises';
import { canonicalJson } from '../canonical.js';
import { randomId } from '../ids.js';
import { isNestedAtMost, isObject } from '../json.js';
import type { Keys } from '../keys.js';
import {
  type Ledger,
  LedgerBusy,
  LedgerLowSpace,
  type LedgerTransaction,
} from '../ledger/store.js';
import { CurrentPolicy } from '../policy/current.js';
import { evaluate } from '../policy/evaluate.js';
import {
  defaultsOf,
  entryOf,
  MAX_NAME_LENGTH,
  parseDuration,
  type Policy,
  PolicyError,
} from '../policy/schema.js';
import { quote } from '../text.js';
import {
  assertUnchanged,
  builtin,
  commit,
  type DecidedCall,
  inFlight,
  onCall,
  Outdated,
  type Refusal,
  refuse,
  upstreamTimeoutOf,
  weighedWith,
} from './commit.js';
import { intentKey } from './digests.js';
import { findHold, type Hold, openHold } from './hold.js';
import { checkLimits } from './limits.js';
import { classify, type Outcome } from './outcome.js';
import { recordLateAnswer, settleOverdue, voidHold } from './recovery.js';
import { repeatFriction } from './repeats.js';

/** One call that a client proposes. */
export interface Proposal {
  readonly tool: string;
  /** As the client gave them, and undefined when it gave none. */
  readonly arguments: unknown;
  /** Whether the request has parameters that are not passed on. */
  readonly hasMore?: boolean;
}

/** What the engine asks about the tools of the upstream. */
interface ToolList {
  /**
   * Whether the upstream had the tool when it last listed them, and only one
   * with that name.
   */
  has(tool: string): boolean;
  /** The digest of the tool as the upstream last listed it. */
  definitionDigest(tool: string): string;
  /** What the upstream says about the tool, in that same list. */
  description(tool: string): string | undefined;
  /** Asks the upstream for its tools again. */
  listTools(signal: AbortSignal): Promise<unknown>;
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
  /** `isLate` said so before the request was written, so it was not. */
  | { readonly seen: 'too-late' }
  | { readonly seen: 'timeout' }
  | { readonly seen: 'disconnect' }
  /** The client gave up, and the request was cancelled for it. */
  | { readonly seen: 'cancelled' }
  /** An answer came that is not a valid tool result. */
  | { readonly seen: 'unreadable' };

/** Sends the call once and reports what was seen. It does not throw. */
export type Send = (options: {
  /** To be sent as they are, and undefined for none. */
  readonly arguments: unknown;
  /** Whether the client may still call it off. */
  readonly cancellable: boolean;
  /** How long the upstream has for its answer. */
  readonly timeoutMs: number;
  /**
   * Whether it is too late to send the call. To be asked last, with nothing
   * between the answer and the write that could wait.
   */
  readonly isLate: () => boolean;
}) => Promise<Observation>;

/** What the client is told. */
export type Reply =
  { readonly result: ToolResult } | { readonly error: RpcError };

/** The client's side of a call that may have to wait. */
export interface Waiting {
  /** Aborted when the client does not wait for the reply any more. */
  readonly signal?: AbortSignal;
  /** Called at intervals while the call is held. */
  readonly onHeld?: (() => void) | undefined;
}

export interface EngineOptions {
  readonly policy: Policy;
  /** Reads the policy file again, after another policy was activated. */
  readonly reload: () => Policy;
  readonly tools: ToolList;
  readonly ledger: Ledger;
  readonly keys: Pick<Keys, 'subkey'>;
  readonly packageVersion: string;
  /**
   * Called when the ledger can no longer be used. The process must not take
   * more calls.
   */
  readonly stop: (error: Error) => void;
  /** Tells the operator what the client is not told. */
  readonly diagnose: (text: string) => void;
  /** The same clock as the ledger's, in milliseconds since the epoch. */
  readonly now?: () => number;
  /** A clock that nobody can set, in milliseconds. */
  readonly monotonic?: () => number;
}

/** How long after its commit a call may still be sent. */
const DISPATCH_MS = 2_000;
/** How often a held call looks for an answer. */
const POLL_MS = 100;
const HELD_NOTE_MS = 10_000;
/** How long the upstream has to list its tools before an approval is used. */
const LIST_TIMEOUT_MS = 10_000;
/** What a held client is told to wait before it calls again. */
const RETRY_AFTER_MS = 5_000;
/** A call is decided again once when what it rests on changed meanwhile. */
const DECISIONS = 2;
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
  readonly #options: EngineOptions;
  readonly #current: CurrentPolicy;
  readonly #intentSubkey: Uint8Array;
  readonly #limitSubkey: Uint8Array;
  readonly #now: () => number;
  readonly #monotonic: () => number;

  constructor(options: EngineOptions) {
    const { policy, ledger, reload, keys } = options;
    this.#options = options;
    this.#current = new CurrentPolicy(policy, ledger, reload);
    this.#intentSubkey = keys.subkey('intent');
    this.#limitSubkey = keys.subkey('limit');
    this.#now = options.now ?? Date.now;
    this.#monotonic = options.monotonic ?? (() => performance.now());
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

  /**
   * The tools that the client may know of. In enforce mode a closed tool is
   * not among them, and neither are two tools with one name.
   *
   * @throws Error with a message that the client may see.
   */
  offered<T extends { readonly name: string }>(tools: readonly T[]): T[] {
    try {
      const { policy } = this.#current.get();
      return tools.filter(
        ({ name }) =>
          policy.mode === 'observe' ||
          (this.#options.tools.has(name) &&
            evaluate(policy, { tool: name }).decision !== 'deny'),
      );
    } catch (error) {
      this.#explain(error);
      throw new Error('The tools cannot be listed now.', { cause: error });
    }
  }

  /**
   * Takes one call from proposal to reply. It does not throw. Nothing is sent
   * for a client that has gone: its hold stays, for the next identical call.
   */
  async call(
    proposal: Proposal,
    send: Send,
    { signal, onHeld }: Waiting = {},
  ): Promise<Reply> {
    // The trail holds the name in clear, and a verifier limits the length of a
    // record, so a name of any length could make the whole trail unreadable.
    if (proposal.tool.length > MAX_NAME_LENGTH) {
      return notSent(
        `the tool name is longer than ${MAX_NAME_LENGTH} characters`,
      );
    }
    const given = proposal.arguments === undefined ? {} : proposal.arguments;
    if (!isStorable(given)) {
      return notSent('its arguments are nested too deeply to be recorded');
    }
    // From here on only this copy counts. It is the stored form, and nothing
    // can change it between the decision and the send.
    const args = freeze(JSON.parse(canonicalJson(given)));
    const sendIt = (call: DecidedCall, isLate?: () => boolean) =>
      send({
        arguments: proposal.arguments === undefined ? undefined : args,
        // Once it has its intent, the client cannot call it off: its timeout
        // says nothing about whether the call takes effect.
        cancellable: isLate === undefined,
        timeoutMs: upstreamTimeoutOf(call.current),
        isLate: isLate ?? (() => false),
      });

    let outdated = 0;
    let held: Held | undefined;
    /** Until when this request waits for an answer, over all its holds. */
    let waitUntil: number | undefined;
    while (outdated < DECISIONS) {
      let call: DecidedCall;
      let step: Step;
      try {
        // No wait lies between here and the commit, or between that and the
        // send, so the client is there for both.
        if (signal?.aborted) {
          return held ? heldReply(held) : notSent('the client has gone');
        }
        call = this.#decide(proposal, args);
        waitUntil ??= this.#monotonic() + holdWaitOf(call);
        step = this.#admit(call, this.#objection(proposal, call), {
          held,
          waitingUntil: this.#now() + waitUntil - this.#monotonic(),
        });
        if (step === 'outdated') {
          outdated++;
          continue;
        }
        if (typeof step === 'object' && 'held' in step) {
          held = step.held;
          if (held.hold.state === 'approved') {
            await this.#listAgain(signal);
            held = { ...held, listed: true };
          } else if (this.#monotonic() < waitUntil) {
            await this.#wait(held.hold, waitUntil, signal, onHeld);
          } else {
            return heldReply(held);
          }
          continue;
        }
      } catch (error) {
        return notSent(this.#explain(error));
      }
      if (step === 'read') {
        return this.#read(call, () => sendIt(call));
      }
      if ('refusal' in step) return refusedReply(step.refusal);
      if ('ended' in step) return endedReply(step.ended, held!.hold.holdId);
      const reply = await this.#send(call, step, (isLate) =>
        sendIt(call, isLate),
      );
      return step.approved && held?.joined
        ? joinedReply(reply, held.hold.holdId)
        : reply;
    }
    return notSent('the rules for it changed while it was decided');
  }

  /** Waits until the hold has an answer or an end, or the time is up. */
  async #wait(
    { holdId, expiresAt }: Hold,
    until: number,
    signal: AbortSignal | undefined,
    onHeld: (() => void) | undefined,
  ): Promise<void> {
    let nextNote = this.#monotonic() + HELD_NOTE_MS;
    while (!signal?.aborted && this.#now() < expiresAt) {
      const left = until - this.#monotonic();
      if (left <= 0) return;
      await pause(Math.min(left, POLL_MS));
      const row = this.#options.ledger.get(
        'SELECT state FROM holds WHERE hold_id = ?',
        holdId,
      );
      if (row?.['state'] !== 'pending') return;
      if (this.#monotonic() >= nextNote) {
        nextNote += HELD_NOTE_MS;
        onHeld?.();
      }
    }
  }

  /**
   * The approver was shown one definition of the tool. The upstream may have
   * changed it without a word, so it is asked again before the approval counts.
   */
  async #listAgain(signal: AbortSignal | undefined): Promise<void> {
    const timeout = AbortSignal.timeout(LIST_TIMEOUT_MS);
    try {
      await this.#options.tools.listTools(
        signal ? AbortSignal.any([signal, timeout]) : timeout,
      );
    } catch (error) {
      throw new NotListed(String(error), { cause: error });
    }
  }

  /** Looks at the policy and the tool as they are now. */
  #decide({ tool }: Proposal, args: unknown): DecidedCall {
    const current = this.#current.get();
    const { policy } = current;
    const rule = entryOf(policy.tools, tool);
    const identity = { iss: 'local', sub: policy.identity };
    const ruling = evaluate(policy, { tool });
    return {
      current,
      identity,
      tool,
      arguments: args,
      effect: rule?.effect ?? 'change',
      ruling,
      reasons:
        ruling.decision !== 'ask'
          ? []
          : [
              rule === undefined
                ? 'the policy does not name this tool, and its default says ask'
                : 'the rule for this tool says ask',
            ],
      definitionDigest: this.#options.tools.definitionDigest(tool),
      description: this.#options.tools.description(tool),
      intentKey: intentKey(this.#intentSubkey, {
        upstream: policy.upstream,
        tool,
        identity,
        arguments: args,
        identityFields: rule?.identityFields,
      }),
    };
  }

  /** Why the call must not be sent, whatever the ledger holds. */
  #objection(proposal: Proposal, call: DecidedCall): Refusal | undefined {
    const { current, effect, ruling, tool } = call;
    if (current.policy.mode === 'observe') return undefined;
    if (
      !isObject(call.arguments) ||
      (effect === 'change' && proposal.hasMore === true)
    ) {
      return builtin('malformed');
    }
    if (!this.#options.tools.has(tool)) return builtin('unknown-tool');
    if (ruling.decision === 'deny') {
      return { ruleId: ruling.ruleId, reason: 'policy' };
    }
    return undefined;
  }

  /**
   * Checks every gate and commits the call, holds it, or records why not, in
   * one transaction. An allowed read has no intent, and passes.
   */
  #admit(
    proposed: DecidedCall,
    objection: Refusal | undefined,
    { held, waitingUntil }: { held: Held | undefined; waitingUntil: number },
  ): Step {
    let call = proposed;
    const enforced = call.current.policy.mode === 'enforce';
    if (
      objection === undefined &&
      call.effect === 'read' &&
      call.ruling.decision === 'allow'
    ) {
      return 'read';
    }
    const actionId = randomId('a');
    let forOperator: string | undefined;
    try {
      const step = this.#transaction((tx): Step => {
        assertUnchanged(
          tx,
          call,
          this.#options.tools.definitionDigest(call.tool),
        );
        const now = this.#now();
        const { writer } = this;
        const hold = enforced ? findHold(tx, call, now) : undefined;
        const refusing = (refusal: Refusal) => {
          const tried = hold?.state === 'approved' ? hold.holdId : undefined;
          refuse(tx, call, actionId, refusal, tried);
          if (refusal.forOperator !== undefined) {
            forOperator = `a call to ${quote(call.tool)} (action ${actionId}) was refused by ${quote(refusal.ruleId)}: ${refusal.forOperator}`;
          }
          return { refusal };
        };
        if (objection) return refusing(objection);
        const same =
          enforced && call.effect === 'change' ? inFlight(tx, call) : undefined;
        if (same) return refusing(same);

        // Nothing that is read here can change before this transaction
        // ends, so what is decided here holds for the commit below.
        const limits = checkLimits(tx, call, this.#limitSubkey, now);
        const opinions = [...limits.opinions, ...repeatFriction(tx, call, now)];
        call = weighedWith(proposed, opinions);
        const denial = opinions.find((opinion) => opinion.decision === 'deny');
        if (enforced && denial) return refusing(denial.refusal);
        if (hold && call.ruling.decision === 'allow') {
          // What asked for it is over: the window of a limit has moved on.
          if (hold.state === 'approved') {
            // It must not stay behind for a call that nobody was asked about.
            call = {
              ...call,
              ruling: { decision: 'ask', ruleId: hold.ruleId },
            };
          } else {
            const { holdId: hold_id, actionId: action_id } = hold;
            voidHold(
              tx,
              { hold_id, action_id, mode: 'enforce' },
              'not-needed',
              now,
            );
          }
        }

        let approval: Hold | undefined;
        if (enforced && call.ruling.decision === 'ask') {
          const ended = held && !hold ? endOf(tx, held.hold.holdId) : undefined;
          if (ended) return { ended };
          const open = hold ?? openHold(tx, call, actionId, { writer, now });
          if (!('holdId' in open)) return refusing(open);
          const why = opinions.flatMap((opinion) =>
            opinion.decision === 'ask' ? (opinion.forOperator ?? []) : [],
          );
          if (!hold && why.length > 0) {
            forOperator = `a call to ${quote(call.tool)} is held (${open.holdId}): ${why.join('. ')}`;
          }
          if (open.state === 'pending') {
            tx.run(
              'UPDATE holds SET waiting_until = ? WHERE hold_id = ?',
              Math.trunc(waitingUntil),
              open.holdId,
            );
          }
          if (open.state === 'pending' || held?.listed !== true) {
            const mine = held?.hold.holdId === open.holdId;
            const joined = mine ? held.joined : hold !== undefined;
            return { held: { hold: open, joined, listed: false } };
          }
          approval = open;
        }
        // Read before the commit, so that a pause during it counts too, and
        // after the wait for the ledger, which can be long.
        const committedAt = this.#monotonic();
        try {
          const id = approval?.actionId ?? actionId;
          const deadline = commit(tx, call, id, {
            writer,
            now,
            approval,
            reservations: limits.reservations,
          });
          return {
            actionId: id,
            committedAt,
            deadline,
            approved: approval !== undefined,
          };
        } catch (error) {
          if (!(error instanceof LedgerLowSpace) || !enforced) throw error;
          return refusing(builtin('low-space'));
        }
      });
      if (forOperator !== undefined) this.#options.diagnose(forOperator);
      return step;
    } catch (error) {
      if (error instanceof Outdated) return 'outdated';
      throw error;
    }
  }

  /** The short path: send, and then one record. */
  async #read(
    call: DecidedCall,
    send: () => Promise<Observation>,
  ): Promise<Reply> {
    const actionId = randomId('a');
    const observation = await send();
    const result =
      observation.seen === 'result' ? observation.result : undefined;
    const storable = result !== undefined && isStorable(result);
    try {
      await this.#record((tx) =>
        tx.append({
          kind: 'read',
          ...onCall(call, actionId),
          result:
            result === undefined
              ? observation.seen === 'error'
                ? 'error'
                : 'no-answer'
              : result.isError === true
                ? 'error'
                : 'ok',
          argumentsCommitment: tx.putPayload(
            actionId,
            'arguments',
            call.arguments,
          ),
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

  /** The full path, after the intent is durable: send, and then the outcome. */
  async #send(
    call: DecidedCall,
    { actionId, committedAt, deadline }: Committed,
    send: (isLate: () => boolean) => Promise<Observation>,
  ): Promise<Reply> {
    const { policy } = call.current;
    // Whoever approved or allowed the call did so for now. After a pause that
    // may no longer hold, and past the deadline others take it for settled.
    const isLate = () =>
      this.#monotonic() - committedAt > DISPATCH_MS || this.#now() > deadline;
    const observation: Observation = isLate()
      ? { seen: 'too-late' }
      : await send(isLate);
    const settled = classify(
      observation,
      entryOf(policy.tools, call.tool)?.onReportedError,
    );
    const result =
      observation.seen === 'result' && isStorable(observation.result)
        ? observation.result
        : undefined;
    try {
      await this.#record(
        (tx) => this.#settle(tx, policy.mode, actionId, { ...settled, result }),
        actionId,
      );
    } catch (error) {
      this.#options.stop(error as Error);
      if (settled.outcome === 'not-sent') return replyTo(observation);
      return toolError(
        `The outcome of this call could not be recorded (action ${actionId}). It may have taken effect. Do not call it again; a person needs to check.`,
      );
    }
    if (settled.outcome !== 'unknown') return replyTo(observation);
    this.#options.diagnose(
      `the outcome of a call to ${quote(call.tool)} (action ${actionId}) is unknown: ${settled.detail}. When you know what happened, record it with: mcpose-hold resolve ${actionId} (--succeeded | --failed) --note <text>`,
    );
    return unknownReply(observation, actionId);
  }

  #settle(
    tx: LedgerTransaction,
    mode: Policy['mode'],
    actionId: string,
    { outcome, detail, result }: Settled,
  ): void {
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
    if (outcome === 'failed' || outcome === 'not-sent') {
      tx.run(
        'UPDATE reservations SET released = 1 WHERE action_id = ?',
        actionId,
      );
    }
  }

  /**
   * What to tell the client about a call that was not sent because of an
   * error. The error itself names files and commands, so it is for the
   * operator only.
   */
  #explain(error: unknown): string {
    const { stop, diagnose } = this.#options;
    if (error instanceof PolicyError) {
      diagnose(error.message);
      return 'the rules for it cannot be read';
    }
    if (error instanceof NotListed) {
      diagnose(`the server's tools could not be listed: ${error.message}`);
      return 'the server did not list its tools';
    }
    const harmless =
      error instanceof LedgerBusy || error instanceof LedgerLowSpace;
    if (!harmless) stop(error as Error);
    return 'it could not be recorded';
  }

  /** `own` is the call that `fn` settles, if it settles one. */
  #transaction<T>(fn: (tx: LedgerTransaction) => T, own?: string): T {
    return this.#options.ledger.transaction((tx) => {
      settleOverdue(tx, this.#now(), this.writer, own);
      return fn(tx);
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

/** A call that has its intent. */
interface Committed {
  readonly actionId: string;
  /** On the monotonic clock. */
  readonly committedAt: number;
  /** On the clock of the ledger. */
  readonly deadline: number;
  /** Whether it used up an approval. */
  readonly approved: boolean;
}

/** The hold that a request waits for. */
interface Held {
  readonly hold: Hold;
  /** Whether it was open before this request came. */
  readonly joined: boolean;
  /** Whether the tools were listed again since the hold was approved. */
  readonly listed: boolean;
}

/** How a hold ended that this request waited for. */
type Ended = 'declined' | 'expired' | 'consumed';

function endOf(tx: LedgerTransaction, holdId: string): Ended | undefined {
  const state = tx.get('SELECT state FROM holds WHERE hold_id = ?', holdId)?.[
    'state'
  ];
  // After a void the call is a new proposal, under what holds now.
  return state === 'voided' ? undefined : (state as Ended);
}

const holdWaitOf = ({ current }: DecidedCall): number =>
  parseDuration(defaultsOf(current.policy).holdWait)!;

const pause = (ms: number) =>
  new Promise<void>((resolve) => setTimeout(resolve, ms));

/** The upstream did not say which tools it has. */
class NotListed extends Error {}

/** What became of a call that was decided. */
type Step =
  | { readonly refusal: Refusal }
  | { readonly held: Held }
  | { readonly ended: Ended }
  | Committed
  | 'read'
  /** It has to be decided again. */
  | 'outdated';

type Settled = Outcome & { readonly result: unknown };

/** Whether a value from JSON can be written to the ledger and read back. */
const isStorable = (value: unknown) => isNestedAtMost(MAX_DEPTH, value);

/** Freezes a value from JSON at every depth. */
function freeze(value: unknown): unknown {
  if (typeof value === 'object' && value !== null) {
    Object.values(value).forEach(freeze);
    Object.freeze(value);
  }
  return value;
}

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
    case 'too-late':
      return errorResult(
        'This call was not sent: too much time passed before it could be sent.',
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

const REFUSED: Record<
  Exclude<Refusal['reason'], 'policy' | 'limit'>,
  string
> = {
  malformed:
    'its arguments are not a JSON object, or it has parameters that are not supported',
  'unknown-tool':
    'the server does not list this tool, or lists more than one with this name',
  'in-progress': 'an identical call has no result yet',
  'low-space': 'it could not be recorded',
  'too-many-pending': 'too many calls wait for approval already',
  unshowable:
    'it needs approval, and its arguments are too large to be shown in full',
};

function refusedReply({ ruleId, reason, forClient }: Refusal): Reply {
  if (forClient !== undefined) {
    return toolError(
      `This call was refused by a limit (rule ${ruleId}). It has not run. ${forClient}`,
    );
  }
  return toolError(
    reason === 'policy' || reason === 'limit'
      ? `This call was refused by policy (rule ${ruleId}). It has not run.`
      : `This call was refused (rule ${ruleId}): ${REFUSED[reason]}. This call has not run.`,
  );
}

/** In backticks, because the import scan takes a quoted name for a module. */
const HOLD_META = `mcpose/hold`;

/** The words of the design document. They name no way to approve. */
function heldReply({ hold, joined }: Held): Reply {
  const { holdId, expiresAt } = hold;
  const text = `This call is held for approval by a person and has not run (hold ${holdId}). Call the same tool again later with exactly the same arguments to continue. Changing the arguments starts a new request.`;
  return {
    result: {
      ...errorResult(joined ? `${text} ${joinedText(holdId)}` : text),
      _meta: {
        [HOLD_META]: {
          status: 'pending',
          holdId,
          retryAfterMs: RETRY_AFTER_MS,
          expiresAt: new Date(expiresAt).toISOString(),
        },
      },
    },
  };
}

function endedReply(ended: Ended, holdId: string): Reply {
  switch (ended) {
    case 'declined':
      return toolError(
        `This call was declined by an approver (hold ${holdId}). It has not run.`,
      );
    case 'expired':
      return toolError(
        `The hold of this call has expired (hold ${holdId}). It has not run. Calling again starts a new request.`,
      );
    case 'consumed':
      return toolError(
        `The approval for this call was used by an identical call (hold ${holdId}). This call has not run. Calling again starts a new request.`,
      );
  }
}

const joinedText = (holdId: string) =>
  `This call joined hold ${holdId}, which was open already.`;

/** A JSON-RPC error is the server's own, and stays as it is. */
function joinedReply(reply: Reply, holdId: string): Reply {
  if ('error' in reply) return reply;
  const { result } = reply;
  const note = { type: 'text', text: joinedText(holdId) };
  return { result: { ...result, content: [...(result.content ?? []), note] } };
}
