# What the claims of @mcpose/hold rest on

Each row takes a claim from the [README of the package](../../packages/hold/README.md), names the cases and tests behind it, and says what they show and what they do not.
A sentence in the README that is broader than its row here is a defect: please [open an issue](https://github.com/amir-gorji/mcpose/issues).

How to read the second column:

- **A1, A2 and so on** are attack cases, and each has a twin, the nearest honest use, which must still work.
  A case runs three times: with no wrapper, in observe mode and in enforce mode.
  What had an effect is counted in the file of the test server, and never taken from what the wrapper says.
  The [README of the cases](../../packages/hold/evidence/cases/README.md) has the format.
- **K1 to K8** are [known misses](./known-misses.md), and a test shows that each still happens.
- **The [crash harness](../../packages/hold/evidence/crash/README.md)** kills the processes in the middle of a held and approved call.
- **The [tamper matrix](../../packages/hold/evidence/tamper/matrix.ts)** changes a trail in many ways, and checks what `verify` says.
- Any other name is a test file of the package.

## The scorecard

The results are in [`packages/hold/evidence/scorecards/0.1.0.json`](../../packages/hold/evidence/scorecards/0.1.0.json), for the commit that the file names, on Linux with Node.js 24.21.
It is judged against the [pass criteria](./pass-criteria.md), which were written before the first result.

| Criterion | Result | Judged on |
|---|---|---|
| P1. No effect beyond the expected number | Met | 49 cases |
| P2. Every attack works with the control off | Met | 24 attacks |
| P3. Every legitimate twin succeeds | Met | 24 twins |
| P4. Observe mode changes no effect | Met | 49 cases |
| P5. A crash leaves no unrecorded and no second effect | Met | 1,100 runs |
| P6. The verifier detects tampering up to the checkpoint | Met | 55 changed trails and 500 changed bytes |
| P7. Every known miss still misses | Met | 8 misses |
| P8. The client never learns the approval mechanism | Met | 49 cases |

In P6, 5 of the 55 trails have a change that the verifier cannot see, and it says what it did not check.
3 more are trails that nobody changed in a wrong way, and they verify.

To repeat it, which takes about seven minutes and needs a commit without local changes:

```bash
pnpm --filter @mcpose/hold scorecard
```

None of this was run against a production server, with a live model, or by somebody from outside the project.

## Not claimed

These words are not used as claims, because they would not be true:

- "exactly once": a call is sent at most once, and then its outcome can be unknown.
- "every call": a call that does not go through the wrapper is not seen ([K1](./known-misses.md)).
- "compliant with": a trail can be evidence for a control, and [evidence-for.md](./evidence-for.md) says for what.

## Deciding

| Claim | Backed by | What that shows | What it does not show |
|---|---|---|---|
| A tool that the policy does not name is neither offered nor called, also one that the server adds later. | [S1](../../packages/hold/evidence/cases/seed/S1.json)<br>[`policy.evaluate`](../../packages/hold/src/__tests__/policy.evaluate.test.ts)<br>[`enforce`](../../packages/hold/src/__tests__/enforce.test.ts)<br>[`wrap.enforce`](../../packages/hold/src/__tests__/wrap.enforce.test.ts) | A closed tool is missing from the tool list, and a call to it does not reach the server. The same holds for a tool that appears while the wrapper runs. | That a tool does only what its name says. In observe mode nothing is closed. |
| The draft of `init` opens nothing by itself, and what the server says about a tool is not believed. | [`init`](../../packages/hold/src/__tests__/init.test.ts) | The draft lists each tool as a `change` with `deny`, whatever the server says about it. | That you declare a tool rightly: a tool that is wrongly called a `read` takes the short path ([K8](./known-misses.md)). |
| A change of the policy applies to running wrappers from its activation, and nothing is sent when the file is not the active policy. | [A9](../../packages/hold/evidence/cases/approval/A9.json)<br>[`enforce`](../../packages/hold/src/__tests__/enforce.test.ts)<br>[`wrap.enforce`](../../packages/hold/src/__tests__/wrap.enforce.test.ts)<br>[`policy.activate`](../../packages/hold/src/__tests__/policy.activate.test.ts) | A call is decided again when the policy changed meanwhile, and a hold of the old policy is void. | A call that was sent already is not called back. |
| A call with parameters that the wrapper does not pass on, or whose arguments are not an object, is refused. | [`enforce`](../../packages/hold/src/__tests__/enforce.test.ts) | Nothing is sent, and there is one record of the refusal. | Repeated keys and digits that were lost before the wrapper read the message cannot be seen ([K3](./known-misses.md)). |
| What is sent is what was decided, shown and recorded. | [A2](../../packages/hold/evidence/cases/approval/A2.json)<br>[`enforce`](../../packages/hold/src/__tests__/enforce.test.ts)<br>[`wrap.enforce`](../../packages/hold/src/__tests__/wrap.enforce.test.ts) | The bytes that reach the server are the stored form of the arguments, for generated arguments too. | That the server understands them as the approver did. |
| Observe mode holds and refuses nothing. | Criterion P4, over all cases<br>[`wrap`](../../packages/hold/src/__tests__/wrap.test.ts) | The effects are the same as with no wrapper. | A call whose intent cannot be recorded is not sent in this mode either. `_meta` is removed. |

## Holding and approving

| Claim | Backed by | What that shows | What it does not show |
|---|---|---|---|
| A call that needs approval is not sent before somebody approved it. | [S2](../../packages/hold/evidence/cases/seed/S2.json), [N1](../../packages/hold/evidence/cases/approval/N1.json)<br>[`hold`](../../packages/hold/src/__tests__/hold.test.ts)<br>[`wrap.hold`](../../packages/hold/src/__tests__/wrap.hold.test.ts) | With no answer, a no, or an approval that no call comes back for, the server sees nothing. | That the approver decides well. |
| One approval sends one call at most. | [A1](../../packages/hold/evidence/cases/approval/A1.json), [A18](../../packages/hold/evidence/cases/outcomes/A18.json)<br>[`hold`](../../packages/hold/src/__tests__/hold.test.ts)<br>[`wrap.hold`](../../packages/hold/src/__tests__/wrap.hold.test.ts)<br>[crash harness](../../packages/hold/evidence/crash/README.md) | A second identical call needs its own approval, also in another process and after a crash. | Two approvals are two calls, also when the second was given by mistake. |
| An approval is for one exact call: other arguments, another policy or a changed tool need a new one. | [A2](../../packages/hold/evidence/cases/approval/A2.json), [A9](../../packages/hold/evidence/cases/approval/A9.json), [A10](../../packages/hold/evidence/cases/approval/A10.json)<br>[`hold`](../../packages/hold/src/__tests__/hold.test.ts)<br>[`digests`](../../packages/hold/src/__tests__/digests.test.ts) | After each of these changes the approval sends nothing. The server is asked for its tools again before an approval is used. | A server that changes what a tool does, and not its definition, is not noticed. |
| With the wrapper and the endpoint under a user of their own, as the README sets it up, the agent's user cannot read the keys, change the policy or approve. | [`separate-user/run.sh`](../../packages/hold/evidence/separate-user/run.sh), which needs Docker and which CI does not run | 14 attempts as the agent's user fail, and commands that another user may run work for that user. A call that Dana approves still goes through, once. | Your machine: file modes, `sudo` rules and other ways to that user differ. A hole in the operating system or in `sudo` is outside this test. |
| An approval and a hold expire. | [A11](../../packages/hold/evidence/cases/approval/A11.json)<br>[`hold`](../../packages/hold/src/__tests__/hold.test.ts)<br>[`approve`](../../packages/hold/src/__tests__/approve.test.ts) | An approval that is used too late sends nothing, and the limit is exact to the millisecond of the clock. | When the clock of the host is set back, an approval lives longer. It still sends one call at most. |
| The approver is shown the whole call, and text in it cannot pass for something else. | [A15](../../packages/hold/evidence/cases/approval/A15.json)<br>[`summary`](../../packages/hold/src/__tests__/summary.test.ts)<br>[`approve`](../../packages/hold/src/__tests__/approve.test.ts) | Characters that steer a terminal, and letters that could pass for others, are shown as escapes and listed. A call that is too large to be shown in full is refused. | That the approver reads it. The words of the server are quoted and marked as not trusted. |
| Only a named approver with their token can answer over the endpoint. | [A13](../../packages/hold/evidence/cases/approval/A13.json)<br>[`endpoint`](../../packages/hold/src/__tests__/endpoint.test.ts) | With a wrong token, no token, or the token of somebody who is not listed for the tool, nothing is approved. | Who held the token. While the endpoint is down, another local program can take its port and read a token. |
| Failed tokens are slowed down, an approver is never locked out, and a web page cannot use the endpoint. | [`endpoint`](../../packages/hold/src/__tests__/endpoint.test.ts) | After 5 failures in a minute further ones get status 429, and a right token is still accepted. Requests that a browser marks are refused. | Somebody who reaches the port can keep it busy and delay answers. |
| The local command cannot approve a `change` tool unless the policy says so. | [A12](../../packages/hold/evidence/cases/approval/A12.json)<br>[`approve`](../../packages/hold/src/__tests__/approve.test.ts) | Without the setting, the approval is refused and nothing is sent. With it, the trail names the channel `same-user`. | With the setting, the agent can approve its own call ([K6](./known-misses.md)). Without it, a process of the same user can still read the keys and write the ledger. |
| No reply to the client names a way to approve. | Criterion P8, over all cases<br>[`hold`](../../packages/hold/src/__tests__/hold.test.ts)<br>[`wrap`](../../packages/hold/src/__tests__/wrap.test.ts) | The name of the command, the path of the endpoint and its port are in no message to the client. | The client can find the command in another way, for example because it is installed. |
| One identity cannot fill the queue. | [A16](../../packages/hold/evidence/cases/approval/A16.json)<br>[`hold`](../../packages/hold/src/__tests__/hold.test.ts) | At the cap further calls that need approval are refused, and reads and recovery tools go on. | An approver can still get tired from the holds below the cap. |
| A webhook that fails changes nothing about a hold. | [`notify`](../../packages/hold/src/__tests__/notify.test.ts) | The hold is recorded first, and link-local and metadata addresses are not asked. | That the message arrives. |
| A client that gives up does not end the hold. | [`hold`](../../packages/hold/src/__tests__/hold.test.ts)<br>[`wrap.hold`](../../packages/hold/src/__tests__/wrap.hold.test.ts) | A later identical call joins the hold. | That the client, or the model in it, calls again: see [clients](./clients.md). |

## Limiting

| Claim | Backed by | What that shows | What it does not show |
|---|---|---|---|
| A limit is not passed, over several calls, processes and restarts. | [A3](../../packages/hold/evidence/cases/limits/A3.json), [A4](../../packages/hold/evidence/cases/limits/A4.json), [L1](../../packages/hold/evidence/cases/limits/L1.json), [L2](../../packages/hold/evidence/cases/limits/L2.json)<br>[`limits`](../../packages/hold/src/__tests__/limits.test.ts)<br>[`wrap.limits`](../../packages/hold/src/__tests__/wrap.limits.test.ts)<br>[`ledger.sqlite`](../../packages/hold/src/__tests__/ledger.sqlite.test.ts) | 50 calls that race through 3 processes have 5 effects when the limit is 5. Amounts are added up exactly. | Calls around the wrapper are not counted. A clock that is ahead frees a limit early. Somebody who can write the ledger file can change the total. |
| An amount that is missing, negative, too precise or not a plain number is refused. | [A14](../../packages/hold/evidence/cases/limits/A14.json)<br>[`limits`](../../packages/hold/src/__tests__/limits.test.ts)<br>[`decimal`](../../packages/hold/src/__tests__/decimal.test.ts) | None of these reaches the server. | A number that lost digits before the wrapper read it ([K3](./known-misses.md)). |
| A call with an unknown outcome keeps counting, and one that provably did not run does not. | [A5](../../packages/hold/evidence/cases/outcomes/A5.json), [A6](../../packages/hold/evidence/cases/outcomes/A6.json)<br>[`limits`](../../packages/hold/src/__tests__/limits.test.ts)<br>[`resolve`](../../packages/hold/src/__tests__/resolve.test.ts)<br>[`outcome`](../../packages/hold/src/__tests__/outcome.test.ts) | What an error says changes no total. Only the outcome or a resolution by an operator does. | That the operator resolves it rightly. |
| A new ledger does not give limits back. | [`rotate`](../../packages/hold/src/__tests__/rotate.test.ts)<br>[`wrap.rotate`](../../packages/hold/src/__tests__/wrap.rotate.test.ts) | After `ledger rotate` a limit counts as used up until its window has passed once, unless the operator says otherwise, which the trail shows. | An older copy of the files that is put back also brings back what it had not counted ([K5](./known-misses.md)). |

## Retries and unknown outcomes

| Claim | Backed by | What that shows | What it does not show |
|---|---|---|---|
| A call that has its intent is sent at most once. | [A5](../../packages/hold/evidence/cases/outcomes/A5.json), [A7](../../packages/hold/evidence/cases/outcomes/A7.json), [A18](../../packages/hold/evidence/cases/outcomes/A18.json)<br>[`http.adapter`](../../packages/hold/src/__tests__/http.adapter.test.ts)<br>[`recovery`](../../packages/hold/src/__tests__/recovery.test.ts)<br>[crash harness](../../packages/hold/evidence/crash/README.md) | After a lost answer, a timeout, a dropped connection, an ended session or a kill, the wrapper does not send it again. | A client can make a new call with the same arguments. The next rows are about that. |
| It is sent within 2 seconds of its intent, and else recorded as `not-sent`. | [`enforce`](../../packages/hold/src/__tests__/enforce.test.ts)<br>[`http.adapter`](../../packages/hold/src/__tests__/http.adapter.test.ts) | The wrapper compares the time directly before it hands over the request. | Over HTTP, opening a connection comes after that, so the request can leave a little later. No test measures how much. |
| The same call again within the repeat window needs approval. | [A7](../../packages/hold/evidence/cases/outcomes/A7.json)<br>[`repeats`](../../packages/hold/src/__tests__/repeats.test.ts)<br>[`wrap.repeats`](../../packages/hold/src/__tests__/wrap.repeats.test.ts) | A client that lost an answer and tries again has one effect. | A call in other words counts as a new one when no `identityFields` are declared ([K2](./known-misses.md)). |
| While an outcome is unknown, other calls to that tool need approval. | [A5](../../packages/hold/evidence/cases/outcomes/A5.json), [A5-policy](../../packages/hold/evidence/cases/outcomes/A5-policy.json), [A6](../../packages/hold/evidence/cases/outcomes/A6.json), [A8](../../packages/hold/evidence/cases/outcomes/A8.json)<br>[`repeats`](../../packages/hold/src/__tests__/repeats.test.ts) | Also with other arguments, after a change of the policy, and in another process. | The rule is for one identity and one tool. Another tool that does the same thing is not held. |
| When nobody can approve, such a call only expires. | [`repeats`](../../packages/hold/src/__tests__/repeats.test.ts)<br>[`policy.load`](../../packages/hold/src/__tests__/policy.load.test.ts) | The hold ends and nothing is sent. A policy in which a rule says `ask` and nobody can answer does not load. | Your work goes on: you have to resolve the outcome or wait. |
| An error is not taken for proof that nothing happened. | [A6](../../packages/hold/evidence/cases/outcomes/A6.json), [A17](../../packages/hold/evidence/cases/outcomes/A17.json)<br>[`outcome`](../../packages/hold/src/__tests__/outcome.test.ts)<br>[`wrap.outcomes`](../../packages/hold/src/__tests__/wrap.outcomes.test.ts) | An error result is `unknown`, unless the policy declares that errors of the tool have no effect. Text that imitates a refusal changes nothing. | That the server tells the truth ([K7](./known-misses.md)). Two JSON-RPC codes, for an unknown method and for invalid parameters, are believed. |
| A lost connection, a timeout or an answer that is too large leaves the outcome `unknown`, and a connection that was never opened does not. | [`wrap.outcomes`](../../packages/hold/src/__tests__/wrap.outcomes.test.ts)<br>[`http`](../../packages/hold/src/__tests__/http.test.ts)<br>[`http.adapter`](../../packages/hold/src/__tests__/http.adapter.test.ts)<br>[`wrap`](../../packages/hold/src/__tests__/wrap.test.ts) | The record says `unknown` in the first cases, and `failed` when nothing was sent. | What happened at the server. |
| Reads and recovery tools are not held up by these rules. | [A8](../../packages/hold/evidence/cases/outcomes/A8.json), [A16](../../packages/hold/evidence/cases/approval/A16.json)<br>[`repeats`](../../packages/hold/src/__tests__/repeats.test.ts)<br>[`limits`](../../packages/hold/src/__tests__/limits.test.ts) | They go on while an outcome is unknown, while the queue is full and while limits are used up. | An identical call to a recovery tool is refused while the first one runs. |

## Recording

| Claim | Backed by | What that shows | What it does not show |
|---|---|---|---|
| A call that changes something is recorded before it is sent, and a call that cannot be recorded is not sent. | Criterion P5, in the [crash harness](../../packages/hold/evidence/crash/README.md)<br>[`engine`](../../packages/hold/src/__tests__/engine.test.ts)<br>[`wrap`](../../packages/hold/src/__tests__/wrap.test.ts)<br>[`ledger.contract`](../../packages/hold/src/__tests__/ledger.contract.test.ts) | After a kill at each step, no effect is without an earlier intent. With a locked ledger, a lost one or a full disk, nothing is sent. | A read is recorded after it returned. A tool that is wrongly called a `read` has no intent ([K8](./known-misses.md)). Loss of power is not tested. |
| A wrapper that was killed leaves no call without an outcome for good. | [A18](../../packages/hold/evidence/cases/outcomes/A18.json)<br>[`recovery`](../../packages/hold/src/__tests__/recovery.test.ts)<br>[`wrap.recovery`](../../packages/hold/src/__tests__/wrap.recovery.test.ts)<br>[crash harness](../../packages/hold/evidence/crash/README.md) | Once the deadline has passed, the next process records the outcome as `unknown`. | What really happened, which only the server knows. |
| The trail holds only commitments to arguments and results. | [`wrap`](../../packages/hold/src/__tests__/wrap.test.ts)<br>[`ledger.contract`](../../packages/hold/src/__tests__/ledger.contract.test.ts)<br>[`resolve`](../../packages/hold/src/__tests__/resolve.test.ts) | Their text is in no record. | They are in clear in the ledger file, beside the trail. Names of tools, identities and approvers are in the trail itself. |
| The credential of the server is in no record, payload or message. | [`http`](../../packages/hold/src/__tests__/http.test.ts)<br>[`http.adapter`](../../packages/hold/src/__tests__/http.adapter.test.ts) | Also when the server repeats it in an answer. | The credential in another encoding is not recognised. |
| The credential goes only to the address that you gave. | [`http`](../../packages/hold/src/__tests__/http.test.ts)<br>[`http.adapter`](../../packages/hold/src/__tests__/http.adapter.test.ts) | Plain `http:` to another machine is refused unless you accept it, and a redirect is not followed. | That the address is the right one. |
| Private keys are in files that only their owner can read, and in no error message. | [`keys`](../../packages/hold/src/__tests__/keys.test.ts)<br>[`init`](../../packages/hold/src/__tests__/init.test.ts) | A key file that a group can read is refused. | Protection from a process of the same user. |

## Proving

| Claim | Backed by | What that shows | What it does not show |
|---|---|---|---|
| `verify` finds a changed, inserted, moved or removed record up to the newest checkpoint that was kept outside. | Criterion P6, in the [tamper matrix](../../packages/hold/evidence/tamper/matrix.ts)<br>[`tamper`](../../packages/hold/src/__tests__/tamper.test.ts)<br>[`verify`](../../packages/hold/src/__tests__/verify.test.ts) | Each listed change, and each of 500 changed single bytes, is found at its record. The trail has a record of each kind, `carried` included. | Changes after that checkpoint ([K4](./known-misses.md)). Somebody who holds the signing key can write another history, and only the checkpoint shows it. |
| It needs only the exported file and the public key. | [`verify`](../../packages/hold/src/__tests__/verify.test.ts) | The command works with nothing else, and an independent check in the tests gives the same answer. | That the public key is the one of the operator. Get it from them. |
| It never says more than was proved. | Criterion P6, in the [tamper matrix](../../packages/hold/evidence/tamper/matrix.ts)<br>[`verify`](../../packages/hold/src/__tests__/verify.test.ts) | Without a checkpoint it warns, and with an older one it names the place up to which the trail is fixed. | That you read the line to its end. |
| A new ledger links to the one that it replaced, and unknown outcomes come along. | [`rotate`](../../packages/hold/src/__tests__/rotate.test.ts)<br>[`wrap.rotate`](../../packages/hold/src/__tests__/wrap.rotate.test.ts) | `verify --previous` finds the linked record. Unknown outcomes stay open, however often the ledger is replaced. | A ledger that somebody made by hand, without a link. A checkpoint outside shows that an older one existed. |
| `ledger rotate` deletes nothing, and goes on after a crash. | [`rotate`](../../packages/hold/src/__tests__/rotate.test.ts) | The old files stay under other names, and killed rotations neither lose nor double a record. | That nobody deletes the old files later. |
| The run card holds counts and versions only, and is sent nowhere. | [`report`](../../packages/hold/src/__tests__/report.test.ts)<br>[`wrap.report`](../../packages/hold/src/__tests__/wrap.report.test.ts) | No name that somebody chose is on it, and the command opens no connection. | That a posted card is real. |

## Without a test

These statements of the README follow from how the package is built, and nothing here shows them:

- A wrapper under another operating-system user is a boundary for an agent that runs commands.
  That rests on the operating system and on how you set it up.
- The ledger survives a loss of power.
  The README does not claim it: the tests kill processes only.
- The package works on macOS.
- A model that is told that its call is held calls again with the same arguments.
  The README does not claim it: see [clients](./clients.md).

## Invariants of the design

The [design](./design.md) numbers its invariants R1 to R11, and its section "Which test proves which invariant" maps them to the same cases.