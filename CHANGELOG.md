# Changelog

## [@mcpose/hold 0.1.0] - 2027-01-01

The first release of `@mcpose/hold`, a command that stands between an MCP client and one MCP server.
It holds the risky tool calls of an agent until a person you named says yes, and keeps an audit trail that others can check.
It is experimental: anything may change between 0.x releases, the format of the trail included.
It needs Node.js 22.13 or newer, and no other mcpose package.

### What it does

- **Closed by default.** A policy file says for each tool whether it is open, closed or needs approval, and a tool that the file does not name is neither offered nor called.
- **Approval of one exact call.** An approval covers the arguments, the policy and the tool definition that were shown, expires, and sends one call at most.
- **Approval by somebody else.** An approver has a token of their own and answers over a local endpoint.
- **Limits that add up.** Amounts and numbers of calls count over time, over several processes and over restarts.
- **Lost answers stay open.** A call whose answer never came is `unknown`, it keeps counting, and a repeat of it is held until somebody settles it with `resolve`.
- **Recorded before it is sent.** Each call that changes something is in a sealed trail first, and its outcome is added after.
  `verify` checks an exported trail with the public key.
- **Observe mode.** The default of `init` holds and refuses nothing, and `report` shows what your agent did.

### What it does not do

- It sees only the calls that go through it.
- It is no boundary against an agent that runs as the same operating-system user.
  [The README](./packages/hold/README.md#keep-the-agent-away-from-the-approval) has a setup with separate users.
- It governs tools only, on one host, and stores arguments and results in clear with no command to erase them.
- Linux is tested, macOS is not, and Windows is not supported.
- How models behave when a call is held is not measured yet.

The full lists are the [threat model](./docs/hold/threat-model.md) and the [known misses](./docs/hold/known-misses.md).
The [claims table](./docs/hold/claims.md) says what each claim rests on, and the [scorecard](./packages/hold/evidence/scorecards/0.1.0.json) has the results for this version.

### Tell us that you ran it

There is no telemetry, so nobody knows that you use this package unless you say so.
`mcpose-hold report --share` prints a card with counts and versions only, and the issue form "I ran @mcpose/hold" takes it.

## [3.2.0] - 2027-01-01

Three packages ship in this release: `mcpose` 3.2.0, `@mcpose/audit` 3.2.0 and `@mcpose/policy` 1.0.2.
A proxy can now be closed: with `allowedTools`, only the tools you list exist for the client, whatever the upstream adds later.
Audit events name the policy rule that decided, and stored payloads can be checked against their hashes.
Nothing opens or closes by itself: without the new option, the same tools are offered as in 3.1.0.
Three kinds of configuration that used to start no longer do, and some calls are recorded differently, so read the next three sections before you upgrade.

`@mcpose/dlp` 0.1.1 is published with this batch and has [its own section](#mcposedlp-011---2026-12-31).
`@mcpose/consent`, `@mcpose/otel`, `@mcpose/store-redis`, `@mcpose/store-postgres` and `@mcpose/testing` are unchanged and keep their versions.
The `mcpose` peer range is unchanged, so `@mcpose/audit` and `@mcpose/policy` install against any `mcpose` 3.x.

### Upgrade order

1. **Wherever audit trails are verified, upgrade `@mcpose/audit` first, or together with the proxy.**
   `@mcpose/audit` 3.2.0 verifies trails recorded by 3.0.0 and 3.1.0, but an earlier release reports an event that carries the new `ruleId` as a mismatch.
   A verifier that you wrote yourself has to add `ruleId` to the covered fields.
2. **In the proxy, upgrade `mcpose` and `@mcpose/audit` together.**
   Each works with 3.1.0 of the other, but an upstream error that looks like a refusal is recorded correctly only when both are 3.2.0.
3. Set `allowedTools` only once `mcpose` is at 3.2.0, because an earlier release ignores it without an error.
4. `@mcpose/policy` 1.0.2 changes its README only and can follow at any time.

### Configurations that stop working

Each of these now throws, with a message that names the option and the value.

- **`mcpose`**: `hiddenTools`, `hiddenResources`, `passThroughTools`, `passThroughResources`, and the `tools` and `dispatchers` of `dispatcherAwareBlock` must be arrays of non-empty strings, and `hiddenTools` may still be a function.
  A bare string used to be read as a list of its characters, so the name in it was not hidden.
  It now throws at construction, as does an empty, blank, or non-string entry; `startHttpProxy` reports it at startup.
  **What to do:** pass an array, and leave out empty entries, for example the `['']` that splitting an empty environment variable gives.
  `undefined` still means an empty list (#395).
- **`mcpose`**: a mesh backend key that ends in `_` throws at construction, and at startup in `startHttpProxy`, when its backend offers tools or prompts.
  Their exposed names did not lead back to that backend: a call was refused, or went to the backend whose key lacks the underscore.
  **What to do:** rename the key, which renames what the client sees.
  A backend with resources only keeps such a key, because resource URIs are not affected (#396).
- **`mcpose`**: `createInMemoryEventStore` throws on a `maxEvents` that is negative or `NaN`.
  `NaN`, which is what `Number(process.env.X)` yields for an unset key, never evicted an event, and a negative cap evicted every event as soon as it was written.
  **What to do:** pass a number that is zero or more.
  `0` keeps no replay history and `Infinity` disables the cap (#289).

### Behaviour changes

- **`mcpose`, `@mcpose/audit`**: an error that arrives from a backend is recorded as `outcome: 'error'`, with its name and message, even when its data carries a `rejectionReason`.
  It used to be recorded as a rejection by this proxy, and with `includeRejections: false` not at all.
  With chained mcpose proxies, a refusal by the inner one is now an `error` at the outer one.
  The client still receives the reason, and rejections raised by middleware need no change.
  Upgrade both packages: the audit fix relies on a mark that core sets.
  The audit format is unchanged. See ADR-0024 (#321).
- **`@mcpose/audit`**: a high-tier event for a call that threw no longer copies the thrown message into its plaintext `error` field.
  `error.message` is a fixed text, `error.name` is kept only when it is a plain identifier, and the thrown name and message are in the encrypted output as `{ thrownError: { name, message } }`.
  A tool that reads messages from `error` must decrypt the output of high-tier events instead.
  Low-tier and medium-tier events are unchanged, the audit format is unchanged, and recorded trails still verify (#337).
- **`mcpose`, `@mcpose/audit`**: a tool result with `isError: true` and no `content`, and a tool call or prompt fetch that resolves to an array, are recorded as errors in the audit trail, as is such a tool call in telemetry.
  They used to be recorded as successes, although the client saw them fail (#261, #282).
- **`mcpose`**: stricter matching of `hiddenResources`.
  Entries and requested URIs are compared after RFC 3986 normalization, in `resources/list` and `resources/read` alike, and a read that is not hidden is still forwarded as the client sent it.
  The refusal is now thrown inside the pipeline, so `resourceMiddleware` observers see it (#338).
- **`mcpose`**: `startHttpProxy` reports a startup warning through `onError` when `resolveIdentity` is set without `validateSession`, because a session id alone then carries the identity until the session ends.
  No request is handled differently (#336).

### Added

- **`mcpose`**: `allowedTools` on `ProxyOptions`, a list of exposed tool names or a predicate, makes the proxy closed: only an allowed tool exists for the client.
  Any other is left out of `tools/list` and refused with `TOOL_HIDDEN`, on every path where a hidden tool is, and also when middleware re-routes a call to it.
  `dispatcherAwareAllow` applies the list to the targets of dispatcher tools.
  Without the option nothing changes in 3.x. The next major is closed by default. See ADR-0027 (#345).
- **`mcpose`**: `onError` on `ProxyOptions`, for problems with the configuration that show only while the proxy runs, such as an allowed name that matches no listed tool.
  `startHttpProxy` uses it when `HttpProxyOptions.onError` is not set (#345).
- **`@mcpose/audit`**: `verifyEventPayloads(events, { signingKey, keyStore? })` recomputes the payload hashes from the stored bodies, decrypting high-tier ones, and returns `match`, `mismatch` with the sides, or `not-checkable` with the reason for each event.
  `verifyAuditChain` covers the hashes and not the bodies, so it accepts a trail whose stored body was changed.
  The audit format is unchanged (#339).
- **`@mcpose/audit`**: audit events carry an optional `ruleId`, the rule named by the decision on `ctx.policy`, so the trail says which policy rule or egress check decided.
  The chain covers it, and it is omitted when no rule is named, so recorded trails still verify.
  Upgrade a separate verifier with, or before, the proxy, as described under [Upgrade order](#upgrade-order) (#340).

### Documentation

- **`@mcpose/policy`**: the README example sets `allowedTools` and `validateSession`, and the list of what the engine does not do names arguments, approvals, and resource reads (#342).
- The example to start with is `first-run`, which makes real calls with the policy off and on, verifies the audit trail, and shows an edited one fail (#341).
- The README opens with the known limits of 3.x, claims only what a test shows, and teaches `allowedTools` first.
  `docs/claims.md` names the tests behind each claim, and the core README lists what the proxy does and does not relay (#342).
- The README and package READMEs describe mcpose as an audit, policy, and control plane for MCP, with response redaction as one worked example (#314).
- The core README states which MCP protocol revisions 3.x speaks, and tests with a client of the second SDK major pin it. See ADR-0028 (#343).

## [@mcpose/dlp 0.1.1] - 2026-12-31

`@mcpose/dlp` 0.1.0 redacted less than its documentation said.
Upgrade if you rely on it for structured results, for failed calls, or for prefix-matched destinations.

### Added

- `createEgressRuleCheck`: `listToolsMiddleware` that reports the tool names in an egress guard's configuration that match no listed tool.
  The guard itself also warns once when a call looks like the namespaced form of a rule (#319).
- The `dlp:secret-in-destination` rule id, on `EgressBlockRule` and `ctx.policy.ruleId` (#319).

### Changed

- A trusted destination that carries private data in its query string or fragment is refused.
  Named by argument, it used to be forwarded unscanned, and derived by a function, it used to be forwarded with the address rewritten.
  A destination derived by a function is refused for private data anywhere in it.
  The part spelled out by the `trustedDestinations` entry is not scanned (#319).
- A legacy `toolResult` is scanned, where it used to be returned untouched (#319).
- With `nonText: 'keep'`, the readable fields of a kept block are scanned, and a resource link whose `uri` holds private data is dropped (#319).
- In text as well as in structured data, a bare `key` is redacted only when its value looks random, and pagination tokens, idempotency keys, file paths, dates, and names such as `password_updated_at` are left alone (#319).

### Fixed

- A value under a telling property name (`password`, `token`, `apiKey`, and similar) in tool arguments or `structuredContent` is redacted, including numbers, array elements, and nested objects.
  Only the same data sent as text used to be covered.
  A redacted number becomes a string (#319).
- The message, `data`, stack, and `cause` of an error thrown by a failed call are redacted, with the error's type and code kept.
  Because the middleware runs inside audit, the audit event's `error` field now holds the redacted message too (#319).
- Result keys the middleware does not know, `_meta` at every level, and the `uri` of an embedded resource are scanned (#319).
- An encoded separator, a control character, or another disguised `..` segment no longer gets a destination past a trusted prefix (#319).
- Several patterns took quadratic time on long repetitive input and are now linear (#319).

## [@mcpose/dlp 0.1.0] - 2026-12-31

### Added

- **`@mcpose/dlp` 0.1.0**: new package for data-leak prevention, with no runtime dependencies and `mcpose` 3.x as its only peer. See ADR-0023 (#313).
  - `detect`, `redact`, and `redactValue`: built-in detectors for email addresses, IP addresses, payment cards, IBANs, national identifiers, phone numbers, JWTs, vendor API keys, private keys, and assigned credentials, each confirmed by a checksum or structural rule where one exists, and seen through base64, hex, percent-encoding, homoglyphs, and split strings.
  - `createRedactionMiddleware`: redacts the text blocks, embedded resource text, and `structuredContent` of a tool result, and drops content it cannot scan unless told to keep it.
  - `createEgressGuard`: refuses a tool call whose destination is not on a trusted list, and redacts or refuses private data in the arguments of the calls it allows. A refusal is a `POLICY_DENIED` rejection with a `dlp:` rule id on `ctx.policy`, which `@mcpose/audit` records.
  - `bench/data-leakage`: adapters and committed scorecards for the public Drawerrr data-leakage benchmark.

## [3.1.0] - 2026-10-19

Seven packages ship in this release: `mcpose` 3.1.0, `@mcpose/audit` 3.1.0, `@mcpose/policy` 1.0.1, `@mcpose/consent` 1.0.1, `@mcpose/otel` 0.1.1, `@mcpose/store-redis` 0.1.1 and `@mcpose/store-postgres` 0.1.1.
`@mcpose/testing` is unchanged and stays at 3.0.0.
Peer dependency ranges are unchanged, so every package in this set installs against any `mcpose` 3.x.

### Changed

- **`mcpose`**: `startHttpProxy` rejects a `maxBodyBytes` that is negative or `NaN` at startup, as it already does for `maxSessions` and `sessionTtlMs`.
  A `NaN` cap, which is what `Number(process.env.X)` yields for an unset key, compared false against every body size and gated nothing.
  `Infinity` opts out and `0` keeps its literal meaning (#272).
- **`mcpose`**: `onError` and `onTelemetry` are declared as returning `unknown`, so a host may pass an `async` reporter or sink.
  A returned promise that rejects is logged instead of ending the process as an unhandled rejection (#242, #245).
- **`@mcpose/audit`**: `createAuditMiddleware` rejects a `closeDrainTimeoutMs` that is negative or `NaN` at construction, because such a value removed the drain deadline and let `closeSession` wait forever on a call that never settles.
  `0` and `Infinity` keep their documented meaning (#277).
- **`@mcpose/audit`**: `verifyAuditChain` and `verifyManifestSignature` accept only the exact canonical hex string for a stored `chainHash` or `signature`.
  Node's hex decoder let an appended character or an uppercase respelling decode to the same bytes and verify, so an independent verifier that compares strings disagreed with this package about the same artifact.
  Nothing the producer writes changes, so existing archives still verify (#281).
- **`@mcpose/audit`**: `onAuditError` is declared as returning `unknown`, and a rejected promise from it is contained (#245).
- **`@mcpose/policy`**: `createPolicyMiddleware` refuses to construct a rule set it would misread: an `effect` that is neither `allow` nor `deny` (#262), a `roles` or `tools` that is a bare string rather than the wildcard or an array, which was matched by substring so an allow rule for `wire_funds` also admitted `wire` (#265), and a non-finite `budget.maxCallsPerSession`, which never rejected a call (#264).
- **`@mcpose/consent`**: `onResolverError` is declared as returning `unknown`, and a rejected promise from it is contained (#245).
- **`@mcpose/store-postgres`**: both factories reject a `pruneEveryWrites` that is negative or `NaN` at construction, since the background prune could never fire with one.
  `0` still disables it (#279).

### Fixed

- **`mcpose`**: an upstream tool description can no longer keep a URL in model context by capitalizing the scheme: `sanitizeToolDescriptions` strips `HTTPS://` the same as `https://`, as ADR-0010 states (#269).
- **`mcpose`**: `hasToolContent` answers `false` for a nullish or non-object tool result instead of throwing, so a local tool with a missing `return` is reported as what it is rather than as an internal error (#249).
- **`mcpose`**: a throwing `onError` in `startHttpProxy` is contained, so a reporter failure no longer turns a documented 401 into a 500 (#244).
- **`@mcpose/audit`**: a governed call whose result is nullish, a primitive, or otherwise not a `CallToolResult` is recorded as an audit error, instead of producing no event or a success event under a manifest that still verified (#247, #259).
- **`@mcpose/audit`**: `err.data.rejectionReason` is validated against the `RejectionReason` union, so an ordinary failure carrying an unknown reason is recorded as an `error` with its real message rather than as a governance rejection (#238).
- **`@mcpose/otel`**: both spans are created against `ROOT_CONTEXT`, so an instrumented host no longer reparents them under its own trace or drops them through its sampling decision (#271).
- **`@mcpose/store-redis`**: a `Last-Event-ID` cursor whose stream-id halves overflow 64 bits is reported as an unknown cursor instead of reaching `XRANGE` and surfacing as a 500 (#255).
- **`@mcpose/store-redis`**: a fractional `ttlMs` is rounded up to whole milliseconds before `PEXPIRE`, which rejects a non-integer (#232).
- **`@mcpose/store-postgres`**: an `onError` reporter that throws or rejects is contained, so a failed background prune can no longer end the process (#248).

## [3.0.0] - 2026-09-26

All eight packages ship together in this release.
Every `@mcpose/*` package declares a peer dependency on `mcpose >=3.0.0 <4`, and `@mcpose/testing` additionally on `@mcpose/audit ^3.0.0`, so the set is only installable once every package is on the registry.

### Changed

- **`@mcpose/audit` 3.0.0 — audit format v2.** BREAKING. Canonical preimages via `canonicalJson`, a signature covering the whole `ReplayManifest` rather than only the Merkle root, domain-separated Merkle leaves and nodes (`mcpose/v2/leaf`, `mcpose/v2/node`), `keyId` no longer derived as `SHA256(secret)`, and per-event ciphertext keys bound to session, position and event with AES-GCM AAD. Chains, manifests, key ids and ciphertexts written under v1 do not verify under v2, and the reverse is also true. There is deliberately no dual-format mode: v1 chains are forgeable by a manifest-holder with a guessable secret, so continuing to attest them would lend the new verifier's credibility to artifacts that do not deserve it. Operators with v1 archives keep verifying them with a pinned `@mcpose/audit` 2.x. See ADR-0004.
- **`@mcpose/testing` 3.0.0 — strengthened assertions.** BREAKING. `assertAuditChainIntegrity` now throws on an empty chain instead of returning cleanly. `assertReplayManifestValid` recomputes the Merkle root from the events under test and checks that each proof carries its own index. `assertPiiRedacted` structurally checks high-tier events rather than skipping them. `assertDelegationHonored` now takes an `AuditEvent`; it previously took an `Identity[]`, which meant passing an event to it silently passed regardless of the event's contents.
- **`mcpose` 3.0.0** — audit-visible rejections, pass-through observers.
- **`@mcpose/audit`** — `closeSession` builds the Merkle tree once and derives the manifest root and every event proof from those shared layers, so sealing a session hashes each tree node once instead of rebuilding the tree per event. Roots, proofs, and the signed payload are byte-identical to before (#174).

### Added

- **`@mcpose/audit`** — `verifyAuditChain(events, signingKey)` and `verifyManifestSignature(manifest, signingKey)`, the keyed verifiers. Keyless assertions prove internal consistency; these prove authenticity.

- **`@mcpose/policy` 1.0.0** — new package providing deny-by-default RBAC middleware. Evaluation is a pure, synchronous function of the rules, the resolved identity, and the request name, with no I/O in the call path. See ADR-0017.
  - `createPolicyMiddleware(options)` — returns `{ middleware, promptMiddleware, evictSession }`. Both surfaces share one rule set and one budget counter, so a prompt fetch is gated exactly as a tool call is.
  - `PolicyRule` — `{ id, effect: 'allow' | 'deny', roles, tools }`, where `roles` and `tools` are exact-name arrays or the bare wildcard `'*'`. An explicit `deny` beats every `allow`; no matching rule denies the call.
  - `SensitivityRule` — `{ roles, deniedTiers }`, evaluated after the RBAC rules allow a call, so a tier rule can only subtract access. Tiers come from the `sensitivity` map; unknown names resolve to `'high'`.
  - `budget.maxCallsPerSession` — a per-session call budget, released with `evictSession(sessionId)` from `onSessionClosed`.
  - Construction throws on a rule set that would silently match less than its author meant: `'*'` as an array element, a `deniedTiers` entry that is not a tier, or an empty rule `id`.
  - Refusals are structured rejections thrown inside the pipeline, so audit middleware composed outside records them.

- **`@mcpose/consent` 1.0.0** — new package providing a fail-closed GDPR/CCPA consent gate. The host owns what consent means; this package is only the enforcement point. See ADR-0018.
  - `createConsentMiddleware(options)` — returns `{ middleware, promptMiddleware }`, sharing one resolver so prompts are gated exactly as tool calls are.
  - `resolveConsent(identity, toolName)` — host-provided, may be async, because a consent grant is looked up rather than compiled ahead of time. Only an unambiguous `true` lets the call through; `false`, any other value, a throw, or a rejected promise blocks it.
  - `onResolverError` — called when the resolver throws or rejects, so a broken consent source is visible to operators instead of looking like a caller who has not consented. Defaults to `console.error`.
  - Every refusal is a `CONSENT_MISSING` rejection thrown inside the pipeline, so audit middleware composed outside records it.

- **`@mcpose/otel` 0.1.0** — new package providing an OpenTelemetry span adapter for the `onTelemetry` hook. `@opentelemetry/api` is a peer dependency; the host owns the SDK, exporter, and sampler.
  - `createOtelTelemetry(tracer)` — returns a sink assignable to `ProxyOptions.onTelemetry` that writes one completed span per `TelemetryEvent`, with `mcpose.request.id`, `mcpose.session.id`, `mcpose.identity.sub`, and `mcpose.proxy.*` attributes.
  - Spans are post-hoc and unparented: a `tool_call` span is created with a start time of `Date.now() - duration_ms` and ended immediately, a `backend_degraded` span is a zero-width marker at the current time, and nothing is pushed onto the active context. Correlate on the request and session id attributes.

- **`@mcpose/store-redis` 0.1.0** — new package providing a Redis-backed `EventStore` and `SessionRegistry` for the Streamable HTTP transport, so SSE reconnect replay survives a proxy restart and works across instances behind a load balancer. `redis`, `mcpose`, and `@modelcontextprotocol/sdk` are peer dependencies. Requires Redis 6.2 or newer.
  - `createRedisEventStore(client, options?)` — per-stream history in a Redis stream, bounded by time (`ttlMs`) rather than by the in-memory store's shared 1000-event cap, under a configurable `keyPrefix`.
  - `createRedisSessionRegistry(client, options?)` — keeps the session record itself, so a reconnecting client is not rejected on its `mcp-session-id` before its events are consulted.
  - Both take an already-connected client, never a connection string: connection lifecycle, TLS, and shutdown stay with the host.

- **`@mcpose/store-postgres` 0.1.0** — new package providing a Postgres-backed `EventStore` and `SessionRegistry` with the same contract as `@mcpose/store-redis`. `pg`, `mcpose`, and `@modelcontextprotocol/sdk` are peer dependencies.
  - `createPostgresEventStore(client, options?)` and `createPostgresSessionRegistry(client, options?)` — accept a `Pool`, `PoolClient`, or `Client`. Each exposes `init()` to create its table, and the table name is validated as an identifier before it is interpolated into SQL.
  - History is bounded by time (`ttlMs`, defaulting to the proxy's 30 minute `sessionTtlMs`), so it outlives the session it belongs to. Postgres has no per-row expiry, so both adapters prune expired rows every `pruneEveryWrites` writes, report a failed prune through `onError`, and expose `pruneExpired()` for a host that prefers its own schedule.

### Fixed

- **`mcpose`** — SSE reconnect replay is scoped per session. Stream ids reach the `EventStore` as `<sessionId>:<streamId>`, so every session's standalone stream no longer shares the SDK's literal `_GET_stream` id in a shared store, and a `Last-Event-ID` from another session is rejected with a 400 instead of replaying that session's events (#154).
- **`mcpose`** — `HttpProxyOptions.onSessionClosed` may return a promise. The proxy awaits it on every session-end path, routes a rejection to `onError` instead of leaving an unhandled rejection, and holds `server.close()` open until every session's hook has settled, so a host exiting in the close callback no longer loses its final audit manifest (#176).

## [2.1.1] - 2026-07-16

### Changed

- **`mcpose`** — re-release of 2.1.0, which was published to npm then unpublished due to breaking changes.
- The corrected, non-breaking build is identical to the 2.1.0 in this repository.
- npm does not allow republishing the same version number, so the corrected build ships as 2.1.1.
- No functional changes from 2.1.0.

## [2.1.0] - 2026-07-16

### Added

- **`mcpose`** — `BackendConfig` gains a `headers` property (`Record<string, string>`); the headers are sent on every request to the backend (HTTP/SSE only), so the upstream client can pass headers through.
- **`mcpose`** — `BackendConfig` gains an `authProvider` property (`OAuthClientProvider` from the MCP SDK); when set, the HTTP/SSE transport drives the MCP OAuth flow (interactive/browser authorization with transparent token refresh) for backends that require OAuth. HTTP/SSE only; ignored in stdio mode.
- **`mcpose`** — `ProxyOptions` gains optional `name` and `version` properties that control the MCP server identity advertised in `initialize`. `name` defaults to `'mcpose'`; `version` defaults to the mcpose library version, so set your own proxy's release version when you ship. Omitting `options` entirely stays backward compatible.

### Fixed

- **`mcpose`** — the proxy no longer advertises a hardcoded `'1.1.1'` as its server version; the default now reflects the mcpose library version and is overridable via `ProxyOptions.version`.

## [2.0.2] - 2026-06-02

### Security

- **`@mcpose/audit` 2.0.2 — audit subkeys now derive from the signing secret via the `sign()` oracle, not from the public `keyId`.** The per-entry HMAC chain key and the high-tier AES encryption root were previously `keyId` (= `SHA256(secret)`), which is published in `ReplayManifest.signedBy` — so a manifest-holder could forge `chainHash` values and decrypt high-tier payloads. Keys now derive through domain-separated labels (`mcpose/v1/chain`, `mcpose/v1/enc`) and never leave the process; `keyId` is a public identifier only. **Format change:** `chainHash` and `inputEncrypted`/`outputEncrypted` differ from 2.0.0; chains written under the old scheme do not verify under 2.0.2. Core (2.0.1) and `@mcpose/testing` (2.0.0) are unchanged. See ADR-0003.

## [2.0.1] - 2026-06-02

### Changed

- Only README.md file update

## [2.0.0] - 2026-06-02

### Added

- **`@mcpose/audit`** — new package providing a tamper-evident, HMAC-chained audit trail for every tool call.
  - `createAuditMiddleware(options)` — returns `{ middleware, closeSession }`. Produces `AuditEvent` records with a sequential HMAC chain (`chainHash`) and per-event SHA-256 input/output hashes.
  - `createSensitivityResolver(map, override?)` — maps tool names to `'low' | 'medium' | 'high'` sensitivity tiers; unknown tools always resolve to `'high'`.
  - `createDefaultSigningKeyProvider(secret)` — HMAC-SHA256 signing key provider (FIPS-compatible, SHA-256); use as a default or implement `SigningKeyProvider` against a KMS.
  - `AuditEvent` discriminated union on `sensitivityTier`: `low`/`medium` tiers store `inputRaw`/`outputRaw`; `high` tier stores `inputEncrypted`/`outputEncrypted` (AES-256-GCM, per-event derived key).
  - `closeSession(sessionId)` — computes a Merkle tree over all chain hashes for the session, signs the root, fires `onManifest`, and returns a `ReplayManifest`. Returns `undefined` if the session had no events.
  - `ReplayManifest` — Merkle-proof document per session; lets any third party verify a single event against the root without replaying the full log.
  - `verifyMerkleProof(leafHash, proof, root)` — exported utility for offline verification.
  - `onManifest` on `AuditOptions` — push-based delivery of the `ReplayManifest` at session close. Separate from `ToolMiddleware` because middleware has no lifecycle hooks; the host controls the flush boundary via `closeSession()`.

- **`@mcpose/testing`** — new package with compliance assertion helpers.
  - `assertAuditChainIntegrity(events)` — verifies sequential `replayManifestPosition` and no duplicate `chainHash` values (tamper detection).
  - `assertReplayManifestValid(events, manifest)` — verifies event count and Merkle proof for every event against the manifest root.
  - `assertPiiRedacted(event, patterns)` — asserts no regex pattern matches plaintext fields; automatically passes for high-sensitivity (encrypted) events.
  - `assertDelegationHonored(chain)` — asserts delegation chain is non-empty and every entry has a `sub`.

- **Identity resolution** — `resolveIdentity` hook on `HttpProxyOptions`. Called once per new session; resolved `Identity` is stamped on every `ProxyContext` within that session. Errors thrown here abort the session with a 401.
- **`Identity` type** — `{ sub, type, displayName?, roles, claims, resolvedAt, source }` exported from `mcpose`. `type` is `'human' | 'agent' | 'service'`; `source` is `'jwt' | 'mtls' | 'apikey' | 'custom'`.
- **Agent delegation chain** — `delegatedFrom?: Identity[]` on `ProxyContext` for recording A2A agent handoff sequences.
- **mTLS** — `tlsOptions` on `HttpProxyOptions`; when provided, `startHttpProxy` listens on HTTPS and requires client certificates.
- **SSE reconnect replay** — `startHttpProxy` now defaults to an in-memory `EventStore` so dropped connections can replay missed notifications on reconnect. Pass `eventStore: null` to disable. Supply a custom `PersistentEventStore` implementation for multi-instance deployments.
- **`onSessionClosed` hook** on `HttpProxyOptions` — called when a session closes (client DELETE or TTL expiry). Wire `auditHandle.closeSession` here to flush the `ReplayManifest` for the session.
- **`onTelemetry` hook** on `ProxyOptions` — emits a `TelemetryEvent` after every tool call with timing, outcome, tool name, and identity. Wire to `@mcpose/otel` (coming v3) or any custom sink.
- **Structured `RejectionReason`** in MCP error `data` field on every blocked call — `TOOL_HIDDEN`, `RESOURCE_HIDDEN`, `SESSION_LIMIT`, `BODY_LIMIT`, and stubs for v3 reasons (`POLICY_DENIED`, `IDENTITY_UNRESOLVED`, `CONSENT_MISSING`, `SENSITIVITY_BLOCKED`, `DELEGATION_INVALID`, `BUDGET_EXCEEDED`). Top-level error code is unchanged; zero migration burden on existing clients.
- **Monorepo** — migrated to pnpm workspaces + Turborepo. `packages/core` (`mcpose`), `packages/audit` (`@mcpose/audit`), `packages/testing` (`@mcpose/testing`). GitHub Actions CI updated; `npm publish --provenance` on tag.

### Changed

- `ProxyContext` gains `identity?`, `delegatedFrom?`, and `policy?: never` (reserved for v3). Existing middleware is unaffected — all fields are optional.
- `HttpProxyOptions` `eventStore` field added; `startHttpProxy` no longer documents SSE replay as a limitation.
- Tagline updated to *"The audit and governance layer for MCP"*.

---

## [1.2.0] - 2026-03-08

### Added
- `onRequest` hook on `HttpProxyOptions` — called for every incoming request before MCP handling; return `false` to block (caller writes its own response) or throw to return a 401.
- `onError` callback on `HttpProxyOptions` — replaces `console.error` for unhandled errors inside the HTTP server handler.
- `maxBodyBytes` on `HttpProxyOptions` — caps POST body size; returns 413 when exceeded (default: 4 MB).
- `maxSessions` on `HttpProxyOptions` — caps concurrent MCP sessions; excess initialization requests return 503.
- `sessionTtlMs` on `HttpProxyOptions` — auto-closes sessions after the given duration.
- `listToolsMiddleware` on `ProxyOptions` — middleware pipeline for `list_tools` responses, composable alongside `toolMiddleware`.
- `ListToolsMiddleware` type exported from the package.
- `ProxyContext` interface and `createProxyContext()` function exported from the package — carry `requestId`, `transport`, `sessionId`, `headers`, and `signal` through middleware.
- URL protocol validation in `createBackendClient` — only `http:` and `https:` are accepted; other protocols throw a descriptive error immediately.
- Unit coverage for all new HTTP options, `listToolsMiddleware`, `ProxyContext`, and backend URL validation.

### Changed
- `Middleware<Req, Res>` now receives `context: ProxyContext` as its third argument. Existing middleware that ignores the extra parameter continues to work at runtime; typed implementations should add `context: ProxyContext` to their signatures.
- `runToolMiddleware()` in `mcpose/testing` accepts an optional `context` argument (defaults to a fresh `createProxyContext()`).
- `hiddenTools` filtering is applied both inside and after `listToolsMiddleware`, so no middleware can accidentally expose a hidden tool.
- HTTP request headers are normalized before reaching `ProxyContext` — array-valued headers are joined with `, `.

## [1.1.1] - 2026-03-01

### Fixed
- Proxy capabilities now mirror the upstream server instead of always advertising tools, resources, and prompts.
- `startHttpProxy()` now advertises list-changed support only when the upstream does, so standard MCP clients can discover and consume list-change notifications.
- Active HTTP proxy sessions are now closed during `http.Server.close()`.
- Downstream abort signals and upstream progress updates now flow through proxy tool, resource, and prompt calls.
- `createMockBackendClient()` now includes capability and notification hooks needed by the full public API.

### Added
- Unit coverage for capability mirroring, notification fanout, and forwarded request options.

## [1.1.0] - 2026-02-28

### Added
- `startHttpProxy(backend, options, httpOptions)` — starts the proxy over Streamable HTTP with stateful sessions keyed by `mcp-session-id`.
- `HttpProxyOptions` interface (`port`, `host`, `path`) exported from the package.
- Upstream `ToolListChanged`, `ResourceListChanged`, and `PromptListChanged` notifications fanned out to all active HTTP sessions.
- Full integration test suite for `startHttpProxy` covering routing, session lifecycle, and unknown session rejection.

### Changed
- Doc comments across `core.ts`, `backendClient.ts`, `middleware.ts`, and `testing.ts` condensed for readability.

## [1.0.0] - 2026-02-27

Initial release.
