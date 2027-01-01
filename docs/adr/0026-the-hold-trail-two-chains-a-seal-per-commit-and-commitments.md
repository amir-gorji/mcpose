# The hold trail: two chains, a seal per commit, and commitments in place of payloads

`@mcpose/hold` ([ADR-0025](./0025-a-tool-call-that-changes-something-is-governed-as-an-action.md)) writes its own trail, in a format called `t1` ([#334](https://github.com/amir-gorji/mcpose/issues/334)).
A record format is the most expensive thing to change later, so it is settled here before the store is written.
It leaves room for planned features, so that adding them needs no new format.

A session manifest does not fit this package: a ledger has no session to close, and a call that changes something must be recorded and sealed before it is sent, not at the end.
A reader outside the team must be able to check the trail without a secret, which an HMAC alone does not allow.

This ADR is the specification.
An independent verifier can be written from it and from the canonical serialization rule of [ADR-0004](./0004-audit-format-v2-canonical-serialization.md).

## Encoding

- `canonical(x)` is the canonical JSON of ADR-0004: keys sorted by UTF-16 code unit at every depth, keys with an `undefined` value skipped, no whitespace, numbers and strings as ECMAScript `JSON.stringify` writes them.
  A value with no canonical form, a non-finite number included, is an error.
- Every hash, HMAC and signature input is the UTF-8 encoding of the string.
- SHA-256 and HMAC-SHA256 values are lowercase hex, 64 characters, and are compared in constant time.
- Seals are standard base64 with padding, 88 characters.
  A verifier re-encodes the decoded bytes and compares the strings, so another spelling of the same bytes is rejected.
- Times are UTC in the form `2027-01-18T10:02:11.418Z`.
- Ids are opaque strings; the ledger id is 128 random bits as 32 hex characters.
- An exported trail is JSON Lines, one record per line, in ascending `seq`.
  A line is `canonical({body, h, m, seal?, seq})`, and a line that differs from the canonical form of its own parsed value is rejected.

## Keys

The **secret** is 32 random bytes.
The **Ed25519 key pair** is generated independently of the secret and is never derived from it, so a reader with the public key learns nothing that depends on the secret, and either key can be replaced without the other.
Following the pattern of [ADR-0003](./0003-audit-subkeys-derived-from-signing-oracle.md), each subkey is `HMAC(secret, label)`, used as raw bytes.
Replacing either key starts a new ledger.

An **action key** `K_action` is 32 random bytes per action, stored beside the trail and derived from nothing.

## Labels

| Label | Used for |
|---|---|
| `mcpose-hold/t1/h` | The hash chain |
| `mcpose-hold/t1/m` | The keyed chain |
| `mcpose-hold/t1/seal` | The seal |
| `mcpose-hold/t1/payload` | A commitment to a payload |
| `mcpose-hold/t1/authz` | The authorization digest |
| `mcpose-hold/t1/intent` | The intent key, which never enters the trail |
| `mcpose-hold/t1/limit` | The scope tag of a limit, which never enters the trail |
| `mcpose-hold/t1/keyid` | The key id: `HMAC(secret, label)` as hex, not a plain hash of the secret |
| `mcpose-hold/t1/key/chain` | The subkey `K_chain` |
| `mcpose-hold/t1/key/intent` | The subkey `K_intent` |
| `mcpose-hold/t1/key/limit` | The subkey `K_limit` |

## The record

A record is `{ seq, body, h, m, seal? }`.

```
h    = SHA-256(canonical({ d: "mcpose-hold/t1/h", prev: <h of the previous record>, body }))
m    = HMAC(K_chain, canonical({ d: "mcpose-hold/t1/m", prev: <m of the previous record>, body }))
seal = Ed25519(canonical({ d: "mcpose-hold/t1/seal", ledger, seq, h }))
```

- `prev` is the empty string for the first record.
- `seq` starts at 0 and has no gaps, and it equals `body.seq`.
- The last record of each commit transaction carries `seal`, and any other record omits it.
  A seal therefore also signs the record count, and no sent call rests on an unsealed record.
- A file whose last record has no seal was cut inside a commit, and it fails.
- The writer and the verifier share one function that builds each preimage.

A **checkpoint** is `{ ledger, seq, h, seal, at }` of a sealed record, where `at` is the time in its body.
One line per commit is appended to `checkpoints.jsonl` beside the database.
That file proves nothing while it stays there: a checkpoint counts when a copy is held outside the ledger, where the ledger's writer cannot change it.

## Record kinds and fields

"Optional" means omitted when absent; every other field is required.

Fields on every body:

| Field | Value |
|---|---|
| `v` | `1` |
| `seq` | The sequence number |
| `kind` | One of the kinds below |
| `at` | The time of the append, by the writer's clock |
| `ledger` | The ledger id |
| `mode` | `observe` or `enforce`: for `start` the mode of the process, otherwise the mode the action was decided in; absent only on `genesis` and `policy` |

An `identity` is `{ iss, sub }`.
A field that ends in `Commitment` is a payload commitment, defined below.
An operator is written as `os:<user>`.

| Kind | Fields |
|---|---|
| `genesis` | `format` (`t1`); `keyId`; `publicKeyFingerprint` (SHA-256 of the SPKI DER); `previous` (optional) |
| `policy` | `policyDigest`; `previousPolicyDigest` (optional, absent on the first activation); `activatedBy` (operator) |
| `start` | `writer` (random id of the process); `packageVersion`; `upstream` (the name in the policy); `upstreamServer` (optional, the name the upstream reports for itself, untrusted) |
| `read` | `actionId`; `identity`; `upstream`; `tool`; `result` (`ok`, `error` or `no-answer`); `argumentsCommitment`; `resultCommitment` (optional, absent for `no-answer`) |
| `refusal` | `actionId`; `identity`; `upstream`; `tool`; `ruleId`; `reason` (code); `policyDigest`; `argumentsCommitment`; `holdId` (optional, the approved hold the refused call tried to use) |
| `hold` | `holdId`; `actionId`; `identity`; `upstream`; `tool`; `effect`; `authorizationDigest`; `ruleId`; `reason` (text); `policyDigest`; `definitionDigest`; `expiresAt`; `argumentsCommitment`; `summaryCommitment`; `rendererVersion` |
| `approval` | `holdId`; `actionId`; `decision` (`approve` or `deny`); `approver` (approver id, or an operator); `channel` (`separate-principal`, `same-user`, or the reserved `client-relayed`) |
| `void` | `holdId`; `actionId`; `cause` (code) |
| `intent` | `actionId`; `leg`; `identity`; `upstream`; `tool`; `effect` (`read` or `change`); `decision` (`allow`, `ask` or `deny`); `ruleId`; `policyDigest`; `definitionDigest`; `stopEpoch`; `holdId` (optional); `authorizationDigest` (optional, absent in observe mode); `limitIds` (optional, sorted); `deadline`; `writer`; `argumentsCommitment` |
| `outcome` | `actionId`; `leg`; `outcome` (`succeeded`, `failed`, `not-sent` or `unknown`); `detail` (optional code, always present for `unknown`); `settledBy` (writer id); `resultCommitment` (optional) |
| `resolution` | `actionId`; `to` (`succeeded` or `failed`); `by` (operator, or `late-answer`); `noteCommitment` (optional) |
| `carried` | `actionId`; `identity`; `upstream`; `tool`; `effect`; `policyDigest`; `definitionDigest`; `since` (time); `detail` (code): a call of the previous ledger whose outcome is unknown, written only right after a rotation |
| `late-answer` | `actionId`; `observed` (an `outcome` value); `detail` (optional code); `resultCommitment` (optional) |
| `conflict` | `actionId`; `resolution` (the `to` it contradicts); `observed`; `reservationRestored` (boolean) |

Notes on the fields:

- In observe mode, `decision` and `ruleId` on an `intent` say what the policy would have done.
- `policyDigest` and `definitionDigest` are SHA-256 over the canonical form of the validated policy and of the tool's name, description, input schema, output schema and annotations.
- `authorizationDigest` is `HMAC(K_action, canonical({ d: "mcpose-hold/t1/authz", v: 1, actionId, upstream, tool, identity, arguments, definitionDigest, policyDigest, stopEpoch, expiresAt }))`, without `expiresAt` when there was no hold.
- `settledBy` differs from the `writer` of the intent when another process settled it by deadline.
  A command that settles has no `start` record.
- The `reason` of a hold is written by the package from fixed wording and may name rule ids, action ids and times, never an argument value.
- Fields marked "code" are open strings.
  Used today: for `refusal.reason`, `policy`, `limit`, `malformed`, `unknown-tool`, `in-progress`, `too-many-pending`, `unshowable` and `low-space`; for `void.cause`, `expired`, `policy-changed`, `definition-changed` and `not-needed`; for `detail`, `timeout`, `disconnect`, `internal-error`, `reported-error`, `input-required`, `deadline` and, on a `carried` record only, `ledger-replaced` for a call that had no outcome when its ledger was replaced, and for a `failed` outcome also `not-written` and `rejected`.
  A verifier prints a code it does not know and does not fail on it.
- An `outcome`, a `refusal`, an `approval` with `deny` and a `void` are terminal records.
  A `resolution`, a `late-answer` and a `conflict` follow a terminal record and are not one.

Reserved fields, present now so that planned features need no new format:

| Reserved | Today | For |
|---|---|---|
| `leg` | Always `0` | A call that takes more than one round trip |
| `stopEpoch` | Always `0`, also inside the authorization digest | An operator stop |
| `channel: "client-relayed"` | Never written | An approval relayed by the client |

A ledger that replaces another one has `genesis.previous`: `{ ledger, seq, h, operator, reason, limits, complete?, carried?, repeats? }`.

- `ledger`, `seq` and `h` name the last sealed record of the old ledger that verifies.
- `limits` is `exhausted` or `reset`.
- `complete` is whether the old ledger verified to its end, its own checkpoint file included.
- `carried` is the number of `carried` records that follow.
- `repeats` is `ask`: for one repeat window every call that changes something counts as a possible repeat.

The last three are optional, because they were added after the format was settled.
A `carried` record opens its action as an unknown outcome, so a `resolution` can follow it without an `intent` in the same trail.
A verifier that is given the older trail recomputes its hash chain up to `seq` and compares `h`.
It needs no key for that, because the newer trail vouches for `h` and `h` covers everything before it.

## What is covered in clear, and what only as a commitment

The chains cover in clear: tool and upstream names, identity issuer and subject, approver ids, rule ids, digests, times, decisions and outcome classes.

They cover arguments, results, rendered summaries and resolution notes only as a commitment:

```
HMAC(K_action, canonical({ d: "mcpose-hold/t1/payload", part, value }))
```

`part` is `arguments`, `result`, `late-result`, `summary` or `note`, so one payload cannot stand in for another of the same action.
The values and the action keys sit in side tables that no chain value covers directly.

This makes erasure by action possible.
Deleting an action's key and its side rows changes no body, so `h`, `m` and every seal stay valid.
[ADR-0018](./0018-cryptographic-erasure-and-the-chain.md) gives the reason for a keyed hash: a plain or salted one still lets someone with a guessed payload confirm it.
The key is random and not derived from the secret, so once it is gone even the holder of the secret cannot confirm a guess.
Copies of the ledger file keep their keys, so an erasure has to reach them too.

Not erasable: identity subject, approver id, operating-system user, tool name and the reason for a rotation.
The first release has no erase command and stores payloads in clear in the ledger file.

## Evolution rule

- An optional field is omitted when absent, as in [ADR-0012](./0012-proxy-identity-recorded-as-provenance.md), so adding one never changes the preimage of an older record.
- A new record kind is additive.
- Anything else is a new format with new labels: a new required field, a new value in a closed set, a changed label, or a change to serialization, derivation or the signer.

A verifier fails on an unknown format, and on an unknown kind unless it is told to tolerate it.
It lists an optional field that it does not know.

## Exported payloads

A second file can hold the payloads, one per line: `canonical({actionId, key?, part, value})`, in any order.
`key` is the action key as 64 lowercase hex characters, and it is absent once it was erased.
The same line may appear again, and two lines that differ for one `actionId` and `part` are rejected.
A payload that no record names is rejected, because nothing vouches for it.

## Reading a trail

These rules settle what the sections above leave open to a verifier.

- A failure names the position of the line, counted from 0, which is the `seq` expected there.
- Bytes that are not UTF-8, blank lines, a carriage return and a byte order mark are rejected.
  The line break after the last record may be missing.
- A member of a record beside `body`, `h`, `m`, `seal` and `seq` is rejected, because nothing covers it.
- Only the first record is a `genesis`, and `ledger` is the same on every record.
- Required fields, closed sets and the forms of digests, ids and times are checked, and so is the form of `m` without the secret.
  The reserved values of `leg`, `stopEpoch` and `channel` are accepted.
- Commit boundaries cannot be seen in a file, so only the last record must have a seal.
- A checkpoint file may be out of order, repeat lines and lack some, and it may hold lines of other ledgers.
  A line that a crash cut short is counted and not used.
  Every checkpoint of this ledger is compared, not only the newest, so an older one still exposes a history that was sealed again.
  A file without any usable checkpoint for this ledger fails.

## What verification claims

> With the public key and a checkpoint held outside the ledger, modification, insertion, removal and reordering are detected up to that checkpoint.
> Beyond it, records are authenticated only for a holder of the secret, and removal is not detectable.

Four limits belong to that claim.

- `m` is covered by nothing that the public key reaches.
  A changed `m` is detected with the secret, and without the secret the verifier reports that the keyed chain was not checked.
- Seals after the checkpoint are checked too, and they stop someone who does not hold the signing key.
  The claim does not rest on them, because whoever runs the ledger holds that key.
- A seal that was deleted from a record before a later valid seal is not reported, because the later seal still fixes the contents of that record.
- A changed payload is found only when the payloads and action keys are given, and an action without its key is reported as not checkable.

The trail says nothing about a call that did not pass through the wrapper, and nothing about the state tables.

## Tamper cases: format v2 beside `t1`

One row per test under `packages/audit/src/__tests__` that alters an artifact and expects it to be rejected.
The `t1` cases are in `packages/hold/evidence/tamper/matrix.ts`, which `packages/hold/src/__tests__/tamper.test.ts` runs, and those with other keys are in `verify.test.ts` beside it.
This table is the starting point for the later decision on the published format.

| Test file | Case in format v2 | Equivalent in `t1` |
|---|---|---|
| `chain.test.ts` | An internal node replayed as a leaf | None: `t1` has no Merkle tree, a reader checks the exported file as a whole. |
| `chain.test.ts` | A proof with mismatched sibling and direction lengths | None: no proofs. |
| `chain.test.ts` | A proof whose directions contradict its index | None: no proofs. |
| `chain.test.ts` | An index the proof path cannot represent | None: no proofs. |
| `chain.test.ts` | An unsafe-integer index | None: no proofs. |
| `chain.test.ts` | An empty chain | Yes: a file without a `genesis` record fails. |
| `chain.test.ts` | A changed field, reported at its index | Yes: one byte changed in a body. |
| `chain.test.ts` | An entry deleted and the rest renumbered | Yes: a record removed from the middle, with and without renumbering. |
| `chain.test.ts` | A chain produced under a different secret | Yes: a wrong secret fails the keyed chain, and a wrong public key fails the seals. |
| `chain.test.ts` | A respelled `chainHash` (extra nibble, non-hex tail, uppercase) | Yes: the same respellings of `h` and of `m`, the latter with the secret given. |
| `chain.test.ts` | A sensitivity tier relabelled | Same mechanism, no tier: `mode`, `effect` or `channel` changed in a body. |
| `chain.test.ts` | A sensitivity tier dropped | Same mechanism, no tier: a required field dropped from a body. |
| `chain.test.ts` | A manifest with a changed session id, event count, identity or root | No manifest: a changed `ledger`, `seq` or `h` fails the seal instead. |
| `chain.test.ts` | A manifest signature from a different secret | Yes: a seal by another Ed25519 key. |
| `chain.test.ts` | A respelled manifest signature | Yes: a respelled base64 seal, unused trailing bits included. |
| `erasable.test.ts` | The `erasable` marker stripped | None for the marker, because every action is erasable; dropping any optional field from a body fails. |
| `erasable.test.ts` | The `erasable` marker added | None for the marker; adding any field to a body fails. |
| `middleware.test.ts` | A changed proxy name or version | Yes: a changed `writer`, `upstream` or `packageVersion`. |
| `middleware.test.ts` | The proxy field stripped from an event | Yes: `writer` dropped from an `intent`. |
| `middleware.test.ts` | The proxy field of a manifest changed or stripped | No manifest: a changed `genesis` record breaks the chain from its start. |
| `middleware.test.ts` | Input and output ciphertexts swapped within an event | Yes: two payloads of one action swapped, caught because the commitment covers `part`. |
| `middleware.test.ts` | `kind` added, removed or changed | Yes: `kind` changed or removed; it is required, so it cannot be added. |
| `middleware.test.ts` | An in-band error rewritten as a success | Yes: `outcome` changed from `unknown` to `succeeded`. |
| `properties.test.ts` | A proof used for another leaf or an internal node | None: no proofs. |
| `properties.test.ts` | An internal node preimage hashed as a leaf | None: no tree; the labels keep `h`, `m` and seal inputs apart, and a label pinning test covers them. |
| `properties.test.ts` | Siblings and directions of different length | None: no proofs. |
| `properties.test.ts` | A non-integer proof index | None: no proofs. |
| `properties.test.ts` | A negative proof index | None: no proofs. |
| `properties.test.ts` | A hole in the siblings | None: no proofs. |
| `properties.test.ts` | A change to any covered field, at its index | Yes: the property test that changes any single byte at or before the checkpoint. |
| `properties.test.ts` | A single flipped bit in a payload digest | Yes: a flipped bit in a commitment. |
| `properties.test.ts` | A corrupted `chainHash` of any length | Yes: `h`, `m` and seal values of any length fail without a crash, `m` with the secret given. |
| `properties.test.ts` | A wrong position number | Yes: a `seq` that is not dense, or differs from `body.seq`. |
| `properties.test.ts` | A manifest signature of any length | Yes: a seal of any length. |
| `properties.test.ts` | Any respelling of the manifest signature | Yes: any respelling of a seal. |

The other test files in that directory (`chain.batch`, `merkle-batch.middleware`, `middleware.http`, `middleware.rejection`, `middleware.robustness`, `middleware.unusableResult`, `sensitivity` and `signingKey`) hold no tamper case.

Cases that `t1` adds: two records swapped, a record inserted, the tail cut with and without an outside checkpoint, an older copy of the ledger restored, one payload value changed, and an action key deleted, which verifies and is reported as not checkable.

## Not audit format v2

The two formats share the canonical serialization rule and nothing else: no label, no key, no record shape and no code at run time.
A conformance test pins the package's own serializer to `canonicalJson` from `@mcpose/audit`.
This package reads, rewrites and re-signs no v2 archive, and nothing in `packages/audit` changes.
[ADR-0019](./0019-no-label-rotation-for-the-v3-release.md) still governs the published format, which rotates once, later, as its own decision, informed by `t1` in use.

## Considered Options

- **Use audit format v2.** Rejected: it seals at session close, needs the secret to verify, and any required field this package needs would be a break for its users.
- **A keyed chain only.** Rejected: whoever can verify could also forge, so an outsider could not check it.
- **A hash chain and seals only.** Rejected: someone who has the signing key and not the secret could extend the trail unnoticed by the operator, and the keyed chain costs one HMAC.
- **Cover `m` with the seal.** Rejected: `m` protects the holder of the secret, who can check it directly, and a reader without the secret learns nothing from it.
- **A Merkle tree with proofs per record.** Rejected: nobody has asked for a proof of a single record, and a hash chain with seals is less code to get wrong.
- **One seal per record.** Rejected: a commit is the unit that becomes durable, so a seal inside it would sign a state that never existed on disk.
- **Payloads in the chain.** Rejected: nothing could ever be erased.
- **Derive the signing key from the secret.** Rejected: one leak would lose both, and one could not be replaced without the other.
- **Derive action keys from the secret.** Rejected: a key that can be recomputed cannot be destroyed (ADR-0018).

## Consequences

- The label strings, the preimages and a set of vectors are pinned by tests, and changing one means a new format.
- The operator has to copy checkpoints out of reach, and the verifier warns when none is given.
- A trail and its checkpoints can be checked on a machine that has only a file and a public key.
