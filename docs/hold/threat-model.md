# Threat model of @mcpose/hold

This page says whom the package trusts, what it defends against, and where that ends.
It is for people who decide whether the package fits their case.
The [claims](./claims.md) say which test is behind each defence, and the [known misses](./known-misses.md) are checked by tests too.

An AI agent uses a **client** to call the tools of a **server**.
`mcpose-hold wrap`, the **wrapper**, stands between the two, and an **approver** answers the calls that it holds.

## Who is trusted

- **Trusted:** the wrapper process, the policy file, the ledger, the keys, the operator who owns them, and the approvers.
- **Not trusted:** the client and the model behind it, all arguments, all results, and what a server says about itself and its tools.
- **Relied on, and not checked:** that the server does what it was sent, and that it reports the outcome truthfully.

## What it defends against

- A model that was misled, for example by text in a tool result, into a call that it should not make.
- A client that retries, rewords, splits, races or replays calls.
  A reworded call is only recognised where the policy names the fields that matter.
- A server whose answer is lost, comes late, or is an error after the effect.
- A policy or a tool definition that changes while an approval waits.
- Somebody who changes, removes, inserts or moves records and does not have the signing key, up to the newest checkpoint that was kept outside.

## Where it ends

### Around the wrapper

- **A path around the wrapper.**
  An agent that holds the credential of the server, or has its own way to reach it, is not governed, and the trail shows nothing.
  Give the credential to the wrapper only.
- **Tools only.**
  Prompts, resources, sampling, elicitation and roots are not passed on, so they are neither governed nor available.

### On the same machine

- **The same operating-system user.**
  When the agent can run commands as the user that owns the state directory, it can read the keys, change the files, write the ledger, and run the commands that approve and resolve.
  The policy can refuse approvals by the local command, and that does not stop a program that writes the files directly.
  On such a machine an approval guards against a model that was misled, and not against a hostile program.
  Another user for the wrapper makes it a boundary: the README has [the recipe](../../packages/hold/README.md#keep-the-agent-away-from-the-approval).
- **The token of the approver.**
  The trail says that somebody presented the token.
  Whoever can read the token file is that approver.
- **The port of the endpoint.**
  A client cannot tell who listens on a port of this machine.
  While the approval endpoint is down, another local program can take its port and read the token of whoever connects.
  A port below 1024, which ordinary users cannot take on most systems, prevents that.

### Time

- **The clock.**
  Holds, deadlines and limits go by the clock of this host.
  A clock that is ahead ends the window of a limit early, and so frees it early.
  A clock that is behind frees nothing early, and lets an approval live longer, which still sends one call at most.
- **The send deadline over HTTP.**
  A call is sent within 2 seconds of its intent, or not at all, as far as the wrapper can tell.
  Over HTTP the request is handed over in that time, and when a new connection is slow to open it can leave a little later.
  The wrapper never sends it a second time.

### People

- **An `ask` without an approver.**
  When the policy lists nobody who can answer, a held call can only expire.
  A rule with such an `ask` does not load, but the built-in rules for repeats and unknown outcomes can ask too.
- **The approver.**
  The trail shows that what was sent is what was approved, and not that the approval was wise.
  Many holds can wear an approver down, and the cap on pending holds only bounds that.
- **The operator.**
  Whoever has the signing key and the ledger can write another history.
  A checkpoint that was copied to a place out of their reach shows it.
- **The declaration.**
  A tool that is wrongly declared as a `read` is recorded only after it returned, and a repeat of it is not noticed.

### The records

- **Payloads in clear.**
  Arguments and results are in clear in the ledger file, and there is no command to erase them.
  Protect the file and its copies, and do not use 0.x where you have a duty to erase what the arguments contain.
- **The end of the trail.**
  The removal of the newest records cannot be detected after the newest checkpoint that was kept outside.
- **An older copy.**
  An older copy of the ledger that is put back verifies, and it brings back the limits and approvals of that time.
  Only a checkpoint outside shows it.
- **The state beside the trail.**
  Somebody who can write the ledger file can change the total of a limit directly, because the chains cover the records and not the state.
- **What the client really wrote.**
  The wrapper sees the message after it was parsed, so repeated keys and lost digits in the client's JSON are invisible.

### Not tested

- **Loss of power.**
  The ledger asks the system to flush each commit to the disk, and the tests kill processes, not machines.
- **More than one host, and network disks.**
  Neither is supported: limits and holds live in one file on one machine.
- **Systems other than Linux.**
- **Live models.**
  How a model behaves when its call is held is [not measured yet](./clients.md).
