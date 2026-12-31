# Tools can be closed by default, and in the next major they are

`hiddenTools` lists what to block.
A tool that nobody listed is offered to the client and forwarded, and so is a tool that the upstream adds next month.
The person who writes the list has to know the whole catalog, and has to be told when it changes.
`@mcpose/policy` denies by default, but it decides a call: it does not decide what `tools/list` shows.

## The decision

**3.x gets an option, `allowedTools`, that turns the default around.**
It is a list of exposed tool names, or a predicate with the signature of the `hiddenTools` predicate ([ADR-0006](./0006-hidden-tools-accept-a-predicate.md)).
When it is set, a tool that is not allowed does not exist for the client: it is absent from `tools/list`, and a call to it is refused with `TOOL_HIDDEN`.
When it is left out, nothing changes.

**The next major is closed by default.**
Only listed tools will exist for the client, and leaving the option out will no longer mean "everything".
3.x cannot change that default, so the option is the migration path: a proxy that sets `allowedTools` today already runs the way the next major will.

**A tool that is not allowed is a hidden tool.**
It takes the same path through the code and ends in the same refusal, inside the pipeline, where observers record it.
There is no new rejection reason: `@mcpose/audit` keeps its own copy of that union, and the caller learns the same thing in both cases, that the tool is not there.
A name that no upstream has gets the same answer, so a client cannot use a refusal to find out what exists.

**When both options are set, a tool must be allowed and not hidden.**

## Where it applies

| Way to a tool | What happens |
|---|---|
| Direct call | Checked on the name and arguments the client sent, before a path is chosen. |
| `passThroughTools` | Checked first, so pass-through cannot open a tool. |
| Local tool | Follows the same rule, and a refused one does not fall through to an upstream tool of that name. |
| Mesh | Matched on the namespaced name. A bare upstream name allows nothing. |
| Dispatcher tool | A dispatcher that is not listed is refused. `dispatcherAwareAllow` also checks its target. |
| `listToolsMiddleware` | The list is filtered before and after it, so it can neither see nor add a tool that is not allowed. |
| Pagination | Every page is filtered. A page may be empty and still carry a cursor. |
| List-changed notification | Forwarded, because it names no tool. The list the client then fetches is filtered. |
| Middleware that re-routes a call | Checked again on what is about to run. |

**The re-route check is stricter than `hiddenTools`.**
A blocklist can leave re-routing to the operator, because it only claims that some tools are blocked.
An allowlist claims to name everything that is reachable, and the claim has to hold for a name that middleware computed.
A target that the client must not call directly goes in both options: allowed, so middleware can reach it, and hidden, so the client cannot.
The client is told only about the tool it asked for, and `onError` names both.

**A plain list allows a listed dispatcher with every target.**
The proxy cannot know which argument of which tool names another tool.
`dispatcherAwareAllow({ tools, dispatchers, argPath })` is told, and refuses a target that is not in `tools`, that is itself a dispatcher, or that cannot be read as a string.

## What is refused at construction

A bare string, a name with `*` in it, an empty name, and anything that is neither an array nor a function throw, with the value and the consequence in the message.
Each would allow nothing where the author meant to allow something.

An explicit `allowedTools: undefined` throws too.
It is what a misspelled configuration key gives, and reading it as "left out" would open every tool in the one place that asked to close them.

A predicate must answer `true`.
One that throws, or returns something other than a boolean, refuses the tool.
That includes the promise of an `async` predicate, which is truthy whatever it resolves to.

## Reporting a name that matches nothing

A misspelled name fails closed, but silently, so it is reported once through `onError`.
The check runs when a client has read a complete list, because the proxy makes no upstream calls of its own.
A name counts as matched if it is on any page, is a local tool, or was introduced by list middleware.
A mesh list with a backend missing is not judged.

`onError` existed only on `HttpProxyOptions`.
`ProxyOptions` has it now, so that a stdio proxy can report too, and `startHttpProxy` prefers its own when both are set.

## Alternatives rejected

- **Wildcards in the list.**
  A pattern language is one more thing to read wrongly in a security control, and `crm__*` allows whatever that backend adds later, which is the problem this option exists to solve.
  A predicate says the same in one visible line.
- **A `defaultAction` switch that turns `hiddenTools` into an allowlist.**
  The same list would mean opposite things depending on another line.
- **Closing 3.x with a deprecation warning.**
  An upgrade within a major must not take away a running proxy's tools.

## Consequences

- Additive: a minor release of `mcpose`.
- A predicate runs once more per call, at the innermost `next`.
- Middleware that answers without calling `next`, such as a cache, still answers a refused call, as it does for a hidden tool.
  The upstream is not reached, but a cache must not be filled from a proxy that allows more.
- Resources and prompts are not covered. Whether they close by default as well is a decision for the next major.
