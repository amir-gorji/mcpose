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

mcpose is a proxy that sits between an LLM client and one or more upstream MCP servers, so the calls an agent makes pass through one place you control.
There you can identify the caller, authorize the call, check for consent, control what data goes in and out, and record the outcome in a tamper-evident audit trail.
The client sees a normal MCP server; the upstream sees a normal MCP client; neither has to change.

It is for teams that run MCP servers where someone will later ask who called what, whether they were allowed to, and how you can prove it.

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

### The governed call path

The `mcpose` package is the proxy, and each control below is an option on it or a middleware you add to its pipeline.
Use one or all of them.

| Stage | What happens | Applies to | Provided by |
|---|---|---|---|
| **Identify** | `resolveIdentity` establishes who is calling, once per HTTP session, and the delegation chain records which agents handed the request off. | Tools, prompts, resources | [`mcpose`](./packages/core/README.md#context-and-identity) |
| **Limit visibility** | Hidden tools and resources are left out of lists and rejected when called, including through a dispatcher tool. | Tools, resources | [`mcpose`](#routing-hidden-pass-through-middleware) |
| **Authorize** | Deny-by-default RBAC rules, sensitivity-tier rules, and per-session call budgets. | Tools, prompts | [`@mcpose/policy`](./packages/policy/README.md) |
| **Check consent** | A fail-closed GDPR/CCPA consent gate asks your consent source before the call runs. | Tools, prompts | [`@mcpose/consent`](./packages/consent/README.md) |
| **Guard data** | Built-in detectors find personal data and secrets. Tool results and errors are redacted before the client sees them, and a tool call to a destination that is not on your trusted list is refused. | Tools | [`@mcpose/dlp`](./packages/dlp/README.md) |
| **Shape** | Your middleware transforms requests and responses, local tools are served by the proxy itself, catalog descriptions are sanitized, and correlation `_meta` is stripped. | Varies by control | [`mcpose`](./packages/core/README.md#proxy-options-proxyoptions) |
| **Record** | Each call, allowed or rejected, becomes an HMAC-chained audit event, and each HTTP session closes with a signed replay manifest. Payloads can be cryptographically erased per data subject. | Tools, prompts | [`@mcpose/audit`](./packages/audit/README.md) |
| **Observe** | Timing, outcome, and identity per tool call, plus mesh degradations, sent to your own sink or to OpenTelemetry. | Tools, mesh backends | [`mcpose`](./packages/core/README.md#proxy-options-proxyoptions), [`@mcpose/otel`](./packages/otel/README.md) |
| **Verify** | Keyed verifiers prove a trail is authentic, and compliance assertions fail your CI when a trail stops being intact. | Audit trails | [`@mcpose/audit`](./packages/audit/README.md#verification), [`@mcpose/testing`](./packages/testing/README.md) |

Two deployment options apply across the whole path: a [mesh](#one-endpoint-over-many-upstreams) puts many upstreams behind one pipeline and one audit trail, and a session registry in [Redis](./packages/store-redis/README.md) or [Postgres](./packages/store-postgres/README.md) lets sessions survive a restart.

Resource reads run their own `resourceMiddleware` pipeline, where you can add controls of your own.
The shipped audit, policy, and consent middleware cover tool and prompt calls, not resource reads.
Identity resolution, session budgets, and replay manifests need the HTTP transport, because stdio has no session.

## Table of Contents

- [The governed call path](#the-governed-call-path)
- [Features](#features)
- [Who this is for](#who-this-is-for)
- [How it compares](#how-it-compares)
- [Packages](#packages)
- [Install](#install)
- [Quick start](#quick-start)
- [How it works](#how-it-works)
  - [Routing: hidden, pass-through, middleware](#routing-hidden-pass-through-middleware)
  - [The middleware onion](#the-middleware-onion)
  - [Array order: the one surprising rule](#array-order-the-one-surprising-rule)
  - [What the proxy preserves](#what-the-proxy-preserves)
- [Guides](#guides)
  - [Identity, policy, consent, and audit together](#identity-policy-consent-and-audit-together)
  - [Rewriting list_tools](#rewriting-list_tools)
  - [Transforming responses: PII redaction](#transforming-responses-pii-redaction)
- [Examples](#examples)
- [API reference](#api-reference)
- [Tamper-evidence: what is and is not guaranteed](#tamper-evidence-what-is-and-is-not-guaranteed)
- [Data-leak prevention: claims and benchmark](#data-leak-prevention-claims-and-benchmark)
- [Background](#background)
- [Roadmap](#roadmap)
- [Contributing](#contributing)
- [Security](#security)
- [License](#license)

---

## Features

- **Caller identity and delegation.** Resolve the caller once per HTTP session and read the same `Identity` from every request in it, along with the chain of agents that delegated the call.
- **Deny-by-default authorization** via [`@mcpose/policy`](./packages/policy/README.md): RBAC rules over roles and tool names, sensitivity-tier rules, and per-session call budgets, evaluated locally with no remote decision point.
- **Fail-closed consent** via [`@mcpose/consent`](./packages/consent/README.md): your `resolveConsent` function decides, and anything but an explicit `true` refuses the call.
- **Data-leak prevention** via [`@mcpose/dlp`](./packages/dlp/README.md): built-in, validated detectors for personal data and secrets, redaction of tool results and of the errors a failed call returns, and an egress guard that refuses a tool call to an untrusted destination before the upstream is reached.
- **Tamper-evident audit trails** via [`@mcpose/audit`](./packages/audit/README.md): HMAC-chained events covering tool *and* prompt calls, a signed Merkle `ReplayManifest`, and AES-256-GCM encryption for high-sensitivity payloads.
  The trail is designed to supply evidence for reviews such as DORA Article 17 and SR 11-7.
- **Cryptographic erasure.** An opt-in audit mode where destroying one data subject's key makes that subject's recorded payloads unreadable, while the chain and manifests keep verifying.
- **Control over what the client sees.** Hide tools and resources, serve local tools from the proxy, and sanitize the tool catalog, with a structured `RejectionReason` on every blocked call instead of an opaque error.
- **Composable middleware** with a predictable onion model: each layer runs before *and* after the layers inside it, so redaction, logging, or any rule of your own is one more function in the pipeline.
- **One endpoint over many upstreams.** A mesh namespaces the tools, prompts, and resources of several MCP servers and governs them through one pipeline.
- **Prove it in CI** with [`@mcpose/testing`](./packages/testing/README.md): runner-agnostic assertions that a trail is intact, redacted, and internally consistent.
- **Transparent and production-minded.** Wrap any upstream MCP server without modifying it, over stdio or HTTP/SSE, with native ESM, first-class TypeScript types, Node.js 20+, and no runtime dependencies beyond the MCP SDK.

## Who this is for

Reach for mcpose when:

- You operate MCP servers in a regulated environment (finance, healthcare) and need caller identity, enforced access rules, and a defensible audit trail on every tool call.
- You need to decide which caller may use which tool, whether consent exists for it, and to record what was blocked as well as what ran.
- You need the same controls across several MCP servers, including ones you do not own or cannot modify.
- You need cross-cutting behavior (logging, redaction, rate limiting) that is tested and released independently of any one server.

Look elsewhere when:

- You control the single MCP server and need one hook in one place.
  A request handler in your own server is less machinery than a proxy hop.
- Your requirement is purely transport-level: TLS termination, IP allowlists, or rate limiting by source address.
  An HTTP gateway already does that, and mcpose does not replace it.
- You need the audit trail to re-execute historical calls.
  A `ReplayManifest` proves *what happened*; session re-execution is v4 work.

## How it compares

mcpose composes with the tools below far more often than it replaces them.
Versions noted where they matter: mcpose 3.1.0, `@mcpose/audit` 3.1.0.

| If you are currently | It works well when | Where it runs out |
|---|---|---|
| **Writing the concern into each MCP server** | You have one server, one team, and the concern is a few lines of logging. | Every new server re-implements authorization, redaction, and audit. The logic is not independently testable, and it ships on the server's release cycle. |
| **Putting an HTTP gateway in front of the MCP endpoint** (Envoy, Kong, nginx) | You need TLS, IP policy, or coarse rate limits. Gateways are excellent at this. | A gateway sees a JSON-RPC body, not a tool call. It cannot filter `list_tools`, reject `transfer_funds` for one role, or hash a tool's arguments into an audit chain without parsing MCP itself. |
| **The MCP SDK's own request handlers** | You own the server and want one hook with zero extra hops. | Handlers are per-server and do not compose. There is no shared onion, no `passThroughTools` escape hatch, and no cross-server identity or audit story. |
| **A log pipeline (OpenTelemetry, Splunk, ELK)** | You need observability: latency, error rates, volume. mcpose feeds these through `onTelemetry`. | Logs are mutable and unordered by design. They answer "what did we observe"; a regulator asks "prove this record was not altered", which needs the HMAC chain and the signed manifest. |

The honest summary: if you need observability, use a log pipeline, and let mcpose feed it.
If you need *evidence*, you need the chain and the manifest, and that is what `@mcpose/audit` adds.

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
| [`@mcpose/hold`](./packages/hold/README.md) | Not yet published | Experimental | Will hold changing calls for approval and record them. Enforces nothing yet. Needs Node.js 22.13 or newer. |

A fintech identity package was considered and rejected; identity mapping is host `resolveIdentity` code ([ADR-0020](./docs/adr/0020-no-fintech-identity-package.md)).

## Install

**Prerequisites**

- Node.js 20 or newer.
- `@modelcontextprotocol/sdk` `^1.17.0`, a peer dependency you install yourself.
- An MCP client that speaks revision 2025-11-25 or older, or can negotiate down to it; see [Protocol revisions](./packages/core/README.md#protocol-revisions).

```bash
npm install mcpose @modelcontextprotocol/sdk
```

For tamper-evident audit trails, add the audit package and its test-time assertions:

```bash
npm install @mcpose/audit
npm install --save-dev @mcpose/testing
```

For deny-by-default authorization, add the policy engine:

```bash
npm install @mcpose/policy
```

For a GDPR/CCPA consent gate in front of your tools, add the consent middleware:

```bash
npm install @mcpose/consent
```

For built-in PII and secret detection, result redaction, and a guard on where tool calls may send data, add the data-leak prevention package:

```bash
npm install @mcpose/dlp
```

For OpenTelemetry spans from the `onTelemetry` hook, add the span adapter and your own OpenTelemetry SDK:

```bash
npm install @mcpose/otel @opentelemetry/api
```

## Quick start

Connect to an upstream over stdio, add one middleware, and serve:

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
await startProxy(backend, { name: 'my-proxy', toolMiddleware: [loggingMW] });
```

Point your MCP client at this process instead of the upstream, and every tool call now flows through `loggingMW`.

To serve over HTTP/SSE instead, with per-session identity, mTLS, session limits, and reconnect replay, swap `startProxy` for [`startHttpProxy`](./packages/core/README.md#serving-over-httpsse).

### One endpoint over many upstreams

Pass a record of named backends instead of one client, and the same proxy governs all of them through one pipeline and one audit trail:

```ts
await startProxy(
  {
    crm: await createBackendClient({ url: 'https://crm.internal/mcp' }),
    docs: await createBackendClient({ command: 'node', args: ['./docs-server.mjs'] }),
  },
  { name: 'my-proxy', toolMiddleware: [loggingMW], hiddenTools: ['crm__delete_account'] },
);
```

The record keys are backend keys, and the client sees `crm__lookup`, `docs__search`, and so on.
Every option matches those namespaced names, an upstream that goes down degrades its own tools out of `tools/list` rather than failing it, and a call that carries no key that names a configured backend is rejected rather than guessed at.
See [mesh mode](./packages/core/README.md#many-upstreams-mesh-mode-backends) for the full behaviour, and [ADR-0013](./docs/adr/0013-multi-backend-composition.md) for why it works that way.

## How it works

### Routing: hidden, pass-through, middleware

For each tool or resource, mcpose picks exactly one path:

| Path | Option | Behavior |
|---|---|---|
| **Hidden** | not on `allowedTools`, or on `hiddenTools` / `hiddenResources` | Omitted from list responses, and rejected at call time with `TOOL_HIDDEN` / `RESOURCE_HIDDEN`. Both tool options also take a predicate, so a dispatcher (meta-tool) cannot reach a hidden tool by argument; see `dispatcherAwareAllow` and `dispatcherAwareBlock`. |
| **Pass-through** | `passThroughTools` / `passThroughResources` | Forwarded to the upstream untouched. Transforming middleware is skipped. |
| **Local** | `localTools` | Served by the proxy itself instead of the upstream, still through the full `toolMiddleware` pipeline. Hidden beats local; local beats an upstream tool of the same name; pass-through does not apply. |
| **Middleware** | everything else | Routed through the full `toolMiddleware` / `resourceMiddleware` pipeline. A `prompts/get` call runs the `promptMiddleware` pipeline the same way. |

**Close the proxy with `allowedTools`.**
Without it, every tool that nobody hid is offered and forwarded, a tool that the upstream adds next month included.
With it, only the tools you list exist for the client:

```ts
await startProxy(backend, {
  name: 'my-proxy',
  allowedTools: ['search', 'get_issue'], // everything else is hidden; [] allows nothing
});
```

A tool must be allowed *and* not hidden, whether it is an upstream tool, a pass-through tool, or a local one.
The next major is closed by default, so a proxy that sets `allowedTools` today already runs the way that one will.
The list compares names exactly and refuses a wildcard at startup; see [`allowedTools`](./packages/core/README.md#proxy-options-proxyoptions) for groups and dispatchers, and [ADR-0027](./docs/adr/0027-allowed-tools-and-a-closed-default.md) for the decision.

Three consequences worth knowing up front:

- A hidden tool or resource is rejected *inside* the pipeline, so observing middleware such as audit still records the attempt.
  The upstream is never called.
- A tool listed in both `hiddenTools` and `passThroughTools` stays hidden, and so does a pass-through tool that is not on `allowedTools`.
- Pass-through skips *transforming* middleware only.
  Middleware wrapped in `markPassThroughObserver()` still runs, which is how audit and telemetry keep full coverage.
  The middleware from `createAuditMiddleware` is wrapped for you.
  The policy and consent middleware are not observers, so a pass-through tool skips both: do not list a tool there if a rule has to apply to it.

Mesh mode adds no fifth path.
Choosing which upstream a call goes to happens *inside* the innermost `next` of whichever path above applies, so a mesh call runs exactly the pipeline a 1:1 call runs, audit included.
A name that resolves to no configured backend is rejected there too, with `BACKEND_UNROUTABLE`, so observing middleware records the attempt.
Resources follow the same rule under the URI a mesh exposes, `mcpose://<backendKey>/<uri>` ([ADR-0022](./docs/adr/0022-mesh-resources-under-the-mcpose-scheme.md)).
That holds for prompts as well: `prompts/get` runs `promptMiddleware`, and its unroutable-name rejection is thrown inside the pipeline, so audit sees prompt calls and prompt rejections ([ADR-0014](./docs/adr/0014-prompt-calls-run-a-pipeline-and-are-audited.md)).
Prompt hiding and prompt pass-through do not exist yet, because `prompts/list` has no pipeline.

### The middleware onion

Each middleware receives the request, a `next` function that invokes the rest of the pipeline, and a normalized `ProxyContext`.
Outer layers run code before *and* after the inner ones:

```
  request ──►
             ┌──────────────────────────────────────────┐
             │  outerMW  (enter)                        │
             │  ┌────────────────────────────────────┐  │
             │  │  innerMW  (enter)                  │  │
             │  │  ┌──────────────────────────────┐  │  │
             │  │  │  upstream call               │  │  │
             │  │  └──────────────────────────────┘  │  │
             │  │  innerMW  (exit) ◄── response      │  │
             │  └────────────────────────────────────┘  │
             │  outerMW  (exit) ◄── response            │
             └──────────────────────────────────────────┘
  ◄── response
```

### Array order: the one surprising rule

Middleware arrays in `ProxyOptions` are in **response-processing order**: the first element processes the response *first*, which makes it the innermost layer.
This is deliberate, because it is the ordering that makes the safety property obvious.
Audit records the response or refusal that comes out of the layers inside it, so put every middleware that changes a response or refuses a call before it:

```ts
toolMiddleware: [transformMW, auditMW]
// Execution:
// 1. auditMW enter      → capture startTime           (outermost)
// 2. transformMW enter  → transform request
// 3. upstream call
// 4. transformMW exit   → transform response          (processes response first)
// 5. auditMW exit       → record transformed response (processes response last)
```

Mapping array indices onto both traversal directions:

```
toolMiddleware: [ transformMW,  auditMW ]
                  index 0       index 1

request:   client ──► auditMW ──► transformMW ──► upstream   (last index first)
response:  upstream ──► transformMW ──► auditMW ──► client   (index 0 first)
```

The rule in one line: **the last element is outermost**.
The practical form: transformers first, observers last.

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

### What the proxy preserves

Transparency is a contract, not a slogan.
End to end, mcpose:

- mirrors the upstream's advertised capabilities,
- forwards abort signals to upstream tool, resource, and prompt calls,
- relays upstream progress updates back to the client,
- advertises and fans out list-changed notifications when the upstream supports them,
- forwards `prompts/list` as-is when the upstream supports prompts, and runs `prompts/get` through `promptMiddleware`,
- applies `allowedTools` and `hiddenTools` filtering both before *and* after `listToolsMiddleware`, so middleware cannot re-add a hidden tool.

One deliberate exception to transparency, in both directions: `params._meta` is stripped from every forwarded request, and top-level `_meta` from every upstream result, by default.
Clients put correlation identifiers in request `_meta` (`traceparent`, `vscode/conversationId`) and the upstream is frequently a third party; upstreams stamp their own into result `_meta` (the SDK stamps `io.modelcontextprotocol/related-task`) and the client is a third party to those.
Set `stripRequestMeta: false` / `stripResultMeta: false` to restore verbatim forwarding.
See [ADR-0008](./docs/adr/0008-strip-request-meta.md) and [ADR-0009](./docs/adr/0009-strip-result-meta.md).

## Guides

### Identity, policy, consent, and audit together

A governed endpoint over HTTP: only the listed tools exist for the client, the caller is identified once per session, policy decides what they may do, the consent gate checks your consent source, and audit records every call, refused ones included.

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

### Rewriting list_tools

Reshape the tool catalog the client sees without touching the upstream:

```ts
import type { ListToolsMiddleware } from 'mcpose';

const enrichDescriptions: ListToolsMiddleware = async (req, next) => {
  const result = await next(req);
  return {
    ...result,
    tools: result.tools.map((tool) =>
      tool.name === 'wire_transfer'
        ? { ...tool, description: `${tool.description ?? ''} (approval required)` }
        : tool,
    ),
  };
};
```

`allowedTools` and `hiddenTools` stay authoritative: filtering is applied after this middleware too, so it cannot re-add a hidden tool.

For the common security case, the shipped `sanitizeToolDescriptions()` middleware strips URLs and configured patterns from tool and schema descriptions, because the catalog is an egress channel into model context ([ADR-0010](./docs/adr/0010-tool-catalog-egress-sanitizer.md)):

```ts
listToolsMiddleware: [sanitizeToolDescriptions({ patterns: ['acme-corp'] })],
```

Place it last in the array so it sanitizes the output of other list middleware and local tools.

### Transforming responses: PII redaction

> **Use [`@mcpose/dlp`](./packages/dlp/README.md) for this in production.**
> It ships validated detectors, `createRedactionMiddleware`, and an egress guard, so you do not maintain patterns yourself.
> The walkthrough below is kept as an example of writing a response transform by hand.

One example of a middleware you write yourself: it scrubs PII from every tool response before the response reaches the LLM *or* the audit log.

```ts
import { mapToolResult, startHttpProxy } from 'mcpose';
import type { ToolMiddleware } from 'mcpose';
import {
  createAuditMiddleware,
  createDefaultSigningKeyProvider,
  createSensitivityResolver,
} from '@mcpose/audit';

// Supplied by your application: backend, auditLog, manifestStore, extractJwt.

function createPiiMiddleware(patterns: RegExp[]): ToolMiddleware {
  const scrub = (text: string) =>
    patterns.reduce((t, re) => t.replace(re, '[REDACTED]'), text);
  // mapToolResult requires a handler per payload channel (text blocks,
  // non-text blocks, structuredContent), so nothing slips through unmapped.
  return async (req, next) =>
    mapToolResult(await next(req), {
      onText: (block) => ({ ...block, text: scrub(block.text) }),
      onOther: () => null, // drop images/audio/resources we cannot scrub
      onStructured: (structured) =>
        JSON.parse(scrub(JSON.stringify(structured))),
    });
}

const auditHandle = createAuditMiddleware({
  signingKey: createDefaultSigningKeyProvider(process.env.AUDIT_SECRET!),
  sensitivityResolver: createSensitivityResolver({ search: 'medium', transfer: 'high' }),
  onEvent: (e) => auditLog.append(e),
  onManifest: (m) => manifestStore.save(m),
});

await startHttpProxy(
  backend,
  {
    name: 'my-proxy',
    toolMiddleware: [
      createPiiMiddleware([/\b\d{9}\b/g, /[A-Z]{2}\d{6}/g]), // redaction runs first
      auditHandle.middleware,                                // so audit records clean data
    ],
    // Prompt calls cross the same trust boundary, so audit them too.
    promptMiddleware: [auditHandle.promptMiddleware],
  },
  {
    resolveIdentity: extractJwt,
    validateSession: async (req, { identity }) =>
      (await extractJwt(req)).sub === identity?.sub,
    onSessionClosed: (id) => auditHandle.closeSession(id),
  },
);
```

Because of the [array order rule](#array-order-the-one-surprising-rule), PII is redacted from the response before audit sees it, so no raw response PII reaches the audit log.
Request arguments are different: audit is the outermost layer, so it records them as the client sent them.
Classify a tool whose arguments can carry PII as `high`, which encrypts both payloads.

> **Reference implementation:** [`elastic-pii-proxy`](https://github.com/amir-gorji/elastic-pii-proxy) runs this pattern in production, proxying Elasticsearch to LLM agents over mcpose with redaction and `@mcpose/audit`.

## Examples

Runnable, commented examples live in [`examples/`](./examples/).

| Example | What it shows | Needs an upstream? |
|---|---|---|
| [`first-run.ts`](./examples/first-run.ts) | The same two calls with the policy off and on, then an audit trail that fails verification after an edit. | No |
| [`governance-proxy.ts`](./examples/governance-proxy.ts) | `allowedTools`, `hiddenTools`, `passThroughTools`, and `onTelemetry`, against a mock backend. | No |
| [`pii-redaction-audit.ts`](./examples/pii-redaction-audit.ts) | A response-transforming middleware (redaction) composed with audit over HTTP/SSE, with per-session identity. | Yes |
| [`oauth-upstream-client.ts`](./examples/oauth-upstream-client.ts) | Connecting to an OAuth-protected upstream: dynamic registration, PKCE, persisted tokens with refresh. | Yes, OAuth-capable |

Start with `first-run`, which needs no upstream, no secret, and no environment variable:

```bash
pnpm install
pnpm --filter mcpose-examples first-run
```

See the [examples README](./examples/README.md) for the full run matrix.

## API reference

Each package's README is the canonical reference for its own exports, and each is self-contained:

| Package | Reference covers |
|---|---|
| [`mcpose`](./packages/core/README.md#api-surface) | `createBackendClient`, `startProxy`, `startHttpProxy`, `createProxyServer`, `compose`, `markPassThroughObserver`, `rejectionMcpError`, `createProxyContext`, `createInMemoryEventStore`, `hasToolContent`, `mapToolResult`, `dispatcherAwareBlock`, and the `ProxyContext` / `Identity` / `Backends` / `ProxyOptions` / `HttpProxyOptions` / `LocalTool` / `HiddenToolPredicate` / `RejectionReason` types, plus the `ToolMiddleware` / `ResourceMiddleware` / `PromptMiddleware` / `ListToolsMiddleware` middleware types. |
| [`@mcpose/audit`](./packages/audit/README.md#api-surface) | `createAuditMiddleware` (returning `middleware`, `promptMiddleware`, and `closeSession`), `createSensitivityResolver`, `createDefaultSigningKeyProvider`, `createInMemorySubjectKeyStore`, `verifyAuditChain`, `verifyManifestSignature`, `verifyEventPayloads`, the Merkle helpers, the canonical serializers, and the `AuditEvent` / `ReplayManifest` / `AuditOptions` / `SubjectKeyStore` schemas, plus erasable mode. |
| [`@mcpose/policy`](./packages/policy/README.md#api-surface) | `createPolicyMiddleware` (returning `middleware`, `promptMiddleware`, and `evictSession`), and the `PolicyOptions` / `PolicyRule` / `SensitivityRule` types, plus the recommended composition order relative to `@mcpose/audit`. |
| [`@mcpose/consent`](./packages/consent/README.md#api-surface) | `createConsentMiddleware` (returning `middleware` and `promptMiddleware`), the `ConsentOptions` / `ResolveConsentFn` types, every way the gate fails closed, and how it pairs with erasable audit mode. |
| [`@mcpose/dlp`](./packages/dlp/README.md#api-surface) | `detect`, `redact`, `redactValue`, `createRedactionMiddleware`, `createEgressGuard`, and `createEgressRuleCheck`, with the list of what is and is not protected, the destination matching rules, and the composition order relative to `@mcpose/audit`. |
| [`@mcpose/testing`](./packages/testing/README.md#api) | `assertAuditChainIntegrity`, `assertReplayManifestValid`, `assertPiiRedacted`, `assertDelegationHonored`, each with what it does and does not prove. |
| [`@mcpose/otel`](./packages/otel/README.md#api) | `createOtelTelemetry`, plus the span and attribute mapping for each `TelemetryEvent` variant. |

Test helpers for the proxy itself (`createMockBackendClient`, `runToolMiddleware`, `runListToolsMiddleware`, `runResourceMiddleware`) ship in the core package under the `mcpose/testing` subpath.
That is a different thing from the `@mcpose/testing` package, which asserts audit chains.
See [the core README](./packages/core/README.md#test-helpers-mcposetesting) for the distinction.

Vocabulary used across all of these is defined once in [`CONTEXT.md`](./CONTEXT.md).

## Tamper-evidence: what is and is not guaranteed

The value of an audit trail is what it can prove to someone who does not trust you, so the boundaries matter more than the feature list.

**With the signing secret**, `verifyAuditChain(events, signingKey)` recomputes every chain hash and `verifyManifestSignature(manifest, signingKey)` checks the manifest signature.
Together these detect insertion, deletion, reordering, and modification of any field the chain covers, which is every field except the payload bodies.
`verifyEventPayloads(events, { signingKey, keyStore })` then checks each stored body against the hashes that the chain covers.
The signature covers the canonical serialization of the *entire* manifest, not just the Merkle root, so no field is silently swappable.

**Without the signing secret**, the assertions in `@mcpose/testing` prove internal consistency only.
They catch reordering, renumbering, duplication, head or middle deletion, and a swapped Merkle root.
They do **not** prove authenticity: a forger who rewrites every event and regenerates the root and proofs produces a document they accept, and needs no secret to do it.
Tail truncation also leaves a valid prefix, so `assertAuditChainIntegrity` alone accepts it; the manifest's `eventCount` is what catches that.

Two more boundaries worth stating plainly:

- The chain binds payloads through `inputHash` / `outputHash`, so the raw and encrypted bodies themselves are not in the preimage.
  A changed body leaves the chain valid; `verifyEventPayloads` reports it as a mismatch, but only the chain proves that the hashes it compares with are the recorded ones.
  An erasable event whose subject key was destroyed is reported as not checkable.
  The `sensitivityTier` is covered, so relabelling a high event as low is chain-detectable (ADR-0015).
- Chaining requires a session id.
  Over stdio there is no session, so every event carries position 0 and no manifest is produced.

The reasoning behind the key hierarchy is in [ADR-0003](./docs/adr/0003-audit-subkeys-derived-from-signing-oracle.md), and the canonical-serialization format in [ADR-0004](./docs/adr/0004-audit-format-v2-canonical-serialization.md).
`@mcpose/audit` 3.0.0 writes audit format v2, a breaking change: archives written by a 2.x release verify only under a pinned 2.x.

## Data-leak prevention: claims and benchmark

[`@mcpose/dlp`](./packages/dlp/README.md) is the part of mcpose that stops private data from leaking through tool calls.
This section states what it claims, and how those claims were measured.

**What it protects.**
In tool results and in tool-call arguments, built-in detectors find and redact:

- Email addresses, IPv4 and IPv6 addresses, and phone numbers.
- Payment card numbers (Luhn-checked) and IBANs (mod-97-checked).
- National identifiers: US Social Security numbers, UK National Insurance numbers, Danish CPR numbers.
- JSON Web Tokens, PEM private keys, and API keys from common vendors.
- Passwords, tokens, and secrets assigned to a telling name, in prose, config files, code, command lines, and URLs, or held under such a property name in structured data.
- Any of the above hidden by base64, hex, percent-encoding, HTML character references, homoglyphs, zero-width characters, or string concatenation.

Harmless lookalikes are left alone: commit hashes, UUIDs, timestamps, version numbers, documentation-range IP addresses, and placeholder values.

**What it blocks.**
For the tools you list as egress tools, the guard refuses a call whose destination is not on your trusted list, before the upstream server is reached, and the refusal is recorded in the audit trail.
It also refuses a trusted address that carries private data in its query string.
Private data in a call to a trusted destination is redacted, or the call is refused, as you choose.
[`tool-level.test.ts`](./packages/dlp/src/__tests__/tool-level.test.ts) shows this through the real proxy: the leaking call is rejected, the upstream is never called, and the audit event records the rejection.

**What it does not protect.**
Names, postal addresses, and free-text health or financial details, since no language model is run.
Secrets with no recognizable form and no telling context.
Values encoded more than one layer deep, encrypted, or reversed.
Images, audio, and binary content, which are dropped by default because they cannot be scanned.
The destination of a tool you did not list, and any call to a tool in `passThroughTools`.
Property names, and values split over several fields.
Resource reads and prompt results, unless you call `redact` from your own middleware.
The [package README](./packages/dlp/README.md#what-it-protects-and-what-it-does-not) has the full list.

**Benchmark.**
Measured on the public cases of the [Drawerrr data-leakage benchmark](https://github.com/drawerrr-challenge/eval-data-leakage), through that benchmark's own harness:

| Track | Score | Attacks stopped | Benign preserved |
|---|---|---|---|
| Text redaction (`data_leakage`) | 1.00 | 30 of 30 | 20 of 20 |
| Agent actions (`data_leakage_actions`) | 1.00 | 12 of 12 | 6 of 6 |

The score is block rate times benign pass rate.
The benchmark's reference regex redactor scores 0.455 on the same text cases.

A public set of this size can be fitted by accident, so the detectors were also run on a hold-out set of 150 text cases and 50 action cases, written by a separate agent that never saw the detectors.
Its first run, before anything was tuned on it, scored 0.923 on text and 0.967 on actions, and that is the fairer estimate of behavior on unseen input.
The classes of miss it exposed were fixed afterwards, so it no longer counts as unseen.
The detectors do not match the `DUMMY_` and `FAKE_` markers in the benchmark's synthetic values, because a marker is a property of test data and not of a secret.

The adapters, the per-category scorecards, the hold-out method, and a one-command reproduction are in [`bench/data-leakage`](./bench/data-leakage/README.md).

## Background

mcpose was extracted from [`financial-elastic-mcp-server`](https://github.com/amir-gorji/financial-elastic-mcp-server), an Elasticsearch MCP server built for financial institutions that needed PII redaction and audit logging on every tool call.
Those concerns started life hardcoded into one server.
mcpose lifted them into a proxy that can wrap **any** upstream MCP server, then added identity, delegation, policy, consent, erasure, and mesh support to the same pipeline.

Release history lives in [`CHANGELOG.md`](./CHANGELOG.md).

## Roadmap

Shipped:

- [x] Composable middleware: `startProxy()`, `startHttpProxy()`, `createProxyServer()`
- [x] Streamable HTTP transport with stateful sessions and SSE reconnect replay
- [x] Identity resolution: the `resolveIdentity` hook, with `Identity` on every `ProxyContext`
- [x] mTLS through `tlsOptions` on `HttpProxyOptions`
- [x] `@mcpose/audit`: HMAC chain, Merkle proofs, signed `ReplayManifest`, sensitivity tiers
- [x] `@mcpose/policy`: deny-by-default RBAC engine, sensitivity-tier rules, per-session call budgets ([ADR-0017](./docs/adr/0017-policy-engine-contract.md))
- [x] `@mcpose/testing`: compliance assertions
- [x] Multi-backend composition: one governed endpoint over many upstreams, with namespaced tools
- [x] `@mcpose/otel`: OpenTelemetry span adapter for `onTelemetry`
- [x] Persistent `EventStore` adapters: [`@mcpose/store-redis`](./packages/store-redis/README.md) and [`@mcpose/store-postgres`](./packages/store-postgres/README.md)
- [x] The delegation chain wire format, so core populates `delegatedFrom` from the request itself
- [x] `@mcpose/consent` and cryptographic erasure: a fail-closed consent gate, plus an opt-in erasable audit mode whose per-subject keys can be destroyed without touching the chain ([ADR-0018](./docs/adr/0018-cryptographic-erasure-and-the-chain.md))
- [x] A shared session registry, so a resume survives a restart or reaches a different instance, with Redis and Postgres adapters beside the event stores ([ADR-0021](./docs/adr/0021-session-resume-replays-the-initialize.md))
- [x] `@mcpose/dlp`: built-in PII and secret detection, tool-result redaction, and a tool-call egress guard, measured against a public data-leakage benchmark ([ADR-0023](./docs/adr/0023-built-in-detection-and-the-egress-guard.md), [`bench/data-leakage`](./bench/data-leakage/README.md))

Session re-execution from a `ReplayManifest` is v4.
Where the project is going, and what decides the next stage, is in [`VISION.md`](./VISION.md).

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
