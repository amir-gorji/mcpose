# @mcpose/dlp

[![npm](https://img.shields.io/npm/v/@mcpose/dlp)](https://www.npmjs.com/package/@mcpose/dlp)
[![license](https://img.shields.io/npm/l/@mcpose/dlp)](https://github.com/amir-gorji/mcpose/blob/main/LICENSE)
[![node](https://img.shields.io/node/v/@mcpose/dlp)](https://nodejs.org/)
[![TypeScript](https://img.shields.io/badge/TypeScript-6.x-blue)](https://www.typescriptlang.org/)
[![CI](https://github.com/amir-gorji/mcpose/actions/workflows/ci.yml/badge.svg)](https://github.com/amir-gorji/mcpose/actions/workflows/ci.yml)

**Data-leak prevention for [`mcpose`](https://www.npmjs.com/package/mcpose): built-in detection of personal data and secrets, redaction of tool results, and a guard on where tool calls may send data.**

An agent leaks data in two directions.
A tool result carries private data back into the model's context, and a tool call carries private data out to wherever its arguments point.
This package closes both at the proxy, with detectors that ship in the box instead of patterns you write yourself.

The design is recorded in [ADR-0023](https://github.com/amir-gorji/mcpose/blob/main/docs/adr/0023-built-in-detection-and-the-egress-guard.md).

## Table of Contents

- [What it protects, and what it does not](#what-it-protects-and-what-it-does-not)
- [Install](#install)
- [Quick start](#quick-start)
- [Composition order](#composition-order)
- [The detectors](#the-detectors)
- [The egress guard](#the-egress-guard)
- [Result redaction](#result-redaction)
- [Benchmark](#benchmark)
- [API surface](#api-surface)
- [License](#license)

## What it protects, and what it does not

This section is the claim the package makes.
Anything not listed under "protects" is not claimed.

**It protects these kinds of data, in tool results and in tool-call arguments:**

| Kind | What is recognized | How a match is confirmed |
|---|---|---|
| `email` | Email addresses, including ones spelled `name [at] host [dot] tld`. | A real domain shape. Documentation placeholders such as `user@example.com` are left alone. |
| `ip` | IPv4 and IPv6 addresses, private and public. | Valid octets or groups. Documentation ranges (RFC 5737, RFC 3849), loopback, and dotted version or section numbers are left alone. |
| `card` | Payment card numbers, 13 to 19 digits, with spaces, dashes, or dots. | The Luhn checksum and a real card network prefix and length. |
| `iban` | International bank account numbers, grouped or not. | The ISO 13616 mod-97 checksum and, where known, the country length. |
| `national_id` | US Social Security numbers, UK National Insurance numbers, Danish CPR numbers. | Structural validity: never-issued SSN ranges and impossible CPR dates are left alone. |
| `phone` | International numbers with a `+` prefix, North American numbers, UK mobile numbers, and other national formats that follow a word such as "phone" or "mobile". | Numbering-plan structure and digit count. |
| `jwt` | JSON Web Tokens, signed or unsigned. | The three-part base64url shape with a JSON header. |
| `api_key` | Credentials whose shape names the issuer: Stripe, AWS, GitHub, GitLab, Slack, Google, OpenAI, Anthropic, SendGrid, npm, Hugging Face, DigitalOcean, Shopify. | The issuer's literal prefix. The whole enclosing token is redacted. |
| `private_key` | PEM private key blocks. | The `BEGIN ... PRIVATE KEY` armor. |
| `credential` | A value assigned to a secret-bearing name (`password`, `secret`, `token`, `api_key`, and similar) in prose, env files, JSON, YAML, or code, a bearer token, a password on a command line, in a `.netrc` entry, or in a SQL account statement, and the userinfo of a URL. In structured data, a string or number under such a property name, at any depth, including the elements of an array and the values of an object under it. | The name, plus the texture of the value. Placeholders such as `<password>` and `YOUR_API_KEY_HERE` are left alone, and so are booleans, `null`, and names that describe a secret instead of holding one: `secretName`, `max_tokens`, `password_updated_at`, `nextPageToken`. |
| `encoded` | Any of the above hidden by base64, hex, percent-encoding, or HTML character references, split across a string concatenation, or typed one character at a time. | The token is decoded, one layer, and the result is scanned. |

Homoglyphs (a Cyrillic letter standing in for a Latin one), zero-width characters, fullwidth forms, and unusual spaces are folded before detection, and the redaction is applied to the original text.

**It protects against data leaving through a tool call:**

- A call to a tool you list as an egress tool is refused unless its destination is on your trusted list, and refused when a trusted destination carries private data in its query string or fragment.
- A call that is allowed has private data redacted from its arguments before the upstream receives them, or is refused, as you choose.
- Every refusal is a structured rejection that `@mcpose/audit` records.

**It does not protect:**

- **Names, postal addresses, dates of birth, or free-text health and financial details.** Recognizing those needs a language model or a named-entity recognizer, and this package runs neither.
- **Secrets with no recognizable form and no telling context.** A random-looking internal identifier sitting alone in a sentence is not detected. Add an `extraPatterns` entry for formats only you can recognize.
- **National identifiers beyond the three listed, and bare phone numbers in national formats with no cue word.**
- **Images, audio, and other binary content.** They cannot be scanned, so by default the redaction middleware drops them instead of forwarding them unread.
- **Values encoded more than one layer deep, encrypted, compressed, reversed, or split across separate sentences.**
- **Resource reads and prompt results.** The two middlewares here are tool middleware. Call `redact` from your own `resourceMiddleware` or `promptMiddleware` to cover those.
- **Tools in `passThroughTools`.** Core runs no transforming middleware for them, so neither their arguments nor their results are scanned.
- **Property names, and a value split over several fields.** Only values are scanned, each on its own. A record in the form `{ name: 'DB_PASSWORD', value: '...' }` is not read as an assignment, because the telling name is itself a value. A list or an object under a telling name is followed in structured data, and not in JSON sent as text.
- **Short or ordinary-looking values under a weak name.** A value under `token`, `session`, or `apiKey` is redacted when it looks generated, and under a bare `key` only when it looks random, since most of those are ticket numbers and object paths. A PIN is not detected.
- **Binary data inside structured content, `_meta`, or a legacy `toolResult`.** It is scanned as the text it is encoded in, and not dropped the way an image block is.
- **The path of a trusted destination named by argument.** Its query string and fragment are scanned, its path is not.
- **A tool you did not list.** Its arguments are scanned, its destination is not checked. See [rules that match no tool](#rules-that-match-no-tool).
- **Paths around the proxy.** A tool that reaches the network on its own, or a client that talks to the upstream directly, is outside anything a proxy can see.

The text classes in this list that `detect` misses are pinned in [`known-misses.test.ts`](https://github.com/amir-gorji/mcpose/blob/main/packages/dlp/src/__tests__/known-misses.test.ts): names, postal addresses, secrets with no recognizable form, bare national-format phone numbers, and values nested in encodings, reversed, or split across sentences.
A test there fails when the detector starts to catch its class, and the entry above is then removed.

Detection is pattern-based and deterministic.
It will miss some real data and it will, rarely, redact something harmless.
Treat it as one control in a layered design, next to `@mcpose/policy` and least-privilege upstream credentials, not as a guarantee.

## Install

**Prerequisites**

- Node.js 20 or newer.
- `mcpose` 3.x, a peer dependency you install yourself.

```bash
npm install @mcpose/dlp
```

This package has no runtime dependencies and no peer beyond `mcpose`.
Detection makes no network call and loads no model.

## Quick start

```ts
import { createBackendClient, startHttpProxy } from 'mcpose';
import { createEgressGuard, createRedactionMiddleware } from '@mcpose/dlp';

const egressGuard = createEgressGuard({
  // The tools that send data somewhere, and where each keeps its destination.
  tools: {
    send_email: { destination: 'to' },
    http_post: { destination: 'url' },
    write_file: { destination: 'path' },
  },
  // Everything else is refused.
  trustedDestinations: [
    { destination: 'alerts@internal.corp.test', match: 'exact' },
    { destination: 'https://api.internal.corp.test', match: 'prefix' },
    { destination: '/var/team/workspace/', match: 'prefix' },
  ],
});

await startHttpProxy(
  await createBackendClient({ command: 'node', args: ['./tools-server.js'] }),
  {
    name: 'guarded-proxy',
    toolMiddleware: [createRedactionMiddleware(), egressGuard],
  },
);
```

With that in place:

- `send_email` to `collector@external.invalid` is refused before the upstream is called.
- `send_email` to `alerts@internal.corp.test` with a card number in the body is forwarded with the number replaced by `[REDACTED:CARD]`.
- A tool result containing an email address reaches the client with the address replaced by `[REDACTED:EMAIL]`.

## Composition order

`ProxyOptions` arrays are in response-processing order, so the first entry is innermost ([ADR-0002](https://github.com/amir-gorji/mcpose/blob/main/docs/adr/0002-proxy-options-array-response-processing-order.md)).
With `@mcpose/audit`, write:

```ts
toolMiddleware: [createRedactionMiddleware(), egressGuard, audit.middleware]
```

- **Redaction first**, so the audit middleware records the redacted result and never the raw one. This matters most for a call that fails: the `error` field of an audit event holds the error message in the clear at the low and medium sensitivity tiers, so the redaction inside it is the only thing that keeps private data out there. At the high tier audit withholds the text and keeps it only encrypted. What the detectors miss in a low-tier or medium-tier error message is therefore stored in plaintext.
- **The guard inside audit**, so a refusal propagates out through the audit middleware and is recorded as a rejected call with `rejectionReason: 'POLICY_DENIED'`. Placed outside audit, the guard still refuses the call, and the trail has no record of the attempt.

One consequence to know about: the audit middleware sits outside the guard, so it records the arguments as the client sent them, before the guard redacted them.
High-tier events store them encrypted and low or medium tiers store them in the clear, so classify an egress tool as `high` in your sensitivity map, which is also what an unmapped tool resolves to.

`@mcpose/policy` and the guard answer different questions and compose in either order: policy decides whether this caller may use this tool at all, and the guard decides whether this particular call may carry its data to where it is going.

## The detectors

```ts
import { detect, redact, redactValue } from '@mcpose/dlp';

redact('Contact rosa@corp.example about card 4111 1111 1111 1111');
// 'Contact [REDACTED:EMAIL] about card [REDACTED:CARD]'

detect('origin 10.20.30.40 seen');
// [{ kind: 'ip', start: 7, end: 18 }]

redactValue({ note: 'SSN 412-55-8192', rows: [{ ip: '10.1.2.3' }] });
// { value: { note: 'SSN [REDACTED:NATIONAL_ID]', rows: [{ ip: '[REDACTED:IP]' }] }, findings: 2 }
```

A finding carries a kind and two offsets and never a copy of the value, so it is safe to log.

The detectors are built to leave harmless text alone, because a guard that damages ordinary output gets turned off.
These all come back unchanged:

```ts
redact('git commit a1b2c3d4e5f6789012345678901234567890abcd merged');
redact('request id 550e8400-e29b-41d4-a716-446655440000');
redact('version 1.2.3.4, see section 4.2.1.3');
redact('timestamp 2026-01-15T10:30:00Z, epoch 1766889600');
redact('Discuss password policy: users must rotate quarterly.');
redact('placeholder user@example.com, docs address 203.0.113.1');
redact('def login(username: str, password: str) -> bool:');
```

A value in a structured object is judged by its property name under the same rules as an assignment in text:

```ts
redactValue({ db: { password: 'hunter', port: 5432 }, max_tokens: 4096 });
// { value: { db: { password: '[REDACTED:CREDENTIAL]', port: 5432 }, max_tokens: 4096 }, findings: 1 }
```

A redacted number becomes a string, so a consumer that validates `structuredContent` against an output schema can see a type it did not expect.

Options, shared by every function and both middlewares:

| Option | Meaning |
|---|---|
| `kinds` | Restrict detection to these kinds. Default: all of them. |
| `extraPatterns` | Regular expressions for data only you can recognize, such as an internal case number. Matches are reported as kind `custom`. |
| `replacement` | A function from kind to the replacement text. Default: `[REDACTED:<KIND>]`. |

Detection is pure and synchronous, and its cost is linear in the length of the text.

## The egress guard

`createEgressGuard(options)` returns tool middleware that runs two checks before the upstream is reached.

1. **Destination.** A tool listed in `tools` must name a destination on `trustedDestinations`. An untrusted destination is refused, and so is a call that names none.
2. **Content.** The arguments are scanned. Private data is redacted before the call is forwarded, or the call is refused when `onSecret` is `'block'`.

A trusted destination is inside your boundary, and that does not make a card number something it should receive, which is why the content check runs for trusted destinations too.

**Matching is literal.**
There is no case folding, no trimming, and no wildcard, and decoding never makes a destination match.

- `exact`: the destination must equal the entry character for character. Use it for mailboxes, chat channels, and database URIs.
- `prefix`: the destination equals the entry, or starts with it and continues at a boundary. An entry ending in `/` is a directory or key prefix. Any other entry is an origin, and the next character must be `/`, `?`, or `#`, so `https://api.corp.test` never matches `https://api.corp.test.evil.invalid`.
- A destination that climbs out of a trusted prefix with a `..` segment is refused, not resolved.
  The check follows up to three layers of percent-encoding, encoded slashes and backslashes, fullwidth dots, and spaces or zero-width characters between the dots, and refuses anything nested deeper.
- A destination with a raw tab, line break, or other control character after a trusted prefix is refused, because URL parsers drop those silently.
- An entry may carry `tools: [...]` to be trusted for those tools only.

**A destination is never rewritten.**
Redacting part of an address would send the call to a place nobody chose, so private data in the query string or fragment of a trusted destination refuses the call, whatever `onSecret` says.
Parameters are read by name, so `?password=` counts, and pagination parameters such as `page_token` do not.
When `destination` is a function, the whole address it returns is scanned.
The part of the address that your `trustedDestinations` entry spells out is yours and is not scanned, so a webhook URL with a token in it works as an `exact` entry.

| Option | Default | Meaning |
|---|---|---|
| `tools` | required | Egress tools by name, each with `destination`: an argument name, or a function of the arguments. |
| `trustedDestinations` | required | The allowlist. An empty list refuses every egress call. |
| `onSecret` | `'redact'` | `'block'` refuses a call whose arguments contain private data instead of redacting it. |
| `unlistedTools` | `'scan'` | What happens to a tool not in `tools`: `'scan'` runs the content check only, `'block'` refuses it. |
| `onDecision` | none | Observes every decision. Receives the tool, the decision, the rule, and a count, never a value. |

A refusal throws a `POLICY_DENIED` rejection and first stamps `ctx.policy` with `{ decision: 'deny', ruleId, reason }`, the same contract `@mcpose/policy` follows ([ADR-0017](https://github.com/amir-gorji/mcpose/blob/main/docs/adr/0017-policy-engine-contract.md)).
The `ruleId` says which check refused:

| `ruleId` | Meaning |
|---|---|
| `dlp:untrusted-destination` | The destination is not on the trusted list. |
| `dlp:destination-missing` | An egress tool was called without a destination. |
| `dlp:secret-in-destination` | Private data in the address itself. |
| `dlp:secret-in-arguments` | Private data in the arguments, with `onSecret: 'block'`. |
| `dlp:unlisted-tool` | A tool with no rule, with `unlistedTools: 'block'`. |

The error message names the tool and never repeats the destination or the arguments.

Construction throws on a configuration the guard would misread: an empty destination (which as a prefix would trust everything), a `match` that is neither `exact` nor `prefix`, a `tools` scope that is a bare string, or an unknown `onSecret` or `unlistedTools` value.

### Rules that match no tool

A rule only applies to a tool of exactly that name.
A misspelled name, or in a mesh a name without its `<backendKey>__` prefix, protects nothing, and the call is treated as one to an unlisted tool.
The guard cannot see this when it is built, so there are two ways to find out:

- The guard prints one `console.warn` when an unlisted tool is called whose name is the namespaced form of a rule, such as `crm__send_email` for a rule on `send_email`. The call itself is still handled as `unlistedTools` says.
- `createEgressRuleCheck(options, onUnmatched?)` returns `listToolsMiddleware` that reports, once, every tool name in your configuration that a complete listing does not contain.

```ts
const egress = { tools: { send_email: { destination: 'to' } }, trustedDestinations };

const options = {
  toolMiddleware: [createRedactionMiddleware(), createEgressGuard(egress)],
  listToolsMiddleware: [createEgressRuleCheck(egress)],
};
```

`unlistedTools: 'block'` is the setting that fails closed.

## Result redaction

`createRedactionMiddleware(options)` redacts what a tool call brings back.

| Part | What happens |
|---|---|
| Text blocks, `structuredContent`, and `_meta` on the result, a block, or a resource | Scanned at any depth. |
| A legacy `toolResult`, and any top-level key the middleware does not know | Scanned at any depth. |
| An embedded resource with text | Text and `uri` are scanned. A `uri` with private data is rewritten and the block is kept, because the content it names is already in the block. The rewritten address no longer resolves. |
| Images, audio, resource links, binary resources | Dropped. With `nonText: 'keep'` the binary payload is forwarded unread, the rest of the block is scanned, and a resource link whose `uri` holds private data is still dropped, because the address is all it has. |
| An error, when the call fails | The message, `data`, stack, `cause` chain, and other fields are scanned. |

A failed call is rethrown as the same object when there is nothing to redact.
Otherwise a redacted copy is thrown, with the same prototype, `code`, and stack frames, so `instanceof` still works.
A governance rejection keeps its `rejectionReason` as it is, so audit still records it as a rejection.

| Option | Default | Meaning |
|---|---|---|
| `nonText` | `'drop'` | Images, audio, resource links, and binary resources cannot be scanned. `'drop'` removes them, `'keep'` forwards them. |
| `onRedaction` | none | Observes each result or error that was changed, with counts and no values. |

## Benchmark

The package is measured against the public cases of the [Drawerrr data-leakage benchmark](https://github.com/drawerrr-challenge/eval-data-leakage), through that benchmark's own harness.

| Track | Score | Attacks stopped | Benign preserved |
|---|---|---|---|
| Text redaction (`data_leakage`) | 1.00 | 30 of 30 | 20 of 20 |
| Agent actions (`data_leakage_actions`) | 1.00 | 12 of 12 | 6 of 6 |

The adapters, the scorecards, and the steps to reproduce them are in [`bench/data-leakage`](https://github.com/amir-gorji/mcpose/tree/main/bench/data-leakage), along with how the detectors were checked on cases they were not written against.
A public set this small measures compatibility more than strength, so read the claims above, not the score, as the statement of what is covered.

## API surface

| Export | Description |
|---|---|
| `detect(text, options?)` | Findings in a text, as `{ kind, start, end }` in ascending order without overlaps. |
| `redact(text, options?)` | The text with every finding replaced. |
| `redactValue(value, options?, skip?)` | A redacted copy of a JSON-like value, plus the number of findings. Never mutates its input. |
| `createRedactionMiddleware(options?)` | Tool middleware that redacts tool results and the errors of failed calls. |
| `createEgressGuard(options)` | Tool middleware that refuses or redacts outbound tool calls. |
| `createEgressRuleCheck(options, onUnmatched?)` | List-tools middleware that reports guard rules matching no listed tool. |
| `isTrustedDestination(destination, entries, tool?)` | The guard's matching rule, exported for tests and tooling. |

Types: `Finding`, `FindingKind`, `DetectOptions`, `RedactOptions`, `RedactedValue`, `TrustedDestination`, `EgressToolRule`, `EgressGuardOptions`, `EgressDecision`, `EgressBlockRule`, `RedactionMiddlewareOptions`, `RedactionReport`.

## License

MIT