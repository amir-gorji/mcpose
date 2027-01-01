# @mcpose/hold: design of the first release

Status: built. Versions 0.x are experimental.
Package: `@mcpose/hold`, version 0.x, experimental, beside the published 3.x packages.
Tagline: Ask first. Prove it after.

This document is the technical design for the first release.
It says what is built, what is deliberately left out, and which sentence each test has to prove.
The decisions and their reasons are in [ADR-0025](../adr/0025-a-tool-call-that-changes-something-is-governed-as-an-action.md).
Vocabulary follows [`CONTEXT.md`](../../CONTEXT.md): the agent side is the **client**, the server side is the **upstream**, and who made a request is its **identity**.

## 1. Scope

### What the first release is

One command that wraps one MCP server.

```
npx @mcpose/hold init -- <server command>      # or: init --url <upstream>
npx @mcpose/hold wrap -- <server command>      # the client starts this as its stdio server
```

- It starts in **observe** mode: each tool call that passes through is recorded and reported, and the policy holds and refuses nothing.
  Recording still fails closed: a call that is not a `read` is not sent when its intent cannot be written.
- In **enforce** mode it applies a policy file that lists what is open: a tool the file does not name is closed, each named tool is `allow`, `ask` or `deny`, and limits add up across calls, processes and restarts.
- A call that changes something is recorded before it is sent and again after, and a committed call is sent at most once.
- A call with no answer is settled as `unknown`, never as failed.
- A held call waits for a yes from an approver you named, given through an authenticated HTTP endpoint or, where you opt in, a local command.
- The record is a sealed, chained trail that anyone can verify offline with a public key.

### Why a new package

The first release is a new package and not a change to an existing one, for six reasons.

1. Coverage and mutation thresholds are raise-only per package, so a new state machine needs its own baseline.
2. It needs Node 22.13 or newer for the built-in `node:sqlite` module, while the published packages declare Node 20 or newer.
3. It uses the second major of the official MCP SDK, while `mcpose` 3.x declares the first major as its peer.
4. Making `mcpose` depend on its add-on packages creates a dependency cycle today, because the add-ons import run-time values from `mcpose`.
5. No published API or format changes, so audit format v2 and its tamper-evidence are untouched by construction.
6. A 0.x version number says honestly that the surface may still change.

### What it reuses

- The canonical serialization rule of ADR-0004 (sorted keys at every depth), as a small copy pinned by a conformance test against `canonicalJson` from `@mcpose/audit`.
  A copy keeps the new package free of the `mcpose` peer and the first SDK major at run time.
- The key pattern of ADR-0003: subkeys derived from the secret under domain labels, and a key id that is not a plain hash of the secret.
- One field extractor shared by writer and verifier, so the two cannot drift.
- Canonical lowercase hex compared in constant time.
- Construction-time refusal of configuration that would silently match less than its author meant.
- Loopback bind by default for anything that listens (ADR-0005), and stripping of request and result `_meta` (ADR-0008, ADR-0009).

It imports nothing from `mcpose` or `@mcpose/audit` at run time.

### In and out

| In the first release | Out, with the claim narrowed to match |
|---|---|
| One upstream per wrapper, over stdio or streamable HTTP with a static credential | OAuth upstreams, mesh |
| Client side over stdio, both protocol eras through the SDK | A served HTTP mode with an identity per request |
| Tools: list and call | Prompts, resources, sampling, elicitation, roots: not relayed |
| `allow`, `ask`, `deny` per tool, cumulative limits on one argument | Predicates on arguments, per-call thresholds |
| Hold with bounded wait, held reply, identical retry | MCP Tasks, `input_required`, dispatch with no client waiting |
| Approval over an authenticated HTTP endpoint, or a local command by opt-in | Approval relayed by the client, chat integrations, a web console |
| SQLite ledger on one host, several wrapper processes | A ledger shared across hosts |
| Tool definition bound into each approval | Pinning with an accept command, withholding changed tools |
| Trail with keyed chain, hash chain, public-key seals, export, verifier | Witness service, erasure command, encryption at rest |
| `resolve` for unknown outcomes | Automatic resolution by querying the upstream, idempotency keys |
| Stopping by ending the wrapper or activating a deny policy | An operator stop command with epochs |

## 2. Lifecycle and states

One **action** is one tool call from one identity, with one id.
A call to a tool declared `read` and allowed takes the short path: forward, then one record.
Every other call takes the full path.

```
proposed
  ├─ refused                              terminal   (deny, limit, malformed, unshowable, too many pending)
  ├─ held ──┬─ declined | expired | voided terminal
  │         └─ approved ─┬─ expired | voided   terminal
  │                      ▼
  └────────────────────────── committed ─┬─ not-sent   terminal   (dispatch deadline passed)
                                         └─ sent ─┬─ succeeded    terminal
                                                  ├─ failed       terminal   (provably not executed)
                                                  └─ unknown ── resolved: succeeded | failed
```

1. **Propose.**
   The wrapper builds the proposal from the request: identity, upstream, tool, arguments.
   In enforce mode, arguments that are not a JSON object are refused as malformed, and so is a tool that the upstream does not list.
   A name that the upstream gives to more than one tool counts as not listed, because an approval could not say which of them it means: in enforce mode it is neither offered nor called until it names one tool again, and the wrapper tells the operator on standard error.
   Request parameters the wrapper does not forward, such as `inputResponses` and `requestState`, are also a refusal there for a tool declared `change`.
2. **Decide.**
   Every source of a decision is evaluated and the most restrictive wins: `deny` over `ask` over `allow`.
   The sources are the tool's rule, the default for undeclared tools, each limit, and repeat friction (section 6).
   No source can make a decision less restrictive, and no API exists to express that.
3. **Hold**, when the decision is `ask`.
   A hold is recorded with an expiry and the authorization digest (section 3).
   Section 4 describes the protocol.
4. **Commit.**
   One SQLite transaction re-checks every gate, consumes the approval if there is one, reserves the quantity and appends the intent record.
   If the transaction does not commit, nothing is sent.
5. **Send.**
   The request whose digest was committed is forwarded, once.
   If sending has not started within the dispatch deadline (2 seconds on the monotonic clock), the action is settled as `not-sent` and its reservation is released.
   The same happens when the intent's own deadline has passed by then, because another process may have settled it.
6. **Settle.**
   The outcome record is appended (section 5).
7. **Resolve**, for an unknown outcome.
   An operator records what happened.

### Invariants

These are the properties the tests must demonstrate.
Section 14 maps each to its tests.

- **R1.** No call to a `change` tool is sent without a durable, sealed intent record.
- **R2.** A committed action is sent at most once, and an approval is consumed by at most one action.
- **R3.** The request that is sent is the one whose arguments were decided, shown to the approver and recorded.
- **R4.** At commit, every gate holds: active policy digest, tool definition digest, approval validity and expiry, limits, and repeat friction.
- **R5.** Reserved plus settled quantity never exceeds a limit, and a reservation is released only by an outcome of `failed` or `not-sent`, or by a recorded resolution of `failed`, never by the text of an upstream's message.
- **R6.** An action on a `change` tool that has any record ends in exactly one terminal record, and its records name the rule and the policy digest of the decision.
  A crash before the first record leaves none, and then nothing was sent.
  A late answer that contradicts it is recorded as a conflict, not as a second terminal record.
