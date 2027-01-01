# @mcpose/hold

**Experimental. It records tool calls, refuses the ones that a policy closes, and holds the ones that need approval.**

This package is unfinished: the `mcpose-hold` command can set up a state directory, wrap one MCP server, record its tool calls and enforce a policy on them, list, approve and deny held calls, check and activate a policy, report what happened, export a trail and verify one, and start a new ledger that links to the old one.
Read [what each way to approve does and does not prove](#approve-or-deny-a-held-call) before you rely on one.

## What it will do

`@mcpose/hold` will wrap one MCP server and govern the calls that change something.

- A policy, closed by default, lists the tools that are open and the ones that need a person's approval.
- A call that needs approval is held until someone approves exactly that call.
- Limits on quantities hold across restarts and across several wrapper processes.
- Every governed call is recorded in a tamper-evident trail before it is sent, and a call that cannot be recorded is not sent.

The work is tracked in [issue #325](https://github.com/amir-gorji/mcpose/issues/325).

## Requirements

- Node.js 22.13 or newer, because the package will use the built-in `node:sqlite` module.
  The other mcpose packages support Node.js 20.
- `@modelcontextprotocol/server` and `@modelcontextprotocol/client` `^2.6.0`, peer dependencies you install yourself.

Versions 0.x are experimental: anything may change between releases, the format of the trail included.

## Start

```bash
mcpose-hold init -- <server command>
mcpose-hold init --url <address of a server that runs already>
```

`init` starts the server once, asks it for its tools, and creates the state directory with keys, a ledger and a draft policy that is active at once.
It then prints what to do next: the configuration for your MCP client, and the commands to look at the trail and to change the policy.
No file has to be edited before the first call is recorded.

- The draft is in observe mode, so every call is let through.
  Set `"mode"` to `"enforce"` and activate the policy again, and only the tools that you opened are offered and called.
- It lists every tool as a `change` with the decision `deny`, whatever the server says about it.
  What the server says is quoted in the `note` of the tool, and nothing reads it: only you can say that a tool is a `read`.
- A tool with a name that a policy cannot hold, such as one with a `*`, is left out with a message, which also means `deny`.
- `--identity` and `--upstream` set the names that the records give to the agent and to the server.
  The defaults are `agent` and the name that the server gives itself.
- One state directory belongs to one server.
  For a second server, give `init` another directory with `--state`.
- `init` refuses a directory that already has keys, a ledger or a policy, and changes nothing there.
  When the server does not start, nothing is created.
- Relative paths in the server command are written in full in the printed configuration, because a client starts the server in a directory of its own choice.

## Wrap a server

Your MCP client starts this command in place of the server's own command:

```bash
mcpose-hold wrap -- <server command>
```

The wrapper starts the server as a child process and passes on its tools, and it records every tool call.
For a server that runs already, see [A server over HTTP](#a-server-over-http).
Clients of both SDK majors and of the older and newer protocol revisions work.

- **With `"mode": "observe"` every call is let through.**
  The record of a call says what the policy would have decided.
- **With `"mode": "enforce"` only open tools are offered and called.**
  See [Enforce a policy](#enforce-a-policy).
- A call to a tool that the policy allows as a `read` gets one record, after it returned.
- Every other call gets a sealed record of the intent before it is sent, and a record of the outcome after.
  A tool that the policy does not name counts as `change`.
- **A call that cannot be recorded is not sent**, and the client gets an error that says so.
  That is the case when another process keeps the ledger locked for 5 seconds, when free space is below 64 MiB, or when the tool name is longer than 256 characters or the arguments are nested more than 1000 levels deep.
- **A call that has its intent is sent within 2 seconds or not at all.**
  A wrapper that was paused in between records `not-sent`, and the client may call again.
- A client that gives up, disconnects or cancels does not cancel a call that has an intent.
  The wrapper waits for the answer, at most `defaults.upstreamTimeout`, and records it before it ends.
- **An error is not proof that nothing happened.**
  A call that ends in an error, a timeout or a lost connection is recorded as `unknown`, and the client is told not to repeat it.
  It is recorded as `failed` only when it was never sent, when the server answered with the JSON-RPC code for an unknown method or invalid parameters, or when the tool's rule says `"onReportedError": "no-effect"` and the result is an error.
- A wrapper that was killed leaves an intent without an outcome.
  Once its deadline has passed, which is `defaults.upstreamTimeout` plus 5 seconds after the intent, the next wrapper or policy activation on the same ledger records it as `unknown`.
  `resolve --list` does that too.
  Until then no other process touches it, so several wrappers can share one state directory.
- When the process of a server that the wrapper started ends, the wrapper ends too, so the client can start both again.
- Only tools are passed on: no prompts, resources, sampling, elicitation or roots.
  `_meta` is removed from requests and results, and progress notifications still arrive.
- A message from the server may have up to 10 MiB, the limit of the SDK over stdio.
  A call with a larger answer is recorded as `unknown`.
  Over stdio such an answer also ends the connection to the server, and over HTTP the wrapper goes on.

The policy must be the active one, and `wrap` exits with code 2 when it is not.
A server command is started one extra time at the beginning, for a moment, to find out which protocol revision it speaks.
It gets the same environment as the wrapper, without the `MCPOSE_HOLD_*` variables.

## Enforce a policy

With `"mode": "enforce"` a tool that the policy does not open is left out of the tool list, and a call to it is refused.
That includes a tool that the server adds while the wrapper runs.

| Rule in the reply and the trail | The call is refused because |
|---|---|
| `tools.<name>` or `defaults.undeclared` | The policy says `deny` |
| `limits.<name>` | The call would pass the limit, or its amount or scope cannot be read (see [Limits](#limits)) |
| `builtin.unknown-tool` | The server does not list the tool, or lists more than one with this name |
| `builtin.malformed` | The arguments are not a JSON object, or a call to a `change` tool carries `inputResponses` or `requestState` |
| `builtin.in-progress` | An identical call to a `change` tool has no outcome yet |
| `builtin.low-space` | Free space is below 64 MiB |
| `builtin.too-many-pending` | The identity has `approval.pendingPerIdentity` pending holds already, and the tool is not marked `recovery` |
| `builtin.unshowable` | The call needs approval, and its arguments are too large to be shown to an approver in full |

- Each refusal is one record with the rule, the digest of the policy and a commitment to the arguments.
- The policy and the tool's definition are checked again in the transaction that records the intent, and a call whose policy or tool changed is decided again.
- Another policy applies to running wrappers from the moment it is activated.
  When `policy.json` is not the active policy at that point, no call is sent until it is.
- What is sent is the value that was decided and recorded, with its keys in sorted order.

### Calls that need approval

A call to a tool whose decision is `ask` is held.
The wrapper records the hold and waits up to `defaults.holdWait`, 45 seconds by default, for an answer.

- When an approver says yes in time, the call is sent and the client gets the real result.
- When nobody has answered by then, the client gets an error that says the call is held and has not run.
  Calling the same tool again with the same arguments joins that hold.
- **Nothing is sent without a client request that carries the arguments.**
  An approval that arrives later is used by the next identical call, and without one it expires after `defaults.approvalTtl`, 15 minutes by default.
- **One approval sends one call at most**, and only that exact call: another argument, another policy or a changed definition of the tool needs a new approval.
  The server is asked for its tools again before an approval is used.
- A client that cancels, times out or disconnects does not end the hold.
- Set `holdWait` below the tool timeout of your client.
  Many clients give up after 60 seconds, and some after 30.
- A loop can read `_meta["mcpose/hold"]` in the reply: `status`, `holdId`, `retryAfterMs` and `expiresAt`.
- Expiry goes by the clock of this host.

### Approve or deny a held call

```bash
mcpose-hold holds
mcpose-hold approve H-7F3K-Q2MB-9XTD
mcpose-hold deny H-7F3K-Q2MB-9XTD
```

`approve` prints the call as it was recorded, with every argument in full, and asks whether to approve exactly that call.

- The text is compared with its commitment in the trail first, and one that was changed is not shown and cannot be approved.
- Characters that could steer a terminal or pass for others are shown as escapes, and listed under `flags`.
- `--yes` approves without the question, and lifts no rule.
- An approval sends nothing by itself.
  The call is sent when the client next asks, once.
- `deny --all` says no to every pending hold, and `--identity <name>` limits that to one agent.
- `holds` also lists approvals that no call has used yet.
  An approval cannot be taken back, except by activating another policy: change any `note` in it.
- The exit code is 1 when the answer was not recorded.

**The local command does not prove that a person approved.**
Any process that runs as the same operating-system user can run it, and an agent with a shell is such a process.
To let a person answer who is not the agent, use [the approval endpoint](#let-a-second-person-approve).
The trail therefore names the channel `same-user` and the approver `os:<user>`, and a tool declared `change` cannot be approved this way unless the policy says so:

```json
"approval": { "sameUser": "allow-agent-may-approve-itself" }
```

With that setting an approval guards against a model that was misled, and not against a program that wants to get around it.
Without it, such a process can still say no, which sends nothing.
A process of that user can also read the keys and write the ledger directly, with or without the setting, and no option of this package prevents that.

### Let a second person approve

An approver is a person or system with a token, and answers over a small HTTP endpoint that runs beside the wrappers.

```bash
(umask 077; mcpose-hold approver add dana > dana-token)   # shown once, only its hash is kept
mcpose-hold policy activate                               # voids pending holds
mcpose-hold approvals serve                               # http://127.0.0.1:7465
```

Dana then uses the same commands, with the token in a file that only Dana can read:

```bash
mcpose-hold holds --url http://127.0.0.1:7465 --token-file ~/.dana-token
mcpose-hold approve H-7F3K-Q2MB-9XTD --url http://127.0.0.1:7465 --token-file ~/.dana-token
```

The trail names the approver `dana` and the channel `separate-principal`.
That channel says that someone presented Dana's token, so it is worth as much as the place where the token is kept.

- An approver sees and answers only the calls that they may answer: those of tools whose rule lists them under `approvers`, and of tools whose rule lists nobody.
- A yes has to name the exact call that was shown, and a hold takes one answer, whoever is quicker.
- To take a token back, remove the approver from `policy.json` and activate the policy.
  Edits to the file count from their activation, also for a running endpoint.
- Only tokens from `approver add` are accepted, so do not write a hash of a word of your own into the policy.
- After 5 failed tokens in a minute from one address, further failures get status 429.
  A right token is always accepted, so nobody can lock an approver out by failing on purpose.
  Someone who can reach the port can still keep the endpoint busy, which delays answers and approves nothing.

| Request | Answer |
|---|---|
| `GET /v1/holds` | `{ "holds": [...] }`, the pending ones |
| `GET /v1/holds/<id>` | The same for one, with `summary` and `authorizationDigest` |
| `POST /v1/holds/<id>/approve` | Needs `{ "authorizationDigest": "..." }` from the summary that was shown |
| `POST /v1/holds/<id>/deny` | Needs a JSON object, which may be empty |

Every request needs `Authorization: Bearer <token>`, and a `POST` needs `Content-Type: application/json` and at most 16 KiB.
Status 403 stands for a hold that is not there and for one of somebody else, and 409 for one that has ended or for another call than was shown.

**Network.**
The endpoint listens on this machine only, and it has no TLS of its own.
Reach it from elsewhere through an SSH tunnel, a VPN or a reverse proxy that terminates TLS.

- When the proxy passes on its public name in the `Host` header, name it with `--allow-host`.
  Any other name is refused, and so is every request that a browser marks as coming from a page.
- `--listen` with an address that other machines can reach needs `--allow-insecure-listen` too.
- **A client cannot tell who listens on a port of this machine.**
  While the endpoint is not running, any local program can take the port and read the token of whoever connects.
  Where that matters, use a port below 1024, which on most systems an ordinary user cannot take.

### Keep the agent away from the approval

Nothing above helps when the agent runs as the user that owns the state directory: it can read the keys, change the policy, and write an approval into the ledger itself.
The same is true of a token file that the agent's user can read, for example because the agent runs in Dana's own session.
A real boundary needs separate operating-system users.

1. Create a user for the wrapper, here `holduser`, and a state directory that only it can enter.

   ```bash
   sudo useradd --system --shell /usr/sbin/nologin holduser
   sudo install -d -o holduser -g holduser -m 0700 /var/lib/mcpose-hold /var/lib/mcpose-hold/infra
   sudo -u holduser mcpose-hold init --state /var/lib/mcpose-hold/infra -- /usr/bin/infra-server
   ```

2. Let the agent's user, here `agent`, start exactly this wrapper as `holduser`, with `visudo`.
   Write the whole command, because a rule that ends in `*` would also allow `approve`, `policy activate` and any other server command.

   ```
   agent ALL=(holduser) NOPASSWD: /usr/local/bin/mcpose-hold wrap --state /var/lib/mcpose-hold/infra -- /usr/bin/infra-server
   ```

   In the configuration of the client, the command is `sudo` with the arguments `-n`, `-u`, `holduser` and then that same command line.

3. Run the endpoint as `holduser` too, as a service that restarts.

   ```bash
   sudo -u holduser mcpose-hold approvals serve --state /var/lib/mcpose-hold/infra
   ```

4. Create the token as `holduser`, hand it to Dana, and keep it in an account or on a machine that the agent does not use.

| Path | Owner | Mode |
|---|---|---|
| The state directory | `holduser` | 0700 |
| `keys/secret.key`, `keys/signing.pem`, `ledger.db`, `checkpoints.jsonl`, `policy.json` in it | `holduser` | 0600 |
| `mcpose-hold`, Node.js, the server command, and every directory above them | `root` | Not writable by `agent` |
| The token file of Dana | Dana's user | 0600 |

Group access does not work: a key file that a group can read is refused.
The agent's user must not be able to become `holduser`, `root` or Dana in another way, for example through `sudo` without a password or membership in the `docker` group.
Give the credential of the server to `holduser` only, or the agent can call the server without the wrapper.

### Be told about a held call

```json
"notify": { "webhook": "https://chat.example/hooks/...", "includeSummary": false }
```

When a hold opens, the wrapper posts `holdId`, `tool`, `identity` and `expiresAt` as JSON to that URL.

- With `"includeSummary": true` it also posts the summary, and with it every argument of the call.
- The call and its hold do not wait for the webhook, and nothing about them changes when it fails.
  It has 5 seconds, is tried once, and a failure is a line on standard error without the URL.
- A redirect is not followed, and link-local addresses and those of cloud metadata services are never asked, whatever name leads to them.
- The message is a hint and not proof of a hold.
  Look at the call with `holds` and `approve` before you answer.

### Limits

A limit adds up what the calls of its tools ask for, over all wrappers on one state directory and over restarts.

```json
"tools": {
  "credit_issue": { "effect": "change", "decision": "allow", "limits": ["credit-per-customer"] }
},
"limits": {
  "credit-per-customer": {
    "quantity": { "arg": "/amount", "unit": "EUR", "decimals": 2 },
    "scope": { "arg": "/customer" },
    "window": "24h",
    "max": "500.00",
    "askAbove": "200.00"
  }
}
```

- `quantity` is read from the arguments that are sent, or is `{ "count": true }` to count calls.
  Amounts are added up exactly.
  An amount that is missing, negative, has more decimals than declared, or is not a plain number is refused.
- `scope` is `{ "arg": ... }` for one total per value, or `{ "identity": true }`.
  Values are compared character by character: when the server takes `c1` and `C1` for one customer, add a second limit per identity.
- A call that would pass `max` is refused, also when it has an approval.
  The approval stays until it expires.
- A call that would pass `askAbove` needs approval.
- The quantity is reserved in the transaction that records the intent.
  It is released only when the call provably did not run, so a call with an unknown outcome keeps counting.
- The total belongs to the name of the limit.
  It goes on when you change the ceiling or the window, and it includes calls that were sent in observe mode.
- The wrapper writes to standard error which limit refused a call, and when the oldest call that counts leaves the window.
- Windows go by the clock of this host: a clock that is behind frees nothing early, and one that is ahead does.

### Repeats

A client that lost an answer often sends the call again, and nothing in the call says so.
Two more rules therefore ask for approval, also for a tool whose decision is `allow`:

| Rule | A call to a `change` tool needs approval |
|---|---|
| `builtin.unknown-open` | while a call to the same tool has an unknown outcome that nobody resolved |
| `builtin.repeat` | when the same call was sent within `defaults.repeatWindow`, 10 minutes by default, and did not fail |

- The approver reads which action it was, how it ended and when.
- **When the policy lists no approver and does not accept the local command, nobody can say yes, so such a call is refused in effect**: its hold expires.
  List an approver, resolve the unknown outcome, or wait for the window to pass.
- Two calls are the same when all their arguments are.
  List `identityFields` in the rule of a tool, such as `["/customer", "/amount"]`, to compare only those, so that other words in a comment do not make another call.
- `"repeatWindow": 0` turns the second rule off.
  Nothing turns the first one off.
- Reads, and tools marked `"recovery": true`, are never held up by these rules.

### Unknown outcomes

```bash
mcpose-hold resolve --list
mcpose-hold resolve <action> --succeeded --note "found in the server's own log"
mcpose-hold resolve <action> --failed --note "not there after 10 minutes"
```

A call without a clear answer stays `unknown`, and counts against its limits, until you record what happened.
Until then every call to that tool needs approval too.
The wrapper names the action on standard error.

- Look at the server first: nothing here can find out for you.
- `--failed` gives back what the call had reserved.
  It is refused until `defaults.settleAfter` has passed, 5 minutes by default, because a request can still wait at the server.
- An action is resolved once, and that cannot be changed.
- The note is stored beside the trail, and the trail holds only a commitment to it.
- The command writes to the ledger, so any process that can write the state directory can run it, an agent under your own user too.

## See what happened

```bash
mcpose-hold report
mcpose-hold report --since 24h
mcpose-hold report --json
```

`report` checks the trail and then adds it up:

- per tool, the calls, how they ended, the refusals, and the holds with what became of them;
- in observe mode, how many calls each rule would have asked about or refused;
- per limit, how much of the ceiling the busiest scopes have used, each shown by a tag that does not tell whom it is for;
- what is open, with the next step for each: unknown outcomes, pending holds, and limits that are 80% used or more.

Some details:

- `--since` counts the calls that began in that time, and what became of them later.
  Limits and open items are always those of this moment.
- A trail that does not verify gets no counts, and the exit code is 1.
- Limits are left out while `policy.json` is not the active policy.
- Like `resolve --list`, it first records the calls and holds whose time is up.

### Share a run card

mcpose has no telemetry, so the only way to learn that somebody uses this package is that they say so.

```
$ mcpose-hold report --share
mcpose-hold run card v1
package 0.1.0, node 22.14, ledger age 9 days, upstream real
mode enforce, tools declared 14 (3 change, 11 read), rules with ask 2, limits 1
calls 1,213 (311 changing), holds opened 9, approved 6 (6 separate-principal), declined 1, expired 2
refused 14, unknown open 0, resolved 1, settled by deadline 1
verify: VERIFIED up to seq 1564, as far as this file goes
```

The card holds counts and versions only: no names of tools, agents, rules or servers, no arguments and no addresses.
It is printed to your terminal and sent nowhere, and the command opens no network connection.
`upstream demo` stands for the test server of this repository, and the card says so when any wrapper on the ledger ran in front of it.

## A server over HTTP

```bash
API_AUTH="Bearer <token>" mcpose-hold wrap --url https://mcp.example.com/mcp --header-env Authorization=API_AUTH
mcpose-hold wrap --url https://mcp.example.com/mcp --header-file Authorization=/run/secrets/api-auth
```

`init` takes the same options.
The server has to speak streamable HTTP, in a protocol revision up to 2025-11-25 or in 2026-07-28.

**The wrapper governs only the calls that go through it.**
An agent process that holds the credential of the server, and can make requests of its own, has a path around the wrapper.
Give the credential to the wrapper only, and run the wrapper as another user when the agent can run commands or read files.

- `--header-env <header>=<variable>` reads the value from an environment variable, and `--header-file <header>=<file>` from a file with mode 0600 or 0400.
  Both can be repeated.
  The value is the whole header, so a bearer token starts with `Bearer `.
- A value is never taken from the command line, which other processes can read.
  A user name, a password or a token in the `--url` would be there too: the first two are refused, and nothing can tell that a part of the address is a token.
- The value is read once, at the start, and it is in no record, payload or message.
  When the server repeats it, or a part of 8 characters or more between spaces, the wrapper puts `[credential removed]` in its place.
  It does not recognise the value in another encoding.
- Plain `http:` is accepted only to `localhost`, `127.0.0.0/8` and `[::1]`.
  `--allow-insecure-upstream` accepts it elsewhere, and then anyone on the way can read the credential and change the calls.
- A redirect is not followed, not even on the same host.
  Give the final address.
- The records name the server as the policy does, and not by its address.
- OAuth is not supported.

What a lost connection means for a call:

- When no connection could be opened, the call was not sent, and it is recorded as `failed`.
  When the connection was lost later, or the server answered with an HTTP error, it is `unknown`.
- The wrapper goes on when the server is away, and uses it again when it is back.
- A server can end a session at any time.
  After 5 seconds of silence the wrapper asks for a sign of life before it sends a call, and opens a new session when the old one is gone.
  A call that still meets an ended session is recorded as `unknown` and is not sent again.
- A server that sends nothing at all for 5 minutes loses the connection, whatever `defaults.upstreamTimeout` says.
  That is a limit of the HTTP client in Node.js.

## Policy

The policy is one JSON file, `policy.json` in the state directory.
It is closed by default and lists only what is open: a tool that it does not name is denied, also one that the server adds later.

```json
{
  "version": 1,
  "mode": "enforce",
  "identity": "ops-agent",
  "upstream": "infra",
  "tools": {
    "volume_list": { "effect": "read", "decision": "allow" },
    "volume_delete": { "effect": "change", "decision": "ask" }
  },
  "approvers": {
    "dana": { "tokenSha256": "<written by approver add>" }
  }
}
```

- `effect` is `read` or `change`, and `decision` is `allow`, `ask` or `deny`.
- `defaults.undeclared` is what happens to a tool that the file does not name.
  It is `deny` when left out, and `ask` is the only other value.
- There are no wildcards and no "everything except" rules.
- A `note` string is allowed on every object and changes no decision.
- A name has at most 256 characters.
- Every key, with its default, and every case that the loader refuses is in the [design document](https://github.com/amir-gorji/mcpose/blob/main/docs/hold/design.md), section "Policy file".

| Command | What it does |
|---|---|
| `mcpose-hold policy activate --check` | Validates the file and changes nothing |
| `mcpose-hold policy activate` | Validates the file, records it in the ledger as the active policy, and voids every pending hold |

The state directory is `--state <dir>`, or else `mcpose-hold` under `$XDG_STATE_HOME` or `~/.local/state`.
A wrapper that is running goes by the new policy from its next call, and the client sees the tools that it offers when it asks for them again, at the latest after a restart.
The exit code is 0 on success, 1 when there is no usable ledger, 2 for a wrong command line, policy or key file, and 70 when the ledger fails during the write.

## Keys

`init` creates the keys.

| File in the state directory | Content | Mode |
|---|---|---|
| `keys/secret.key` | 32 random bytes, the source of every keyed value | 0600 |
| `keys/signing.pem` | Ed25519 private key that seals the trail | 0600 |
| `keys/signing.pub` | Its public key, all that a verifier needs | 0644 |

- The three files are created together or not at all, and are never overwritten.
- `MCPOSE_HOLD_SECRET_FILE` and `MCPOSE_HOLD_SIGNING_KEY_FILE` name files to read instead, for example ones mounted from a secret manager.
  They hold a path, never the key itself.
  The secret file is read as raw bytes, a trailing newline included, and needs at least 32 of them.
- A private key file that group or others can access is refused.
  Give it mode 0600 or 0400.
- **Windows:** file modes are not supported in 0.x, so this check is skipped there.
  Protect the state directory with its access control list.

## Ledger

`init` creates the ledger.

| File in the state directory | Content | Mode |
|---|---|---|
| `ledger.db` | The SQLite database with the trail, the payloads and the state of limits and holds | 0600 |
| `checkpoints.jsonl` | One line per commit that added records | 0600 |
| `ledger.lock` | Nothing. It is locked while a process opens or replaces the ledger | 0600 |

- Arguments and results are stored in clear in `ledger.db`, so protect the file and its copies.
  The trail itself holds only commitments to them.
- Keep both files on a local disk: network filesystems are not supported.
- SQLite keeps recent commits in `ledger.db-wal` while a process has the ledger open.
  A copy of `ledger.db` alone can therefore miss the newest records.

### Start a new ledger

```bash
mcpose-hold ledger rotate --reason "disk error on 18 January"
```

Use this when `wrap` says that the ledger is damaged, or to change the keys.
Do not delete the file: then nothing shows that there was one.

- Stop every wrapper and `approvals serve` first.
  The command is refused while a process has the ledger open.
- The old files stay in the state directory, under names that end in the time of the rotation.
  The first record of the new ledger names the last record of the old one that verifies, you, and the reason.
  The reason stays readable in the trail for good.
- **Every limit counts as used up until its window has passed once**, because the new ledger does not know what was spent.
  `--reset-limits` starts them at zero, and the trail says that it did.
- Unknown outcomes come along and still need `resolve`.
- For one `repeatWindow` every call to a `change` tool needs approval, except for `recovery` tools.
  Without an approver such calls wait until it is over.
- Holds and approvals do not come along.
- When the old ledger did not verify to its end, the command says so and no policy is active.
  Check `policy.json`, and run `policy activate`.
- `--new-keys` also creates new keys.
  The old ones move to `keys.<time>`, and the old public key lies beside the old ledger as `ledger.db.<time>.pub`.
  With keys from `MCPOSE_HOLD_SECRET_FILE` or `MCPOSE_HOLD_SIGNING_KEY_FILE`, replace those files yourself, put the old public key into the state directory under a name that ends in `.pub`, and rotate without this option.

To check the two trails and the link between them:

```bash
mcpose-hold export --ledger ~/.local/state/mcpose-hold/ledger.db.20270118T100211418Z > old.jsonl
mcpose-hold export > new.jsonl
mcpose-hold verify new.jsonl --public-key signing.pub --previous old.jsonl
```

Of a damaged ledger, `export --ledger` writes the part that verifies.

## Verify a trail

```bash
mcpose-hold export > trail.jsonl
mcpose-hold verify trail.jsonl --public-key signing.pub --checkpoints checkpoints.jsonl
```

`verify` works offline and needs only the exported file and the operator's public key.
Get the key from the operator and not from whoever gave you the file.
It exits with 0 when the trail verifies and with 1 when it does not, and then names the record and the kind of mismatch.

What it can prove depends on what you give it.

| You give | It also finds |
|---|---|
| The public key | A changed, inserted, reordered or removed record, unless the file was cut after a sealed record or sealed again with the signing key |
| `--checkpoints` or `--expect-head`, kept outside the ledger | Both of those, up to the newest one given |
| `--payloads` | An argument, result, summary or note that is not the one recorded |
| `--secret-file` | A record written without the secret |

- **Copy `checkpoints.jsonl` often to a place that the ledger's writer cannot change.**
  The copy beside the ledger proves nothing.
  Without one, `verify` warns that removal of the newest records cannot be detected.
- The result line never claims more than was proved, so read it to the end: "as far as this file goes" is a limit.
- `export --with-payloads <file>` writes arguments and results in clear, with the keys of their actions.
  The file is created with mode 0600 and is never overwritten.
- A record line may have up to 16 MiB and a payload line up to 64 MiB, and a longer one fails.
- No trail shows a call that did not pass through the wrapper.

In code, `verifyTrail(lines, options)` returns the same result as an object.
Give it the lines as text: a repeated key or a respelled number cannot be seen in parsed values.
The format is specified in [ADR-0026](https://github.com/amir-gorji/mcpose/blob/main/docs/adr/0026-the-hold-trail-two-chains-a-seal-per-commit-and-commitments.md).

## License

MIT
