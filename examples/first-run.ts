/**
 * First run: a refused call, and a trail that shows it was edited.
 *
 * One support agent makes the same two tool calls through mcpose twice, with
 * the policy off and with it on, while the upstream counts what reaches it.
 * The second run writes an audit trail, which is then verified, edited, and
 * truncated, to show which check notices what.
 *
 * Every line it prints is also an expectation: the script exits non-zero if
 * one of them does not hold.
 *
 * Architecture:
 *   MCP client → mcpose proxy on 127.0.0.1 → mock upstream (counts calls)
 *                  │
 *                  ├── allowedTools : only the listed tools exist
 *                  ├── policy       : who may call which of them
 *                  └── audit        : records both calls, the refused one too
 *
 * Prerequisites:
 *   - Node.js 20+
 *   - Nothing else. No upstream server, no secret, no network but loopback.
 *
 * Run:
 *   pnpm --filter mcpose-examples first-run
 */

import { randomBytes } from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import type { AddressInfo } from 'node:net';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { startHttpProxy } from 'mcpose';
import type { HttpProxyOptions, Identity, ProxyOptions } from 'mcpose';
import { createMockBackendClient } from 'mcpose/testing';
import {
  createAuditMiddleware,
  createDefaultSigningKeyProvider,
  createSensitivityResolver,
  verifyAuditChain,
  verifyManifestSignature,
} from '@mcpose/audit';
import type { AuditEvent, ReplayManifest } from '@mcpose/audit';
import { createPolicyMiddleware } from '@mcpose/policy';

/** Prints one result, and fails the script if it is not the expected one. */
function expect(label: string, actual: unknown, expected: unknown): void {
  const holds = JSON.stringify(actual) === JSON.stringify(expected);
  console.log(`  ${label}: ${String(actual)}`);
  if (!holds) {
    console.log(`  ^ NOT AS EXPECTED, which was: ${String(expected)}`);
    process.exitCode = 1;
  }
}

// ---------------------------------------------------------------------------
// 1. The caller. A real proxy verifies a JWT or a client certificate here; this
//    one compares a random token that exists only while the script runs.
// ---------------------------------------------------------------------------

const token = randomBytes(32).toString('hex');
const isCaller = (req: IncomingMessage) =>
  req.headers.authorization === `Bearer ${token}`;

const sam: Identity = {
  sub: 'sam',
  type: 'human',
  roles: ['support'],
  claims: {},
  resolvedAt: new Date().toISOString(),
  source: 'jwt',
};

// ---------------------------------------------------------------------------
// 2. One run: a fresh upstream, a proxy in front of it, and a client that lists
//    the tools, makes the two calls, and ends its session.
// ---------------------------------------------------------------------------

async function run(
  controls: Pick<ProxyOptions, 'toolMiddleware'>,
  onSessionClosed?: HttpProxyOptions['onSessionClosed'],
) {
  const reached = { search_orders: 0, refund_order: 0, delete_customer: 0 };
  const upstream = createMockBackendClient({
    tools: Object.keys(reached).map((name) => ({
      name,
      inputSchema: { type: 'object' as const },
    })),
    callToolResponse: ({ name }) => {
      reached[name as keyof typeof reached] += 1;
      return { content: [{ type: 'text', text: `${name} ran` }] };
    },
  });

  const server = await startHttpProxy(
    upstream,
    {
      name: 'first-run',
      // Closed: `delete_customer` is not listed, so the client never sees it.
      allowedTools: ['search_orders', 'refund_order'],
      ...controls,
    },
    {
      port: 0,
      resolveIdentity: (req) => {
        if (!isCaller(req)) throw new Error('unknown caller');
        return sam;
      },
      validateSession: isCaller,
      ...(onSessionClosed ? { onSessionClosed } : {}),
    },
  );

  const { port } = server.address() as AddressInfo;
  const transport = new StreamableHTTPClientTransport(
    new URL(`http://127.0.0.1:${port}/mcp`),
    { requestInit: { headers: { authorization: `Bearer ${token}` } } },
  );
  const client = new Client({ name: 'first-run-client', version: '1.0.0' });
  await client.connect(transport);

  const listed = (await client.listTools()).tools.map((tool) => tool.name);
  await client.callTool({ name: 'search_orders', arguments: { customer: 7 } });
  const refund = await client
    .callTool({ name: 'refund_order', arguments: { order: 42 } })
    .then(
      () => 'answered',
      (err: { data?: { rejectionReason?: string } }) =>
        err.data?.rejectionReason ?? 'failed',
    );

  await transport.terminateSession(); // ends the session, so the manifest is signed
  await client.close();
  await new Promise((resolve) => server.close(resolve));
  return { listed, reached, refund };
}

