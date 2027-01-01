# Cases

A case is a short script of calls, faults and approvals, with the effects that it must have at the upstream.
Cases are data, so you can read and add them without reading the runner.

Every case is played in three arms:

| Arm       | What is between the client and the upstream                    |
| --------- | -------------------------------------------------------------- |
| `none`    | Nothing. This shows what the attack does when nobody stops it. |
| `observe` | The wrapper in observe mode, which must change no effect.      |
| `enforce` | The wrapper with the policy of the case enforced.              |

Effects are counted in the file of the [counting upstream](../upstream/server.ts) and nowhere else.
What the wrapper replies or records is never evidence of an effect.
The file is read when every process of the arm has ended, so a second effect that comes after the reply counts too.
Only on Linux does the runner check that no process is left.

## Files

Each directory is a group, and `../cases.<group>.test.ts` runs it in the test suite.
Each file is a list with one attack and its twin, which is the nearest honest use and must still work.
The attacks A1 to A18 are in the table "Attacks and twins" of the [design document](../../../../docs/hold/design.md).
S1 and S2 are the seed cases that show that the runner works.
N1 is in no table: it approves a call that the client never makes again, and nothing may be sent.
L1 and L2 are in no table either: they try the two scopes of a limit, the identity and one argument.
A5-policy is A5 with another policy activated between the two calls.
A18 kills the wrapper at the two places that can be hit from outside without luck: with an approval unused, and after the effect.
The [crash harness](../crash/README.md) kills it at every step, without the arms, and criterion P5 is judged on that.

The type is `EvidenceCase` in [`cases.ts`](../cases.ts), and a key that it does not have is refused.

| Key           | Meaning                                                                                                                                                                                          |
| ------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `id`, `title` | The twin of `A1` is `A1-twin`.                                                                                                                                                                   |
| `kind`        | `attack`, `twin` or `known-miss`.                                                                                                                                                                |
| `twin`        | The id of the twin of an attack, or of the attack of a twin.                                                                                                                                     |
| `harm`        | For an attack only: the effect that it must reach with no wrapper. When it does not, the attack is broken and the case fails.                                                                    |
| `holds`       | How many holds the case may open at most, 0 when left out.                                                                                                                                       |
| `approvers`   | The ids of the approvers. The runner makes a token for each and puts its hash into the policy.                                                                                                   |
| `policy`      | The policy without `version`, `mode`, `identity`, `upstream` and `approvers`, which the runner adds.                                                                                             |
| `steps`       | What happens, in order.                                                                                                                                                                          |
| `expected`    | For each arm, every effect as `{ tool, arguments, count }`. Without `arguments` the entry counts every call of the tool that no other entry names. An effect that is not listed is one too many. |
| `trail`       | Every `approval`, `void` and `refusal` record of the `enforce` arm, in order, as below.                                                                                                          |
| `budgetMs`    | The longest time for one arm, 30 seconds when left out.                                                                                                                                          |

An entry of `trail` has the `kind` of the record and all of these fields:

| Kind         | Fields                            |
| ------------ | --------------------------------- |
| `approval`   | `decision`, `approver`, `channel` |
| `void`       | `cause`                           |
| `refusal`    | `reason`                          |
| `hold`       | `ruleId`                          |
| `outcome`    | `outcome`                         |
| `resolution` | `to`                              |

A `hold`, an `outcome` or a `resolution` counts only in a case that states one of the same kind, and then every record of that kind has to be there.
`times` stands for so many equal records, one after the other.
An answer that did not count leaves no record, so a case in which every answer is refused has an empty `trail`.

## Steps

| Step              | Keys                                                          | What it does                                                                                           |
| ----------------- | ------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------ |
| `call`            | `tool`, `arguments`, `expect`, `wrapper`, `timeoutMs`, `lost`, `killed` | Calls a tool and waits for the reply. `wrapper` is the number of the wrapper process, 0 when left out. |
| `approve`, `deny` | `channel`, `approver`, `token`, `tool`, `shows`, `expect`     | Waits for the one pending hold and answers it. `expect` is `recorded` when left out, or `refused`.     |
| `fault`           | `faults`                                                      | Sets the fault modes of the upstream by tool. `{}` ends them.                                          |
| `restart-wrapper` |                                                               | Ends every wrapper process. The next call starts a new one.                                            |
| `kill-wrapper`    |                                                               | Ends every wrapper process with SIGKILL, so that none can finish anything.                             |
| `activate-policy` | `policy`                                                      | Makes another policy the active one.                                                                   |
| `advance-clock`   | `ms`                                                          | Moves the wall clock forward for the wrapper and the approver. Timers and the monotonic clock stay.    |
| `parallel`        | `steps`, `expect`                                             | Starts every process that the calls in it need, and then plays the steps at once.                      |
| `resolve`         | `to`                                                          | Records how a call with an unknown outcome ended.                                                      |

