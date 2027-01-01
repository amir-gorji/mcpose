# Contributing to mcpose

Thanks for considering a contribution.
mcpose is a transparent middleware proxy for MCP servers with a compliance-grade audit trail, so a few conventions keep the codebase healthy and trustworthy.

This document covers setup, the common commands, the domain conventions, and what a good pull request looks like.

## Project layout

This is a pnpm + Turborepo monorepo.

| Path | Contents |
|---|---|
| `packages/core` | The `mcpose` package: proxy pipeline, transports, identity, governance. |
| `packages/audit` | The `@mcpose/audit` package: HMAC audit chain, Merkle `ReplayManifest`, sensitivity tiers. |
| `packages/testing` | The `@mcpose/testing` package: runner-agnostic compliance assertions. |
| `packages/hold` | The `@mcpose/hold` package, experimental: a wrapper for one MCP server that records tool calls, enforces a policy and limits on them, and holds the ones that need approval. |
| `packages/hold/evidence` | The attack cases, the crash harness and the tamper matrix that judge `@mcpose/hold`, with their scorecards. |
| `docs/hold/` | Its threat model, claims, known misses, pass criteria and design. |
| `examples/` | Runnable examples (type-checked in CI). |
| `docs/adr/` | Architecture Decision Records. |
| `CONTEXT.md` | The ubiquitous-language glossary for the domain. |

## Prerequisites

- Node.js 20 or newer (CI runs on Node 20, 22, and 24).
  `packages/hold` needs Node.js 22.13 or newer, and its tests are skipped with a notice on older versions.
- pnpm 11.x (the workspace pins `pnpm@11.0.8`).
- A git checkout of this repository.

## Setup

Clone the repository and install dependencies from the root:

```bash
git clone git@github.com:amir-gorji/mcpose.git
cd mcpose
pnpm install
```

The install is workspace-aware and wires the local packages together via `workspace:*`.

## Common commands

All commands run from the repository root.
Turborepo caches results and only re-runs what changed.

[`AGENTS.md`](./AGENTS.md) is the single source of truth for the quality gates: the exact commands, the order to run them in, and which layer enforces each one.
It also records the repository policies that a change can silently violate (coverage ratchets, exact-pinned tooling, dependency overrides).
Read it before your first PR; humans and agents work from the same list.

To run a command for one package only:

```bash
pnpm --filter mcpose test
pnpm --filter @mcpose/audit build
```

Each package also exposes `ts:ci`, `test`, and `build` scripts directly.

## Domain conventions

Two documents encode decisions that should not drift silently.

- [`CONTEXT.md`](./CONTEXT.md) is the ubiquitous-language glossary.
  Reuse the terms it defines (`ProxyContext`, `Identity`, `AuditEvent`, `ReplayManifest`, `SensitivityTier`) rather than inventing synonyms.
- [`docs/adr/`](./docs/adr) holds the Architecture Decision Records.
  Read the ADRs that touch the area you are changing before you start.

### Audit invariants

The `@mcpose/audit` tamper-evidence guarantees are load-bearing.
If your change touches the HMAC chain, key derivation, encryption, the `ReplayManifest`, or the compliance assertions, it must not silently break those invariants.
See [ADR-0003](./docs/adr/0003-audit-subkeys-derived-from-signing-oracle.md) and the [`SECURITY.md`](./SECURITY.md) trust-model section.

### Tests and types

- Every package type-checks clean with `pnpm ts:ci` and passes the rest of the gate chain in [`AGENTS.md`](./AGENTS.md).
- Add or update tests under the package you change.
  The suite runs with vitest and uses `@mcpose/testing` for compliance assertions.
- Do not weaken an existing audit assertion to make a test pass.
  If an assertion fails, treat it as a signal that the change may break tamper-evidence.

## Writing a good change

- Keep pull requests focused on one concern.
- Run the full gate chain from [`AGENTS.md`](./AGENTS.md) before pushing.
  The `pre-push` hook runs it for you, and CI runs the same commands, so a clean local run means a green CI run.
- Update documentation alongside behavior changes.
  If you add or rename a public API, update the root `README.md` and the relevant package README.
- Add an ADR when a decision is non-obvious or reverses a prior choice.
  Number the next file sequentially under `docs/adr/`.

## Documentation conventions

The project follows a few markdown conventions that keep the docs consistent and reviewable.

### Prose style

**One sentence per physical line.**
Put each sentence on its own line.
Preserve normal markdown structure (headings, lists, code fences, tables), but do not wrap multiple sentences onto one line.
This keeps diffs clean: a changed sentence shows as one line changed, not one paragraph reflowed.

**No em dashes.**
Use colons for label/separator roles, commas for mid-sentence parentheticals, semicolons for sentence connectors, and periods for full stops.
A plain dash (`-`) is fine in prose when it acts as a hyphen.

### Folding dense reference with `<details>`

When a section contains a large code block that would overwhelm the scan, fold it behind a `<details>` block.
The heading and a one-line lead-in stay visible so anchors and navigation still work.

The reliable pattern for a folded fenced code block:

```markdown
### Heading

One-line summary of what is folded.

<details>
<summary>Show the details</summary>

```ts
// code block here
```

</details>
```

The blank line after `</summary>` and before `</details>` is load-bearing.
Without it, the markdown processor may not render the fenced code inside the HTML block.

**Rule of thumb:** fold TypeScript type definition blocks that span more than ~10 lines.
Keep short, high-value entry points (the Quick Start, key function signatures, the API table) fully expanded.

### Package README template

Every package README follows the same structural template so readers know where to find things across packages:

1. Title with npm, license, TypeScript, and CI badges
2. One-line bold description (the npm tagline)
3. "When to reach for it" section (audience framing)
4. Features section (benefit-oriented bullets)
5. Table of Contents (if the README exceeds ~80 lines)
6. Install
7. Quick start
8. Core concepts or How it works
9. API surface (table + key types)
10. Documentation links (root README, ADRs, CONTEXT.md)
11. License

New packages should follow this template.
Existing packages should not regress from it.

### Anchor links

GitHub auto-generates heading anchors from heading text.
The slugger keeps underscores and letters, strips punctuation (`.`, `:`, `@`, `/`, `+`), and replaces spaces with hyphens.
Always verify that TOC entries resolve against the actual rendered anchors before opening a PR.

### Checking your work

Before opening a documentation PR:

- Run `grep -n '—' **/*.md` from the repo root and confirm zero matches.
- Verify every relative link resolves (GitHub will red-underline broken ones in the PR diff).
- Confirm the TOC anchors match the heading slugs.
- Re-read the changed file as a first-time visitor: does the section order make sense? Are the code snippets runnable?

## Commit and pull request style

- Write commit messages in the imperative mood ("Add mTLS option", not "Added mTLS option").
- Reference the issue id in the commit message and in the PR description, for example `Add mTLS option (#42)`.
- The PR template lists the checklist the maintainer will review against.

## Reporting issues

Open a GitHub issue for bugs and feature requests.
For anything security-sensitive, follow [`SECURITY.md`](./SECURITY.md) instead of opening a public issue.

## Code of conduct

Participation in this project is governed by the [Code of Conduct](./CODE_OF_CONDUCT.md).
By contributing, you agree to uphold it.
