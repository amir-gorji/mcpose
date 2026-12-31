# A tool call that changes something is governed as an action

mcpose 3.x models a tool call as one function invocation inside one session, observed once, after it returned.
That model cannot hold a call until a person says yes, cannot add up what an agent did across reconnects, and cannot say what happened to a call whose answer was lost ([#333](https://github.com/amir-gorji/mcpose/issues/333)).

A new experimental package, `@mcpose/hold`, governs a tool call that changes something as an **action**.
The action is decided on the request that will be sent, held for a yes when the policy says so, limited cumulatively, sent at most once, and recorded before and after.
The direction is in [`VISION.md`](../../VISION.md), and the specification is in [`docs/hold/design.md`](../hold/design.md).

This reverses two standing positions, for the new package only: the session as the unit, and "audit never blocks the call path".
Neither changes for the published packages, whose APIs and audit format v2 are untouched.

## The decisions

### The action replaces the session as the unit

One action is one tool call from one identity, with one id, from proposal to outcome.
A session ends when a client reconnects, so a budget or an approval tied to it resets at exactly the moment a retry arrives.
Newer protocol revisions also drop the protocol session, so a unit that needs one has no long life.

### A new package, not a new major

A new state machine needs its own coverage and mutation baseline, because those thresholds only rise.
It needs the built-in `node:sqlite` and therefore Node 22.13, and it uses the second major of the MCP SDK, while `mcpose` 3.x supports Node 20 and the first SDK major.
A 0.x version says that the surface may change, and a new major of the existing packages would make every user pay for an experiment.
The package imports nothing from `mcpose` or `@mcpose/audit` at run time.

### The intent key and the authorization digest are two values

The **intent key** recognises a repeat, and must stay the same when the policy or the tool definition changes.
The **authorization digest** binds one approval to one exact request under one policy and one definition, and must differ when any of them changes.
One value for both would forget an unknown outcome as soon as the policy changes, or would let an approval outlive what the approver saw.

### Decisions combine so that the most restrictive wins

The tool's rule, the default, each limit and repeat friction each give a decision, and `deny` beats `ask` beats `allow`.
There is no way to express a relaxation, so adding a source can never open a call that another source closed, and no text from a model, a client or a server can loosen a decision.

### A hold never sends without a live client request

An approval waits for the next identical call, and that call consumes it.
If no client comes back, the hold expires and nothing is sent.
Sending later, with nobody waiting, would create an effect whose result no one receives, and would need stored arguments to become an instruction.

### Approvers are named, and the channel is recorded

An approver is listed in the policy file and answers through an authenticated HTTP endpoint, recorded as `separate-principal`.
A local command is the weaker channel, because any process of the same operating-system user can run it, the agent included.
It is recorded as `same-user`, and it is refused for a `change` tool unless the policy opts in with a value that names the risk.
The trail therefore says who approved and how, and nothing the client receives names the approval mechanism.

### `failed` only for provable non-execution, `unknown` otherwise

An error or a timeout does not show that nothing happened.
`failed` is kept for a request that was never written to the transport, a JSON-RPC "method not found" or "invalid params" answer, and an error result for a tool whose operator declared that its errors have no effect.
The last two rely on what a server or an operator states, and the design says so.
Everything else that is not a success is `unknown`: it keeps its limit reservation until a person records what happened.

### Friction on repeats, not a block

No protocol field marks a call as a retry, so an identical call inside a window, and any call to the same tool by the same identity while an outcome is unknown, becomes `ask`.
A person can tell a retry from a second real call, and a block would leave no way forward.
An identical call that is still in flight is refused, which lasts at most until that call's deadline.

### The policy is closed by default and lists only what is open

A tool that the policy does not name is left out of `tools/list` and refused when called, and so is a tool that the upstream adds later.
`defaults.undeclared` is `deny` when it is left out, `ask` is the only other value, and `allow` does not load.
A list of what to block is always one tool behind the server.
A `deny` entry is accepted, but under the default it does the same as leaving the tool out.
The package starts in observe mode, which forwards everything and records what the policy would have done, so the default closes tools from the moment an operator turns on `enforce`.

### Recording fails closed for calls that change something

If the intent record cannot be written, the call is not sent, in both modes.
"Recorded before it is sent" is only true if a failed record stops the call.
A read is recorded after it returns, so a failed write can lose the record of a read, and the process then stops.
In `@mcpose/audit` a failing sink still never fails a call.

## What is deferred, and how the claim is narrowed

| Deferred | What the first release claims instead |
|---|---|
| Served HTTP mode | One wrapper serves one client over stdio, and its identity is the name in the policy file, not an authenticated one. |
| MCP Tasks | The client waits for a bounded time and then has to call again; a client that never calls again gets no result, and nothing is sent. |
| `input_required` | A tool that needs input in mid-call is not supported: the action is settled as `unknown` and the client is told so. |
| Pinning with an accept command | An approval is bound to the tool definition; a changed definition outside a hold is not withheld and not reported as a risk. |
| An operator stop | An operator stops new calls by ending every wrapper or activating a policy that denies; a call that was already sent is not recalled. |
| An erase command | The format allows an action to be erased, but no command does it, and 0.x is not for arguments under an erasure duty. |
| A ledger shared across hosts | Limits, single use of approvals and at-most-once sending hold for wrappers that share one ledger on one host. |

## How this relates to earlier decisions

- **[ADR-0001](./0001-integrity-chained-log-not-managed-store.md)** rejected a managed audit store for users, and that stands.
  The ledger is enforcement state for the package itself: limits, approvals and at-most-once sending need a durable, transactional place.
  It has no query API, and the trail is exported as JSON Lines for whatever store the operator runs.
- **[ADR-0002](./0002-proxy-options-array-response-processing-order.md)** defines the order of user middleware arrays.
  This package has no user-ordered array: the steps have one fixed order, so an ordering mistake cannot weaken a control.
- **[ADR-0017](./0017-policy-engine-contract.md)** keeps policy evaluation pure and synchronous, and that holds here too.
  Waiting for a person is not evaluation: the policy returns `ask`, and the hold is a separate step.
  The totals and open outcomes that limits and friction need are read from the ledger first and passed in.

## Invariants and the tests that will prove them

The full wording is in the design document, section "Invariants", and the cases A1 to A18 and criteria are in its test strategy.
Paths are planned locations under `packages/hold/`.

| Invariant | Short form | Proof | Planned location |
|---|---|---|---|
| R1 | No `change` call is sent without a durable, sealed intent record | A18, P5, and an upstream that reads the ledger when it is called | `evidence/crash/`, `src/__tests__/` (wrap) |
| R2 | A committed action is sent at most once, and an approval is used by at most one action | A1, A4, A18 | `evidence/cases/approval/`, `evidence/cases/limits/`, `evidence/crash/` |
| R3 | What is sent is what was decided, shown and recorded | A2, A15, and a property test over generated arguments | `evidence/cases/approval/`, `src/__tests__/` (commit) |
| R4 | Every gate holds at commit | A3, A9, A10, A11 | `evidence/cases/limits/`, `evidence/cases/approval/` |
| R5 | A limit is never passed, and a reservation is released only by `failed`, `not-sent` or a `failed` resolution | A3, A4, A6, A14 | `evidence/cases/limits/`, `evidence/cases/outcomes/` |
| R6 | An action on a `change` tool that has any record ends in exactly one terminal record | A5, A18, and unit tests of late answers and conflicts | `evidence/cases/outcomes/`, `evidence/crash/`, `src/__tests__/` (recovery) |
| R7 | Untrusted input never moves a decision towards `allow` | A17, and a property test of `combine` | `evidence/cases/outcomes/`, `src/__tests__/` (policy) |
| R8 | Reads and recovery tools are not blocked by unknown outcomes, pending holds or the pending cap | A8, A16 | `evidence/cases/outcomes/`, `evidence/cases/approval/` |
| R9 | A verifier with the public key and an outside checkpoint detects changes up to that checkpoint | The tamper matrix, P6 | `src/__tests__/tamper.test.ts` |
| R10 | Each approval names its approver and channel, and the client never learns the mechanism | A12, A13, P8 | `evidence/cases/approval/` |
| R11 | Observe mode changes neither which calls reach the upstream nor their arguments | P4 | every case under `evidence/cases/`, observe arm |

## Considered Options

- **Keep the session as the unit and add approvals to it.** Rejected: a reconnect would reset every budget and orphan every approval.
- **Build this into `mcpose` as a new major.** Rejected: it would raise the Node floor and the SDK major for users who do not want a hold, before anyone has shown that they do.
- **Put it into `@mcpose/policy`.** Rejected: that package evaluates a pure function per session, and a hold needs durable state and I/O.
- **One digest for repeats and approvals.** Rejected: it has to be stable for the first job and sensitive for the second.
- **Let an approval override a limit or a denial.** Rejected: an approval would become a way to relax a decision, and the approver sees one call, not the running total.
- **Send the held call as soon as it is approved.** Rejected: an effect with no waiting client leads to a lost result and then to a retry.
- **Let the client relay the approval.** Deferred: the agent side would vouch for its own yes; the channel name `client-relayed` is reserved.
- **Allow only the local command, with no endpoint.** Rejected: the agent often runs as the same user, so it could not support a claim about a second person.
- **Treat an error or a timeout as `failed`.** Rejected: it releases a limit and invites a retry of a call that may have taken effect.
- **Block a repeat outright, or ignore it.** Rejected: a block stops legitimate second calls, and ignoring it turns one lost answer into two effects.
- **An open default with a list of blocked tools.** Rejected: a tool added by the server would be callable before anyone looked at it.
- **Record on a best-effort basis, as `@mcpose/audit` does.** Rejected here: a missing intent would make a sent call invisible after a crash; the cost is that a full disk stops changing calls.

## Consequences

- An operator has to open tools before `enforce` is useful, and observe mode with a drafted policy is the intended path there.
- The package has a component that can stop calls when it fails, so its crash behaviour is tested before its claims are made.
- Two measurements are still open.
  This ADR assumes that identical retry works for enough clients ([#331](https://github.com/amir-gorji/mcpose/issues/331)) and that a `node:sqlite` ledger survives a kill ([#332](https://github.com/amir-gorji/mcpose/issues/332)); another outcome amends the hold protocol, the default wait, the Node floor or the store.
- The record format is a separate decision: [ADR-0026](./0026-the-hold-trail-two-chains-a-seal-per-commit-and-commitments.md).
- Whether any of this moves into the main packages is decided after the gate in `VISION.md`.
