import { canonicalJson } from '../canonical.js';
import { asciiJson } from '../text.js';
import { defaultsOf, MAX_NAME_LENGTH, type Policy } from './schema.js';

const MAX_HINT_LENGTH = 200;

interface ListedTool {
  readonly name: string;
  /** The upstream's own words. */
  readonly annotations?: object | undefined;
}

/**
 * The text of a first policy: it observes, and it lists every tool as a change
 * that is denied. What the upstream says about a tool is a note, because only
 * the operator can say that a tool is a read.
 *
 * `skipped` are the tools with a name that a policy cannot hold. The default
 * denies them.
 */
export function draftPolicy(options: {
  readonly identity: string;
  readonly upstream: string;
  readonly tools: readonly ListedTool[];
}): { text: string; skipped: string[] } {
  const { identity, upstream, tools } = options;
  const fits = ({ name }: ListedTool) =>
    name !== '' && name.length <= MAX_NAME_LENGTH && !name.includes('*');
  const names = { version: 1, mode: 'observe', identity, upstream } as const;
  const policy: Policy = {
    ...names,
    defaults: defaultsOf(names),
    // Not by assignment: a tool can have the name "__proto__".
    tools: Object.fromEntries(
      tools
        .filter(fits)
        .map((tool) => [
          tool.name,
          { effect: 'change', decision: 'deny', note: hint(tool) },
        ]),
    ),
    approval: { sameUser: 'refuse' },
    approvers: {},
  };
  return {
    text: `${JSON.stringify(policy, null, 2)}\n`,
    skipped: tools.filter((tool) => !fits(tool)).map(({ name }) => name),
  };
}

function hint({ annotations = {} }: ListedTool): string {
  const said = Object.entries(annotations)
    .sort(([a], [b]) => (a < b ? -1 : 1))
    .map(([key, value]) => asciiJson(`${key} ${canonicalJson(value)}`))
    .join(', ');
  const shown =
    said.length > MAX_HINT_LENGTH
      ? `${said.slice(0, MAX_HINT_LENGTH)}...`
      : said;
  return `the server says${shown === '' ? ' nothing about it' : `: ${shown}`} (untrusted, decide yourself)`;
}
