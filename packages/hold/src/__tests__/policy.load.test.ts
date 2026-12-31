import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { loadPolicy, parsePolicy, policyDigest } from '../policy/load.js';
import { defaultsOf, parseDuration, PolicyError } from '../policy/schema.js';
import { digestOf } from './ledger.helpers.js';
import { changed, designPolicy, smallPolicy } from './policy.helpers.js';

/** The message of the refusal, which is one line of printable ASCII. */
function refusal(text: string): string {
  try {
    parsePolicy(text);
  } catch (error) {
    expect(error).toBeInstanceOf(PolicyError);
    const { message } = error as Error;
    expect(message).toMatch(/^[ -~]+$/);
    return message;
  }
  throw new Error('the policy was accepted');
}

const credit = ['limits', 'credit-per-customer'];
const otherLimit = {
  quantity: { arg: '/amount', unit: 'USD', decimals: 2 },
  scope: { identity: true },
  window: '1h',
  max: '5',
};

describe('the policy loader accepts', () => {
  it('the policy of the design document', () => {
    expect(parsePolicy(designPolicy)).toEqual(JSON.parse(designPolicy));
  });

  it('a policy with only the four required keys', () => {
    expect(parsePolicy(JSON.stringify(smallPolicy))).toEqual(smallPolicy);
  });

  it('a note on every object', () => {
    const annotate = (value: unknown): unknown =>
      typeof value !== 'object' || value === null || Array.isArray(value)
        ? value
        : {
            note: 'why',
            ...Object.fromEntries(
              Object.entries(value).map(([k, v]) => [k, annotate(v)]),
            ),
          };
    const noted = annotate(JSON.parse(designPolicy));
    expect(parsePolicy(JSON.stringify(noted))).toEqual(noted);
  });

  it.each([
    ['a repeat window of 0', changed(['defaults', 'repeatWindow'], 0)],
    ['a repeat window of 0s', changed(['defaults', 'repeatWindow'], '0s')],
    [
      'a count limit',
      changed([...credit, 'quantity'], { count: true })
        .replace('"500.00"', '"5"')
        .replace('"200.00"', '"3"'),
    ],
    ['a limit per identity', changed([...credit, 'scope'], { identity: true })],
    ['askAbove equal to max', changed([...credit, 'askAbove'], '500')],
    [
      'a tool called note',
      changed(['tools', 'note'], { effect: 'read', decision: 'allow' }),
    ],
    [
      'a held change with no approver in observe mode',
      JSON.stringify({
        ...smallPolicy,
        mode: 'observe',
        tools: { t: { effect: 'change', decision: 'ask' } },
      }),
    ],
    [
      'a held change with the same-user opt-in',
      JSON.stringify({
        ...smallPolicy,
        approval: { sameUser: 'allow-agent-may-approve-itself' },
        tools: { t: { effect: 'change', decision: 'ask' } },
      }),
    ],
    [
      'a held read with no approver',
      JSON.stringify({
        ...smallPolicy,
        tools: { t: { effect: 'read', decision: 'ask' } },
      }),
    ],
    [
      'a deny rule under the default',
      changed(['tools', 'volume_delete'], {
        effect: 'change',
        decision: 'deny',
      }),
    ],
  ])('%s', (_name, text) => {
    expect(parsePolicy(text)).toEqual(JSON.parse(text));
  });
});

