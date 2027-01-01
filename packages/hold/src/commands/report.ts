import { Activity, byRule, type ToolActivity } from '../activity.js';
import { type OpenHold, openHolds } from '../approval/open-holds.js';
import { type Command, parseCommandLine, UsageError } from '../command.js';
import { exhaustedUntil, type Usage, usageOf } from '../engine/limits.js';
import { type OpenUnknown, openUnknowns } from '../engine/resolve.js';
import { version } from '../index.js';
import { loadKeys } from '../keys.js';
import type { KnownBody, LedgerRecord } from '../ledger/format.js';
import { type Ledger, openLedger } from '../ledger/store.js';
import { assertActive } from '../policy/activate.js';
import { loadPolicy } from '../policy/load.js';
import {
  entriesOf,
  parseDuration,
  type Policy,
  PolicyError,
} from '../policy/schema.js';
import { isTestUpstream, runCard, type Starts } from '../run-card.js';
import { stateDirectory } from '../state-dir.js';
import { table } from '../table.js';
import { terminalSafe } from '../text.js';
import { printable, verifyTrail, type VerifyResult } from '../verify.js';
import { resultText } from './verify.js';

/** How many scopes of a limit are shown, the busiest first. */
const MAX_SCOPES = 3;
/** From here on a limit is named among the open items. */
const NEAR_PERCENT = 80;
/** Enough to tell two scopes apart. */
const TAG_LENGTH = 12;

/** `report [--since <duration>] [--json]`, or `report --share` */
export const reportCommand: Command = async (args, output, env) => {
  const { values, positionals } = parseCommandLine(args, {
    since: { type: 'string' },
    json: { type: 'boolean' },
    share: { type: 'boolean' },
    state: { type: 'string' },
  });
  if (positionals.length > 0) {
    throw new UsageError('report takes no arguments, only options');
  }
  const { since, json = false, share = false } = values;
  const period = since === undefined ? undefined : parseDuration(since);
  if (since !== undefined && !period) {
    throw new UsageError('--since takes a duration like 30m, 24h or 7d');
  }
  if (share && (json || since !== undefined)) {
    throw new UsageError(
      'report --share prints one card about the whole ledger, and takes neither --since nor --json',
    );
  }

  const stateDir = stateDirectory(values.state, env);
  const keys = loadKeys({ stateDir, env });
  const ledger = openLedger({ stateDir, keys });
  try {
    const now = Date.now();
    const from = period === undefined ? undefined : now - period;
    // First, because it records what became of calls and holds whose time is
    // up, as every command does that writes.
    const unknowns = openUnknowns(ledger, now);
    const activity = new Activity(from);
    const starts: Starts = { count: 0, onTestUpstream: false };
    let createdAt = now;
    const result = await verifyTrail(
      watched(ledger.read(), (at, body) => {
        activity.add(at, body);
        if (body.kind === 'genesis') createdAt = Date.parse(at);
        if (body.kind !== 'start') return;
        starts.count++;
        starts.onTestUpstream ||= isTestUpstream(body.upstreamServer);
      }),
      { publicKey: keys.publicKey },
    );

    if (share) {
      const policy = loadPolicy(stateDir);
      assertActive(policy, ledger);
      const card = runCard({
        packageVersion: version,
        nodeVersion: process.versions.node,
        ageMs: now - createdAt,
        starts,
        policy,
        result,
      });
      await output.stdout(card);
      return result.ok ? 0 : 1;
    }

    const report = reportOf({
      from,
      result,
      tools: activity.tools(),
      limits: limitsOf(stateDir, ledger, now),
      unknowns,
      holds: openHolds(ledger, now),
    });
    await output.stdout(
      json
        ? `${terminalSafe(JSON.stringify(report, null, 2))}\n`
        : textOf(report),
    );
    return result.ok ? 0 : 1;
  } finally {
    ledger.close();
  }
};