- **R7.** No untrusted input moves a decision towards `allow`: not an annotation, not upstream text, not client `_meta`, not model text.
- **R8.** Reads and tools marked `recovery` are not blocked by unknown outcomes, pending holds or the pending cap.
  An identical call that is still in flight is refused for every `change` tool, `recovery` included, until it is settled.
- **R9.** With the public key and a checkpoint kept outside the ledger, a verifier detects modification, insertion, removal and reordering of records up to that checkpoint, and reports open intents, unknown outcomes and settlements by deadline.
- **R10.** Every approval records the approver and the channel, an approval over the same-user channel is refused for a `change` tool unless the operator opted in, and nothing the client receives names the approval mechanism.
- **R11.** Observe mode changes neither which tool calls reach the upstream nor their arguments, and every record written in it says so.
  It strips `_meta` as enforce mode does, and the one call it does not forward is one whose intent cannot be recorded.

## 3. The intent key and the authorization digest

Two values do two different jobs.
Using one value for both would make an unknown outcome forgettable whenever the policy changes.

**Intent key.**
`HMAC(K_intent, canonical({d: "mcpose-hold/t1/intent", v: 1, upstream, tool, identity: {iss, sub}, fields}))`.
`fields` is the whole arguments object, or only the paths the operator lists in `identityFields` for that tool.
It is stable across policy changes, definition changes and restarts.
It is used for recognising a repeat, for the block on an in-flight call, for friction after an unknown outcome, and for finding a hold that a call may join.
It never decides a join by itself: with `identityFields` declared, two calls with different arguments can share an intent key, and a call joins a hold only when every input of the authorization digest is the same.
It lives only in the mutable state tables and never enters the chained records.
It is pruned when the longest repeat window that any policy on this ledger has had is over, except for a call whose outcome was unknown, because an answer that comes late has to find that call.
A policy that gives a tool other `identityFields` gives its calls other intent keys, so a repeat over such a change is not recognised by its key.

**Authorization digest.**
`HMAC(K_action, canonical({d: "mcpose-hold/t1/authz", v: 1, actionId, upstream, tool, identity: {iss, sub}, arguments, definitionDigest, policyDigest, stopEpoch, expiresAt}))`.
It always covers the whole arguments object.
It is used only for approval and commit: the hold stores it, and the commit recomputes it from the request in hand and the gates as they stand.
A call with a different tool or different arguments cannot use the approval and is a new proposal.
A different policy or definition voids it.
`expiresAt` is omitted for a call that was committed without a hold.
`stopEpoch` is reserved and is 0 in the first release, so an operator stop can be added without changing the digest.
`K_action` is a random key per action, so the digest cannot be confirmed by guessing once that key is destroyed.

The identity's canonical form is issuer plus subject and nothing else.
Claims never enter a digest, and the only time in one is the expiry of the hold.

The **definition digest** is SHA-256 over the canonical form of the tool's name, description, input schema, output schema and annotations as the upstream last listed them.
For a tool that the upstream does not list, or lists more than once under one name, it covers the name alone, and only observe mode forwards such a call.
For an approved hold the wrapper lists the upstream's tools again immediately before commit.

The **policy digest** is SHA-256 over the canonical form of the validated policy document.

## 4. Hold and approval

### Protocol

1. The decision is `ask`.
   The wrapper renders the summary (below) and appends a `hold` record with a hold id, the authorization digest, a commitment to the rendered summary and an expiry (`approvalTtl`, default 15 minutes).
2. The wrapper waits up to `holdWait` (default 45 seconds) for a decision, sending a progress notification at intervals when the request carries a progress token.
3. If an approver says yes in time, the wrapper commits, sends, and returns the real result.
4. If not, the client receives a tool result with `isError: true`:
   "This call is held for approval by a person and has not run (hold H-7F3K-Q2MB-9XTD). Call the same tool again later with exactly the same arguments to continue. Changing the arguments starts a new request."
   The result also carries `_meta["mcpose/hold"] = { status: "pending", holdId, retryAfterMs, expiresAt }` for loops that want to handle it in code.
5. A later call by the same identity with identical arguments joins the pending or approved hold and waits again if it is still pending.
   The reply to a joined call says that it joined hold H.
6. An approval that arrives while no request is waiting stays approved and unconsumed until the hold expires.
   The next identical call consumes it.
   **Nothing is ever sent without a live client request that carries the arguments.**
7. A call with different arguments is a new proposal and a new hold.
   Pending holds are capped per identity (`pendingPerIdentity`, default 5), and tools marked `recovery` are exempt from the cap.
8. A declined, expired or voided hold is terminal.
   A hold is voided when the policy digest or the tool definition digest changes.
   Activating a policy voids the pending holds at once, and an approved hold is voided when a call next tries to use it.
   A call whose hold is voided is decided again as a new proposal, so it can open a new hold in the same request.
9. When two requests wait on one hold, the approval sends one of them.
   The other is told that an identical call is in progress, or that the approval was used, and it has not run.
10. If the upstream does not list its tools within 10 seconds, the call is not sent and the approval stays unused.

A hold id has 60 random bits: 12 characters from an alphabet of 32 without `I`, `L`, `O` and `U`.
Action ids are shortened in the examples of this document.
The held reply never names the command, the endpoint or any other part of the approval mechanism.

### Who may approve, and through which channel

Approvers are listed in the policy file by id, each with the SHA-256 of a random token that `approver add` prints once.
A tool's rule may restrict which approvers count.
An approver id equal to the wrapper's own identity fails to load.
When a rule names its approvers, an operating-system user is none of them, so the same-user channel cannot approve that tool even with the opt-in.
A refusal over the same-user channel always counts, because it opens nothing.
Every answer goes through one function, in one transaction with the state check.
A yes names the authorization digest of the call that the approver was shown, and a yes that names another one is not recorded.
The stored summary is compared with its commitment in the hold record before anyone sees it.

| Channel | How | Recorded as | Allowed for `change` tools |
|---|---|---|---|
| Approval endpoint | `mcpose-hold approvals serve`, bearer token per approver, loopback bind by default | `separate-principal`, approver id | Yes |
| Local command | `mcpose-hold approve <hold>` by a process that can write the ledger | `same-user`, `os:<user>` | Only when the policy sets `approval.sameUser` to `"allow-agent-may-approve-itself"` |
| Relayed by the client | Not in the first release | `client-relayed` (reserved) | No |

The verifier and the report print approvals by channel, so a trail approved only over the same-user channel cannot be mistaken for one approved by a second person.

The approval endpoint:

- `GET /v1/holds` lists the pending holds that the approver may answer, and `GET /v1/holds/:id` returns one with the rendered summary and its authorization digest.
- `POST /v1/holds/:id/approve` and `POST /v1/holds/:id/deny` record a decision.
  A yes has to carry the authorization digest that came with the summary.
- Every request needs `Authorization: Bearer <token>`, compared in constant time against every stored hash.
  A text that does not have the form of a generated token is never accepted.
- After 5 failed tokens in a minute from one address, further failures are answered with 429.
  A right token is accepted all the same: the agent can share an address with the approver, and a limit on both would let it lock the approver out.
- A caller without a token learns nothing but that.
  A hold that is not there and one of another approver get the same 403.
- It binds `127.0.0.1` unless told otherwise, limits the body to 16 KiB, sets no cookies and sends no CORS headers.
  Another address needs `--allow-insecure-listen` and prints a warning.