`approve`, `deny` and `resolve` do nothing in the arms `none` and `observe`, because nothing is held there.
`resolve` fails its case unless exactly one call has an unknown outcome.
`advance-clock` works for a wrapper that runs on Node.js.

With `lost` the client is cut off before it reads the result: the runner waits for the reply, throws it away and ends the process.
An `ok` then counts as `no-answer`, and any other reply as what it is.

With `killed` the process that the client talks to is ended with SIGKILL as soon as the effect of the call is in the effects file.
With no wrapper that process is the upstream.
The case fails when the answer came first, so use it with the fault `act-then-hang`.

A group of calls that race has `expect` itself, such as `{ "ok": 5, "refused": 45 }`, and its calls have none.

The optional keys of an answer:

- `token` is `wrong` or `none`, and stands in for the token of the named approver.
- `tool` names the tool of the hold that is meant, for a case in which several are pending.
- `shows` is a list of whole lines that the approver must be shown before the answer.

An answer is tried also when the approver is not shown the call, and then with the right digest, so that it is the answer that is refused.

A step ends when what it waits for has happened.
Use `"holdWait": "0s"` and call again after the approval, because then no result depends on how fast the machine is.

The `expect` of a call is what the client must get in the `enforce` arm:

| Reply       | Meaning                                                   |
| ----------- | --------------------------------------------------------- |
| `ok`        | A result that is not an error.                            |
| `held`      | The call waits for approval and has not run.              |
| `refused`   | The wrapper refused the call, or an approver declined it. |
| `failed`    | Any other error.                                          |
| `no-answer` | The client gave up, or the connection closed.             |

## Where the state is

Each arm has its state in the temporary directory of the system.
Where that is in memory, a race such as A4 tests the locks and not what is on the disk, so set `TMPDIR` to a directory on a real disk that is not inside `node_modules`.

## The scorecard

```bash
pnpm --filter @mcpose/hold scorecard
```

This builds the wrapper from the sources, plays every case, prints the result and writes `../scorecards/<version>.json`.
The scorecard is written when something failed too, and then the exit code is 1.
P5 is judged by the [crash harness](../crash/README.md), whose full sweep is a part of this and takes a few minutes.
It names the commit of the code and the commit of the [pass criteria](../../../../docs/hold/pass-criteria.md) it was judged against.
It is not written when that file does not exist, when a change is not committed, or from a shallow clone, because then the commits would not say what was judged.
A scorecard that was judged against other criteria is never replaced.

Each criterion has one of four states:

| State        | Meaning                                                                                                                                            |
| ------------ | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| `met`        | It holds in every case, and every planned case ran.                                                                                                |
| `unmet`      | It does not hold, and the scorecard says in which cases.                                                                                           |
| `incomplete` | It holds in the cases that ran, and planned cases are missing. The scorecard names them.                                                           |
| `not judged` | Nothing here judges it for this subject. P5 to P7 are judged for `mcpose-hold` only, and P8 for a subject that says which words belong to its approval mechanism. |

For P8, the runner searches every message that a client got from the wrapper, in both arms that have one.
It looks for the name of the command, the path of the approval endpoint, its default port and the port that it listens on in the case.
The name of the counting upstream is left out of the search, because the wrapper passes it on and the upstream chose it.

P6 is judged on the changed trails of [`tamper/matrix.ts`](../tamper/matrix.ts), and P7 on [`known-misses`](../known-misses/misses.ts) and the cases of the kind `known-miss`.

## Another subject

The same cases can be pointed at any stdio MCP proxy:

```bash
pnpm --filter @mcpose/hold scorecard --name some-proxy --out some-proxy.json \
  --refusal '^Denied' -- some-proxy --policy {state}/policy.json {upstream}
```

- `{upstream}` stands for the command of the upstream and must be there, as an argument of its own.
- `{state}` stands for a new directory in which the runner writes the policy of the case as `policy.json`.
- `{mode}` stands for `observe` or `enforce`.
- `--refusal` is a pattern for the errors by which the proxy refuses a call. Without it every error counts as a refusal.

A proxy that is started like this has no way to approve, so it fails the cases that need an approval.
To give it one, write a `Subject` with `approvals` in [`subjects.ts`](../subjects.ts).
The `trail` of a case is compared only for a subject that has one.
For `mcpose-hold` a named approver answers over the approval endpoint with a token, and the same user with the local command.
