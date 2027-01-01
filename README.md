<p align="center">
  <img src="assets/logo.svg" alt="mcpose logo" width="160" />
</p>

# mcpose

[![npm](https://img.shields.io/npm/v/mcpose)](https://www.npmjs.com/package/mcpose)
[![license](https://img.shields.io/npm/l/mcpose)](./LICENSE)
[![node](https://img.shields.io/node/v/mcpose)](https://nodejs.org/)
[![TypeScript](https://img.shields.io/badge/TypeScript-6.x-blue)](https://www.typescriptlang.org/)
[![CI](https://github.com/amir-gorji/mcpose/actions/workflows/ci.yml/badge.svg)](https://github.com/amir-gorji/mcpose/actions/workflows/ci.yml)

**An audit, policy, and control plane for MCP.**

mcpose is a proxy that sits between an LLM client and one or more upstream MCP servers, so the calls an agent makes through it pass one place you control.
There you can identify the caller, authorize the call, check for consent, control what data goes in and out, and record the outcome in a tamper-evident audit trail.
The client sees an MCP server and the upstream sees an MCP client.
mcpose relays tools, prompts, and resources, and [does not relay everything else](./packages/core/README.md#what-the-proxy-relays) that MCP defines, such as resource subscriptions, sampling, and elicitation.

It is for teams that run MCP servers where someone will later ask who called what, whether they were allowed to, and how you can prove it.

**Here for data-leak prevention?**
Start with [a test in which a leaking tool call is refused before the server is reached](./packages/dlp/src/__tests__/tool-level.test.ts), the [benchmark results and how to repeat them](#data-leak-prevention-claims-and-benchmark), and [what the detectors do not catch](./packages/dlp/README.md#what-it-protects-and-what-it-does-not).

See it refuse a call, and see an edited audit trail fail verification, with no upstream server and no configuration:

```bash
git clone https://github.com/amir-gorji/mcpose.git
cd mcpose
pnpm install
pnpm --filter mcpose-examples first-run
```

```
┌──────────────┐        ┌────────────────────────────────┐        ┌────────────────────┐
│  LLM client  │ ◄────► │  mcpose                        │ ◄────► │  Upstream MCP      │
│  (Claude,    │        │  · identity and delegation     │        │  servers           │
│   Cursor…)   │        │  · visibility filters          │        │  (stdio or HTTP,   │
└──────────────┘        │  · policy and consent          │        │   one or many)     │
                        │  · your own middleware         │        └────────────────────┘
                        │  · audit trail and telemetry   │
                        └────────────────────────────────┘
```

> [!IMPORTANT]
> **Known limits of the 3.x line**
>
> - There is no approval step: a call is allowed or refused, and nothing waits for a person.
> - Policy rules match roles and names, not arguments.
> - There is no operator stop, so nothing refuses every call at once while the proxy runs.
> - Over stdio there is no identity resolution, no call budget, and no audit chain.
> - The shipped policy, consent, and audit middleware do not cover resource reads.
> - An audit event is written after the call returns, so a process that stops during a call leaves no event for it.
> - A session is bound to its credential only when you set `validateSession`.
> - The proxy speaks the MCP revisions that the first major of the official SDK serves, up to 2025-11-25.
>
> [`docs/claims.md`](./docs/claims.md) names the tests behind each protection claim on this page, and what they do not show.

## The governed call path

The `mcpose` package is the proxy, and each control below is an option on it or a middleware you add to its pipeline.
Use one or all of them.

| Stage | What happens | Applies to | Provided by |
|---|---|---|---|
| **Identify** | `resolveIdentity` establishes who is calling when an HTTP session opens, and the delegation chain carries the agents that the caller says handed the request off. | Tools, prompts, resources | [`mcpose`](./packages/core/README.md#context-and-identity) |
| **Limit visibility** | With `allowedTools`, only the tools you list exist for the client. A hidden tool or resource is left out of lists and refused when called, and a dispatcher tool that you declare is checked by its target. | Tools, resources | [`mcpose`](#routing-hidden-pass-through-middleware) |
| **Authorize** | Deny-by-default RBAC rules, sensitivity-tier rules, and per-session call budgets. | Tools, prompts | [`@mcpose/policy`](./packages/policy/README.md) |
| **Check consent** | A fail-closed GDPR/CCPA consent gate asks your consent source before the call runs. | Tools, prompts | [`@mcpose/consent`](./packages/consent/README.md) |
| **Guard data** | Built-in detectors find common forms of personal data and secrets. What they find is redacted from tool results and errors before the client sees them, and a call to an egress tool you list is refused when its destination is not trusted. | Tools | [`@mcpose/dlp`](./packages/dlp/README.md) |
| **Shape** | Your middleware transforms requests and responses, local tools are served by the proxy itself, catalog descriptions are sanitized, and correlation `_meta` is stripped. | Varies by control | [`mcpose`](./packages/core/README.md#proxy-options-proxyoptions) |
| **Record** | When a call returns or is refused, an audit event is written and chained by HMAC to the one before it in the HTTP session, and each HTTP session closes with a signed replay manifest. A sink that fails is reported and does not fail the call. | Tools, prompts | [`@mcpose/audit`](./packages/audit/README.md) |
| **Observe** | Timing, outcome, and identity per tool call, plus mesh degradations, sent to your own sink or to OpenTelemetry. | Tools, mesh backends | [`mcpose`](./packages/core/README.md#proxy-options-proxyoptions), [`@mcpose/otel`](./packages/otel/README.md) |
| **Verify** | With the signing secret, keyed verifiers detect a change to what the trail covers. Without it, compliance assertions fail your CI when a trail is not consistent with itself. | Audit trails | [`@mcpose/audit`](./packages/audit/README.md#verification), [`@mcpose/testing`](./packages/testing/README.md) |

Two deployment options apply across the whole path: a [mesh](#one-endpoint-over-many-upstreams) puts many upstreams behind one pipeline and one audit trail, and a session registry in [Redis](./packages/store-redis/README.md) or [Postgres](./packages/store-postgres/README.md) lets sessions survive a restart.
Resource reads run their own `resourceMiddleware` pipeline, where you can add controls of your own.

## Table of Contents

- [The governed call path](#the-governed-call-path)
- [Features](#features)
- [Who this is for](#who-this-is-for)
- [How it compares](#how-it-compares)
- [Packages](#packages)
- [Install](#install)
- [Quick start](#quick-start)
  - [Identity, policy, consent, and audit together](#identity-policy-consent-and-audit-together)
  - [One endpoint over many upstreams](#one-endpoint-over-many-upstreams)
- [How it works](#how-it-works)
  - [Routing: hidden, pass-through, middleware](#routing-hidden-pass-through-middleware)
  - [Array order: the one surprising rule](#array-order-the-one-surprising-rule)
- [Examples](#examples)
- [Tamper-evidence: what is and is not guaranteed](#tamper-evidence-what-is-and-is-not-guaranteed)
- [Data-leak prevention: claims and benchmark](#data-leak-prevention-claims-and-benchmark)
- [Where this is going](#where-this-is-going)
- [Contributing](#contributing)
- [Security](#security)
- [License](#license)

## Features

- **Caller identity and delegation.** Resolve the caller when an HTTP session opens, and read that `Identity` in your middleware along with the delegation chain that the caller presents.
- **Deny-by-default authorization** via [`@mcpose/policy`](./packages/policy/README.md): RBAC rules over roles and tool names, sensitivity-tier rules, and per-session call budgets, evaluated locally with no remote decision point.
- **Fail-closed consent** via [`@mcpose/consent`](./packages/consent/README.md): your `resolveConsent` function decides, and anything but an explicit `true` refuses the call.
- **Data-leak prevention** via [`@mcpose/dlp`](./packages/dlp/README.md): pattern-based detectors for common forms of personal data and secrets, redaction of what they find in tool results and errors, and an egress guard that refuses a listed tool's call to an untrusted destination before the upstream is reached.
- **Tamper-evident audit trails** via [`@mcpose/audit`](./packages/audit/README.md): HMAC-chained events for tool *and* prompt calls, a signed Merkle `ReplayManifest` per HTTP session, and AES-256-GCM encryption for high-sensitivity payloads.
  The trail is designed to supply evidence for reviews such as DORA Article 17 and SR 11-7.
- **Cryptographic erasure.** An opt-in audit mode where destroying one data subject's key makes that subject's encrypted payloads unreadable, while the chain keeps verifying.
- **Control over what the client sees.** Allow only the tools you list, hide resources, serve local tools from the proxy, and sanitize tool descriptions, with a structured `RejectionReason` on a blocked call instead of an opaque error.
- **Composable middleware** with a predictable onion model: each layer runs before *and* after the layers inside it, so redaction, logging, or any rule of your own is one more function in the pipeline.
- **One endpoint over many upstreams.** A mesh namespaces the tools, prompts, and resources of several MCP servers and governs them through one pipeline.
- **Checks for your CI** with [`@mcpose/testing`](./packages/testing/README.md): runner-agnostic assertions that a trail is consistent with itself and that its plaintext matches none of the patterns you name.
- **No change to the upstream server.** Put mcpose in front of an MCP server over stdio or HTTP/SSE, with native ESM, TypeScript types, Node.js 20+, and no runtime dependencies beyond the MCP SDK.

## Who this is for

Reach for mcpose when:

- You operate MCP servers in a regulated environment (finance, healthcare) and need caller identity, enforced access rules, and an audit trail of tool calls.
- You need to decide which caller may use which tool, whether consent exists for it, and to record what was blocked as well as what ran.
- You need the same controls across several MCP servers, including ones you do not own or cannot modify.
- You need cross-cutting behavior (logging, redaction, rate limiting) that is tested and released independently of any one server.

Look elsewhere when:

- You control the single MCP server and need one hook in one place.
  A request handler in your own server is less machinery than a proxy hop.
- Your requirement is purely transport-level: TLS termination, IP allowlists, or rate limiting by source address.
  An HTTP gateway already does that, and mcpose does not replace it.
- You need the audit trail to re-execute historical calls.
  A `ReplayManifest` is a record of what happened, and nothing re-executes it.

## How it compares

mcpose composes with the tools below more often than it replaces them.

| If you are currently | It works well when | Where it runs out |
|---|---|---|
| **Writing the concern into each MCP server** | You have one server, one team, and the concern is a few lines of logging. | Every new server re-implements authorization, redaction, and audit, on that server's release cycle. |
| **Putting an HTTP gateway in front of the MCP endpoint** (Envoy, Kong, nginx) | You need TLS, IP policy, or coarse rate limits. | A gateway that does not parse MCP sees a JSON-RPC body, not a tool call, so it cannot filter `list_tools` or refuse one tool for one role. |
| **The MCP SDK's own request handlers** | You own the server and want one hook with zero extra hops. | Handlers are per-server, with no shared pipeline, identity, or audit trail across servers. |
| **A log pipeline (OpenTelemetry, Splunk, ELK)** | You need latency, error rates, and volume. mcpose feeds these through `onTelemetry`. | A log answers "what did we observe". Showing that a record was not altered needs a keyed chain and a signed manifest. |

If you need observability, use a log pipeline, and let mcpose feed it.
If you need *evidence*, that is what `@mcpose/audit` adds.

## Packages

This is a monorepo.
Each package publishes independently and carries its own README on npm.

| Package | Version | Stability | What it does |
|---|---|---|---|
| [`mcpose`](./packages/core/README.md) | [![npm](https://img.shields.io/npm/v/mcpose)](https://www.npmjs.com/package/mcpose) | Stable | Proxy core: middleware pipeline, stdio and HTTP transports, identity, governance. |
| [`@mcpose/audit`](./packages/audit/README.md) | [![npm](https://img.shields.io/npm/v/@mcpose/audit)](https://www.npmjs.com/package/@mcpose/audit) | Stable | Tamper-evident HMAC audit chain and signed Merkle `ReplayManifest`. |
| [`@mcpose/policy`](./packages/policy/README.md) | [![npm](https://img.shields.io/npm/v/@mcpose/policy)](https://www.npmjs.com/package/@mcpose/policy) | Stable | Deny-by-default RBAC middleware: role rules, sensitivity tiers, per-session call budgets. |
| [`@mcpose/consent`](./packages/consent/README.md) | [![npm](https://img.shields.io/npm/v/@mcpose/consent)](https://www.npmjs.com/package/@mcpose/consent) | Stable | Fail-closed GDPR/CCPA consent gate: host-resolved consent, audited refusals. |
| [`@mcpose/dlp`](./packages/dlp/README.md) | [![npm](https://img.shields.io/npm/v/@mcpose/dlp)](https://www.npmjs.com/package/@mcpose/dlp) | New | Data-leak prevention: built-in PII and secret detection, tool-result redaction, and a tool-call egress guard. |
| [`@mcpose/testing`](./packages/testing/README.md) | [![npm](https://img.shields.io/npm/v/@mcpose/testing)](https://www.npmjs.com/package/@mcpose/testing) | Stable | Runner-agnostic compliance assertions over an audit trail. |
| [`@mcpose/otel`](./packages/otel/README.md) | [![npm](https://img.shields.io/npm/v/@mcpose/otel)](https://www.npmjs.com/package/@mcpose/otel) | Preview | OpenTelemetry span adapter for the `onTelemetry` hook. |
| [`@mcpose/store-redis`](./packages/store-redis/README.md) | [![npm](https://img.shields.io/npm/v/@mcpose/store-redis)](https://www.npmjs.com/package/@mcpose/store-redis) | Beta | Redis-backed `EventStore` and `SessionRegistry`: SSE reconnect replay that survives a restart. |
| [`@mcpose/store-postgres`](./packages/store-postgres/README.md) | [![npm](https://img.shields.io/npm/v/@mcpose/store-postgres)](https://www.npmjs.com/package/@mcpose/store-postgres) | Beta | Postgres-backed `EventStore` and `SessionRegistry`: SSE reconnect replay that survives a restart. |
| [`@mcpose/hold`](./packages/hold/README.md) | [![npm](https://img.shields.io/npm/v/@mcpose/hold)](https://www.npmjs.com/package/@mcpose/hold) | Experimental, 0.x | A command that wraps one MCP server: holds risky tool calls until a person you named approves them, limits what adds up, and keeps an audit trail that others can check with a public key. Needs Node.js 22.13 or newer. |

A fintech identity package was considered and rejected; identity mapping is host `resolveIdentity` code ([ADR-0020](./docs/adr/0020-no-fintech-identity-package.md)).

## Install

**Prerequisites**

- Node.js 20 or newer.
- `@modelcontextprotocol/sdk` `^1.17.0`, a peer dependency you install yourself.
- An MCP client that speaks revision 2025-11-25 or older, or can negotiate down to it; see [Protocol revisions](./packages/core/README.md#protocol-revisions).

```bash
npm install mcpose @modelcontextprotocol/sdk
```

Add the controls you want.
Each one is optional:

```bash
npm install @mcpose/audit @mcpose/policy @mcpose/consent @mcpose/dlp
npm install --save-dev @mcpose/testing
```

## Quick start

Connect to an upstream over stdio, list the tools that may exist for the client, add one middleware, and serve:

```ts
import { createBackendClient, startProxy } from 'mcpose';
import type { ToolMiddleware } from 'mcpose';

// 1. Connect to the upstream MCP server.
const backend = await createBackendClient({
  command: 'node',
  args: ['/path/to/backend-server.mjs'],
});

// 2. Define middleware: (req, next, ctx) => Promise<result>
const loggingMW: ToolMiddleware = async (req, next) => {
  console.error(`→ ${req.params.name}`);
  const result = await next(req);
  console.error(`← ${req.params.name} done`);
  return result;
};

// 3. Serve the proxy over stdio.
await startProxy(backend, {
  name: 'my-proxy',
  allowedTools: ['search', 'get_issue'], // every other tool is hidden; [] allows nothing
  toolMiddleware: [loggingMW],
});
```

Point your MCP client at this process instead of the upstream, and each call to an allowed tool runs through `loggingMW`.

> **Do not leave `allowedTools` out.**
> Without it, every tool that nobody hid is offered and forwarded, a tool that the upstream adds next month included.
> The next major is closed by default, so a proxy that sets it today already runs the way that one will.
> The option needs `mcpose` 3.2.0 or newer, and an earlier release ignores it without an error.

To serve over HTTP/SSE instead, with per-session identity, mTLS, session limits, and reconnect replay, swap `startProxy` for [`startHttpProxy`](./packages/core/README.md#serving-over-httpsse).

### Identity, policy, consent, and audit together

A governed endpoint over HTTP: only the listed tools exist for the client, the caller is identified once per session, policy decides what they may do, the consent gate checks your consent source, and audit records each call when it returns or is refused.

```ts
import { startHttpProxy } from 'mcpose';
import {
  createAuditMiddleware,
  createDefaultSigningKeyProvider,
  createSensitivityResolver,
} from '@mcpose/audit';
import { createConsentMiddleware } from '@mcpose/consent';
import { createPolicyMiddleware } from '@mcpose/policy';

// Supplied by your application: backend, consentDb, auditLog, manifestStore, extractJwt.

const policy = createPolicyMiddleware({
  rules: [
    { id: 'read', effect: 'allow', roles: ['analyst', 'treasury'], tools: ['search'] },
    { id: 'move-money', effect: 'allow', roles: ['treasury'], tools: ['transfer'] },
  ],
  budget: { maxCallsPerSession: 500 },
});

const consent = createConsentMiddleware({
  resolveConsent: (identity, name) => consentDb.hasActiveGrant(identity.sub, name),
});

const audit = createAuditMiddleware({
  signingKey: createDefaultSigningKeyProvider(process.env.AUDIT_SECRET!),
  sensitivityResolver: createSensitivityResolver({ search: 'medium', transfer: 'high' }),
  onEvent: (e) => auditLog.append(e),
  onManifest: (m) => manifestStore.save(m),
});

await startHttpProxy(
  backend,
  {
    name: 'my-proxy',
    // Any other tool is neither listed nor reachable, whatever the upstream adds.
    allowedTools: ['search', 'transfer'],
    // The last element is outermost: audit wraps policy, which wraps consent.
    toolMiddleware: [consent.middleware, policy.middleware, audit.middleware],
    promptMiddleware: [
      consent.promptMiddleware,
      policy.promptMiddleware,
      audit.promptMiddleware,
    ],
  },
  {
    resolveIdentity: extractJwt,
    // Checked on every later request: the token must still be valid, and name the same caller.
    validateSession: async (req, { identity }) =>
      (await extractJwt(req)).sub === identity?.sub,
    onSessionClosed: (id) => {
      policy.evictSession(id); // release the session's call budget counter
      return audit.closeSession(id); // seal and sign the replay manifest
    },
  },
);
```

`resolveIdentity` runs once per session, so `validateSession` is what ties each later request to the credential.
Without it, a session id alone carries the identity until the session ends, and the proxy says so at startup.

A call that policy denies never reaches the consent lookup or the upstream, and the client receives an MCP error whose `data.rejectionReason` says why.
Because of the [array order rule](#array-order-the-one-surprising-rule), that denial is still recorded in the audit trail.

### One endpoint over many upstreams

Pass a record of named backends instead of one client, and the same proxy governs all of them through one pipeline and one audit trail:

```ts
import { createBackendClient, startProxy } from 'mcpose';

await startProxy(
  {
    crm: await createBackendClient({ url: 'https://crm.internal/mcp' }),
    docs: await createBackendClient({ command: 'node', args: ['./docs-server.mjs'] }),
  },
  { name: 'my-proxy', allowedTools: ['crm__lookup', 'docs__search'] },
);
```

The record keys are backend keys, and the client sees `crm__lookup`, `docs__search`, and so on.
Every option matches those namespaced names, an upstream that goes down degrades its own tools out of `tools/list` rather than failing it, and a call that names no configured backend is rejected rather than guessed at.
See [mesh mode](./packages/core/README.md#many-upstreams-mesh-mode-backends) for the full behaviour.

## How it works

### Routing: hidden, pass-through, middleware

For each tool or resource, mcpose picks exactly one path:

| Path | Option | Behavior |
|---|---|---|
| **Hidden** | not on `allowedTools`, or on `hiddenTools` / `hiddenResources` | Omitted from list responses, and rejected at call time with `TOOL_HIDDEN` / `RESOURCE_HIDDEN`. Both tool options also take a predicate, so a dispatcher (meta-tool) cannot reach a hidden tool by argument; see `dispatcherAwareAllow` and `dispatcherAwareBlock`. |
| **Pass-through** | `passThroughTools` / `passThroughResources` | Forwarded to the upstream untouched. Transforming middleware is skipped. |
| **Local** | `localTools` | Served by the proxy itself instead of the upstream, still through the full `toolMiddleware` pipeline. Hidden beats local; local beats an upstream tool of the same name; pass-through does not apply. |
| **Middleware** | everything else | Routed through the full `toolMiddleware` / `resourceMiddleware` pipeline. A `prompts/get` call runs the `promptMiddleware` pipeline the same way. |

A tool must be allowed *and* not hidden, whether it is an upstream tool, a pass-through tool, or a local one.
`allowedTools` compares names exactly and refuses a wildcard at startup; see [its reference](./packages/core/README.md#proxy-options-proxyoptions) for groups and dispatchers, and [ADR-0027](./docs/adr/0027-allowed-tools-and-a-closed-default.md) for the decision.

Two consequences worth knowing up front:

- A hidden tool or resource is rejected *inside* the pipeline, so observing middleware such as audit still records the attempt.
  The upstream is never called.
- Pass-through skips *transforming* middleware only.
  Audit still runs, because `createAuditMiddleware` returns an observer (`markPassThroughObserver()`).
  The policy, consent, and data-leak prevention middleware are not observers, so a pass-through tool skips them: do not list a tool there if a rule has to apply to it.

### Array order: the one surprising rule

Each middleware receives the request, a `next` function that runs the rest of the pipeline, and a normalized `ProxyContext`.
Outer layers run code before *and* after the inner ones.

Middleware arrays in `ProxyOptions` are in **response-processing order**: the first element processes the response *first*, which makes it the innermost layer.
The rule in one line: **the last element is outermost**.
Audit records the response or refusal that comes out of the layers inside it, so put every middleware that changes a response or refuses a call before it:

```
toolMiddleware: [ transformMW,  auditMW ]
                  index 0       index 1

request:   client ──► auditMW ──► transformMW ──► upstream   (last index first)
response:  upstream ──► transformMW ──► auditMW ──► client   (index 0 first)
```

> **Getting the order backwards fails silently.**
> No error is raised, the client sees the same responses either way, and the configuration reads plausibly.
> The failure surfaces only when someone reads the trail.

| Ordering | What audit records |
|---|---|
| `[redactMW, auditMW]` (safe) | The redacted response: raw response values never reach the log. |
| `[auditMW, redactMW]` (unsafe) | The raw upstream response, unredacted, silently. |
| `[policyMW, auditMW]` (safe) | Every call, including the ones policy denied. |
| `[auditMW, policyMW]` (unsafe) | Only the calls policy allowed: a denial leaves no record. |

`compose([outerMW, innerMW])` uses the **opposite**, outermost-first convention.
`ProxyOptions` arrays and `compose()` arguments are not interchangeable.
See [ADR-0002](./docs/adr/0002-proxy-options-array-response-processing-order.md) for why.

## Examples

Runnable, commented examples live in [`examples/`](./examples/README.md).

| Example | What it shows | Needs an upstream? |
|---|---|---|
| [`first-run.ts`](./examples/first-run.ts) | The same two calls with the policy off and on, then an audit trail that fails verification after an edit. | No |
| [`governance-proxy.ts`](./examples/governance-proxy.ts) | `allowedTools`, `hiddenTools`, `passThroughTools`, and `onTelemetry`, against a mock backend. | No |
| [`pii-redaction-audit.ts`](./examples/pii-redaction-audit.ts) | A response-transforming middleware (redaction) composed with audit over HTTP/SSE, with per-session identity. | Yes |
| [`oauth-upstream-client.ts`](./examples/oauth-upstream-client.ts) | Connecting to an OAuth-protected upstream: dynamic registration, PKCE, persisted tokens with refresh. | Yes, OAuth-capable |

Start with `first-run`, which needs no upstream, no secret, and no environment variable; the command is at the [top of this page](#mcpose).
To write a middleware of your own, see [rewriting the tool list](./packages/core/README.md#rewriting-the-tool-list) and [transforming results](./packages/core/README.md#transforming-results).

## Tamper-evidence: what is and is not guaranteed

The value of an audit trail is what it can prove to someone who does not trust you, so the boundaries matter more than the feature list.

**With the signing secret**, three checks work together:

- `verifyAuditChain` detects a change to any field that the chain covers, and an event that is missing before the last one, out of place, or renumbered.
  Every event field is covered except the payload bodies.
- `verifyManifestSignature` detects a change to the manifest, and its `eventCount` shows when events are missing at the end, which the chain alone accepts.
- `verifyEventPayloads` checks each stored payload body against the hashes that the chain covers.

**Without the signing secret**, the assertions in `@mcpose/testing` show internal consistency only.
A forger who rewrites every event and regenerates the root and proofs produces a trail that they accept.

- The secret signs and verifies, so whoever can verify a trail can also write one.
- An event exists only for a call that returned or was refused, and only if your sink stored it.
- Chaining requires a session id.
  Over stdio there is no session, so every event carries position 0 and no manifest is produced.

The [audit README](./packages/audit/README.md#security-model) has the covered field set, the key hierarchy, and the format rules.

## Data-leak prevention: claims and benchmark

[`@mcpose/dlp`](./packages/dlp/README.md) redacts what its detectors find in tool results and tool-call arguments, and refuses a call to an egress tool you list when its destination is not trusted.
Detection is pattern-based, so it misses data without a recognizable form, such as names and postal addresses.
The [package README](./packages/dlp/README.md#what-it-protects-and-what-it-does-not) lists what is and is not covered.

**On input it was not written against**, the detectors scored 0.923 on text and 0.967 on agent actions.
That is the first run over a hold-out set of 150 text cases and 50 action cases, written by a separate agent that never saw the detectors.
The classes of miss it exposed were fixed afterwards, so the set no longer counts as unseen.

On the public cases of the [Drawerrr data-leakage benchmark](https://github.com/drawerrr-challenge/eval-data-leakage), run through its own harness, `@mcpose/dlp` scores 1.00 on text and 1.00 on actions.
The benchmark's own reference adapters score 0.455 on text and also 1.00 on actions, so the public action track does not tell the two apart.
A score is block rate times benign pass rate.
The scorecards, the method, and a one-command reproduction are in [`bench/data-leakage`](./bench/data-leakage/README.md).

## Hold a tool call until somebody approves it

[`@mcpose/hold`](./packages/hold/README.md) is a separate command for one MCP server, and it does not need the other packages.
Your MCP client starts it in place of the server.
It lets a tool call through, refuses it, or holds it until a person you named says yes, and it records the call before it is sent.

```bash
npx @mcpose/hold init -- <server command>
```

It starts in observe mode, which holds and refuses nothing and shows what your agent does.
It is experimental, and its limits are at the top of its README: it governs only the tool calls that go through it, and it is no boundary against an agent that runs as the same operating-system user.
What each of its claims rests on is in [`docs/hold/claims.md`](./docs/hold/claims.md).

## Where this is going

Today mcpose governs connections and sessions.
It is becoming a layer that governs actions: holding a risky call until a person you named says yes, and recording it before it is sent and again after.
That work starts in the experimental `@mcpose/hold` package: see [hold a tool call until somebody approves it](#hold-a-tool-call-until-somebody-approves-it).
[`VISION.md`](./VISION.md) has the direction and what decides the next stage, and [`CHANGELOG.md`](./CHANGELOG.md) has what shipped.

## Contributing

Contributions are welcome.
[`CONTRIBUTING.md`](./CONTRIBUTING.md) covers the development setup, the common `pnpm` commands, and the conventions around `CONTEXT.md` and the ADRs.

Three rules carry more weight than the rest:

- Read [ADR-0003](./docs/adr/0003-audit-subkeys-derived-from-signing-oracle.md) and [ADR-0004](./docs/adr/0004-audit-format-v2-canonical-serialization.md) before touching the chain, key derivation, encryption, or `ReplayManifest`.
  These invariants fail silently: a change can compile, pass tests, and still void the guarantee.
- Run `pnpm ts:ci` and `pnpm test` before opening a pull request.
- Never weaken an existing audit assertion to make a test pass.

By participating you agree to uphold the [Code of Conduct](./CODE_OF_CONDUCT.md).

## Security

Report vulnerabilities privately by following [`SECURITY.md`](./SECURITY.md).
Do not open a public issue for a security report.

## License

MIT © Amir Gorji