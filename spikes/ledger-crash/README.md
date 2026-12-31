# Crash and contention behaviour of a `node:sqlite` ledger

**Outcome (a): proceed with `node:sqlite` and a Node floor of 22.13.**
There were zero lost acknowledged commits, zero effects without an intent and zero integrity failures on Node 22.13.0 and on Node 24.21.0.

This covers a process that dies.
It does not cover a machine that loses power: see [What was not tested](#what-was-not-tested).

Measured for [issue #332](https://github.com/amir-gorji/mcpose/issues/332).
The code here is throwaway: it is not linted, not published and not imported by any package.

## Machine

| | |
|---|---|
| Drive | Samsung SSD 990 PRO 1TB, NVMe, write-back cache on |
| Filesystem | ext4, `rw,relatime`, databases under `/var/tmp` |
| Processor | AMD Ryzen AI 9 HX 470, 24 threads |
| Kernel | Linux 7.0.0-56-generic, x64 |
| Node 22 | 22.13.0, the lowest version of the planned floor, official nodejs.org build, SQLite 3.47.2 |
| Node 24 | 24.21.0, SQLite 3.53.4 |

Every connection used WAL, `synchronous=FULL` and a 5 second busy timeout.
The kill logs record the settings read back from the writer.

## Kills

The writer commits an intent, acknowledges it to the parent, appends one flushed line to an effects file, commits the outcome and acknowledges that.
The harness kills it with `SIGKILL` after a random delay of 0 to 50 ms, reopens the ledger, and checks every round so far, not only the last one.
The delay starts when the writer is about to open the database, not at the fork.
Node takes tens of milliseconds to start, so a delay from the fork would have spent many of the kills on a process that had not touched the ledger.

- **Alone:** nothing else has the ledger open, so each reopen recovers the write-ahead log.
- **Shared:** another connection stays open, as with several wrappers on one ledger, and the writer checkpoints every 50 pages instead of every 1000.

| | 22.13.0 alone | 22.13.0 shared | 24.21.0 alone | 24.21.0 shared |
|---|---|---|---|---|
| Kills | 2,000 | 2,000 | 2,000 | 2,000 |
| Acknowledged commits | 3,975 | 4,885 | 4,253 | 5,065 |
| **Lost acknowledged commits** | **0** | **0** | **0** | **0** |
| Effects performed | 2,451 | 2,988 | 2,650 | 3,112 |
| **Effects without an intent** | **0** | **0** | **0** | **0** |
| **Integrity failures** | **0** | **0** | **0** | **0** |
| Intents left without an outcome | 1,208 | 1,197 | 1,227 | 1,228 |
| Committed but never acknowledged | 967 | 72 | 1,078 | 69 |
| Killed before the ledger was open | 79 | 71 | 0 | 1 |
| Killed after that, before the first intent | 263 | 237 | 274 | 277 |

Intents without an outcome are expected: they are the calls that were in flight when the process died.

**Control.**
A writer that acknowledges and performs the effect before it commits was killed 200 times on each version.
The harness reported 81 lost commits and 71 effects without an intent on 22.13.0, and 85 and 77 on 24.21.0, so it does see these faults.

## Contention

Three processes made 3,000 attempts each on one limit row, 20 per grant, with a ceiling of 120,000.

| | 22.13.0 | 24.21.0 |
|---|---|---|
| Attempts | 9,000 | 9,000 |
| Granted | 6,000 | 6,000 |
| Refused at the ceiling | 2,990 | 2,991 |
| Failed with `database is locked` | 10 | 9 |
| **Final total** | **120,000** | **120,000** |
| Slowest attempt | 5,019 ms | 5,017 ms |
| Control without a transaction: amount granted | 179,840 | 179,840 |

The limit held on both versions, and the amount granted equals the final total.
The control, which runs the same read, check and update with no transaction around it, went past the ceiling on both.

About one attempt in 900 waited the full 5 seconds and then failed.
The processes wrote in a tight loop, which is harsher than real use, but a waiting process has no guaranteed turn.

## Full database

The harness wrote until `PRAGMA max_page_count` was reached, with 3 caps and 8 row sizes, 24 runs per version.
Each transaction updated a limit, inserted a record and inserted a payload.

| | 22.13.0 | 24.21.0 |
|---|---|---|
| Runs | 24 | 24 |
| Error at the first insert | 22 | 22 |
| Error at the second insert | 2 | 2 |
| Error at `COMMIT` | 0 | 0 |
| Partly applied transactions | 0 | 0 |
| Runs that wrote again after the cap was raised | 24 | 24 |

The error is `ERR_SQLITE_ERROR` with `errcode` 13, "database or disk is full".
It surfaces at the statement that needs a new page.
SQLite had already rolled the transaction back by then: an explicit `ROLLBACK` failed with "cannot rollback - no transaction is active" in all 48 runs.

## Warnings

Node 22.13.0 prints this to stderr once per process that loads the module:

```text
(node:PID) ExperimentalWarning: SQLite is an experimental feature and might change at any time
(Use `node --trace-warnings ...` to show where the warning was created)
```

Node 24.21.0 printed nothing.

## What the ledger code must handle

- **A busy timeout is a normal result.**
  Treat `errcode` 5 as "not recorded", so the call does not run.
- **Stop at the first error inside a transaction.**
  After a full-database error no transaction is open, so a later statement would commit on its own.
  A failing `ROLLBACK` must not hide the first error.
- **An intent can be in the ledger although its writer never saw the commit return.**
  After a crash, an open intent does not prove that the call ran.

## What was not tested

- **Power loss and kernel crashes.**
  After `SIGKILL` the kernel still holds every write, so these runs would pass even if the flushes did nothing.
  Durability across power loss rests on SQLite's documented behaviour and on the drive.
- Network filesystems.
- macOS, including its drive cache and `PRAGMA fullfsync`, and Windows.
- A filesystem that is really out of space.
  A page cap fails inside SQLite, while a full disk can also fail when the log is written or checkpointed.
- Several processes killed at once, and a kill during contention.
- Other Node 22 and 24 releases, and other filesystems and drives.

## Run it again

```bash
spikes/ledger-crash/run.sh /path/to/node-22.13/bin/node /path/to/node-24/bin/node
```

It takes about 9 minutes per binary and overwrites `logs/`.
Each log is JSON Lines: a start line, one line per round or run, and a summary.
The databases live in a directory made by `mktemp -d` under `/var/tmp`, which is deleted on exit, on failure and on interrupt.
The harness refuses to run on tmpfs.
