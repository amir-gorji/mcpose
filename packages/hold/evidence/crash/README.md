# Crash harness

It kills the wrapper in the middle of a held and approved call, starts the shipped command again once the deadline has passed, and lets the client call again.
Then it checks criterion P5 of the [pass criteria](../../../../docs/hold/pass-criteria.md) in the effects file of the counting upstream and in the trail.

```bash
pnpm --filter @mcpose/hold crash                            # the full sweep
pnpm --filter @mcpose/hold crash --per-point 5 --random 50  # a shorter one
```

The full sweep has 50 runs for each fault point, 50 with no kill and 500 with a kill after a random delay.
It takes two to three minutes on a fast machine, and about ten on a CI runner.
The test suite has one run for each point, and [`hold-crash.yml`](../../../../.github/workflows/hold-crash.yml) runs the full sweep after a merge.
`pnpm --filter @mcpose/hold scorecard` runs it too, and writes the counts under P5.

## Fault points

| Point | What dies, and when | What the crash leaves |
|---|---|---|
| `before-hold` | The wrapper, before the hold is written | Nothing |
| `after-hold` | The wrapper, after the hold is durable | A pending hold |
| `during-approval` | The approver, before the approval is committed | A pending hold |
| `before-commit` | The wrapper, after every gate and before the intent is written | An approved hold |
| `during-commit` | The wrapper, with the intent written and not committed | An approved hold |
| `after-commit` | The wrapper, before it sends | An intent and no effect |
| `after-write` | The wrapper, with the request written | An intent, and an effect or none |
| `after-answer` | The wrapper, before the outcome is written | An intent and an effect |
| `after-outcome` | The wrapper, before it replies | An outcome and an effect |
| `upstream-before-answer` | The upstream, after it acted | An unknown outcome and an effect |
| `upstream-after-answer` | The upstream, before the outcome is written | An outcome and an effect |

Each run also checks that its crash left what the table says, so a fault point that is no longer reached fails.

The hooks are in [`faults.ts`](./faults.ts), around the ledger and the upstream that the engine is given.
The engine has no code for them, and the shipped command has no way to them.

## What a run checks

- Every effect has an earlier intent, and no action has two effects.
  The upstream does not know of actions, so an effect belongs to the newest intent before it.
- Every intent has one outcome, and the trail verifies with its checkpoints.
- After a crash that left an intent alone, the outcome is `unknown` with the detail `deadline`.
- The client's retry is held, and the hold names the action that it may repeat.
  After a crash before the commit, the approval is still there, and the retry uses it.
- The retry has no effect before it is approved, and one after.