// ---------------------------------------------------------------------------
// 3. Policy off.
// ---------------------------------------------------------------------------

console.log('\nPolicy off');
const open = await run({});
expect(
  'tools the client sees',
  open.listed.join(', '),
  'search_orders, refund_order',
);
expect('refund_order', open.refund, 'answered');
expect(
  'search_orders calls that reached the upstream',
  open.reached.search_orders,
  1,
);
expect(
  'refund_order calls that reached the upstream',
  open.reached.refund_order,
  1,
);

// ---------------------------------------------------------------------------
// 4. Policy on, with audit around it. The last middleware is outermost, so
//    audit also records what policy refuses.
// ---------------------------------------------------------------------------

const policy = createPolicyMiddleware({
  rules: [
    {
      id: 'support-reads',
      effect: 'allow',
      roles: ['support'],
      tools: ['search_orders'],
    },
    {
      id: 'managers-refund',
      effect: 'allow',
      roles: ['manager'],
      tools: ['refund_order'],
    },
  ],
});

const signingKey = createDefaultSigningKeyProvider(
  randomBytes(32).toString('hex'),
);
const events: AuditEvent[] = [];
const manifests: ReplayManifest[] = [];
const audit = createAuditMiddleware({
  signingKey,
  sensitivityResolver: createSensitivityResolver({ search_orders: 'low' }),
  onEvent: (event) => {
    events.push(event);
  },
  onManifest: (manifest) => {
    manifests.push(manifest);
  },
});

console.log('\nPolicy on');
let sealed: Promise<unknown> | undefined;
const governed = await run(
  { toolMiddleware: [policy.middleware, audit.middleware] },
  (sessionId) => (sealed = audit.closeSession(sessionId)),
);
await sealed;
expect('refund_order', governed.refund, 'POLICY_DENIED');
expect(
  'search_orders calls that reached the upstream',
  governed.reached.search_orders,
  1,
);
expect(
  'refund_order calls that reached the upstream',
  governed.reached.refund_order,
  0,
);
expect(
  'recorded',
  events.map((e) => `${e.tool} ${e.outcome}`).join(', '),
  'search_orders success, refund_order rejected',
);

// ---------------------------------------------------------------------------
// 5. Verify the trail, then tamper with a copy of it.
// ---------------------------------------------------------------------------

const manifest = manifests[0];
if (!manifest) throw new Error('the session closed without a manifest');

const checkChain = async (trail: AuditEvent[]) => {
  const chain = await verifyAuditChain(trail, signingKey);
  return chain.valid
    ? 'passes'
    : `FAILS at index ${chain.index}, ${chain.reason}`;
};
// The chain cannot see that its end is missing. The signed count can.
const checkCount = (trail: AuditEvent[]) =>
  trail.length === manifest.eventCount
    ? 'passes'
    : `FAILS, ${manifest.eventCount} events expected and ${trail.length} found`;

console.log('\nThe trail as recorded');
expect('chain check', await checkChain(events), 'passes');
expect(
  'manifest signature check',
  (await verifyManifestSignature(manifest, signingKey)) ? 'passes' : 'FAILS',
  'passes',
);
expect('event count check', checkCount(events), 'passes');

console.log(
  '\nAfter changing one character: the refused caller "sam" becomes "pam"',
);
const edited = JSON.parse(JSON.stringify(events)) as AuditEvent[];
edited[1]!.identity.sub = 'pam';
expect(
  'chain check',
  await checkChain(edited),
  'FAILS at index 1, chainHash mismatch',
);
expect('event count check', checkCount(edited), 'passes');

console.log('\nAfter removing the last event');
const truncated = events.slice(0, -1);
expect('chain check', await checkChain(truncated), 'passes');
expect(
  'event count check',
  checkCount(truncated),
  'FAILS, 2 events expected and 1 found',
);

console.log(
  process.exitCode
    ? '\nAt least one expectation does not hold.'
    : '\nEvery expectation holds.',
);