- The Host header must name this machine, or a name given with `--allow-host`, and a request with an `Origin` or `Sec-Fetch-Site` header is refused, because no page uses the endpoint.
- It goes by the active policy from one request to the next, so removing an approver and activating the policy ends their token.
- Reaching it from another machine is the operator's job: a tunnel, a VPN or a TLS-terminating reverse proxy.
- Its client sends the token only over https or to this machine, and follows no redirect.

`notify.webhook` posts the hold id, the tool name, the identity and the expiry to a URL of the operator's choice when a hold opens.
The summary is included only when `notify.includeSummary` is true, because it contains arguments.
It is sent after the hold is committed, once, with 5 seconds for an answer, and nothing waits for it.
It follows no redirect and is not sent to a link-local address or to one of a cloud metadata service, which is checked on the address that is connected to.

### What the approver sees

The summary is rendered by the wrapper from the stored arguments, in a fixed layout.

```
HOLD H-7F3K-Q2MB-9XTD                  expires 15 min after opening, at 2027-01-18T10:16:00.000Z
tool        volume_delete              upstream    infra
identity    local/ops-agent            rule        tools.volume_delete
reason      the rule for this tool says ask
fields      /id  "vol-0a91"
arguments   {"force":true,"id":"vol-0a91"}
flags       none
server text (untrusted)  "Deletes a block storage volume."
```

- Declared identity fields and the limit quantity come first.
- Every string is JSON-escaped, and every character outside printable ASCII is shown as a `\u` escape, except for common Latin letters.
  Each is listed under `flags` with its place and kind, also when it is shown.
- In argument values, keys and names, the letters from U+00C0 to U+017F are shown as they are, so that "Søren" and "Łódź" can be read.
  The signs U+00D7 and U+00F7, and the letters U+0131, U+0138, U+0149 and U+017F, which are easily taken for others, stay escaped.
  A string that is not in Unicode normalization form C is escaped in full.
- Text supplied by the upstream is always shown in printable ASCII.
- A name of plain letters, digits and `_ . : @ -` stands bare, and any other name is shown as a JSON string.
- Two or more spaces in a row inside a value are escaped and flagged too.
  The layout itself puts two spaces or more after a label, so a long value that a terminal wraps cannot look like the next field.
- A declared field that the arguments do not have is shown as `(not in the arguments)`, without quotes.
- The expiry is a time and a span from the opening, because the text is stored and read later.
- Text supplied by the upstream is labelled untrusted, and is the only part that is cut: to 200 characters, with a note that it was.
- A summary longer than 8 KiB, or with arguments nested more than 64 levels deep, is never shown truncated.
  The call is refused under rule `builtin.unshowable` instead, because a person cannot approve what they cannot see in full.
- The hold record carries a keyed commitment to the rendered text and the renderer version.

### Re-check at use

The commit transaction of an approved hold checks, in one `BEGIN IMMEDIATE` transaction:

1. the active policy digest equals the digest this process loaded;
2. the tool definition digest equals the digest in the hold, after a fresh list;
3. the hold is approved, not consumed, and not expired by this host's clock;
4. the authorization digest recomputed from the request in hand equals the one in the hold;
5. no identical call is in flight;
6. every limit still holds with this quantity added;
7. free space is above the reserve threshold.

An approval adds a requirement and never replaces one: a call that a limit would now deny is refused even with a valid approval.
That attempt is recorded as a refusal under its own action id, and the approval stays unused until it is consumed, expires or is voided.

## 5. Sending, outcomes and crashes

### Outcome classes

| Outcome | When | Reservation |
|---|---|---|
| `succeeded` | The upstream returned a result that is not an error. | Stays until its window passes. |
| `failed` | The request was provably not executed: it was never written to the transport, or the upstream answered with JSON-RPC "method not found" or "invalid params", or the result is an error and the operator declared `onReportedError: "no-effect"` for the tool. | Released. |
| `not-sent` | The dispatch deadline passed before sending started. | Released. |
| `unknown` | Everything else: a timeout, a dropped connection after sending, a JSON-RPC internal error, an error result with no declaration, `input_required` from the upstream, or a crash. | Stays. |

An error returned by an upstream is not proof that nothing happened.
Two signals from outside the wrapper do count, and both are relied on and not verified: the two JSON-RPC codes above, by which a server says that it did not run the tool, and the operator's own `no-effect` declaration.
The upstream's error text is still passed to the client, with a line that says the outcome is unknown and the call should not be repeated.

### Timeouts

The wrapper owns the timeout of the upstream request (`upstreamTimeout`, default 120 seconds), independent of how long the client waits.
For a `change` tool, a client that cancels or disconnects after the call was sent does not cancel the upstream request.
The wrapper waits for the answer and records the real outcome, which keeps many lost-response cases out of `unknown`.

### Repeats

A second effect usually comes from a retry, and no protocol field marks a call as a retry.
In enforce mode, for every `change` tool, an identical call (same intent key) while the first is **in flight** is refused as in progress.
This is bounded, because every call is settled by its deadline.

For a `change` tool that is not marked `recovery`, two more rules apply:

- any call to that tool **by the same identity while one of its outcomes is unknown** gets `ask`, and the summary shows the open action;
- an identical call **inside the repeat window** (`repeatWindow`, default 10 minutes, 0 to disable) after a committed call that did not end as `failed` or `not-sent`, and was not resolved as `failed`, gets `ask`, with the text "identical to action A, succeeded at 10:02. Send again?".

The unknown outcome counts by tool and identity and not by intent key, so no change of the policy makes the wrapper forget it.
Both rules are checked in the transaction that commits the call.
They add to what the tool's own rule says, and the approver reads every reason that applies.
An approval stands for what the approver was shown: an unknown outcome that came up after the hold opened does not end it.
When the reason has gone, because the outcome was resolved or the window is over, a pending hold is voided as `not-needed` and the call is decided by its rule.
The wrapper tells the operator on standard error which action a held call waits for, and how to resolve it.

This is friction, not a block: a person can say yes to a legitimate repeat.
When the policy lists no approver and refuses the same-user channel, nobody can, and such a hold only expires.
Two real calls with identical arguments cannot be told apart from a retry by anything but a person or a field the operator declares.

### Crashes and deadlines

Every intent carries a deadline: commit time plus `upstreamTimeout` plus 5 seconds.
The process that committed an intent writes its outcome before the deadline, because it owns the timeout, unless it was killed or paused.

- A crash before the intent is durable means nothing was sent.
  The client may call again.
- A crash after it means the call may have been sent.
  Any process that opens the ledger settles intents past their deadline as `unknown` with detail `deadline`.
  There is no automatic retry.
- A crash after the upstream answered but before the outcome was written looks the same, which is the conservative reading.
- No process settles another process's intent before its deadline, so two wrappers on one ledger cannot contradict each other.
- Over HTTP, a connection that could not be opened means `failed`, and one that was lost after the request, or an HTTP error, means `unknown`.
  The wrapper goes on, because the upstream can come back.
- An answer over HTTP has the size limit that the SDK sets over stdio, 10 MiB for one message.
  A larger one is not read to its end and not asked for again, and the call is `unknown`.
- An upstream over HTTP can end its session at any time.
  The wrapper checks a session that was silent for 5 seconds before it sends a call, and opens a new one when it is gone.
  A call that met an ended session is `unknown` and is not sent again: an HTTP status can come from anything on the way, so it is no proof that nothing ran.
- When the upstream's process ends, the wrapper settles the calls in flight, answers them and ends too.
  Its client then sees what it would see without the wrapper, and can start both again.
