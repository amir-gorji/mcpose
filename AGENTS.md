# AGENTS.md

Canonical rules for any agent or human working in this repository.

## Orientation

mcpose is a pnpm 11 + Turborepo monorepo publishing ten ESM-only packages: `packages/core` (`mcpose`, the proxy pipeline), `packages/audit` (`@mcpose/audit`, the tamper-evident audit chain), `packages/policy` (`@mcpose/policy`, the deny-by-default RBAC engine), `packages/consent` (`@mcpose/consent`, the fail-closed GDPR/CCPA consent gate), `packages/dlp` (`@mcpose/dlp`, built-in PII and secret detection, tool-result redaction, and the tool-call egress guard), `packages/testing` (`@mcpose/testing`, compliance assertions), `packages/otel` (`@mcpose/otel`, the OpenTelemetry span adapter for `onTelemetry`), `packages/store-redis` plus `packages/store-postgres` (`@mcpose/store-redis` and `@mcpose/store-postgres`, persistent `EventStore` and `SessionRegistry` adapters, so SSE reconnect replay survives a restart), and `packages/hold` (`@mcpose/hold`, experimental: a wrapper for one MCP server that records tool calls, enforces a policy and limits on them, and holds the ones that need approval until an approver answers).
`docs/hold/claims.md` maps each claim of the hold README to a case or test, so a change to one needs a look at the other.
`examples/` is a private workspace that is type-checked but never published.
`packages/hold/evidence/` holds the test tools that judge `@mcpose/hold` from the outside; it is type-checked, linted, and tested with the package, never published, and must not import from `packages/hold/src`.
`bench/data-leakage/` holds the adapters and committed scorecards for an external data-leakage benchmark; its [README](./bench/data-leakage/README.md) says how to re-run it after changing a detector.
Read [`CONTEXT.md`](./CONTEXT.md) for the domain vocabulary before naming anything, [`README.md`](./README.md) for what the product does, and [`docs/adr/`](./docs/adr) for the decisions that must not drift silently.
[`CONTRIBUTING.md`](./CONTRIBUTING.md) covers documentation style and PR expectations.

## Setup

Node.js 20 or newer, pnpm 11 (the workspace pins `pnpm@11.0.8`).

```bash
pnpm install
```

`packages/hold` is the one exception to the Node.js floor: it needs Node.js 22.13 or newer, because it uses the built-in `node:sqlite` module.
On an older Node.js its `test` script (`packages/hold/scripts/test.mjs`) prints a one-line skip notice and exits 0, so `pnpm test` still tests every other package there.
Its build, type check, lint, and publish checks run on every supported Node.js version.
Run the gates on Node.js 22.13 or newer before you push a change to it.

`pnpm install` also runs `prepare`, which points `core.hooksPath` at `.githooks/`.
If the git hooks are not firing, run `pnpm install` again.

## The gates

Run them in this order from the repository root.
This is exactly the `.githooks/pre-push` chain, so a clean local run means a clean CI run.

```bash
pnpm format:check   # prettier; `pnpm format` writes
pnpm build          # turbo run build (tsc per package)
pnpm lint           # eslint flat config + typescript-eslint type-aware; `pnpm lint:fix` writes
pnpm ts:ci          # tsc --noEmit against the hardened tsconfig.base.json
pnpm test           # vitest run --coverage, per-package ratcheted thresholds
pnpm knip           # unused files, exports, and dependencies
pnpm check:publish  # publint + attw --pack --profile esm-only
```

`pnpm lint` and `pnpm ts:ci` need `pnpm build` first: type-aware linting resolves cross-package types from the emitted `.d.ts`.

Mutation testing is the one gate that is deliberately outside that chain, because a full run takes minutes rather than seconds.

```bash
pnpm --filter @mcpose/audit mutation    # stryker run, packages/audit
pnpm --filter mcpose mutation           # stryker run, packages/core
pnpm --filter @mcpose/policy mutation   # stryker run, packages/policy
pnpm --filter @mcpose/consent mutation  # stryker run, packages/consent
pnpm --filter @mcpose/hold mutation     # stryker run, packages/hold, about half an hour
```

The lane of `packages/hold` measures less than the package.
A mutant is active only in the process of the test, and many tests of that package start the command as a child process.
So the lane mutates the parts that decide, record and verify, and runs only the tests that reach them in their own process.
Its [`stryker.config.mjs`](./packages/hold/stryker.config.mjs) lists the files that the score says nothing about, and [`vitest.mutation.config.ts`](./packages/hold/vitest.mutation.config.ts) the tests that do not run.
Tag a new test there with `processes` when it starts a process, and keep `src` calls out of `beforeAll`, which makes every mutant they pass through run the whole suite.
A full run may take 60 minutes in CI.

