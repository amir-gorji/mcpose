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
  entryOf,
  MAX_NAME_LENGTH,
  type Policy,
  PolicyError,
} from '../policy/schema.js';
import {
  assertUnchanged,
  builtin,
  commit,
  type DecidedCall,
  isInFlight,
  onCall,
  Outdated,
  type Refusal,
  refuse,
  upstreamTimeoutOf,
} from './commit.js';
import { intentKey } from './digests.js';
import { classify, type Outcome } from './outcome.js';
import { recordLateAnswer, settleOverdue } from './recovery.js';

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
  /** Whether the upstream had the tool when it last listed them. */
  has(tool: string): boolean;
  /** The digest of the tool as the upstream last listed it. */
  definitionDigest(tool: string): string;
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
  readonly #now: () => number;
  readonly #monotonic: () => number;

  constructor(options: EngineOptions) {
    const { policy, ledger, reload, keys } = options;
    this.#options = options;
    this.#current = new CurrentPolicy(policy, ledger, reload);
    this.#intentSubkey = keys.subkey('intent');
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
   * not among them.
   *
   * @throws Error with a message that the client may see.
   */
  offered<T extends { readonly name: string }>(tools: readonly T[]): T[] {
    try {
      const { policy } = this.#current.get();
      return tools.filter(
        ({ name }) =>
          policy.mode === 'observe' ||
          evaluate(policy, { tool: name }).decision !== 'deny',
      );
    } catch (error) {
      this.#explain(error);
      throw new Error('The tools cannot be listed now.', { cause: error });
    }
  }

  /** Takes one call from proposal to reply. It does not throw. */
  async call(proposal: Proposal, send: Send): Promise<Reply> {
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

    for (let i = 0; i < DECISIONS; i++) {
      let call: DecidedCall;
      let step: Step;
      try {
        call = this.#decide(proposal, args);
        step = this.#admit(call, this.#objection(proposal, call));
      } catch (error) {
        return notSent(this.#explain(error));
      }
      if (step === 'outdated') continue;
      if (step === 'read') {
        return this.#read(call, () => sendIt(call));
      }
      return 'refusal' in step
        ? refusedReply(step.refusal)
        : this.#send(call, step, (isLate) => sendIt(call, isLate));
    }
    return notSent('the rules for it changed while it was decided');
  }

  /** Looks at the policy and the tool as they are now. */
  #decide({ tool }: Proposal, args: unknown): DecidedCall {
    const current = this.#current.get();
    const { policy } = current;
    const rule = entryOf(policy.tools, tool);
    const identity = { iss: 'local', sub: policy.identity };
    return {
      current,
      identity,
      tool,
      arguments: args,
      effect: rule?.effect ?? 'change',
      ruling: evaluate(policy, { tool }),
      definitionDigest: this.#options.tools.definitionDigest(tool),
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
    // There are no holds yet, so nobody can be asked.
    if (ruling.decision !== 'allow') {
      return { ruleId: ruling.ruleId, reason: 'policy' };
    }
    return undefined;
  }

  /**
   * Checks every gate and commits the call, or records why not, in one
   * transaction. An allowed read has no intent, and passes.
   */
  #admit(call: DecidedCall, objection: Refusal | undefined): Step {
    const { mode } = call.current.policy;
    if (
      objection === undefined &&
      call.effect === 'read' &&
      call.ruling.decision === 'allow'
    ) {
      return 'read';
    }
    const actionId = randomId('a');
    const refusing = (tx: LedgerTransaction, refusal: Refusal) => {
      refuse(tx, call, actionId, refusal);
      return { refusal };
    };
    try {
      return this.#transaction((tx) => {
        assertUnchanged(
          tx,
          call,
          this.#options.tools.definitionDigest(call.tool),
        );
        if (objection) return refusing(tx, objection);
        if (
          mode === 'enforce' &&
          call.effect === 'change' &&
          isInFlight(tx, call)
        ) {
          return refusing(tx, builtin('in-progress'));
        }
        // Read before the commit, so that a pause during it counts too, and
        // after the wait for the ledger, which can be long.
        const committedAt = this.#monotonic();
        try {
          const now = this.#now();
          const { writer } = this;
          const deadline = commit(tx, call, actionId, { writer, now });
          return { actionId, committedAt, deadline };
        } catch (error) {
          if (!(error instanceof LedgerLowSpace) || mode === 'observe') {
            throw error;
          }
          return refusing(tx, builtin('low-space'));
        }
      });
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
    return settled.outcome === 'unknown'
      ? unknownReply(observation, actionId)
      : replyTo(observation);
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
}

/** What became of a call that was decided. */
type Step =
  | { readonly refusal: Refusal }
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

const REFUSED: Record<Exclude<Refusal['reason'], 'policy'>, string> = {
  malformed:
    'its arguments are not a JSON object, or it has parameters that are not supported',
  'unknown-tool': 'the server does not list this tool',
  'in-progress': 'an identical call has no result yet',
  'low-space': 'it could not be recorded',
};

function refusedReply({ ruleId, reason }: Refusal): Reply {
  return toolError(
    reason === 'policy'
      ? `This call was refused by policy (rule ${ruleId}). It has not run.`
      : `This call was refused (rule ${ruleId}): ${REFUSED[reason]}. This call has not run.`,
  );
}
