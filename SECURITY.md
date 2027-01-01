# Security Policy

mcpose is an audit and governance layer for MCP servers.
A core part of that promise is tamper-evident, compliance-grade audit trails, so we take security reports seriously.

## Supported versions

Only the latest minor release line receives security fixes.

| Version | Supported |
|---|---|
| 3.x | ✅ |
| `@mcpose/hold` 0.x, experimental | ✅, in the newest release only |
| < 3.0 | ❌ |

## Reporting a vulnerability

**Do not open a public GitHub issue for a security vulnerability.**

Please report vulnerabilities privately, using either channel:

- Preferred: GitHub's private vulnerability reporting at
  `https://github.com/amir-gorji/mcpose/security/advisories/new`.
- Fallback email: `amir1gorji@gmail.com` with the subject `mcpose security report`.

Please include as much of the following as you can:

- A description of the issue and its impact.
- The exact version (or commit) you tested against.
- Steps to reproduce, or a proof of concept.
- Any affected package: `mcpose`, `@mcpose/audit`, `@mcpose/testing`, `@mcpose/policy`, `@mcpose/consent`, `@mcpose/dlp`, `@mcpose/otel`, `@mcpose/store-redis`, `@mcpose/store-postgres`, or `@mcpose/hold`.

We will acknowledge your report within **3 business days** and aim to send an initial assessment within **7 days**.
We will coordinate a fix and disclosure timeline with you before publishing any details.

## Scope

In scope:

- The proxy core, transports, and middleware pipeline (`mcpose`).
- The audit chain, signing key derivation, encryption, and `ReplayManifest` (`@mcpose/audit`).
- The compliance assertions (`@mcpose/testing`).
- The deny-by-default policy engine (`@mcpose/policy`).
- The fail-closed consent gate (`@mcpose/consent`).
- The detectors, result redaction, and egress guard (`@mcpose/dlp`), including a way to bypass the guard's destination matching or a value of a documented kind that the detectors miss.
  The [package README](./packages/dlp/README.md#what-it-protects-and-what-it-does-not) lists the limits that are already known.
- The OpenTelemetry span adapter (`@mcpose/otel`).
- The Redis and Postgres event stores and session registries (`@mcpose/store-redis`, `@mcpose/store-postgres`).
- The approval hold (`@mcpose/hold`), which is experimental: a way to send a call that the policy refuses or holds, to use an approval twice or for another call, to pass a limit, to approve over the endpoint without the token of an approver, or to change a trail without `verify` noticing.
  Its [threat model](./docs/hold/threat-model.md) and [known misses](./docs/hold/known-misses.md) list the limits that are already known, such as an agent that runs as the same operating-system user.

Out of scope:

- Vulnerabilities in upstream MCP servers that mcpose merely proxies.
- Issues in dependencies that should be reported to the upstream maintainer.
- Theoretical attacks that require an attacker to already control the signing secret.

## Threat model and trust boundary

The cryptographic trust model is documented in [ADR-0003](./docs/adr/0003-audit-subkeys-derived-from-signing-oracle.md).

Read it before reporting issues that touch:

- HMAC chain hash derivation or tamper-evidence.
- High-tier (AES-256-GCM) payload confidentiality.
- `ReplayManifest` Merkle roots and per-event proofs.
- `SigningKeyProvider` implementations and key handling.

Two invariants are load-bearing and must never silently break:

- The signing `keyId` is a **public identifier**, never key material.
- Per-entry chain keys and encryption roots are derived **through the `sign()` oracle**, not from `keyId`.

A report that demonstrates either invariant is bypassed is high severity.

## Allow tools rather than block them

Without `allowedTools`, every tool that is not hidden is offered and forwarded, including one that the upstream adds after you reviewed its catalog.
Set `allowedTools` to the tools you reviewed: any other is absent from `tools/list` and refused with `TOOL_HIDDEN`, and the next major works that way by default ([ADR-0027](./docs/adr/0027-allowed-tools-and-a-closed-default.md)).
It matches names, not behavior, so an upstream that changes what an allowed tool does is outside its reach.

## Hidden tools and dispatcher (meta) tools

A name-only `hiddenTools` array cannot see through a dispatcher: an upstream meta-tool that takes the real tool name as an argument, such as `execute_sentry_tool({ name, arguments })`.
Hiding `update_issue` by name does nothing against `execute_sentry_tool({ name: 'update_issue' })`.
If your upstream exposes a dispatcher, pass a `HiddenToolPredicate`; `dispatcherAwareBlock` covers the common case and fails closed on malformed target arguments ([ADR-0006](./docs/adr/0006-hidden-tools-accept-a-predicate.md)).
The same holds for `allowedTools`: a list that names the dispatcher allows every target behind it, and `dispatcherAwareAllow` checks the target.

## The tool catalog is an egress channel

`tools/list` forwards upstream tool names, descriptions, and input/output schemas verbatim, and clients paste all of it into model context.
Real upstreams leak org slugs and internal hostnames through description text, typically in embedded documentation URLs, and a prompt-injected agent can exfiltrate anything that reaches model context.
`sanitizeToolDescriptions()` is the opt-in mitigation: a `ListToolsMiddleware` that strips http(s) URLs and any configured patterns from tool descriptions and from `description` fields nested in the schemas.
Names and schema shapes are deliberately left intact, because clients route calls on them.
See [ADR-0010](./docs/adr/0010-tool-catalog-egress-sanitizer.md).

## Network posture

`startHttpProxy` binds `127.0.0.1` by default and treats a non-loopback bind as a deliberate opt-in ([ADR-0005](./docs/adr/0005-loopback-bind-by-default.md)).

- For a loopback bind, DNS-rebinding protection is on by default, and `allowedHosts` / `allowedOrigins` are derived from the effective bind address and the real listening port, so the `Host` and `Origin` checks actually enforce something.
- An explicit `allowedHosts` or `allowedOrigins` is used verbatim and never merged with the derived list.
- The proxy resolves a client identity only when you configure `resolveIdentity` (and optionally `validateSession`); binding a non-loopback address without `resolveIdentity` reports a startup warning through `onError`, because everything that can route to the host can then call the upstream with the proxy's credentials.
- `resolveIdentity` runs once per session. Without `validateSession`, the session id alone carries that identity until the session ends, even after the credential is revoked, so `startHttpProxy` reports a startup warning through `onError`. Pass `validateSession` to check each request against the credential.
- Enabling `enableDnsRebindingProtection` on a non-loopback bind without explicit `allowedHosts` / `allowedOrigins` also warns through `onError`: no list is derived there, and the SDK transport validates nothing against an empty list.
- The proxy holds the upstream credential (static header or OAuth session); it never forwards the client's credential upstream.

## Hardening recommendations for operators

If you deploy mcpose in production:

- Generate the `AUDIT_SECRET` from a strong random source, never a reused password.
- In production, back the `SigningKeyProvider` with your KMS rather than the in-process HMAC provider.
- Treat high-tier audit payloads as sensitive at rest even though they are encrypted.
- Forward `ReplayManifest` artifacts to durable, append-only storage.
