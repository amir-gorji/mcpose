import type { KnownBody } from './ledger/format.js';

/** An action that waits for something, at the record that left it so. */
export interface OpenAction {
  seq: number;
  actionId: string;
  tool: string;
}

/** What the records of a trail say happened. The writer's word, not proof. */
export interface TrailCounts {
  calls: {
    /** Intents for a tool declared `change`. */
    changing: number;
    /** Read records, and intents for a tool declared `read`. */
    reads: number;
    refused: number;
    /** How many of the calls above were recorded in observe mode. */
    observed: number;
  };
  holds: {
    opened: number;
    /** Approvals by channel. */
    approved: Record<
      'separate-principal' | 'same-user' | 'client-relayed',
      number
    >;
    declined: number;
    expired: number;
    /** Voided for another cause than expiry. */
    voided: number;
    /** Without an approval, a denial or a void. */
    pending: number;
  };
  /** Intents without an outcome. */
  openIntents: OpenAction[];
  /** Unknown outcomes without a resolution. */
  unresolved: OpenAction[];
  resolved: number;
  /** Outcomes that are unknown because the deadline passed. */
  settledByDeadline: number;
  lateAnswers: number;
  conflicts: number;
  /** Outcomes without an open intent, and resolutions without an open unknown. */
  irregular: number;
}

/**
 * Folds records into counts. It keeps only the actions and holds that are
 * still open, so its memory does not grow with the length of the trail.
 */
export class Tally {
  readonly #intents = new Map<string, OpenAction>();
  readonly #unknown = new Map<string, OpenAction>();
  readonly #pending = new Set<string>();
  readonly #calls = { changing: 0, reads: 0, refused: 0, observed: 0 };
  readonly #approved = {
    'separate-principal': 0,
    'same-user': 0,
    'client-relayed': 0,
  };
  readonly #holds = { opened: 0, declined: 0, expired: 0, voided: 0 };
  readonly #counts = {
    resolved: 0,
    settledByDeadline: 0,
    lateAnswers: 0,
    conflicts: 0,
    irregular: 0,
  };

  add(seq: number, body: KnownBody): void {
    switch (body.kind) {
      case 'read':
        this.#call('reads', body.mode);
        break;
      case 'refusal':
        this.#call('refused', body.mode);
        break;
      case 'intent': {
        const { actionId, tool } = body;
        this.#call(body.effect === 'change' ? 'changing' : 'reads', body.mode);
        this.#intents.set(legKey(body), { seq, actionId, tool });
        break;
      }
      case 'outcome': {
        const intent = this.#intents.get(legKey(body));
        this.#intents.delete(legKey(body));
        if (!intent) this.#counts.irregular++;
        if (body.outcome !== 'unknown') break;
        if (body.detail === 'deadline') this.#counts.settledByDeadline++;
        if (intent) this.#unknown.set(body.actionId, { ...intent, seq });
        break;
      }
      case 'resolution':
        this.#counts.resolved++;
        if (!this.#unknown.delete(body.actionId)) this.#counts.irregular++;
        break;
      case 'carried': {
        const { actionId, tool } = body;
        this.#unknown.set(actionId, { seq, actionId, tool });
        break;
      }
      case 'late-answer':
        this.#counts.lateAnswers++;
        break;
      case 'conflict':
        this.#counts.conflicts++;
        break;
      case 'hold':
        this.#holds.opened++;
        this.#pending.add(body.holdId);
        break;
      case 'approval':
        this.#pending.delete(body.holdId);
        if (body.decision === 'approve') this.#approved[body.channel]++;
        else this.#holds.declined++;
        break;
      case 'void':
        this.#pending.delete(body.holdId);
        this.#holds[body.cause === 'expired' ? 'expired' : 'voided']++;
        break;
      case 'genesis':
      case 'policy':
      case 'start':
        break;
    }
  }

  counts(): TrailCounts {
    return {
      calls: this.#calls,
      holds: {
        ...this.#holds,
        approved: this.#approved,
        pending: this.#pending.size,
      },
      openIntents: [...this.#intents.values()],
      unresolved: [...this.#unknown.values()],
      ...this.#counts,
    };
  }

  #call(what: 'changing' | 'reads' | 'refused', mode: string): void {
    this.#calls[what]++;
    if (mode === 'observe') this.#calls.observed++;
  }
}

/** One leg of an action has one intent and one outcome. */
const legKey = ({ leg, actionId }: { leg: number; actionId: string }) =>
  `${leg} ${actionId}`;
