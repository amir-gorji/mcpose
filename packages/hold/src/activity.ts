import type { KnownBody } from './ledger/format.js';

/** How often a rule would have stepped in, had it been enforced. */
export interface WouldHave {
  ruleId: string;
  asked: number;
  refused: number;
}

/** What the trail says about the calls to one tool. */
export interface ToolActivity {
  tool: string;
  /** Calls that were let through, in either mode. */
  calls: number;
  succeeded: number;
  /** Calls that ended in an error or had no effect, and reads without an answer. */
  failed: number;
  /** Calls whose outcome was unknown, also when somebody resolved it later. */
  unknown: number;
  /** Calls that have no outcome yet. */
  inFlight: number;
  refused: number;
  holds: {
    opened: number;
    /** Approved, and used by the call. */
    used: number;
    /** Approved, and waiting for the call. */
    approved: number;
    declined: number;
    expired: number;
    voided: number;
    pending: number;
  };
  /** By rule, for calls in observe mode that the policy does not allow. */
  wouldHave: WouldHave[];
}

type HoldState = Exclude<keyof ToolActivity['holds'], 'opened'>;

/**
 * Folds the records of a trail into counts per tool. What happens to a call or
 * a hold later counts at the time it began, so the numbers of a period add up.
 */
export class Activity {
  readonly #since: number;
  readonly #tools = new Map<string, ToolActivity>();
  /** Calls without an outcome, by action. */
  readonly #open = new Map<string, ToolActivity>();
  /** Holds that have not ended, by hold. */
  readonly #held = new Map<
    string,
    { of: ToolActivity['holds']; state: HoldState }
  >();

  /** `since` is in milliseconds since the epoch. */
  constructor(since = 0) {
    this.#since = since;
  }

  /** `at` is the time in the record. */
  add(at: string, body: KnownBody): void {
    switch (body.kind) {
      case 'outcome': {
        const of = this.#open.get(body.actionId);
        if (!of) return;
        this.#open.delete(body.actionId);
        of.inFlight--;
        if (body.outcome === 'not-sent') of.failed++;
        else of[body.outcome]++;
        return;
      }
      case 'approval':
        this.#move(
          body.holdId,
          body.decision === 'approve' ? 'approved' : 'declined',
        );
        return;
      case 'void':
        this.#move(
          body.holdId,
          body.cause === 'expired' ? 'expired' : 'voided',
        );
        return;
      case 'intent':
        // Also when the call is in the period and its hold is not.
        if (body.holdId !== undefined) this.#move(body.holdId, 'used');
        break;
      case 'read':
      case 'refusal':
      case 'hold':
        break;
      default:
        return;
    }
    if (Date.parse(at) < this.#since) return;

    const of = this.#of(body.tool);
    switch (body.kind) {
      case 'read':
        of.calls++;
        of[body.result === 'ok' ? 'succeeded' : 'failed']++;
        break;
      case 'refusal':
        of.refused++;
        break;
      case 'hold':
        of.holds.opened++;
        of.holds.pending++;
        this.#held.set(body.holdId, { of: of.holds, state: 'pending' });
        break;
      case 'intent':
        of.calls++;
        of.inFlight++;
        this.#open.set(body.actionId, of);
        if (body.mode === 'observe' && body.decision !== 'allow') {
          wouldHave(of, body.ruleId)[
            body.decision === 'ask' ? 'asked' : 'refused'
          ]++;
        }
        break;
    }
  }

  /** By name of the tool. */
  tools(): ToolActivity[] {
    return [...this.#tools.values()].sort((a, b) => (a.tool < b.tool ? -1 : 1));
  }

  #move(holdId: string, to: HoldState): void {
    const hold = this.#held.get(holdId);
    if (!hold) return;
    hold.of[hold.state]--;
    hold.of[to]++;
    hold.state = to;
    if (to !== 'approved') this.#held.delete(holdId);
  }

  #of(tool: string): ToolActivity {
    let of = this.#tools.get(tool);
    if (!of) {
      of = {
        tool,
        calls: 0,
        succeeded: 0,
        failed: 0,
        unknown: 0,
        inFlight: 0,
        refused: 0,
        holds: {
          opened: 0,
          used: 0,
          approved: 0,
          declined: 0,
          expired: 0,
          voided: 0,
          pending: 0,
        },
        wouldHave: [],
      };
      this.#tools.set(tool, of);
    }
    return of;
  }
}

function wouldHave(of: ToolActivity, ruleId: string): WouldHave {
  let found = of.wouldHave.find((rule) => rule.ruleId === ruleId);
  if (!found) {
    found = { ruleId, asked: 0, refused: 0 };
    of.wouldHave.push(found);
  }
  return found;
}

/** The same over all tools, by name of the rule. */
export function byRule(
  tools: readonly ToolActivity[],
): (WouldHave & { tools: string[] })[] {
  const rules = new Map<string, WouldHave & { tools: string[] }>();
  for (const { tool, wouldHave } of tools) {
    for (const { ruleId, asked, refused } of wouldHave) {
      const sum = rules.get(ruleId) ?? {
        ruleId,
        asked: 0,
        refused: 0,
        tools: [],
      };
      sum.asked += asked;
      sum.refused += refused;
      sum.tools.push(tool);
      rules.set(ruleId, sum);
    }
  }
  return [...rules.values()].sort((a, b) => (a.ruleId < b.ruleId ? -1 : 1));
}
