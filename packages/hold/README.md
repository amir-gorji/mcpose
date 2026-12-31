# @mcpose/hold

**Experimental. Nothing is enforced yet.**

This package is unfinished: the `mcpose-hold` command can check and activate a policy, export a trail and verify one, and nothing records a call yet.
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

The state directory is `--state <dir>`, or else `mcpose-hold` under `$XDG_STATE_HOME` or `~/.local/state`.
Activation needs keys and a ledger, which no command creates yet.
The exit code is 0 on success, 1 when there is no usable ledger, 2 for a wrong command line, policy or key file, and 70 when the ledger fails during the write.

## Keys

No command creates keys yet; this is the layout that the commands use.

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

No command creates a ledger yet; this is the layout that the commands use.

| File in the state directory | Content | Mode |
|---|---|---|
| `ledger.db` | The SQLite database with the trail, the payloads and the state of limits and holds | 0600 |
| `checkpoints.jsonl` | One line per commit that added records | 0600 |

- Arguments and results are stored in clear in `ledger.db`, so protect the file and its copies.
  The trail itself holds only commitments to them.
- Keep both files on a local disk: network filesystems are not supported.
- SQLite keeps recent commits in `ledger.db-wal` while a process has the ledger open.
  A copy of `ledger.db` alone can therefore miss the newest records.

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