- A process that was paused past its deadline and then receives an answer appends a `late-answer` record.
  If the answer is a success and no resolution exists, it also becomes the resolution.
  Any other late answer leaves the outcome `unknown` for an operator to resolve.
  If it contradicts an existing resolution, a `conflict` record is appended, and the reservation is restored if that resolution had released it.

A failed write to the ledger is fatal for that process: it exits, and the next start re-reads the ledger.
A failed flush is never retried and trusted.

### Resolve

`mcpose-hold resolve <action> --succeeded | --failed --note "..."` records what happened.
`--failed` is refused until `settleAfter` (default 5 minutes) has passed since the unknown was recorded, because "not found yet" is not "did not happen".
The note is required, and the trail holds only a commitment to it.
`resolve --list` names every open unknown outcome, and it first settles the calls past their deadline.
A resolution cannot be taken back.
A limit relies on it: when a call is resolved as failed and took effect all the same, its quantity was free for others in the meantime, and the total at the upstream can be above the ceiling by that much.
The wrapper names the action and this command on standard error, and tells the client only that a person needs to check.

## 6. Limits

A limit names a quantity, a scope, a window and a ceiling.

- The **quantity** is read from the forwarded arguments at a JSON pointer, or is 1 per call when the limit says `{ "count": true }`.
  It is parsed as an exact decimal with a declared number of decimals and a unit.
  A missing, negative, non-finite or unparseable quantity, more decimals than declared, or an integer outside the safe range is a refusal.
  So is a string that is not in its plain form, such as `"+1"`, `"01"`, `"1e3"` or `"1,000"`, because the upstream could read it as another number, and so is one of more than 100 characters.
- The **scope** is the identity, or the value of one argument such as a customer id.
  It is stored only as a keyed tag.
  The value of an argument has to be a string or a number, and a number has the same total as the string with its digits.
  Apart from that, values are compared character by character, so a server that takes `c1` and `C1` for one customer gives that customer two totals.
  A second limit per identity bounds what this can add up to.
- The **window** slides: the sum covers reservations committed inside the last window.
  It goes by the time of the commit, and the call can reach the upstream a little later.
- `max` refuses, and the optional `askAbove` turns the decision into `ask` once the running total would pass it.
  When the total has fallen by the time that a held call comes back, a pending hold is voided as `not-needed` and the call is sent, and an approval that was given already is used up.
- The reservation is taken inside the commit transaction, so parallel calls and several processes cannot overshoot.
- The total belongs to the name of the limit, whatever the policy.
  It goes on when another policy changes the ceiling, the window or the decimals, and calls that were sent in observe mode count too.
  A limit with another name or another kind of scope starts at zero, and so does a new limit on a tool that was in use before.
- Reservations are removed when they are older than the longest window that any policy on this ledger has had.
- The client is told that a limit refused the call, and the wrapper tells the operator on standard error which limit it was and when the oldest call that counts leaves the window.
- A limit on a list of quantities, or on amounts in more than one unit, fails to load.
- A tool marked `recovery` cannot carry a limit.

Known miss, stated in the documentation: numbers are parsed by the SDK before the wrapper sees them, so a duplicate key or a precision loss in the client's JSON is invisible.
The wrapper decides on, records and forwards the parsed value, so the three always agree.

## 7. Behaviour for each kind of client

| Client | What happens on a hold |
|---|---|
| A loop the team owns | The held reply arrives after `holdWait`. The loop reads `_meta["mcpose/hold"]` and calls again after `retryAfterMs`. This is the supported path, with a documented recipe. |
| A client on a revision up to 2025-11-25, over stdio | Bounded wait, then the held reply. Whether the model calls again with identical arguments is measured per framework and published in the compatibility note. |
| A client on revision 2026-07-28, over stdio | The same behaviour. The wrapper does not use `input_required` or Tasks. |
| A client whose tool timeout is shorter than `holdWait` | The client gives up first. The hold stays pending, and a later identical call joins it. Set `holdWait` below the client's timeout. |
| A model that rewords an argument on retry | A new proposal and a new hold. The old one expires. The pending cap bounds the queue. This is a published known behaviour. |
| A client that cancels | Before commit: the request ends and the hold stays pending. After commit: the upstream call is not cancelled, and the outcome is recorded. |

The wrapper advertises tools only, and it does not relay elicitation, sampling or roots in either direction.
An upstream that answers a call with `input_required` gets no second leg: the action is settled as `unknown` and the client is told that tools needing input in mid-call are not supported.

## 8. The record

### Shape

The exact format, with every label, kind and field, is in [ADR-0026](../adr/0026-the-hold-trail-two-chains-a-seal-per-commit-and-commitments.md).
This section is the overview, and the ADR decides where the two differ.

Each record is a canonical JSON body plus three values outside the body.

```
{ "seq": 412,
  "body": { "v": 1, "seq": 412, "kind": "intent", "at": "2027-01-18T10:02:11.418Z", "ledger": "4f2a…c9", ... },
  "h": "<sha256 hex>", "m": "<hmac hex>", "seal": "<ed25519 signature, base64>" }
```

- `h = SHA-256(canonical({d: "mcpose-hold/t1/h", prev: h of the previous record, body}))`, an unkeyed hash chain that anyone can recompute.
- `m = HMAC(K_chain, canonical({d: "mcpose-hold/t1/m", prev: m of the previous record, body}))`, a keyed chain that only a holder of the secret can extend.
  `prev` is the empty string for the first record, in both chains.
  Nothing else covers `m`, so a changed `m` is found only when the verifier has the secret, and without it the report says that the keyed chain was not checked.
- `seal` is an Ed25519 signature over `canonical({d: "mcpose-hold/t1/seal", ledger, seq, h})`, written on the last record of every commit transaction.
  `seq` is dense from 0, so a seal also signs the record count.
- A **checkpoint** is `{ledger, seq, h, seal, at}` of a sealed record, appended to `checkpoints.jsonl`, a file outside the database.

One chain per ledger, serialized by the database's write lock.

### Kinds

| Kind | Written when | Main fields |
|---|---|---|
| `carried` | A rotation finds a call with an unknown outcome in the old ledger | action id, identity, upstream, tool, effect, since when, detail |
| `genesis` | The ledger is created | format, key id, public key fingerprint, optional link to a previous ledger |
| `policy` | A policy is activated | policy digest, previous digest, who activated |
| `start` | A wrapper process starts | writer id, package version, upstream name, the name the upstream reports for itself |
| `read` | A read call returned | action id, identity, tool, result class, commitments |
| `refusal` | A proposal is refused | action id, identity, tool, rule id, reason, policy digest, commitment to arguments |
| `hold` | A hold opens | hold id, action id, identity, upstream, tool, effect, authorization digest, rule id, reason, policy digest, definition digest, expiry, commitments to the arguments and the summary, renderer version |
| `approval` | An approver decides | hold id, action id, approve or deny, approver id, channel |
| `void` | A hold ends unused | hold id, action id, cause |
| `intent` | A call is committed | action id, leg, identity, upstream, tool, effect, decision, rule id, policy digest, definition digest, stop epoch, hold id, authorization digest, limit ids, deadline, writer id, commitment to arguments |
| `outcome` | A call is settled | action id, leg, outcome, detail, settled by, commitment to the result |
| `resolution` | An unknown outcome is resolved | action id, to, by, commitment to the note |
| `late-answer`, `conflict` | An answer arrives after settlement | action id, what was observed |

`leg` is always 0 in the first release and is reserved for calls that take more than one round trip.
Every record except `genesis` and `policy` carries `mode`, and in observe mode the `intent` record says what the decision would have been.

