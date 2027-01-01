# Where mcpose is going

Ask first.
Prove it after.

## What mcpose is becoming

mcpose began as a proxy between an MCP client and an MCP server.
It applies middleware to what passes through: identity, policy, consent, redaction, and an audit trail that fails verification after an edit.
That is a model of connections and sessions.

The people who run agents do not lose sleep over a connection.
They worry about an action: a tool call that deletes, pays, sends or changes something, made by a program that nobody is watching at that moment.

mcpose is becoming the layer that governs those actions.

- A risky tool call is held until a person you named says yes to that call, with those arguments.
- What an agent may do adds up across calls, processes and restarts, against a limit that does not reset when the agent reconnects.
- A call that has been committed is sent at most once.
  When its answer is lost, mcpose records that the outcome is unknown and makes a repeat wait for a person.
- A call that changes something is recorded before it is sent and again after, in an audit trail that someone outside your team can check offline with a public key.

Control and evidence are one mechanism here, not two features.
The record that makes a hold enforceable after a restart is the same record an auditor reads.
mcpose has always described itself in terms of audit, policy and control.
This direction is how it earns those words for actions, and not only for sessions.

## Who it is for

The first user is a team that runs unattended TypeScript agents against MCP servers it does not own.
Nobody is at a keyboard when the agent decides to close the account or delete the volume.
That team needs three things it cannot easily build well:

- a yes from a second person, through a channel the agent cannot reach;
- a cap that survives a reconnect, a retry and a restart;
- a record it can hand to someone else, who can check it with a public key and a checkpoint they keep themselves.

A person at a desktop client is not the first user, because the client already asks them.
An organization that wants a hosted gateway with a console is not the first user either.

The first release wraps one server over stdio on one host.
That is the place to try mcpose in minutes, and it is not the whole claim.
The claim grows only as fast as the tests behind it.

## Principles that settle arguments

When two good ideas conflict, these decide.

1. **Claim only what is enforced and tested.**
   Every sentence about protection maps to a test that counts effects at the upstream, with the control on and off, beside a legitimate use that must still work.
   What mcpose does not stop is published next to what it does.
2. **Decide on what will be sent.**
   The decision, the approval and the record all bind to the request that is forwarded.
   Nothing rewrites a call after it was decided.
3. **Record before the effect.**
   A call that changes something is not sent until its intent is durably written.
   If the record cannot be written, the call does not go.
4. **Say unknown when it is unknown.**
   An error or a timeout is not proof that nothing happened.
   mcpose does not turn a lost answer into a failure, and it does not release a limit because of what an upstream wrote in a message.
5. **Nothing relaxes.**
   Decisions from several sources combine so that the most restrictive wins.
   Text from a model, a client or a server is data, and it can never loosen a decision.
6. **A yes must come from someone who is not the agent.**
   The trail records who approved and through which channel, and a weaker channel is named as weaker.
7. **Every block has a way out.**
   Each hold, limit and unknown outcome says who can clear it and how.
   Reads and the tools you mark as recovery are never held up by an unknown outcome or by a hold that waits.
8. **An outsider can check it.**
   Verification works offline with a public key, and its result says what it does not cover.
9. **Small enough for one maintainer.**
   No service to run, no model in the decision path, and no new run-time dependency without a reason.
   A few lines of code beat a new moving part.
10. **Closed until opened.**
    A policy lists the tools that are open.
    Once the policy is enforced, a tool nobody listed, or one the server added last night, is not offered and not called, unless you chose to be asked about such tools.
    A list of what to block is always one tool behind.

## The trust boundary

mcpose trusts the operator, the policy file, the approvers the operator names, the host it runs on, and its own keys.

It does not trust the model, the text a client sends, or what an upstream says about itself: tool descriptions, annotations, results and error messages.

The boundary has honest limits.

- mcpose governs the calls that pass through it.
  An agent that holds the upstream credential and can make its own network requests has a path around it.
  Keep the credential with mcpose, and out of the agent's reach.
- On a machine where the agent runs as the same operating-system user as mcpose, a hold guards against a model that was misled.
  It does not guard against a hostile program, which can read the same files and run the same commands.
  Real separation means another user or another host.
- The trail shows what passed through mcpose.
  It cannot show what went around it.
- An upstream that reports success without acting, or acts differently from what it was sent, is outside what mcpose can see.
- Changes to the trail are detected up to the newest checkpoint that the reader holds outside the ledger, in a place that whoever writes the ledger cannot change.

## What mcpose will not do

- It will not become a hosted service, a console or a policy language.
- It will not put a model in the decision path, or try to tell from the text whether a model was manipulated.
  It limits what a misled model can do.
- It will not call anything compliant.
  The trail is evidence for a control, and the deployer still owns the control.
- It will not collect telemetry.
- It will not promise that a call runs once and only once, or claim to see calls that never reached it.
- It will not be an identity provider or a payment system.
- It will not break the published packages quietly.
  The 3.x line keeps receiving fixes, audit format v2 stays verifiable, and any later format change is one rotation with a written migration path.

## Stages, and the gate between them

**Stage 0: measure, and settle on paper.**
Two short measurements come before any engine code: how real MCP clients and models treat a held call, and how the ledger behaves when a process is killed.
The [design](./docs/hold/design.md), the record format and the pass criteria are written down before the first result exists.
In parallel, the 3.x line gets hardening, documentation that claims only what is tested, a first example that makes real calls, and a stated position on the newest protocol revision.

**Stage 1: a small experimental package.**
The hold ships as a new 0.x package, `@mcpose/hold`, beside today's packages.
It covers one wrapper, one host, and tools only.
It starts in observe mode, which records and holds nothing, so the first thing it gives you is a report of what your agent did and what a rule would have held.
The published packages and audit format v2 are not touched.

Development of `@mcpose/hold` is paused since January 1, 2027, after its first release.
The package stays published, and the 3.x packages are not part of this pause.

**The gate.**
Before the hold is developed further, three people the maintainer does not know must run it against a real server, and at least one must turn on a hold.
The gate has no date while the work is paused: it is counted when the work resumes.
There is no telemetry, so this is counted only from run cards that people choose to post.
A run card holds counts and versions, and nothing that identifies a deployment.
Downloads and stars are not counted.

**Above the gate.**
The hold becomes the centre of mcpose.
The order of the next work comes from what those users asked for: a served mode with an identity on every request, the controls that were left out, a ledger for more than one host.
A new major follows, with a migration path for users of 3.x.

**Below the gate.**
mcpose steps back to the independent check.
The trail format, the offline verifier and the effect-counting test kit were built first because they stand on their own, in front of or beside any MCP proxy.
The hold is frozen, and the README says so.

Either way the result and the decision are written down in public, and the 3.x line stays maintained.