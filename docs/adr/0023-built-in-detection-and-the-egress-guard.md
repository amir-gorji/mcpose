# Built-in detection and the egress guard ship as `@mcpose/dlp`, and its refusals reuse `POLICY_DENIED`

mcpose shipped no detector of its own ([#313](https://github.com/amir-gorji/mcpose/issues/313)).
The README told hosts to write a redaction middleware from their own regular expressions, `assertPiiRedacted` took caller-supplied patterns, and `@mcpose/policy` decided by role and tool name, never by what a call carried or where it sent it.
A host that wanted to stop an agent from mailing a customer record to an outside address had to build that from nothing.
This records what the new package does and the choices that are not obvious from its code.

## What ships

A ninth package, `@mcpose/dlp`, with no runtime dependencies and `mcpose` as its only peer:

- `detect`, `redact`, and `redactValue`: deterministic detectors for personal data and secrets.
- `createRedactionMiddleware`: response-side tool middleware over a call's result and its error.
- `createEgressGuard`: request-side tool middleware that checks a call's destination against a trusted list and scans its arguments.

## The decisions

**A separate package, not core and not `@mcpose/policy`.**
Detection is a body of heuristics that will change far more often than the proxy pipeline, and a host that wants only the pipeline should not carry it.
ADR-0017 defines policy evaluation as a pure function of the rule set, the identity, and the request name.
The guard reads the request's arguments, so folding it into the policy engine would break that contract instead of extending it.

**Patterns with validation, not a model.**
Every detector is a pattern confirmed by something stronger than its shape where one exists: the Luhn checksum and a network prefix for cards, mod-97 for IBANs, issuance rules for SSNs, reserved ranges for IP addresses.
A language model or a named-entity recognizer would find names and addresses that patterns cannot, and was rejected for the default path for the same reason ADR-0017 rejected a remote decision point: it puts latency, an availability dependency, and nondeterminism inside every tool call.
The cost is stated in the package README as a list of what is not protected.
A host can add a model-backed check as its own middleware beside this one.

**Precision is treated as a requirement, not a nice-to-have.**
A guard that redacts commit hashes, UUIDs, timestamps, and version numbers gets disabled, and a disabled guard protects nothing.
Documentation placeholders, RFC documentation ranges, and values after a version or section keyword are deliberately left alone.

**Detection runs on folded text, redaction on the original.**
Homoglyphs, zero-width characters, and compatibility forms are normalized into a copy that keeps a map back to the original offsets.
Scanning the original alone misses trivially obfuscated values, and redacting the folded copy would rewrite text the caller never sent.

**Refusals reuse `POLICY_DENIED` and stamp `ctx.policy`.**
A new `RejectionReason` member was the alternative.
It was rejected because the union is closed and `@mcpose/audit` keeps a compile-checked copy of it, so a new member is a change to the audit package, which stays behavior-neutral unless an issue asks otherwise.
An egress refusal is a policy denial in the plain sense of the words, and the specific check is carried in `ctx.policy.ruleId` under a `dlp:` prefix, which cannot collide with a host's own rule ids by accident.
The cost was that an audit event alone did not distinguish an RBAC denial from an egress refusal.
Amended by [#340](https://github.com/amir-gorji/mcpose/issues/340): the audit event now records the `ruleId`, so the `dlp:` prefix tells them apart on the chain.

**Destination matching is literal, and decoding can only refuse.**
There is no case folding or normalization that makes a destination match, because each of those is a place where the guard and the tool behind it can disagree about what a string means.
A prefix is a claim about containment, so a destination climbing out of one with a `..` segment is refused, and refusing is the only answer that does not require resolving the path the way the upstream would.
The first release looked for that segment in the literal text only, so an encoded separator or a control character that a URL parser drops hid it ([#319](https://github.com/amir-gorji/mcpose/issues/319)).
Since 0.1.1 the part after the prefix is decoded to a fixed point for this check alone, and a raw control character, an escape that no valid UTF-8 text contains, or nesting past the decode limit is a refusal.

**A destination is refused, never rewritten.**
Redacting inside an address produces a different address, and a call sent to it goes somewhere nobody chose.
Private data in the query string or fragment therefore refuses the call as `dlp:secret-in-destination`, whatever `onSecret` says.
The path of a destination named by argument is not scanned, because a REST path that names a person is ordinary, and refusing it would make the guard unusable for those APIs.
What the host's own `trustedDestinations` entry spells out is not scanned either.

**Structured values and text share one credential rule.**
The property name is to a structured value what the assigned name is to one in text, so both go through the same classification.
A name covers the array or object under it, apart from children that say what the secret is for.
Names that hold a position or a lookup, such as `nextPageToken` and `idempotencyKey`, are excluded, because redacting one breaks the caller's next request and protects nothing.

**An error is a result channel.**
A failed call returns text from the upstream just as a successful one does, and databases echo row values in their errors.
The redacted error is a copy with the same prototype, code, stack frames, and symbol-keyed markers, and an error with nothing to redact is rethrown as the same object, so a governance rejection crosses the middleware unchanged.

**The `uri` of an embedded resource is rewritten, and a resource link with a private one is dropped.**
An embedded resource already carries the content its `uri` names, so losing the address costs a re-read and dropping the block would cost the content.
A link is nothing but its address, so there is nothing left to forward.

**The guard goes inside audit, and redaction goes first.**
`[createRedactionMiddleware(), egressGuard, audit.middleware]` in `ProxyOptions` order (ADR-0002).
Audit then records redacted results and records refusals.
It also means audit sees the arguments before the guard redacted them, so an egress tool should be classified `high`, where the audit package stores arguments encrypted.
Placing the guard outside audit would fix that and lose the record of every refusal, which is the worse trade.

**An unlisted tool is scanned, not refused, by default.**
The engine in `@mcpose/policy` denies by default because an authorization engine that fails open is decorative.
The guard's destination check needs to know which argument is a destination, which nothing can infer, so a host adopting it tool by tool would otherwise break every tool it has not classified yet.
`unlistedTools: 'block'` is there for a host that wants every tool classified.
A rule keyed by a name no tool has makes that tool unlisted without a word, most easily in a mesh, so the guard warns when a call looks like the namespaced form of a rule, and `createEgressRuleCheck` reports every unmatched name when tools are listed.
Neither refuses the call, because a second backend may legitimately have a tool of that name.
A listed tool does fail closed: no destination, or an untrusted one, is a refusal.

## Consequences

- `createRedactionMiddleware` relies on `mapToolResult` for the content blocks only. That helper preserves unknown result keys by design, so the middleware scans them itself.
- At the low and medium tiers an audit event keeps an error message in plaintext. Redaction inside audit cleans what the detectors recognize, and what they miss is stored readable. At the high tier the text is withheld and kept only encrypted (#337).
- Tool middleware only. Resource reads and prompt results are not covered; `redact` is exported so a host can cover them from its own middleware.
- Detection is one layer deep on encodings and blind to images, audio, and binary content, which the redaction middleware drops by default.
- The detectors will need maintenance as credential formats change. The benchmark adapters under `bench/data-leakage` and the hold-out method described there are the regression check for that work.
- `examples/pii-redaction-audit.ts` remains as an example of writing a transform by hand; new hosts should start from this package.