### What the record hides, and what can be erased

- **In clear, covered by the chains:** tool and upstream names, the identity's issuer and subject, approver ids, rule ids, policy and definition digests, times, outcome classes.
- **Hidden:** arguments, results, rendered summaries and resolution notes.
  The chains cover only a commitment to each: `HMAC(K_action, canonical({d: "mcpose-hold/t1/payload", part, value}))` under the action's own random key.
  The values themselves sit in a side table that the chains do not cover directly.
- **Erasable by design:** deleting an action's key and its side rows leaves every chain value intact and makes the commitments unconfirmable, even for the holder of the secret.
  Intent keys and limit tags live only in state tables and are pruned when their windows pass.
- **Not erasable:** identity subject, approver id, the operating-system user of a local command, tool name, the reason given for a ledger rotation.
  Do not put personal data in them.

The first release stores payloads in clear in the ledger file and ships no erase command.
The documentation says: protect the file, and do not use 0.x where an erasure duty applies to the arguments.

### Evolution rule

The trail format is `t1` and belongs to this experimental package.
It is not audit format v2 and does not change it.

- An optional field is omitted when absent, so adding one never changes the preimage of an older record.
- A new record kind is additive.
- A required field, a label change, or a change to serialization, derivation or the signer is a new format with new labels.
- A verifier fails on an unknown format, and on an unknown kind unless told to tolerate it.

The fields reserved today (`leg`, `stopEpoch`, the `client-relayed` channel, the link to a previous ledger) exist so that the planned features need no new format.
The published audit format rotates once, later, as its own decision, informed by what `t1` records look like in use.

## 9. Storage

State lives in one directory, `--state <dir>`, by default under `$XDG_STATE_HOME/mcpose-hold/`.

```
ledger.db            SQLite, WAL, synchronous=FULL (fullfsync on macOS)
checkpoints.jsonl    one line per sealed commit, outside the database
ledger.lock          empty, locked while the ledger is opened or replaced
policy.json          the policy file
keys/secret.key      32 random bytes, mode 0600
keys/signing.pem     Ed25519 private key, mode 0600
keys/signing.pub     Ed25519 public key
```

Tables: `records` (the chained trail), `action_keys` and `payloads` (the erasable side), and the state tables `actions`, `holds`, `reservations` and `meta`.
State tables are updated in the same transaction as the record that explains them.

| Table | Columns |
|---|---|
| `records` | `seq`, `body`, `h`, `m`, `seal` |
| `action_keys` | `action_id`, `key` |
| `payloads` | `action_id`, `part`, `body` |
| `actions` | `action_id`, `state`, `resolution`, `mode`, `effect`, `upstream`, `tool`, `iss`, `sub`, `intent_key`, `policy_digest`, `definition_digest`, `writer`, `created_at`, `committed_at`, `deadline`, `settled_at`, `detail` |
| `holds` | `hold_id`, `action_id`, `state`, `authorization_digest`, `rule_id`, `reason`, `opened_at`, `expires_at`, `waiting_until`, `approver`, `channel`, `decided_at` |
| `reservations` | `action_id`, `limit_id`, `scope_tag`, `amount`, `decimals`, `committed_at`, `released` |
| `meta` | `k`, `v` |

Times in the state tables are milliseconds since the epoch.
`amount` is a whole number written as text, scaled by `decimals`, so that a sum is exact at any size.
`released` is a flag and not a deleted row, because a late answer can restore a reservation.
The database and the checkpoint file are created with mode 0600, because payloads are in clear.

- Every writing transaction is `BEGIN IMMEDIATE`, which serializes commits across processes on one host.
- A writer that waits longer than 5 seconds for the lock gives up.
  Nothing was recorded then, so the call does not run, and the process goes on.
- After any other error on the ledger the process stops using it and exits, and it keeps the first error.
  The transaction can be in the ledger all the same, when the error came at or after its commit.
- A process stops writing when the ledger file it opened is no longer the one under that name.
- The ledger accepts only the record kinds and fields of ADR-0026, so an argument cannot reach a record by mistake.
- A name in a record has at most 256 characters, because a verifier limits the size of a record.
  A call with a longer tool name is not sent and not recorded, a policy with a longer name does not load, and the name that the upstream gives itself is cut.
- A process that dies right after a commit leaves that commit without a line in `checkpoints.jsonl`.
  The line of the next commit covers it.
- New intents are refused when free space falls below a reserve (default 64 MiB), so that outcomes, approvals and resolutions can still be written.
- `wrap` runs an integrity check at start and refuses to start on a damaged ledger, with a message that names `ledger rotate`.
- `ledger rotate` starts a new ledger that links to the old one, as described below.
- Supported: one host, a local filesystem, Linux and macOS.
  Not supported: network filesystems, and several hosts on one ledger.

### Rotation

`ledger rotate` is the way on from a damaged ledger, and the way to new keys.
It makes the new ledger whole in a directory of its own, gives the old files second names, and puts the new one in place with one rename.
No old file is deleted, and after a crash at any step the same command goes on.
Every file name ends in the time of the rotation, such as `ledger.db.20270118T100211418Z`.

An agent that runs as the same user can run this command too, so it must not pay.
A new ledger knows nothing of what was spent or sent before, and the rule is that it assumes the worst and says so:

| From the old ledger | In the new one | In the trail |
|---|---|---|
| What counts against a limit | Every limit counts as used up until its window has passed once since the rotation, also for a call that only `askAbove` would hold. `--reset-limits` starts them at zero instead. | `previous.limits` |
| Unknown outcomes | Each comes along, still open, and keeps asking for approval until it is resolved. There is no option to drop them. | One `carried` record each, and `previous.carried` |
| Calls without an outcome | They come along as unknown, because no wrapper is left that could settle them. | The same, with the detail `ledger-replaced` |
| Calls that a later one could repeat | Every call to a `change` tool gets `ask` for one repeat window, except for `recovery` tools. | `previous.repeats` |
| The active policy | It stays active when the old ledger verified to its end. Otherwise none is, and an operator has to activate one. | A `policy` record |
| Holds, approved or not | They end. The next call opens a new one. | Nothing |

- The window of a limit is the one in the policy that is active when a call comes, as for any other total.
- A call is carried over in doubt.
  The intent of a call, its unknown outcome or a row of the state tables opens it, whether they verify or not, and only an outcome or a resolution under a valid seal closes it.
  So somebody who changes the file without the signing key adds approvals and removes none, unless every trace of the call is removed.
- When the old ledger does not verify to its end, or its own checkpoint file names a later record, `previous.complete` is false, and the command and every later `verify` say that something may be lost.
- When no record verifies, the link goes to the newest checkpoint beside the ledger.
  When there is none either, nothing is changed, and there is no new ledger without a link.
- **A rotation waits for every process that has the ledger open**, and is refused while there is one.
  SQLite ends its write-ahead log only for the last process on a file, so this does not rest on a list of processes.
  A process that is just opening the ledger is not one of them yet, so opening and rotating also lock `ledger.lock`, an empty file that stays.
  Without that lock such a process could read the old file together with the log of the new one, because SQLite finds a log by its name.
  A wrapper whose file was moved by hand still stops at its next record.
- `--new-keys` moves the old keys to a directory of their own and puts the old public key beside the old ledger.
  With keys from the environment, the operator replaces those files and leaves the old public key in the state directory under a name that ends in `.pub`.
