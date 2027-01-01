# What the trail is evidence for

This page is for people who answer audits and security questionnaires.
It says, control by control, what the audit trail of `@mcpose/hold` is evidence for, and what you still have to do yourself.

The package is no certificate.
No trail makes a system "compliant with" a law or a standard, and we do not claim it: a trail is evidence for what it recorded, and nothing more.

Three things have to be true before the trail is worth showing:

1. The agent has no other way to the server, because a call around the wrapper leaves no record.
2. The wrapper, its files and the approver's token are out of the agent's reach.
   The README has [the recipe](../../packages/hold/README.md#keep-the-agent-away-from-the-approval).
3. `checkpoints.jsonl` is copied often to a place that the operator of the wrapper cannot change.

## By control

| Control | The trail is evidence for | You still have to |
|---|---|---|
| **Human approval for sensitive operations** | For each call that was held: which tool it was for, which rule asked, which approver answered, when and over which channel, and the record of the call that used the approval. The hold and the call have the same authorization digest and the same commitment to the arguments. `verify` does not compare these two, so compare them for the calls in your sample. A `same-user` channel is named as such. | Decide which tools are sensitive, and set them to `ask`. Choose approvers who understand the calls, and protect their tokens. Show who the person behind an approver id is. Do not count approvals over `same-user` as a second person. |
| **Sampling of high-risk actions** | The full list of governed calls by tool, time and outcome, from which a sample can be drawn. For each call in the sample, `export --with-payloads` gives the arguments and the result, and `verify --payloads` shows that they are the recorded ones. | Define what is high-risk, draw the sample, and have somebody review it. Record the review: the trail has no place for it. Handle the payload file as sensitive, because it is in clear. |
| **Least privilege for an agent** | Which tools were open under which policy, by the digest of the policy, and which calls were refused and by which rule. | Keep each version of `policy.json`, because the trail holds its digest and not its text. Review the list of open tools. |
| **Spending and volume limits** | Which limits applied to each call, and that a call was refused by one. | Set the ceilings. Keep the clock of the host right. Look for other ways to spend. |
| **Integrity of logs** | That no record up to the newest outside checkpoint was changed, removed, inserted or moved. | Keep the checkpoints elsewhere, give the public key to the auditor by a separate way, and run `verify` at intervals. |
| **Record of automated actions** | Which identity called which tool on which server, when, and how the call ended, as far as the server reported it. | Compare important actions with the records of the server. One wrapper has one identity, so use a wrapper for each agent that you want to tell apart. |
| **Handling of failed and uncertain operations** | Which calls had an unknown outcome, for how long, who resolved each, and how. | Look at the server before you resolve. Say how soon an unknown outcome has to be resolved, and check it with `report`. |
| **Change control for the policy** | When another policy became the active one, and which operating-system user activated it. | Review the change before it is activated. The trail does not know who wrote it or why. |
| **Keeping and erasing records** | That a ledger replaced another one, when, by whom, and for which reason. | Decide how long to keep the ledger and its copies. There is no command to erase payloads, so do not use 0.x where you have a duty to erase them. |

## What to hand over

```bash
mcpose-hold export > trail.jsonl
mcpose-hold verify trail.jsonl --public-key signing.pub --checkpoints checkpoints.jsonl
```

- `trail.jsonl`, which has no arguments and no results.
  It has the names of tools, identities and approvers in clear.
- The public key, by a way that does not depend on whoever hands over the trail.
- The checkpoints from the outside copy, and not from beside the ledger.
- The versions of `policy.json` for the period.
- The payloads only when they are asked for.

The auditor runs `verify` on a machine of their own, offline.
The line "not covered" and the end of the line "result" say what the check did not show, and they belong in the report.

What each defence rests on is in [claims.md](./claims.md), and where it ends in the [threat model](./threat-model.md).
