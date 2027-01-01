import { failedText, resultText } from './commands/verify.js';
import { entriesOf, type Policy } from './policy/schema.js';
import type { VerifyResult } from './verify.js';

/**
 * The name that the counting upstream of this package's own tests gives itself.
 * A card from a run against it says so, and proves nothing about real use.
 */
const TEST_UPSTREAM = 'mcpose-hold-counting-upstream';

/** What the wrappers of a ledger said about the server at their start. */
export interface Starts {
  count: number;
  /** Whether any of them was in front of the test upstream. */
  onTestUpstream: boolean;
}

export const isTestUpstream = (reported: string | undefined): boolean =>
  reported === TEST_UPSTREAM;

const n = (count: number) => count.toLocaleString('en-US');
const some = (count: number, what: string) =>
  count === 0 ? '' : `, ${what} ${n(count)}`;

/**
 * Counts and versions, to be shown to strangers. Everything here is a number,
 * a version or a word of this package. Nothing that somebody chose, such as a
 * name, a rule or a message, may be added, not even in a shortened form.
 */
export function runCard({
  packageVersion,
  nodeVersion,
  ageMs,
  starts,
  policy,
  result,
}: {
  readonly packageVersion: string;
  /** As in `process.versions.node`. */
  readonly nodeVersion: string;
  readonly ageMs: number;
  readonly starts: Starts;
  readonly policy: Policy;
  readonly result: VerifyResult;
}): string {
  const head = `mcpose-hold run card v1
package ${packageVersion}, node ${nodeVersion.split('.', 2).join('.')}`;
  // Nothing vouches for the numbers of a trail that does not verify.
  if (!result.ok) return `${head}\nverify: ${failedText(result)}\n`;

  const { calls, holds, ...trail } = result.report;
  const days = Math.max(0, Math.floor(ageMs / 86_400_000));
  const upstream =
    starts.count === 0 ? 'none' : starts.onTestUpstream ? 'demo' : 'real';
  const tools = entriesOf(policy.tools).map(([, rule]) => rule);
  const change = tools.filter(({ effect }) => effect === 'change').length;
  const asking =
    tools.filter(({ decision }) => decision === 'ask').length +
    (policy.defaults?.undeclared === 'ask' ? 1 : 0);
  const channels = Object.entries(holds.approved).filter(([, c]) => c > 0);
  const approved = channels.reduce((sum, [, count]) => sum + count, 0);
  const by = channels.map(([name, count]) => `${n(count)} ${name}`).join(', ');

  return `${head}, ledger age ${n(days)} ${days === 1 ? 'day' : 'days'}, upstream ${upstream}
mode ${policy.mode}, tools declared ${n(tools.length)} (${n(change)} change, ${n(tools.length - change)} read), rules with ask ${n(asking)}, limits ${n(entriesOf(policy.limits).length)}
calls ${n(calls.changing + calls.reads)} (${n(calls.changing)} changing), holds opened ${n(holds.opened)}, approved ${n(approved)}${by && ` (${by})`}, declined ${n(holds.declined)}, expired ${n(holds.expired)}${some(holds.voided, 'voided')}${some(holds.pending, 'pending')}
refused ${n(calls.refused)}, unknown open ${n(trail.unresolved.length)}, resolved ${n(trail.resolved)}, settled by deadline ${n(trail.settledByDeadline)}
verify: ${resultText(result)}
`;
}