The crash sweep of `packages/hold` is outside the chain for the same reason.
The test suite has one run for each fault point, and the full sweep has 1,100 runs.
Run it locally before landing a change to the engine, the ledger or the sending of calls.

```bash
pnpm --filter @mcpose/hold crash        # packages/hold/evidence/crash
```

`pnpm --filter @mcpose/hold separate-user` runs the setup with separate operating-system users in a container, and CI does not.
Run it after a change to the commands, the files of the state directory or that part of the README.

`@stryker-mutator/vitest-runner` carries a `pnpm patch` (`patches/`, declared in `pnpm-workspace.yaml`): on vitest 5 the per-test name filter matched nothing, so every covered mutant survived ([stryker-js#6210](https://github.com/stryker-mutator/stryker-js/issues/6210), [issue #206](https://github.com/amir-gorji/mcpose/issues/206)).
The patch also makes a run fail when a test file does not load.
The runner dropped such a file without a word, and one mutant that is a syntax error, such as `\V` in a regular expression with the `u` flag, took ten test files of `packages/hold` with it and left the engine without coverage ([issue #373](https://github.com/amir-gorji/mcpose/issues/373)).
Drop the patch once a runner release fixes both, and re-measure every package after any runner or vitest bump: a wrong score in this lane looks like a real one.
Stryker mutates in place rather than in a sandbox, because a sandbox copy breaks the relative `extends` in each package `tsconfig.json`.
A completed run restores the originals, but a killed run can leave mutated sources behind, so check `git status` before trusting the working tree after an interrupted run.

Which layer enforces what:

| Gate | Per-edit hook | pre-commit | pre-push | CI |
|---|---|---|---|---|
| prettier | yes, blocking, per `.ts` file | yes, staged files only | yes | yes |
| eslint | yes, blocking, per `.ts` file | no | yes | yes |
| build / ts:ci / test / knip / check:publish | no | no | yes | yes |
| gitleaks, osv-scan | no | no | no | yes |
| mutation (stryker) | no | no | no | separate lane: push to main, paths-filtered, plus workflow_dispatch; ratcheted `thresholds.break` |
| crash sweep (packages/hold) | no | no | no | separate lane: push to main, paths-filtered, pull requests that change the harness, plus workflow_dispatch |

The per-edit layer is the Claude Code `PostToolUse` hook in [`.claude/hooks/ts-quality.sh`](./.claude/hooks/ts-quality.sh): it runs `prettier --write` then `eslint --fix` on every `.ts` file an agent edits and blocks the tool result on failure.
CI ([`.github/workflows/ci.yml`](./.github/workflows/ci.yml)) runs the whole chain on a Node 20 / 22 / 24 matrix, plus gitleaks and osv-scan, with all actions SHA-pinned.
The mutation lane ([`.github/workflows/mutation.yml`](./.github/workflows/mutation.yml)) is a separate workflow, so the pre-push chain still matches the `ci.yml` matrix exactly.
It runs on pushes to `main` that touch `packages/audit/**`, `packages/core/**`, `packages/policy/**`, `packages/consent/**`, `packages/hold/**`, a Stryker config, or the workflow itself, and on `workflow_dispatch`.
There is no cron: a nightly run would re-mutate unchanged code for no new information, and GitHub disables schedules on quiet repositories.
Because it only reports after a merge, run it locally before landing a change that reshapes test assertions in either package.
`git push --no-verify` is the emergency escape hatch and is not a normal workflow.

## Dependabot automation

Dependabot PRs are reviewed and merged autonomously by two workflows, run by the Claude GitHub App under a Claude Max subscription (no separate API billing).

- [`dependabot-review.yml`](./.github/workflows/dependabot-review.yml) runs on every dependabot PR.
  It resolves merge conflicts and enforces the exact-pin and `pnpm-workspace.yaml` override policies below.
  A bump that violates a policy, or breaks a gate for a reason beyond a small mechanical fix, gets held back on its own rather than blocking the whole PR.
  It then runs the full gate chain and labels the PR `auto-merge-approved` or `needs-human-review`, with a comment explaining the outcome.
  It never merges.
- [`dependabot-merge.yml`](./.github/workflows/dependabot-merge.yml) merges a PR once `mcpose CI` is green on it and it carries `auto-merge-approved`.
  It skips any PR that edits `.github/workflows/`, which in practice is every GitHub Actions batch: `GITHUB_TOKEN` can never hold the `workflows` permission GitHub requires to merge one ([issue #197](https://github.com/amir-gorji/mcpose/issues/197)).
  Merge those by hand after the review labels them, once the pinned SHAs check out against their release tags.

`.github/dependabot.yml` batches updates ([issue #189](https://github.com/amir-gorji/mcpose/issues/189)): one weekly npm PR for minor and patch bumps, a separate one for majors, and one for GitHub Actions.
One PR per dependency burned a CI matrix and a review cycle per patch, and six concurrent reviews all exited after zero turns and stranded their PRs.
A bundle is not all-or-nothing: the review holds back just the offending bump, so the rest of the batch still lands.

A major that the repository has decided not to take yet belongs in an `ignore` rule there, not in `pnpm-workspace.yaml`: an override cap resolves the bump away silently and lets a merged PR claim an update that never happened, while an ignore rule stops the PR from being opened at all and leaves the declared spec honest.
See [issue #105](https://github.com/amir-gorji/mcpose/issues/105) for where that rule came from.
Ignore rules only suppress version updates, so a security advisory on the ignored line still opens a PR.
A hold-back also has a cost: when the only fix for an advisory ships on the ignored major, osv-scan goes red on every PR until the migration lands, as it did for vitest in [issue #187](https://github.com/amir-gorji/mcpose/issues/187).

## Policies

**Coverage thresholds are raise-only ratchets.**
They live in each `packages/*/vitest.config.ts`.
Raising one is routine; lowering one needs ADR-level justification in the PR.
Thresholds are Node-version-sensitive and are set from the cross-version worst case, so a number that passes locally on one Node can still fail the matrix.
The same rule governs `thresholds.break` in each `packages/*/stryker.config.mjs`, set to the measured mutation score rounded down minus two points.

**Tooling devDependencies are exact-pinned.**
`prettier`, `eslint`, `typescript`, `publint`, `@arethetypeswrong/cli`, `knip`, and `typescript-eslint` carry exact versions with no range prefix.
Keep it that way: a floating tool version turns a deterministic gate into a flaky one.

**`overrides` in `pnpm-workspace.yaml` pin vulnerable transitive dependencies.**
Do not widen or remove an override without checking osv-scan first.
The osv-scan CI job is the authority on whether a range is safe.

**Turbo's cache invalidation is trustworthy, config edits included.**
`turbo.json` lists `tsconfig.base.json` and `pnpm-lock.yaml` in `globalDependencies`, and each package's `tsconfig.json`, `tsconfig.build.json`, `vitest.config.ts`, and `stryker.config.mjs` are already default task inputs, so editing any of them changes every affected task hash.
Turbo also never caches a failing task, so a `FULL TURBO` line can never hide a real error.
Flipping a config value back to one you already ran replays that earlier passing log instantly, which is a correct cache hit and not a stale one.
See [issue #65](https://github.com/amir-gorji/mcpose/issues/65) for the measurements behind this.

## Hard rules for packages/audit

Changes to `packages/audit` and `packages/testing` must be behavior-neutral refactors unless the issue explicitly asks for a behavior change.
The failure mode is silent: a change can compile, pass every test, and still void the cryptographic guarantee.

Before touching the HMAC chain, key or subkey derivation, encryption, canonical serialization, or the `ReplayManifest`, read all three of:

- The `mcpose-audit-invariants` skill in [`.claude/skills/`](./.claude/skills/mcpose-audit-invariants/SKILL.md).
- [ADR-0003](./docs/adr/0003-audit-subkeys-derived-from-signing-oracle.md), on subkeys derived from the signing oracle.
- [ADR-0004](./docs/adr/0004-audit-format-v2-canonical-serialization.md), on canonical serialization.

Never weaken an existing audit assertion to make a test pass.
A failing assertion is the signal that the change broke tamper-evidence, not a test to be adjusted.

## Conventions

**Commit messages must reference the GitHub issue id**, for example `Add AGENTS.md as the canonical rules file (#58)`.
Write them in the imperative mood.

**No `Co-Authored-By` lines and no agent attribution of any kind** in commit messages or PR bodies.

**Markdown prose is one sentence per physical line**, and no em dashes anywhere.
Prettier ignores `*.md` on purpose, so no formatter will fix markdown for you: write it clean by hand.

**ESM-only.**
Never add a CJS build, a `require` entry point, or a dual-export condition.
`check:publish` runs attw with `--profile esm-only` and will reject it.

**No new runtime dependencies without explicit maintainer approval.**
A few lines of code beat a new entry in `dependencies` almost every time.
New devDependencies for tooling are lower stakes but still need a reason in the PR.

**Update documentation alongside behavior changes**, and add an ADR when a decision is non-obvious or reverses a prior one.

**Adding a new gate?**
Add it to the gate list and the enforcement table above in the same PR that lands it.