# @mcpose/hold

**Experimental. Nothing is enforced yet.**

The `mcpose-hold` command can check a policy file and record it as the active one, and does nothing else yet.
Do not rely on it to stop, hold, or record a call.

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
    "dana": { "tokenSha256": "<SHA-256 of a random token, in hex>" }
  }
}
```

- `effect` is `read` or `change`, and `decision` is `allow`, `ask` or `deny`.
- `defaults.undeclared` is what happens to a tool that the file does not name.
  It is `deny` when left out, and `ask` is the only other value.
- There are no wildcards and no "everything except" rules.
- A `note` string is allowed on every object and changes no decision.
- Every key, with its default, and every case that the loader refuses is in the [design document](https://github.com/amir-gorji/mcpose/blob/main/docs/hold/design.md), section "Policy file".

| Command | What it does |
|---|---|
| `mcpose-hold policy activate --check` | Validates the file and changes nothing |
| `mcpose-hold policy activate` | Validates the file, records it in the ledger as the active policy, and voids every pending hold |

Both read the state directory that `--state <dir>` names, by default `$XDG_STATE_HOME/mcpose-hold` or `~/.local/state/mcpose-hold`.
Activation needs keys and a ledger, which no command creates yet.
The exit code is 0 on success, 1 when there is no usable ledger, 2 for a wrong command line, policy or key file, and 70 when the ledger fails during the write.

## Keys

No command creates keys yet; this is the layout that the commands will use.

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

No command creates a ledger yet; this is the layout that the commands will use.

| File in the state directory | Content | Mode |
|---|---|---|
| `ledger.db` | The SQLite database with the trail, the payloads and the state of limits and holds | 0600 |
| `checkpoints.jsonl` | One line per commit that added records | 0600 |

- Arguments and results are stored in clear in `ledger.db`, so protect the file and its copies.
  The trail itself holds only commitments to them.
- Keep both files on a local disk: network filesystems are not supported.
- SQLite keeps recent commits in `ledger.db-wal` while a process has the ledger open.
  A copy of `ledger.db` alone can therefore miss the newest records.

## License

MIT