describe('the policy loader refuses', () => {
  it.each<[string, (string | number)[], unknown, string]>([
    // A missing key.
    ['no version', ['version'], undefined, 'read in another sense'],
    ['no mode', ['mode'], undefined, 'whether the policy stops anything'],
    ['no identity', ['identity'], undefined, 'who made a call'],
    ['no upstream', ['upstream'], undefined, 'the server that a call went to'],
    [
      'a rule without effect',
      ['tools', 'volume_list', 'effect'],
      undefined,
      'as if it were a read',
    ],
    [
      'a rule without decision',
      ['tools', 'volume_list', 'decision'],
      undefined,
      'whether the tool is open',
    ],
    ['a limit without max', [...credit, 'max'], undefined, 'no ceiling'],
    [
      'a limit without scope',
      [...credit, 'scope'],
      undefined,
      'whose calls add up',
    ],
    [
      'a limit without window',
      [...credit, 'window'],
      undefined,
      'which calls still count',
    ],
    [
      'a limit without quantity',
      [...credit, 'quantity'],
      undefined,
      'nothing to add up',
    ],
    [
      'a quantity without unit',
      [...credit, 'quantity', 'unit'],
      undefined,
      'what the ceiling means',
    ],
    [
      'an approver without token',
      ['approvers', 'dana', 'tokenSha256'],
      undefined,
      'could never answer',
    ],
    // A value outside its set.
    ['another version', ['version'], 2, 'another sense'],
    [
      'a misspelt mode',
      ['mode'],
      'enforced',
      'whether the policy stops anything',
    ],
    ['an empty identity', ['identity'], '', 'who made a call'],
    [
      'an upstream that is no string',
      ['upstream'],
      7,
      'the server that a call went to',
    ],
    [
      'a misspelt effect',
      ['tools', 'volume_delete', 'effect'],
      'chnage',
      'as if it were a read',
    ],
    [
      'a misspelt decision',
      ['tools', 'volume_delete', 'decision'],
      'aks',
      'would not hold or refuse',
    ],
    [
      'a decision in another case',
      ['tools', 'volume_delete', 'decision'],
      'Deny',
      'would not hold or refuse',
    ],
    [
      'an open default',
      ['defaults', 'undeclared'],
      'allow',
      'closed by default',
    ],
    [
      'a misspelt default',
      ['defaults', 'undeclared'],
      'refuse',
      'what happens to a tool',
    ],
    [
      'a loose same-user value',
      ['approval', 'sameUser'],
      'allow',
      'approve its own calls',
    ],
    [
      'no pending holds',
      ['approval', 'pendingPerIdentity'],
      0,
      'no usable bound',
    ],
    [
      'a recovery flag as text',
      ['tools', 'volume_restore', 'recovery'],
      'yes',
      'held up by the failure',
    ],
    [
      'a misspelt onReportedError',
      ['tools', 'credit_issue', 'onReportedError'],
      'none',
      'changed nothing',
    ],
    [
      'a note that is no string',
      ['tools', 'volume_list', 'note'],
      { decision: 'deny' },
      'would be ignored',
    ],
    [
      'a note between tools that is a list',
      ['tools', 'note'],
      ['deny'],
      'Nothing in it would apply',
    ],
    [
      'a rule as text',
      ['tools', 'volume_list'],
      'allow',
      'Nothing in it would apply',
    ],
    [
      'tools as a list',
      ['tools'],
      ['volume_list'],
      'Nothing in it would apply',
    ],
    ['tools as null', ['tools'], null, 'Nothing in it would apply'],
    [
      'a webhook of another kind',
      ['notify', 'webhook'],
      'file:///etc/hosts',
      'Nobody would be told',
    ],
    [
      'a webhook that is no URL',
      ['notify', 'webhook'],
      'chat',
      'Nobody would be told',
    ],
    [
      'includeSummary as text',
      ['notify', 'includeSummary'],
      'false',
      'without anyone deciding',
    ],
    // An unknown key, at every depth.
    ['an unknown key at the top', ['tool'], {}, 'would be ignored'],
    [
      'a rule for everything else',
      ['except'],
      ['volume_delete'],
      'would be ignored',
    ],
    ['an unknown default', ['defaults', 'holdwait'], '45s', 'would be ignored'],
    [
      'an unknown key in a rule',
      ['tools', 'volume_list', 'desicion'],
      'deny',
      'would be ignored',
    ],
    ['an unknown key in a limit', [...credit, 'min'], '1', 'would be ignored'],
    [
      'an unknown key in a quantity',
      [...credit, 'quantity', 'units'],
      'EUR',
      'would be ignored',
    ],
    [
      'a scope of two kinds',
      [...credit, 'scope', 'identity'],
      true,
      'would be ignored',
    ],
    [
      'an unknown key in approval',
      ['approval', 'auto'],
      true,
      'would be ignored',
    ],
    [
      'an unknown key in an approver',
      ['approvers', 'dana', 'token'],
      'x',
      'would be ignored',
    ],
    ['an unknown key in notify', ['notify', 'url'], 'x', 'would be ignored'],
    // Names.
    [
      'an empty tool name',
      ['tools', ''],
      { effect: 'read', decision: 'allow' },
      'never apply',
    ],
    [
      'a wildcard tool name',
      ['tools', 'volume_*'],
      { effect: 'read', decision: 'allow' },
      'only a tool with exactly this name',
    ],
    [
      'an approver equal to the identity',
      ['approvers', 'ops-agent'],
      { tokenSha256: digestOf('other') },
      'its own calls',
    ],
    [
      'an approver named like an operator',
      ['approvers', 'os:dana'],
      { tokenSha256: digestOf('other') },
      'the wrong kind of approver',
    ],
    [
      'two approvers with one token',
      ['approvers', 'erin'],
      { tokenSha256: digestOf('token') },
      'which of the two',
    ],
    [
      'an unknown approver in a rule',
      ['tools', 'volume_delete', 'approvers', 0],
      'dan',
      'could answer a hold',
    ],
    // Lists.
    [
      'no approvers in a rule',
      ['tools', 'volume_delete', 'approvers'],
      [],
      'as nobody and as anybody',
    ],
    [
      'no identity fields',
      ['tools', 'volume_delete', 'identityFields'],
      [],
      'count as a repeat',
    ],
    [
      'an empty list of limits',
      ['tools', 'credit_issue', 'limits'],
      [],
      'nothing would limit it',
    ],
    [
      'limits that are no list',
      ['tools', 'credit_issue', 'limits'],
      'credit-per-customer',
      'would not apply',
    ],
    [
      'a limit named twice',
      ['tools', 'credit_issue', 'limits', 1],
      'credit-per-customer',
      'apply once',
    ],
    // Limits.
    [
      'a limit that does not exist',
      ['tools', 'volume_delete', 'limits'],
      ['credit'],
      'would not be limited',
    ],
    [
      'a limit called constructor',
      ['tools', 'volume_delete', 'limits'],
      ['constructor'],
      'would not be limited',
    ],
    [
      'a limit that no tool uses',
      ['limits', 'spare'],
      otherLimit,
      'nothing would count',
    ],
    ['a negative max', [...credit, 'max'], '-5', 'no ceiling'],
    ['a max as a number', [...credit, 'max'], 500, 'no ceiling'],
    ['a max with an exponent', [...credit, 'max'], '5e2', 'no ceiling'],
    ['a max with a comma', [...credit, 'max'], '1,000', 'no ceiling'],
    ['a max with too many decimals', [...credit, 'max'], '500.001', 'exactly'],
    [
      'an askAbove above max',
      [...credit, 'askAbove'],
      '500.01',
      'before anyone is asked',
    ],
    [
      'a longer askAbove above max',
      [...credit, 'askAbove'],
      '1000',
      'before anyone is asked',
    ],
    ['a malformed askAbove', [...credit, 'askAbove'], '.5', 'never ask'],
    [
      'a quantity in a list',
      [...credit, 'quantity', 'arg'],
      '/items/0/amount',
      'would not count',
    ],
    [
      'a quantity at the end of a list',
      [...credit, 'quantity', 'arg'],
      '/items/-',
      'would not count',
    ],
    [
      'a scope in a list',
      [...credit, 'scope', 'arg'],
      '/items/0/customer',
      'would not count',
    ],
    [
      'a list of quantities',
      [...credit, 'quantity', 'arg'],
      ['/a', '/b'],
      'no quantity',
    ],
    [
      'a quantity with a wildcard',
      [...credit, 'quantity', 'arg'],
      '/items/*',
      'no quantity',
    ],
    [
      'amounts in several units',
      [...credit, 'quantity', 'unit'],
      ['EUR', 'USD'],
      'no sum',
    ],
    [
      'decimals out of range',
      [...credit, 'quantity', 'decimals'],
      19,
      'exactly',
    ],
    [
      'a count that is false',
      [...credit, 'quantity'],
      { count: false },
      'count nothing',
    ],
    ['a window of nothing', [...credit, 'window'], '0s', 'never add up'],
    [
      'a pointer without a slash',
      ['tools', 'volume_delete', 'identityFields', 0],
      'id',
      'not be recognised',
    ],
    [
      'a pointer with a bad escape',
      [...credit, 'scope', 'arg'],
      '/a~2',
      'no scope',
    ],
    [
      'recovery with limits',
      ['tools', 'credit_issue', 'recovery'],
      true,
      'undo damage',
    ],
    [
      'a limit on an allowed read',
      ['tools', 'credit_issue', 'effect'],
      'read',
      'never count',
    ],
    // Durations.
    [
      'a duration without a unit',
      ['defaults', 'settleAfter'],
      '300',
      'while it still runs',
    ],
    [
      'a duration as a number',
      ['defaults', 'approvalTtl'],
      900,
      'when to expire',
    ],
    [
      'a fraction of a duration',
      ['defaults', 'holdWait'],
      '1.5m',
      'how long to wait',
    ],
    [
      'a zero approvalTtl',
      ['defaults', 'approvalTtl'],
      '0m',
      'expire as it opens',
    ],
    [
      'a zero upstreamTimeout',
      ['defaults', 'upstreamTimeout'],
      '0s',
      'time out as it is sent',
    ],
    [
      'a timer that Node.js cannot hold',
      ['defaults', 'upstreamTimeout'],
      '25d',
      'ends at once',
    ],
    [
      'holdWait above approvalTtl',
      ['defaults', 'holdWait'],
      '16m',
      'has expired',
    ],
  ])('%s', (_name, path, value, consequence) => {
    const message = refusal(changed(path, value));
    // A problem between two keys of an object is reported at one of them.
    const place = `policy.json /${path.slice(0, Math.max(1, path.length - 1)).join('/')}`;
    expect(message.startsWith(place), message).toBe(true);
    expect(message).toContain(consequence);
  });

  it('holdWait above an approvalTtl when only one is given', () => {
    const text = JSON.stringify({
      ...smallPolicy,
      defaults: { approvalTtl: '30s' },
    });
    expect(refusal(text)).toContain(
      'policy.json /defaults/holdWait is "45s", longer than the approvalTtl of "30s"',
    );
  });

  it('two limits that read one argument in two units', () => {
    const document = JSON.parse(designPolicy) as {
      limits: Record<string, unknown>;
      tools: { credit_issue: { limits: string[] } };
    };
    document.limits['usd'] = otherLimit;
    document.tools.credit_issue.limits.push('usd');
    expect(refusal(JSON.stringify(document))).toMatch(
      /^policy\.json \/tools\/credit_issue\/limits\/1 is "usd".*"USD".*"EUR".*wrong unit/,
    );
  });

  const askTool = { effect: 'change', decision: 'ask' };
  const askLimit = {
    quantity: { count: true },
    scope: { identity: true },
    window: '1h',
    max: '5',
    askAbove: '3',
  };
  it.each([
    ['a tool', '/tools/t/decision', { tools: { t: askTool } }],
    [
      'the default',
      '/defaults/undeclared',
      { defaults: { undeclared: 'ask' } },
    ],
    [
      'a limit',
      '/limits/l/askAbove',
      {
        limits: { l: askLimit },
        tools: { t: { effect: 'change', decision: 'allow', limits: ['l'] } },
      },
    ],
    [
      'a tool, with only a note for approvers',
      '/tools/t/decision',
      { tools: { t: askTool }, approvers: { note: 'none yet' } },
    ],
  ])('to ask for %s when nobody could answer', (_name, path, extra) => {
    const message = refusal(JSON.stringify({ ...smallPolicy, ...extra }));
    expect(message).toContain(`policy.json ${path} is`);
    expect(message).toContain('nobody could ever answer');
  });

  it.each([
    ['a comment', '{ // open\n}', 'not valid JSON'],
    ['an empty file', '', 'not valid JSON'],
    ['a document that is a list', '[]', 'policy.json is a list'],
    ['a byte order mark', `\u{feff}${designPolicy}`, 'not valid JSON'],
  ])('%s', (_name, text, problem) => {
    expect(refusal(text)).toContain(problem);
  });

  it.each([
    [
      'a rule',
      '"volume_list":',
      '"volume_delete": {}, "volume_list":',
      '/tools/volume_delete',
    ],
    [
      'a decision',
      '"decision": "ask"',
      '"decision": "allow", "decision": "ask"',
      '/tools/volume_delete/decision',
    ],
    [
      'a decision under an escape',
      '"decision": "ask"',
      '"decision": "ask", "decisio\\u006e": "allow"',
      '/tools/volume_delete/decision',
    ],
    [
      '__proto__',
      '"volume_list":',
      '"__proto__": {}, "__proto__": {}, "volume_list":',
      '/tools/__proto__',
    ],
    ['the mode', '"version": 1', '"version": 1, "mode": "observe"', '/mode'],
  ])('%s that is there twice', (_name, from, to, path) => {
    expect(refusal(designPolicy.replace(from, to))).toContain(
      `policy.json ${path} is there twice`,
    );
  });

  it('no string that only looks like structure', () => {
    const text = designPolicy.replace(
      '"/id"',
      '"/id", "/{\\"a\\":1,}", "/\\\\"',
    );
    expect(() => parsePolicy(text)).not.toThrow();
  });

  it.each(['5.0', '5e0', '-0', '9007199254740993', '1e999'])(
    'the number %s, which would be read as another',
    (number) => {
      const text = designPolicy.replace(
        '"pendingPerIdentity": 5',
        `"pendingPerIdentity": ${number}`,
      );
      expect(refusal(text)).toContain(
        `policy.json /approval/pendingPerIdentity is the number ${number}`,
      );
    },
  );

  it('a name that is too long for a record', () => {
    const name = 'n'.repeat(257);
    for (const path of [['identity'], ['upstream']]) {
      expect(refusal(changed(path, name))).toContain('at most 256 characters');
    }
    const rule = { effect: 'read', decision: 'allow' };
    expect(refusal(changed(['tools', name], rule))).toContain(
      'longer than 256 characters',
    );
    parsePolicy(changed(['tools', name.slice(1)], rule));
  });

  it('without repeating a value that can be a secret', () => {
    const secret = 'tok-3f9a';
    for (const text of [
      changed(['approvers', 'dana', 'tokenSha256'], secret),
      changed(['notify', 'webhook'], secret),
      `${designPolicy} ${secret}`,
    ]) {
      expect(refusal(text)).not.toContain(secret);
    }
  });

  it('hostile names and values, and shows them as escapes', () => {
    expect(refusal(changed(['tools', 'a\n\u{202e}/b'], {}))).toContain(
      '/tools/a\\u000a\\u202e~1b/effect is missing',
    );
    expect(refusal(changed(['mode'], `\x1b[2J${'x'.repeat(10_000)}`))).toMatch(
      /"\\u001b\[2Jx+" and \d+ more characters/,
    );
  });

  it('a deeply nested value without exhausting the stack', () => {
    const deep = '['.repeat(100_000) + ']'.repeat(100_000);
    expect(
      refusal(designPolicy.replace('"version": 1', `"version": ${deep}`)),
    ).toContain('/version is a list');
  });
});

