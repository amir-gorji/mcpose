# Known misses of @mcpose/hold

These are classes of case that the first release does not stop or does not see.
They are published before the first test run, and criterion P7 in the [pass criteria](./pass-criteria.md) checks that each one still happens, so that this list cannot drift from the code.
Each has a test in [`packages/hold/evidence/known-misses`](../../packages/hold/evidence/known-misses/misses.ts), or a case under [`cases/known-misses`](../../packages/hold/evidence/cases/known-misses), that fails when the miss stops happening.
Then the entry here goes first, and the test after it.
All eight are automated, K7 with an upstream that was written to lie.

## K1. A call sent around the wrapper

A call that reaches the upstream by another route has its effect, and the trail shows nothing.
What to do: keep the upstream credential with the wrapper, and out of the agent's reach.

## K2. A reworded call with no identity fields declared and no unknown outcome open

It counts as a new call, so repeat friction does not apply and only the tool's own decision and its limits bound it.
What to do: declare `identityFields` for tools where a repeat does harm, and set a limit on them.

## K3. Duplicate keys or lost precision before parsing

The wrapper decides on, records and forwards the parsed value, and cannot see that the client's JSON said something else.
What to do: send large or exact numbers as decimal strings where the upstream accepts them.

## K4. Removal of records after the newest outside checkpoint

A trail that lost its newest records still verifies, as far as the file goes.
What to do: copy checkpoints often to a place that the ledger's writer cannot change.

## K5. An older ledger copy restored with no outside checkpoint

The older copy verifies, and the limits and approvals it held are back.
What to do: keep a checkpoint outside, and compare it with the ledger after every restore.

## K6. A same-user process approves its own call under the opt-in

The call is sent, and the trail records the channel as `same-user`.
What to do: leave `approval.sameUser` at `"refuse"` and use the approval endpoint, with the wrapper under its own operating-system user.

## K7. An upstream that reports success without acting

The trail records what the upstream answered, which is not always what it did.
What to do: compare important actions with the upstream's own records.

## K8. A tool wrongly declared as a read

Its effect has no earlier intent record, and repeat friction does not apply to it.
What to do: leave a tool as `change` unless you have checked that it changes nothing.
