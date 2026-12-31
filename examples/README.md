# mcpose examples

Runnable examples of mcpose, the audit, policy, and control plane for MCP.
Each one shows a single part of the governed call path rather than the whole product; the [root README](../README.md#the-governed-call-path) maps all of it.
Each is one TypeScript file with a header comment stating its goal, architecture, prerequisites, and run command.

Every example resolves the mcpose packages from the workspace, so it exercises the local build, and `pnpm turbo ts:ci` type-checks all of them in CI.

## Start here

`first-run` is the one to run first.
It needs no upstream server, no secret, and no environment variable, and it builds the packages it uses.

```bash
# From the repository root:
pnpm install
pnpm --filter mcpose-examples first-run
```

It makes the same two tool calls with the policy off and with it on, and prints how many of them reached the upstream: the refused tool reaches it once, then not at all.
It then verifies the audit trail of the second run, changes one character in it, removes its last event, and prints which check notices each change.
Every printed line is also an expectation, so the script exits non-zero when one does not hold.

## The examples

| Example | Type | What it shows | Prerequisites |
|---|---|---|---|
| [`first-run.ts`](./first-run.ts) | Start here | `allowedTools`, a policy that refuses one tool, and an audit trail that fails verification after an edit. Makes real calls over HTTP on loopback. | None. Fully self-contained. |
| [`governance-proxy.ts`](./governance-proxy.ts) | Feature demo | `allowedTools`, `hiddenTools`, `passThroughTools`, and `onTelemetry`. Covers all three routing paths in one file, because they are conceptually one feature. | None. Fully self-contained. |
| [`pii-redaction-audit.ts`](./pii-redaction-audit.ts) | Middleware recipe | A middleware you write yourself (here, PII redaction) composed with audit over HTTP/SSE, with per-session identity resolution. | An upstream MCP server, an audit secret, an identity resolver, and durable sinks. |
| [`oauth-upstream-client.ts`](./oauth-upstream-client.ts) | Integration recipe | Connecting to an OAuth-protected upstream via `BackendConfig.authProvider`: dynamic client registration, PKCE, browser authorization, and persisted tokens with automatic refresh. | An OAuth-capable upstream MCP server. |

Run any of them from the repository root, after `pnpm install`.
Only `first-run` builds the packages for you, so run `pnpm build` once before the others:

```bash
pnpm build
pnpm --filter mcpose-examples governance-proxy        # no upstream needed, prints its routing table and exits
pnpm --filter mcpose-examples pii-redaction-audit     # needs an upstream MCP server
pnpm --filter mcpose-examples oauth-upstream-client   # needs an OAuth-capable upstream
```

## What you have to supply

The two examples that talk to a real upstream expect values only you can provide: an upstream endpoint, an audit secret, an identity resolver, and durable sinks for audit events and manifests.
Each is marked with a loud comment at the point of use, so nothing is left to guess.

None of the examples hardcode a real secret.
`pii-redaction-audit.ts` reads `AUDIT_SECRET` and `UPSTREAM_URL` from the environment, falling back to obvious development placeholders so the file runs unconfigured.
Set `AUDIT_SECRET` to a high-entropy value (32+ random bytes) before the pattern means anything: the derived `keyId` is published in every replay manifest, so a guessable secret is offline-attackable.

## Reference implementation

[`elastic-pii-proxy`](https://github.com/amir-gorji/elastic-pii-proxy) runs the PII redaction and audit pattern in production: an Elasticsearch MCP proxy that uses mcpose to serve financial data safely to LLM agents.

It is a reference implementation rather than an example, so read it once the files here make sense, not before.