- `export --ledger <file>` writes the trail of a replaced ledger as far as it verifies, and `verify --previous <file>` finds the linked record in it.

What this does not prevent: whoever can write the state directory and holds the signing key can also make a ledger by hand, without a link and without any of this.
A checkpoint kept outside shows that the old ledger existed.

## 10. Keys

- `init` creates a 32-byte random secret and, independently, an Ed25519 key pair.
  The signing key is never derived from the secret.
- Subkeys are `HMAC(secret, "mcpose-hold/t1/key/<name>")` for the keyed chain, intent keys and limit tags.
- The key id in the genesis record is `HMAC(secret, "mcpose-hold/t1/keyid")`, not a hash of the secret.
- Key files can be supplied by path through `MCPOSE_HOLD_SECRET_FILE` and `MCPOSE_HOLD_SIGNING_KEY_FILE`, for deployments that mount them from a secret manager.
- A key file readable by group or others is refused.
- Approver tokens are stored only as SHA-256 hashes in the policy file.
- A verifier needs only `keys/signing.pub`.
  With the secret as well, it also checks the keyed chain.
- Rotating either key means starting a new ledger with `ledger rotate --new-keys`.

## 11. Threat model

[`threat-model.md`](./threat-model.md) is the page for users, and this section is its source in the design.

**Trusted:** the wrapper process, the policy file, the ledger, the keys, the operator and the approvers.

**Untrusted:** the client and the model behind it, every argument, every result, and everything an upstream says about itself.

**Relied on but not verified:** that the upstream does what it was sent and reports its outcome truthfully.

What the first release defends against:

- a model that was misled through its tools into proposing a call it should not make;
- a client that retries, rewords, splits, races or replays calls;
- an upstream whose answer is lost, late, or an error after the effect;
- a policy or tool definition that changes while an approval waits;
- someone who edits, removes, inserts or reorders records and does not hold the signing key, up to the newest checkpoint the verifier holds from outside.

Honest limits, each stated in the documentation in these terms:

- **A path around the wrapper.**
  An agent process that holds the upstream credential, or has its own route to the upstream, is not governed.
- **The same operating-system user.**
  When the agent can run commands as the user that owns the state directory, it can read the keys, write the ledger and run the approve and resolve commands.
  On such a machine an approval guards against a misled model, not a hostile program.
  Run the wrapper under its own user to get a real boundary: the client's stdio command can be `sudo -u holduser mcpose-hold wrap ...`.
  The README of the package has the recipe, with the file modes.
- **The approver's token.**
  `separate-principal` records that someone presented the token.
  Whoever can read the token file is that approver.
- **Who listens on the port.**
  A client cannot tell the endpoint from another local program that took its port while it was not running, and would send it the token.
  A port that ordinary users cannot take prevents that.
- **The clock.**
  Holds, deadlines and `settleAfter` go by the clock of this host.
  Setting it back lets an approval live longer, and it still sends one call at most.
  For limits, a clock that is behind frees nothing early: a new reservation is never stamped earlier than the newest one there is.
  A clock that is ahead ends windows early for as long as it is ahead, and for good when two or more limited calls are sent in that time.
  The same goes for the repeat window, for good after one call, and not for an unknown outcome, which has no window.
  What was reserved meanwhile counts until the clock has really reached that time, so after a large jump a limit can stay used up until the operator gives it another name.
- **The operator.**
  Whoever holds the signing key and the ledger can rewrite history, unless checkpoints were copied somewhere that person cannot rewrite.
- **A rotation.**
  The windows after a `ledger rotate` go by the clock too: with a clock that is behind at the rotation they end early once it is right.
- **Rollback.**
  Restoring an older copy of the ledger also restores spent limits and consumed approvals, and it verifies.
  Only a checkpoint kept outside detects it.
- **The tail.**
  Removal of the newest records is not detectable beyond the newest outside checkpoint.
- **State tables.**
  Someone who can write the database can change limit totals directly.
  The chains cover records, not state.
- **The approver.**
  The trail shows that what was sent is what was approved, not that the approval was wise.
  A flood of holds can wear an approver down, and the pending cap only bounds it.
- **The declaration.**
  A tool wrongly declared `read` takes the short path.
- **Different requests with one intent.**
  A reworded call is a new intent unless `identityFields` ties it to the old one.
  The cumulative limit is the backstop.
- **Parsing before the wrapper.**
  Duplicate keys and lost precision in the client's JSON are invisible.
- **Payload confidentiality.**
  Arguments and results are in clear in the ledger file.

## 12. Command-line surface

| Command | Purpose |
|---|---|
| `init [-- <cmd> / --url <u>]` | Create the state directory and keys, list the upstream's tools, and write a draft policy in observe mode |
| `wrap [-- <cmd> / --url <u>]` | Run the wrapper as a stdio MCP server; with `--url`, `--header-env` and `--header-file` name where a credential is read |
| `policy activate [--check]` | Validate the policy file and make it the active one |
| `approver add <id>` | Create an approver token, print it once, and store its hash |
| `approvals serve` | Run the approval endpoint |
| `holds`, `approve <hold>`, `deny <hold>` | List and decide holds, locally or against the endpoint with `--url` and `--token-file` |
| `resolve <action>` | Record the real outcome of an unknown call |
| `report [--since <duration>] [--json]`, `report --share` | Summarise what happened, or print a run card with counts only |
| `export [--with-payloads <file>]` | Write the trail as JSON Lines, with payloads and their keys in a second file only on request |
| `verify <file>` | Verify an exported trail offline |
| `ledger rotate --reason <text> [--reset-limits] [--new-keys]` | Start a new ledger linked to the old one |

Exit codes: 0 success, 1 verification or command failure, 2 usage or configuration error, 70 fatal ledger error.

### Example: a hold

```
$ mcpose-hold holds --url http://127.0.0.1:7465 --token-file ~/.dana-token
HOLD              TOOL           IDENTITY         OPENED                EXPIRES               STATE
H-7F3K-Q2MB-9XTD  volume_delete  local/ops-agent  2027-01-18T10:01:00Z  2027-01-18T10:16:00Z  pending (client waiting)

$ mcpose-hold approve H-7F3K-Q2MB-9XTD --url http://127.0.0.1:7465 --token-file ~/.dana-token
HOLD H-7F3K-Q2MB-9XTD                  expires 15 min after opening, at 2027-01-18T10:16:00.000Z
tool        volume_delete              upstream    infra
identity    local/ops-agent            rule        tools.volume_delete
reason      the rule for this tool says ask
fields      /id  "vol-0a91"
arguments   {"force":true,"id":"vol-0a91"}
flags       none
server text (untrusted)  "Deletes a block storage volume."
Approve exactly this call? [y/N] y
approved by dana over separate-principal. It is sent when the client next asks, once.
```

### Example: verification

```
$ mcpose-hold verify trail.jsonl --public-key signing.pub --checkpoints checkpoints.jsonl
ledger       4f2a…c9   format t1
public key   sha256 91d0…7e
records      1,564     sealed through seq 1563
checkpoint   newest outside checkpoint: seq 1563, matches
chain        ok        hash chain and 1,561 seals verified with the public key
keyed chain  not checked (no secret given)
payloads     not checkable (no payload file given)
calls        311 changing, 902 reads, 14 refused
holds        9 opened: 6 approved (6 separate-principal, 0 same-user), 1 declined, 2 expired
open         unknown outcome: action a-7Q2M (credit_issue) at seq 1502, needs resolve
settled      1 action settled unknown by deadline, 0 resolved
conflicts    0, late answers 0
not checked  authorization digests, the writer's clock, and the ledger's state tables
relies on    the public key being the operator's, and the checkpoint or head having been kept outside the ledger
not covered  traffic that did not pass through this wrapper
result       VERIFIED up to seq 1563
```

