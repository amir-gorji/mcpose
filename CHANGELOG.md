# Changelog

## [Unreleased]

### Added

- **`@mcpose/audit`**: `verifyEventPayloads(events, { signingKey, keyStore? })` recomputes the payload hashes from the stored bodies, decrypting high-tier ones, and returns `match`, `mismatch` with the sides, or `not-checkable` with the reason for each event.
  `verifyAuditChain` covers the hashes and not the bodies, so it accepts a trail whose stored body was changed.
  The audit format is unchanged (#339).
- **`@mcpose/audit`**: audit events carry an optional `ruleId`, the rule named by the decision on `ctx.policy`, so the trail says which policy rule or egress check decided.
  The chain covers it, and it is omitted when no rule is named, so recorded trails still verify.
  Upgrade a separate verifier with, or before, the proxy: an earlier release reports an event that carries a `ruleId` as a mismatch (#340).

### Changed

- **Documentation**: the README and package READMEs describe mcpose as an audit, policy, and control plane for MCP, with response redaction as one worked example (#314).
- **`mcpose`, `@mcpose/audit`**: an error that arrives from a backend is recorded as `outcome: 'error'`, with its name and message, even when its data carries a `rejectionReason`.
  It used to be recorded as a rejection by this proxy, and with `includeRejections: false` not at all.
  With chained mcpose proxies, a refusal by the inner one is now an `error` at the outer one.
  The client still receives the reason, and rejections raised by middleware need no change.
  Upgrade both packages: the audit fix relies on a mark that core sets.
  The audit format is unchanged. See ADR-0024 (#321).
- **`@mcpose/audit`**: behaviour change. A high-tier event for a call that threw no longer copies the thrown message into its plaintext `error` field.
  `error.message` is a fixed text, `error.name` is kept only when it is a plain identifier, and the thrown name and message are in the encrypted output as `{ thrownError: { name, message } }`.
  A tool that reads messages from `error` must decrypt the output of high-tier events instead.
  Low-tier and medium-tier events are unchanged, the audit format is unchanged, and recorded trails still verify (#337).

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
... (+8 lines) [see remaining: rtk proxy git show 'HEAD:CHANGELOG.md' | tail -n +89]