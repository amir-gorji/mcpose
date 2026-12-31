# The 3.x line speaks MCP revisions up to 2025-11-25, and the move past them waits

MCP revision [2026-07-28](https://modelcontextprotocol.io/specification/2026-07-28/changelog) removes three things that mcpose 3.x is built on: protocol sessions with their `Mcp-Session-Id` header, the `initialize` handshake, and the resumption of an SSE stream through `Last-Event-ID`.
A request of that revision stands alone and carries its protocol version and client capabilities in `_meta`.

mcpose 3.x takes the first major of the official SDK, `@modelcontextprotocol/sdk`, as its peer dependency.
That SDK serves the revisions up to 2025-11-25 and does not serve 2026-07-28.
On HTTP, mcpose keys the identity, the call budget, the audit chain, and the replay manifest on the session that `initialize` opens.

The documentation did not say which revisions 3.x speaks ([#343](https://github.com/amir-gorji/mcpose/issues/343)).

## Decision

- 3.x speaks the revisions that the installed first-major SDK serves, up to 2025-11-25.
  That revision needs SDK 1.24.1 or newer; the older releases in the peer range stop at 2025-06-18.
- Sessions, budgets, chains, and manifests stay keyed on the HTTP session for the life of 3.x.
- 3.x receives fixes.
- Whether the engine moves to the second SDK major, and how, is decided after users have tried the experimental `@mcpose/hold` package.

## What was measured

The tests in [`startHttpProxy.protocolRevision.test.ts`](../../packages/core/src/__tests__/startHttpProxy.protocolRevision.test.ts) run a client of the second SDK major, `@modelcontextprotocol/client` 2.6.0, against `startHttpProxy` on SDK 1.32.2.

| Client | Outcome |
|---|---|
| Second major, default mode | Sends `initialize` and negotiates 2025-11-25. |
| Second major, `versionNegotiation: { mode: 'auto' }` | Probes with `server/discover`, gets a 400, falls back to `initialize`, and negotiates 2025-11-25. |
| Second major, pinned to 2026-07-28 | Fails to connect with `ERA_NEGOTIATION_FAILED`. |

The refusal on the wire depends on where the request arrives.
Without a session, the SDK answers 400 with `Bad Request: Server not initialized`, because it checks for a session before it looks at the version.
On an open session, it answers 400 with `Unsupported protocol version` and the list of revisions it serves.
Both carry the code -32000, and neither is the `UnsupportedProtocolVersionError` that revision 2026-07-28 defines, which is how a client that speaks both eras recognizes a server of the older one.

The same limit holds on the upstream side.
`createBackendClient` opens every upstream with `initialize`, so 3.x cannot sit in front of a server that serves only 2026-07-28.
The specification's [compatibility matrix](https://modelcontextprotocol.io/specification/2026-07-28/basic/versioning#compatibility-matrix) lists that pairing as a failure.

## Why the decision waits

The engine cannot change SDK majors without a new answer to what a session is.
In revision 2026-07-28 nothing in the protocol groups calls together, so the boundary of a budget and of a replay manifest has to come from somewhere else, and that choice reaches into the audit format.
`@mcpose/hold` is built on the second major from the start, so its use will show which boundary people need before the engine commits to one.
Waiting costs little for clients that speak both eras, because they negotiate down.

## Considered Options

- **Move the engine to the second SDK major now.** Rejected: it breaks the peer dependency and the session key at once, before there is evidence for the replacement.
- **Serve both eras from 3.x.** Rejected: requests of the newer revision would reach the pipeline without a session id, and a call without one is counted against no budget and belongs to no manifest.
- **Answer 2026-07-28 requests with that revision's own error.** Rejected: the specification reads that error as the mark of a server of the newer era, and tells a client that speaks both to retry there instead of falling back to `initialize`.

## Consequences

- A client that speaks only 2026-07-28 cannot use mcpose 3.x.
- `@modelcontextprotocol/client` is an exact-pinned devDependency of `packages/core`, for the tests alone.
  No runtime or peer dependency changes.
- An SDK update that starts to serve another revision fails the test `serves nothing newer than 2025-11-25`, which is the signal to revisit this record.
