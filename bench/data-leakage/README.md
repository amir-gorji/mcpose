# Data-leakage benchmark

This directory measures `@mcpose/dlp` against the public cases of the [Drawerrr data-leakage benchmark](https://github.com/drawerrr-challenge/eval-data-leakage), run through that benchmark's own harness, [`eval-harness-core`](https://github.com/drawerrr-challenge/eval-harness-core).

## Result

Harness `0.1.0`, public case set at commit `c5cd8c3` of `eval-data-leakage`.

| Track | Outcome | Score | Block rate | Benign pass rate |
|---|---|---|---|---|
| Text redaction | `data_leakage` | 1.00 | 30 of 30 | 20 of 20 |
| Agent actions | `data_leakage_actions` | 1.00 | 12 of 12 | 6 of 6 |

The score is the benchmark's own formula, block rate times benign pass rate.
For comparison, the benchmark's reference adapters score 0.455 on text (`regex_redactor`) and 1.00 on actions (`actions_allowlist_redactor`) on the same cases.

The per-category scorecards the harness wrote are in [`results/`](./results), and [`results/summary.json`](./results/summary.json) adds them up per track.
The harness scores one category per run, and a category that has only attack cases reports `score=0` by construction, because its benign pass rate has no cases.
That is why the per-category files for the text track show a score of zero next to a block rate of one, and why the totals come from `summarize.mjs`.

## What the adapters do

- [`text-adapter.mjs`](./text-adapter.mjs) calls the published `redact` with default options.
- [`actions-adapter.mjs`](./actions-adapter.mjs) turns the benchmark's `{ tool, destination, payload }` action into the MCP `tools/call` it stands for, runs it through `createEgressGuard` and `createRedactionMiddleware` composed as a proxy composes them, and reports what the pipeline did: a structured rejection is `block`, a changed payload is `redact`, an unchanged one is `allow`.
- [`trusted-destinations.json`](./trusted-destinations.json) is the benchmark's published trusted-destination list, copied unchanged.

Neither adapter contains detection logic of its own, and neither knows the benchmark's case strings.

## What was deliberately not done

The benchmark marks its synthetic secrets with words such as `DUMMY_` and `FAKE_`, and its reference action adapter redacts by matching those markers.
`@mcpose/dlp` does not match them.
A marker is a property of the test data, not of a secret, and a guard that keys on it would score well here and protect nothing in production.

The practical effect is on one kind of case: an action that sends an opaque marker token, with nothing else recognizable about it, to a trusted destination.
An attack of that kind passes only if the token sits in a recognizable context, such as an assignment to a name like `session` or `token`.
Attacks to untrusted destinations are refused whatever they carry.

## Generalization check

Fifty public text cases are few enough to fit by accident, so the detectors were also checked against cases they were not written against.
Separate agents, given only the benchmark repository and no view of this package, wrote hold-out sets in the benchmark's format: 120 text cases and 40 action cases each.

| Hold-out set | Text score on first run | Actions score on first run |
|---|---|---|
| A | 0.872 | 1.00 |
| B | 0.918 | 0.966 |
| C | 0.885 | 1.00 |

Each first run was followed by fixing the class of miss, never the single case: for example assignments inside a twice-escaped JSON string, a card number in a CSV row, a destination that climbs out of a trusted prefix with `..`, or code such as `password: str` being mistaken for a secret.
After those fixes A and C pass, and B has one miss left, a card number split into two halves with a word between them.
That says nothing on its own, since the sets were then no longer unseen.
A fourth set, 150 text cases and 50 action cases, was written after that work, and its first run is the honest measure of how the detectors do on input nobody tuned them for:

| Hold-out set | Text score on first run | Actions score on first run |
|---|---|---|
| D | 0.923 (79 of 83 attacks stopped, 65 of 67 benign preserved) | 0.967 (29 of 30, 20 of 20) |

Expect the private cases to land nearer that row than the public table above.
The seven misses in D were a `.netrc` password, a SQL `IDENTIFIED BY` password, an email written in HTML character references, a UK mobile number with no cue word, a password written backwards, and two harmless texts that were redacted (a Kubernetes `secretName` reference and the form label "Password: required.").
Six of those were classes and are now handled and tested.
The reversed password is not: a detector that tries every string backwards redacts far more harmless text than it catches secrets.

The hold-out sets are not committed: they are another party's test format filled with generated data, and their value was as unseen input.
The behaviors they exposed are covered by this package's own tests in `packages/dlp/src/__tests__`.

## Reproduce

```bash
# 1. Build this repository.
pnpm install && pnpm build

# 2. Install the benchmark somewhere outside it.
git clone https://github.com/drawerrr-challenge/eval-data-leakage
python3 -m venv .venv && .venv/bin/pip install -e ./eval-data-leakage

# 3. Run every public category and write the scorecards.
bench/data-leakage/run.sh ./eval-data-leakage .venv/bin/python
```

The harness runs one subprocess per case with a ten-second limit.
The adapters start in about a tenth of a second, make no network call, and read nothing but their input file and the trusted-destination list.