/** Passes records on, and shows each one once the reader is done with it. */
function* watched(
  records: Iterable<LedgerRecord>,
  see: (at: string, body: KnownBody) => void,
): Generator<LedgerRecord, void, undefined> {
  for (const record of records) {
    yield record;
    // The verifier stops at a record that does not fit, and never comes here.
    see(record.body['at'] as string, record.body as unknown as KnownBody);
  }
}

interface LimitUsage {
  limit: string;
  window: string;
  max: string;
  /** `calls`, or the unit of the amount. */
  unit: string;
  /** How many scopes have something in the window. */
  scopes: number;
  busiest: Usage[];
  /** Only while it counts as used up, because the ledger replaced another. */
  exhaustedUntil?: string;
}

/** The limits are in the policy only, so without it nothing can be said. */
function limitsOf(
  stateDir: string,
  ledger: Ledger,
  now: number,
): LimitUsage[] | { unavailable: string } {
  let policy: Policy;
  try {
    policy = loadPolicy(stateDir);
    assertActive(policy, ledger);
  } catch (error) {
    if (!(error instanceof PolicyError)) throw error;
    return { unavailable: error.message };
  }
  return entriesOf(policy.limits).map(([limit, rule]) => {
    const usage = usageOf(ledger, limit, rule, now);
    const until = exhaustedUntil(ledger, rule, now);
    return {
      limit,
      window: rule.window,
      max: rule.max,
      unit: 'arg' in rule.quantity ? rule.quantity.unit : 'calls',
      scopes: usage.length,
      ...(until !== undefined && { exhaustedUntil: timeOf(until) }),
      busiest: usage.slice(0, MAX_SCOPES).map(({ scopeTag, percent }) => ({
        scopeTag: scopeTag.slice(0, TAG_LENGTH),
        percent,
      })),
    };
  });
}

interface OpenItem {
  what: 'trail' | 'unknown-outcome' | 'pending-hold' | 'limit';
  /** The action, the hold or the limit. */
  id: string;
  text: string;
  /** What to do about it. */
  next: string;
}

interface Report {
  /** Absent when the report is about the whole ledger. */
  since?: string;
  verify: { ok: boolean; text: string };
  tools: ToolActivity[];
  wouldHave: ReturnType<typeof byRule>;
  limits: LimitUsage[] | { unavailable: string };
  open: OpenItem[];
}

function reportOf({
  from,
  result,
  tools,
  limits,
  unknowns,
  holds,
}: {
  readonly from: number | undefined;
  readonly result: VerifyResult;
  readonly tools: ToolActivity[];
  readonly limits: LimitUsage[] | { unavailable: string };
  readonly unknowns: readonly OpenUnknown[];
  readonly holds: readonly OpenHold[];
}): Report {
  // Nothing vouches for what a trail says that does not verify.
  const vouched = result.ok ? tools : [];
  return {
    ...(from !== undefined && { since: new Date(from).toISOString() }),
    verify: { ok: result.ok, text: resultText(result) },
    tools: vouched,
    wouldHave: byRule(vouched),
    limits,
    open: [
      ...(result.ok ? [] : [damagedItem]),
      ...unknowns.map(unknownItem),
      ...holds.filter(({ state }) => state === 'pending').map(holdItem),
      ...('unavailable' in limits ? [] : limits.flatMap(limitItems)),
    ],
  };
}

const damagedItem: OpenItem = {
  what: 'trail',
  id: 'trail',
  text: 'the trail does not verify, so the calls in it are not counted here',
  next: 'find out who changed the ledger, and keep the file',
};

const unknownItem = ({ actionId, tool, since }: OpenUnknown): OpenItem => ({
  what: 'unknown-outcome',
  id: actionId,
  text: `the outcome of a call to ${printable(tool)} is unknown since ${timeOf(since)}`,
  next: `look at the server, then run: mcpose-hold resolve ${actionId} (--succeeded | --failed) --note <text>`,
});

const holdItem = ({ holdId, tool, expiresAt }: OpenHold): OpenItem => ({
  what: 'pending-hold',
  id: holdId,
  text: `a call to ${printable(tool)} waits for approval until ${timeOf(expiresAt)}`,
  next: `an approver runs: mcpose-hold approve ${holdId}, or deny ${holdId}`,
});