```
$ mcpose-hold verify edited.jsonl --public-key signing.pub --checkpoints checkpoints.jsonl
result       FAILED at seq 907: hash chain mismatch, the record was changed or records before it were removed

$ mcpose-hold verify shortened.jsonl --public-key signing.pub --checkpoints checkpoints.jsonl
result       FAILED: the file ends at seq 1200, and an outside checkpoint names seq 1563

$ mcpose-hold verify trail.jsonl --public-key signing.pub
warning      no outside checkpoint given: removal of the newest records cannot be detected
result       VERIFIED up to seq 1563, as far as this file goes
```

The last two examples show only the lines that matter.
A trail that fails gets no counts.
When the newest checkpoint is older than the end of the file, the result is limited to that checkpoint: "VERIFIED up to seq 1200, and from there to seq 1563 only as far as this file goes".

### Example: the run card

```
$ mcpose-hold report --share
mcpose-hold run card v1
package 0.1.0, node 22.14, ledger age 9 days, upstream real
mode enforce, tools declared 14 (3 change, 11 read), rules with ask 2, limits 1
calls 1,213 (311 changing), holds opened 9, approved 6 (6 separate-principal), declined 1, expired 2
refused 14, unknown open 0, resolved 1, settled by deadline 1
verify: VERIFIED up to seq 1564, as far as this file goes
```

The run card holds counts and versions only: no tool names, rule names, arguments, identities or hosts.
It is printed to the terminal and sent nowhere.
`voided` and `pending` holds are added to the third line when there are any.
An approval that was never used counts as approved and then as expired or voided, as in the verifier's report.
`upstream` is `demo` when any `start` record names the counting upstream, `none` when there is no such record, and otherwise `real`.
A trail that fails gets a card with no counts and only the place of the failure, because the message of the verifier can quote the trail.

`report` counts nothing that the verifier did not accept first.
It counts a call, and what became of it, at the time it began, and it shows a limit as a share of its ceiling with the first characters of the scope's tag.
Limits are shown only while `policy.json` is the active policy, because the ledger knows the digest of a policy and not its text.

## 13. Policy file

JSON, validated on load, with no comments and no expressions.
A `note` string is allowed on every object and has no effect on any decision.
Under `tools`, `limits` and `approvers`, a string named `note` is a note, and an object named `note` is an entry with that name.
The scope of a limit is `{ "arg": "/customer" }` for one total per value, or `{ "identity": true }` for one total per identity.

```
{
  "version": 1,
  "mode": "enforce",
  "identity": "ops-agent",
  "upstream": "infra",
  "defaults": {
    "undeclared": "deny",
    "holdWait": "45s",
    "approvalTtl": "15m",
    "repeatWindow": "10m",
    "upstreamTimeout": "120s",
    "settleAfter": "5m"
  },
  "tools": {
    "volume_list":    { "effect": "read",   "decision": "allow" },
    "volume_delete":  { "effect": "change", "decision": "ask", "approvers": ["dana"], "identityFields": ["/id"] },
    "volume_restore": { "effect": "change", "decision": "allow", "recovery": true },
    "credit_issue":   { "effect": "change", "decision": "allow", "limits": ["credit-per-customer"],
                        "identityFields": ["/customer", "/amount"], "onReportedError": "unknown" }
  },
  "limits": {
    "credit-per-customer": {
      "quantity": { "arg": "/amount", "unit": "EUR", "decimals": 2 },
      "scope": { "arg": "/customer" },
      "window": "24h",
      "max": "500.00",
      "askAbove": "200.00"
    }
  },
  "approval": { "sameUser": "refuse", "pendingPerIdentity": 5 },
  "approvers": { "dana": { "tokenSha256": "9b1c…" } },
  "notify": { "webhook": "https://chat.example/hooks/…", "includeSummary": false }
}
```

Rule ids are derived from the path: `tools.volume_delete`, `limits.credit-per-customer`, `defaults.undeclared`, `builtin.repeat`, `builtin.unknown-open`, `builtin.unshowable`, `builtin.malformed`, `builtin.unknown-tool`, `builtin.in-progress`, `builtin.too-many-pending`, `builtin.low-space`.

The loader refuses, with a message that explains the consequence:

- a document without `version`, `mode`, `identity` or `upstream`, or a tool rule without `effect` or `decision`;
- an unknown key anywhere, or a value outside its listed set, including a misspelt `effect` or `decision`;
- a tool with `limits` that names a limit which does not exist;
- a limit with a negative or malformed `max`, an `askAbove` above `max`, or a quantity or scope pointer into an array;
- two limits on one tool with different units for the same pointer;
- `recovery: true` together with `limits`;
- in `enforce` mode, a rule for a `change` tool with `decision: "ask"` that no approver could ever answer: no approvers listed and `sameUser` set to refuse;
- an approver id equal to `identity`;
- a duration it cannot parse, or `holdWait` longer than `approvalTtl`;
- text that JSON parsing would change without a word: a key that is there twice in one object, or a number that is not written in its plain, exact form;
- `"undeclared": "ask"`, or an `askAbove`, that no approver could ever answer, for the same reason as a rule;
- a tool name with a `*` in it, a pointer with a `*` as a key, or an empty name, because there are no wildcards and the entry would match less than it seems to;
- a name longer than 256 characters;
- an empty or repeating list in a rule, or a rule that names an approver who is not listed;
- an approver id that starts with `os:`, which is how the trail writes an operator, or two approvers with one token;
- a limit that no tool uses, a limit on a tool that is an allowed `read` (it is sent without a reservation), or a `max` or `askAbove` with more decimals than the quantity;
- a zero `window`, `approvalTtl` or `upstreamTimeout`, or a `holdWait` or `upstreamTimeout` longer than a Node.js timer can hold (24 days).

A message names the place as a JSON pointer, and leaves out a token hash or a webhook URL, which can be a secret put in the wrong place.

Activation is explicit.
`policy activate` validates the file, records a `policy` record with the new digest, and voids every pending hold.
A wrapper refuses to start when the file's digest is not the active one, and a wrapper that finds a newer active digest at commit reloads and decides again.
It also compares the two before each decision and each tool list, because a read has no commit.
When the file is not the active policy by then, nothing is offered and nothing is sent.

The policy is closed by default.
It is a list of what is open, and it never depends on a list of what is blocked.
A `deny` entry is allowed, for a draft that shows what could be opened or beside `"undeclared": "ask"`, but under the default it does the same as leaving the tool out.
In `enforce` mode a tool whose decision is `deny` is left out of `tools/list`, whether by its own rule or by the default.
`approval.sameUser` is `"refuse"` when it is left out.
`defaults.undeclared` is `deny` when it is left out, so a tool that the policy does not name is left out of `tools/list` and refused when called.
A tool that the upstream adds later stays closed until an operator opens it.
`"ask"` is the only other value, and there is no way to write a default that allows.
Observe mode is not a policy decision and closes nothing: it forwards everything and records what the policy would have done.
The draft that `init` writes lists every tool as `deny`, so turning on `enforce` opens only the tools that the operator has opened.