describe('loadPolicy', () => {
  let stateDir: string;
  beforeEach(() => {
    stateDir = mkdtempSync(join(tmpdir(), 'mcpose-hold-policy-'));
  });
  afterEach(() => rmSync(stateDir, { recursive: true, force: true }));

  it('reads policy.json in the state directory', () => {
    writeFileSync(join(stateDir, 'policy.json'), designPolicy);
    expect(loadPolicy(stateDir)).toEqual(JSON.parse(designPolicy));
  });

  it('says so when there is no file', () => {
    expect(() => loadPolicy(stateDir)).toThrow(/ENOENT.*which tools are open/);
  });

  it('refuses bytes that are not UTF-8', () => {
    const text = designPolicy.replace('ops-agent', 'ops-\xe9');
    writeFileSync(join(stateDir, 'policy.json'), Buffer.from(text, 'latin1'));
    expect(() => loadPolicy(stateDir)).toThrow(/not UTF-8/);
  });
});

describe('policyDigest', () => {
  const digest = (text: string) => policyDigest(parsePolicy(text));

  it('ignores key order and whitespace', () => {
    const reversed = (value: unknown): unknown =>
      typeof value !== 'object' || value === null || Array.isArray(value)
        ? value
        : Object.fromEntries(
            Object.entries(value)
              .reverse()
              .map(([k, v]) => [k, reversed(v)]),
          );
    const text = JSON.stringify(reversed(JSON.parse(designPolicy)), null, 7);
    expect(digest(text)).toBe(digest(designPolicy));
  });

  it('differs when any value differs, a note included', () => {
    const digests = [
      designPolicy,
      changed(['identity'], 'other'),
      changed(['tools', 'volume_list', 'decision'], 'deny'),
      changed(['tools', 'volume_list', 'note'], 'a'),
      changed(['tools', 'volume_list', 'note'], 'b'),
      changed([...credit, 'max'], '500'),
      designPolicy.replace('"volume_list"', '"__proto__"'),
      designPolicy.replace('ops-agent', '\\ud800'),
      designPolicy.replace('ops-agent', '\\ud801'),
    ].map(digest);
    expect(new Set(digests).size).toBe(digests.length);
  });
});

describe('defaults and durations', () => {
  it('fills in what the file leaves out', () => {
    const text = JSON.stringify({
      ...smallPolicy,
      defaults: { holdWait: '1s' },
    });
    expect(defaultsOf(parsePolicy(text))).toEqual({
      undeclared: 'deny',
      holdWait: '1s',
      approvalTtl: '15m',
      repeatWindow: '10m',
      upstreamTimeout: '120s',
      settleAfter: '5m',
    });
  });

  it.each([
    ['45s', 45_000],
    ['15m', 900_000],
    ['24h', 86_400_000],
    ['7d', 604_800_000],
    ['0s', 0],
  ])('reads %s', (text, ms) => {
    expect(parseDuration(text)).toBe(ms);
  });

  it.each([
    '',
    '5',
    's',
    '-5s',
    '05s',
    '1h30m',
    '5 s',
    '5S',
    '5w',
    '100000d',
    '5s\n',
    '\u{665}s',
  ])('does not read %j', (text) => {
    expect(parseDuration(text)).toBeUndefined();
  });
});