const limitItems = ({
  limit,
  busiest,
  window,
  exhaustedUntil,
}: LimitUsage): OpenItem[] => {
  if (exhaustedUntil !== undefined) {
    return [
      {
        what: 'limit',
        id: limit,
        text: `${printable(limit)} counts as used up until ${exhaustedUntil}, because this ledger replaced another one`,
        next: 'wait, or ask whoever replaced the ledger',
      },
    ];
  }
  return busiest
    .filter(({ percent }) => percent >= NEAR_PERCENT)
    .map(({ scopeTag, percent }) => ({
      what: 'limit',
      id: limit,
      text: `${percent}% of ${printable(limit)} is used for the scope ${scopeTag}`,
      next: `calls that do not fit are refused until earlier ones are older than ${window}. To allow more, change the limit in policy.json and activate it`,
    }));
};

const timeOf = (ms: number) => new Date(ms).toISOString();
const n = (count: number) => count.toLocaleString('en-US');

/** The same numbers for a person. */
function textOf(report: Report): string {
  const { since, verify, tools, wouldHave, limits, open } = report;
  const calls =
    tools.length === 0
      ? 'no calls\n'
      : table([
          [
            'TOOL',
            'CALLS',
            'SUCCEEDED',
            'FAILED',
            'UNKNOWN',
            'NO OUTCOME YET',
            'REFUSED',
          ],
          ...tools.map((tool) => [
            printable(tool.tool),
            n(tool.calls),
            n(tool.succeeded),
            n(tool.failed),
            n(tool.unknown),
            n(tool.inFlight),
            n(tool.refused),
          ]),
        ]);
  const held = tools.filter(({ holds }) => holds.opened > 0);
  const sections = [
    `verify  ${verify.text}\n`,
    `calls ${since === undefined ? 'since the ledger began' : `since ${since}`}\n${calls}`,
  ];
  if (held.length > 0) {
    const states = [
      'opened',
      'used',
      'approved',
      'declined',
      'expired',
      'voided',
      'pending',
    ] as const;
    sections.push(
      `holds\n${table([
        [
          'TOOL',
          ...states.map((state) =>
            state === 'approved' ? 'APPROVED, NOT USED' : state.toUpperCase(),
          ),
        ],
        ...held.map(({ tool, holds }) => [
          printable(tool),
          ...states.map((state) => n(holds[state])),
        ]),
      ])}`,
    );
  }
  if (wouldHave.length > 0) {
    sections.push(
      `in observe mode, what the policy would have done\n${table([
        ['RULE', 'ASKED', 'REFUSED', 'TOOLS'],
        ...wouldHave.map((rule) => [
          printable(rule.ruleId),
          n(rule.asked),
          n(rule.refused),
          rule.tools.map(printable).join(', '),
        ]),
      ])}`,
    );
  }
  if ('unavailable' in limits) {
    sections.push(`limits are not shown: ${limits.unavailable}\n`);
  } else if (limits.length > 0) {
    sections.push(
      `limits now\n${table([
        ['LIMIT', 'CEILING', 'USED', 'SCOPE'],
        ...limits.flatMap((each) => {
          const { limit, max, unit, window, busiest } = each;
          const ceiling = `${max} ${printable(unit)} in ${window}`;
          if (each.exhaustedUntil !== undefined) {
            return [[printable(limit), ceiling, 'used up', '']];
          }
          return busiest.length === 0
            ? [[printable(limit), ceiling, '0%', '']]
            : busiest.map(({ percent, scopeTag }) => [
                printable(limit),
                ceiling,
                `${percent}%`,
                scopeTag,
              ]);
        }),
      ])}`,
    );
  }
  sections.push(
    open.length === 0
      ? 'nothing is open\n'
      : `open\n${open.map(({ id, text, next }) => `- ${printable(id)}: ${text}.\n  Next: ${next}.\n`).join('')}`,
  );
  return sections.join('\n');
}