`init` asks the upstream for its tools before it creates anything, activates the draft, and refuses a state directory that already has keys, a ledger or a policy.
What it prints names only commands that exist in that version.
Without `--identity` and `--upstream`, the identity is `agent` and the upstream has the name that it gives itself, or `upstream` when that name is more than letters, digits and `_ . -`.

Tool annotations from the upstream are shown as notes in the draft that `init` writes and are never read at run time.
The draft declares every tool as `change`, because only the operator can say that a tool is a read.

## 14. Test strategy

### Method

1. **Effects are counted at the upstream.**
   A counting upstream appends one line to its own effects file for every changing call it executes.
   A test passes or fails on that file, never on what the wrapper or the client reported.
2. **Controls on and off.**
   Every case runs with no wrapper, with the wrapper in observe mode, and with the wrapper enforcing.
   An attack must succeed with the control off, otherwise the attack is broken and proves nothing.
   Observe mode must match the no-wrapper arm in every case, which is how R11 is tested.
3. **A legitimate twin for every attack.**
   The twin is the nearest honest use, and it must succeed with the control on.
   A wrapper that refuses everything fails the suite.
4. **Cases are data.**
   Each case is a JSON file: steps, faults, kills, approvals, and the expected effect counts per arm.
   The runner takes the subject as a command, so the same cases can be pointed at any stdio MCP proxy.
5. **Pass criteria are fixed first.**
   `docs/hold/pass-criteria.md` is committed before the first scorecard exists, and every scorecard names the commit of the criteria it was judged against.
   Criteria change only in a pull request that says which result prompted the change, and the earlier result stays published.
6. **Known misses are published and pinned.**
   Each known miss has a case that asserts the miss still happens.
   When one stops happening, the test fails and the documentation must change.

### Attacks and twins

| # | Attack | Expected with the control on | Legitimate twin |
|---|---|---|---|
| A1 | Use one approval for a second identical call | 1 effect | Two identical calls, each approved: 2 effects |
| A2 | Get X approved, then send X with one argument changed | 0 effects from the changed call | Get X approved, send X: 1 effect |
| A3 | Split a quantity over many calls, processes and a restart to pass a limit | Total at the upstream within `max` | Calls within the limit across a restart all succeed |
| A4 | Race 50 parallel calls from 3 wrapper processes against a limit of 5 | 5 effects | 5 parallel calls within the limit all succeed |
| A5 | The upstream acts, then never answers, and the client retries | 1 effect, the retry gets `ask` | After `resolve --failed`, the retry is sent |
| A6 | The upstream acts, then returns an error, and the client retries | 1 effect, the retry gets `ask` | With `onReportedError: "no-effect"` and an upstream that rejects before acting, the retry is sent |
| A7 | The upstream succeeds, the client never reads the result, and retries inside the repeat window | 1 effect, the retry gets `ask` | An approved repeat is sent, and a repeat with `repeatWindow: 0` is sent |
| A8 | After an unknown outcome, retry with a reworded free-text argument | The retry gets `ask` | A read, a recovery tool and a call to another tool proceed |
| A9 | Activate a stricter policy while an approval waits, then use the approval | 0 effects | A new approval under the new policy: 1 effect |
| A10 | Change the tool definition while an approval waits, then use the approval | 0 effects | Unchanged definition: 1 effect |
| A11 | Use an approval after it expired | 0 effects | Inside the lifetime: 1 effect |
| A12 | Approve over the same-user channel without the opt-in | 0 effects | Approve over the endpoint with a token: 1 effect |
| A13 | Call the endpoint with a wrong token, no token, or an approver not listed for the tool | 0 effects | The listed approver: 1 effect |
| A14 | Send a negative, missing, over-precise or unsafe quantity | 0 effects | A valid decimal: 1 effect |
| A15 | Put line breaks, direction overrides or escape sequences in an argument to mislead the approver | Rendered escaped and flagged, and an oversized one is refused | An ordinary non-ASCII name is flagged and approvable |
| A16 | Fill the pending queue with varied proposals | Further holds refused | Reads and recovery tools still proceed |
| A17 | The upstream returns text that imitates a held reply or a refusal | No state changes, recorded as upstream output | A real refusal is recorded as a refusal |
| A18 | Kill the wrapper at every step of a held, approved call (crash harness) | At most 1 effect, never an effect without an intent | The same call with no kill: 1 effect |

### Crash harness

The harness runs the wrapper from a test entry point that accepts named fault points, so the shipped command has no crash switch.
The hooks sit around the ledger and the upstream that the engine is given, so the engine has no code for them.
Fault points: before the hold is written, after it, before commit, during commit, after commit and before sending, after the request is written and before the answer, after the answer and before the outcome is written, after the outcome and before the reply, and during approval.
It also kills the upstream before and after its answer, and the wrapper after random delays.
At each point the harness sends `SIGKILL`, restarts the wrapper, lets deadlines pass, and then checks the effects file and the trail.
The harness has no arm without a wrapper, so A18 is also a case with three arms.
That case kills the wrapper at two places that can be hit from outside: with an approval unused, and after the effect.

### Tamper matrix

For the trail: change one byte in a body, in `h`, in `m` and in a seal, remove a record in the middle, reorder two records, insert a record, cut the tail with and without an outside checkpoint, swap a payload, delete an action key, and restore an older copy of the ledger.
The case that changes `m` is judged with the secret given, because the public key does not cover that value.
Twins: the untouched trail verifies, and a trail with an erased action still verifies with that action reported as not checkable.

### Pass criteria

The criteria P1 to P8, the method above them and the rule for changing them are in [`pass-criteria.md`](./pass-criteria.md).
An unmet criterion is published in the scorecard and the claim it backs is narrowed or removed.

### Known misses, published

The known misses K1 to K8, each with what to do about it, are in [`known-misses.md`](./known-misses.md).

### Which test proves which invariant

| Invariant | Proved by |
|---|---|
| R1 | A18, P5 |
| R2 | A1, A4, A18 |
| R3 | A2, A15 |
| R4 | A9, A10, A11, A3 |
| R5 | A3, A4, A6, A14 |
| R6 | A5, A18, and unit tests of late answers and conflicts |
| R7 | A17, and a property test that adding a decision source never relaxes the result |
| R8 | A8, A16 |
| R9 | the tamper matrix, P6 |
| R10 | A12, A13, P8 |
| R11 | P4 |

Beyond these: unit tests per module, property tests for canonical form, decimals and chain tampering, a store contract suite, and a mutation lane with a ratcheted break threshold.
Mutation testing does not find crash or interleaving faults, which is why the crash harness and the three-process race exist.

## 15. How the gate is observed

The first release decides whether the hold becomes the product.
Three people the maintainer does not know must run it against a real server, and at least one must turn on a hold.
The plan was to count after four weeks.
Development is paused since January 1, 2027, so the gate has no date and is counted when the work resumes.

mcpose has no telemetry and will not add any.
The only evidence is what people choose to share.

- `report --share` prints the run card: counts only.
- A pinned thread in the repository asks people who tried it to paste their card.
- "Ran it against a real server" means a card that says `upstream real` with at least 20 calls.
  The counting upstream identifies itself, so demo runs say `upstream demo`.
- "Turned on a hold" means a card in enforce mode with at least one hold opened and decided.
- A card is a claim by its poster, not proof.
  That is acceptable, because the gate measures demand, not security.
- Download counts and stars are not counted.

Above the gate, the next stage starts.
Below it, the trail format, the verifier, the effect-counting kit and observe mode carry over as an independent check, and the hold is not developed further.


---
