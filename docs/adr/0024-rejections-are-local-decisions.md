# A rejection is a decision this proxy made, so an upstream error is never one

An `outcome: 'rejected'` event says that mcpose refused to forward a call.
Until now core telemetry and `@mcpose/audit` read that from `error.data.rejectionReason` alone, and checked only that the value was a member of the union ([#321](https://github.com/amir-gorji/mcpose/issues/321)).
Error data is written by whoever raised the error, and for a forwarded call that is the upstream.
An upstream that answered with a governance reason was therefore recorded in the signed trail as a local refusal, without its error message, and with `includeRejections: false` its call was not recorded at all.

## The decision

**Core marks every error that arrives from a backend, and a marked error is never a rejection.**
The mark is a property keyed by `Symbol.for('mcpose.upstreamError')`, set where the proxy calls the backend client.
It is recorded as `outcome: 'error'` with its own name and message.
The client still receives the error as the upstream sent it, `rejectionReason` included.

**The mark is a symbol, so it cannot cross the wire.**
JSON has no form for a symbol key, so an upstream can neither forge the mark nor remove it.

**The data is marked as well as the error.**
A middleware may rebuild an error, as in `new McpError(err.code, err.message, err.data)`, or spread its data into a new object.
The claim is in the data, so its origin travels with it.
The data is marked on a copy, and only when it carries a `rejectionReason`.

**The symbol is registered, and `@mcpose/audit` keeps its own constant for it.**
Audit may be installed beside a second copy of core, where `instanceof` and a module-private symbol both fail, and its peer range admits core releases that export nothing to import.
The key is a contract between the two packages: changing it is a breaking change.

**`createBackendClient` marks too.**
A local tool handler may call a backend through a client of its own and let the error through.
The proxy does not see that call, so the client marks its failed requests itself.

## Alternatives rejected

- **Brand the rejections this proxy raises, and distrust the rest.**
  It is the stricter rule, but the documentation says `error.data.rejectionReason` is what audit reads, and middleware exists that builds that shape by hand.
  Its refusals would silently turn into errors in the trail.
  Marking the other side leaves them as they are, and the boundary where upstream errors enter is a small, closed set of calls that core owns.
- **Remove or rename the upstream's `rejectionReason`.**
  A client of a chained proxy needs the real reason, and rewriting an upstream's error is not the core's business.
- **Compare against `ctx.policy`.**
  Only the policy layer and the egress guard stamp it, so hidden tools, consent, and routing refusals would not qualify.

## Chained proxies

When one mcpose proxy is the upstream of another, a refusal by the inner proxy is recorded as `rejected` in the inner trail and as `error` in the outer one.
The outer proxy did forward the call, and it has no means to verify that its upstream is mcpose or that the reason is true.
The outer event keeps the message, the outer client keeps the reason, and the inner trail is the evidence for the refusal.
A trusted-upstream option was left out: nothing asks for it yet, and it would put a wire claim back into the signed trail.

## Consequences

- This changes how some calls are recorded, on request, in `@mcpose/audit` and in telemetry.
  The chain preimage, key derivation, canonical serialization, and manifest are unchanged, and existing chains still verify.
- Events recorded before this change keep the ambiguity. A stored `rejected` event may have been an upstream's claim.
- Both packages are needed. With an older core there is no mark and audit behaves as before, and with an older audit only telemetry is corrected.
- A local tool handler that calls another server through a client not made by `createBackendClient` gets no mark. If it lets that server's error through, the error is judged by its data, as host code's own errors are.
- A middleware that copies the reason string by hand into a new error, or answers an upstream error with `rejectionMcpError`, has made the refusal its own, and it is recorded as one.
