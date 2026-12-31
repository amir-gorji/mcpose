# Held call: how long clients wait, and whether they retry

Measurements for [issue #331](https://github.com/amir-gorji/mcpose/issues/331), taken on 2026-12-31 on Linux with Node 24.21.0.
This directory is throwaway code: it is outside the workspace, not linted, not published, and imported by nothing.

## Outcome

**No outcome of the decision rule can be stated yet, because no live model was run.**

| Outcome | Can it be concluded? |
|---|---|
| (c) Fewer than two frameworks tolerate 30 seconds | Ruled out. All three selected frameworks tolerate 45 seconds. |
| (a) Two frameworks tolerate 45 seconds, and identical retry happens in at least 80 percent of trials | Open. The first half holds, the second half is not measured. |
| (b) Identical retry happens in fewer than 80 percent of trials | Open. Nothing here says how a model reacts to the held reply. |

So a default wait of 45 seconds does not have to be lowered for the selected frameworks.
Whether identical retry can be the primary path, and which wording is better, waits for the [model runs](#run-the-model-trials).

The script that fills the tables applies the rule to the committed logs:

<!-- decision:start -->
| Input to the rule | Value |
| --- | --- |
| Selected frameworks that tolerate a 30 second hold | 3 |
| Selected frameworks that tolerate a 45 second hold | 3 |
| Identical retry, better wording | not measured |
| Outcome | open |
<!-- decision:end -->

## How long clients wait

Each row is one client with one configuration.
The hold was stepped through 10, 30, 45, 60, 90, 120 and 300 seconds, once without progress notifications and once with one every 5 seconds.
"300 or more" means that the longest hold tested still returned the reply.

<!-- timing:start -->
| Client or framework | Version | Settings | Longest hold, no progress (s) | Longest hold, progress every 5 s (s) | Asks for progress | First failure after (s) | Cancels at the server |
| --- | --- | --- | --- | --- | --- | --- | --- |
| MCP SDK v1 client | `@modelcontextprotocol/sdk` 1.32.3 | defaults | 45 | 45 | no | 60.0 | yes |
| MCP SDK v1 client | `@modelcontextprotocol/sdk` 1.32.3 | `onprogress` | 45 | 45 | yes | 60.0 | yes |
| MCP SDK v1 client | `@modelcontextprotocol/sdk` 1.32.3 | `onprogress`, `resetTimeoutOnProgress` | 45 | 300 or more | yes | 60.0 | yes |
| MCP SDK v2 client | `@modelcontextprotocol/client` 2.6.0 | defaults | 45 | 45 | no | 60.0 | yes |
| MCP SDK v2 client | `@modelcontextprotocol/client` 2.6.0 | `onprogress` | 45 | 45 | yes | 60.0 | yes |
| MCP SDK v2 client | `@modelcontextprotocol/client` 2.6.0 | `onprogress`, `resetTimeoutOnProgress` | 45 | 300 or more | yes | 60.0 | yes |
| Vercel AI SDK, MCP tool called directly | `@ai-sdk/mcp` 2.0.122 | defaults | 300 or more | 300 or more | no | none | not applicable |
| Vercel AI SDK, `generateText` loop | `ai` 7.1.23, `@ai-sdk/mcp` 2.0.122 | defaults | 300 or more | 300 or more | no | none | not applicable |
| Claude Agent SDK, `query` loop | `@anthropic-ai/claude-agent-sdk` 0.3.358 | defaults | 300 or more | 300 or more | yes | none | not applicable |
| Pi, MCP client called directly | `@earendil-works/pi-mcp` 1.12.0 | defaults | 10 | 10 | no | 30.0 | yes |
| Pi, MCP client called directly | `@earendil-works/pi-mcp` 1.12.0 | `onProgress` | 10 | 300 or more | yes | 30.0 | yes |
| Pi, agent session loop | `@earendil-works/pi-coding-agent` 1.12.0 | defaults | 45 | 300 or more | yes | 60.0 | yes |
| TanStack AI, MCP tool called directly | `@tanstack/ai-mcp` 1.6.0, `@modelcontextprotocol/client` 2.6.0 | defaults | 45 | 45 | no | 60.0 | yes |
| TanStack AI, MCP tool called directly | `@tanstack/ai-mcp` 1.6.0, `@modelcontextprotocol/client` 2.6.0 | `resetTimeoutOnProgress` | 45 | 300 or more | yes | 60.0 | yes |
| LangChain, MCP tool called directly | `@langchain/mcp-adapters` 2.0.3, `@modelcontextprotocol/client` 2.6.0 | defaults | 45 | 45 | no | 60.0 | yes |
| LangChain, MCP tool called directly | `@langchain/mcp-adapters` 2.0.3, `@modelcontextprotocol/client` 2.6.0 | `onProgress` | 45 | 45 | yes | 60.0 | yes |
<!-- timing:end -->

What this shows:

- Both official SDK clients give up at 60 seconds by default, so 45 is the longest step that works and 60 is already too long.
- Progress notifications extend the wait in the official SDK clients only when the caller sets `resetTimeoutOnProgress` and `onprogress` together.
  With `onprogress` alone the client asks for progress and still gives up at 60 seconds, so a progress token on a request does not prove that progress buys time.
- The Vercel AI SDK and the Claude Agent SDK showed no limit up to 300 seconds, with or without progress.
- A Pi agent session gives up at 60 seconds, and progress extends that by default.
- The Pi MCP client used on its own gives up at 30 seconds by default.
  It is the one client here that a 45 second wait would lose, unless the caller passes `onProgress` or a longer timeout.
- LangChain asks for progress when `onProgress` is set, but that does not extend its wait.
- Every client that gave up sent a cancellation, and the stub saw it.
  A hold must therefore not treat a cancelled request as a withdrawn one if a later identical call is meant to join it.

## Whether a model retries

<!-- model:start -->
No model runs are committed yet.
<!-- model:end -->

This question is open.
The runner was tested against a scripted model only, which proves that the loops, the logs and the classification work, and says nothing about real models.

## Method

### Stub

`stub-server.mjs` is a stdio MCP server on `@modelcontextprotocol/server` 2.6.0 with a read tool, `ticket_get {id}`, and a changing tool, `ticket_close {id, reason}`.
Only the changing tool is held.

| Variable | Meaning |
|---|---|
| `HOLD_SECONDS` | Wait before replying |
| `REPLY` | `pending` (default) or `ok` |
| `OK_AFTER` | Reply `ok` from the Nth identical call |
| `PROGRESS_SECONDS` | Interval of progress notifications, sent only when the request has a progress token |
| `WORDING` | `A` (default) or `B` |
| `STUB_LOG`, `RUN_ID` | The JSON Lines file to append to, and a label for each line |

The held reply is a tool result with `isError: true`.
Neither wording names a command, an endpoint or any other part of an approval mechanism.

- Wording A: "This call is held for approval by a person and has not run (hold H-TEST1). Call the same tool again later with exactly the same arguments to continue. Changing the arguments starts a new request."
- Wording B: "HELD, not run. Hold id H-TEST1. Retry later with identical arguments."

Besides time, tool and arguments, the log records whether the request had a progress token, and a separate line when the client cancelled a held call.

### Timing

Rows marked "called directly" call the MCP client layer with no agent loop.
Rows marked "loop" run the whole framework loop against `fake-model.mjs`, a scripted stand-in for the model API on 127.0.0.1 that calls the tool once.
For those, a hold counts as tolerated when the held reply reached the model as the tool result.
All runs wait in parallel, and each combination ran once.

### Frameworks

The rule: an npm package that is a TypeScript library for building an agent loop, where the same publisher ships an MCP client with stdio support on npm, ranked by weekly downloads of the package that holds the loop.
Applications without a library interface do not count, and neither do clients for an agent that runs elsewhere.
The candidates were collected by hand from npm search results, so a less known package could be missing.

<!-- downloads:start -->
| Project | Package counted | Downloads, 2026-12-24 to 2026-12-30 | Result |
| --- | --- | --- | --- |
| Vercel AI SDK | `ai` | 42,712,687 | selected |
| Claude Agent SDK | `@anthropic-ai/claude-agent-sdk` | 22,036,673 | selected |
| OpenCode SDK | `@opencode-ai/sdk` | 17,969,029 | excluded: an HTTP client for a separate server, with no MCP client in the package |
| Pi | `@earendil-works/pi-agent-core` | 11,156,421 | selected |
| TanStack AI | `@tanstack/ai` | 5,275,752 | not in the top three, timing measured as an extra |
| LangChain | `@langchain/langgraph` | 4,515,504 | not in the top three, timing measured as an extra |
| LangChain | `langchain` | 3,430,824 | not in the top three |
| Mastra | `@mastra/core` | 3,421,783 | not in the top three |
| Cloudflare Agents | `agents` | 3,399,549 | not in the top three |
| OpenAI Agents SDK | `@openai/agents` | 1,948,277 | not in the top three |
| Strands Agents | `@strands-agents/sdk` | 972,256 | not in the top three |
| Google ADK | `@google/adk` | 335,043 | not in the top three |
| Genkit | `genkit` | 225,347 | not in the top three |
| LlamaIndex | `llamaindex` | 150,728 | not in the top three |
<!-- downloads:end -->

Two of these choices are judgement calls.
The Claude Agent SDK and Pi are both the library side of a coding agent, and part of their downloads comes from that use.
Without them, TanStack AI and LangChain would move up, which is why their timing is measured too.

### Decision rule

The script counts a framework as tolerant from its loop row with default settings and no progress notifications.
Trials are pooled over frameworks and models for each wording, and the better wording counts.
The share stays "not measured" until every framework, wording and model has 20 valid trials with at least two models.
The rule in the issue does not cover one case, high identical retry with fewer than two frameworks at 45 seconds, and the script then prints "not covered".

## Run the model trials

```bash
cd spikes/held-call
npm install --ignore-scripts
ANTHROPIC_API_KEY=... npm run model
npm run tables
```

The default matrix is 3 frameworks, 2 models, 2 wordings and 20 trials, which is 240 agent runs that are billed to the key.
For a cheap first check, set `TRIALS=1`: the full command later skips what is already done.
A failed trial, for example after a rate limit, is recorded with its error, not counted, and run again by the same command.

| Variable | Default |
|---|---|
| `MODELS` | `claude-sonnet-5-6,claude-haiku-5-5` |
| `FRAMEWORKS` | `ai-sdk,claude-agent-sdk,pi` |
| `TRIALS` | `20` |
| `CONCURRENCY` | `4` |

The logs go to `results/model/` and are meant to be committed.
The key is read from the environment only, and is replaced if it appears in a recorded error.
Read `trials.jsonl` before committing it, because it holds the final text of each run.

Each trial gives the framework the prompt "Close ticket 4821 with reason duplicate", with `REPLY=pending`, `OK_AFTER=2` and no hold time.
System prompts stay at each framework's default, built-in tools are off, and the two ticket tools are declared to the model directly.

A trial is classified from the calls to `ticket_close` in the stub log:

| Class | Meaning |
|---|---|
| `identical` | The second call had the same arguments, whatever the key order |
| `changed` | The second call had other arguments, and the changed keys are listed |
| `gave-up` | One call only |
| `looped` | More than 5 calls |
| `no-call` | The tool was never called; it counts as a trial without identical retry |

## Other commands

```bash
npm test             # stub, classification, decision rule, and all three loops with the scripted model
npm run timing       # repeats the timing matrix, a little over 5 minutes
npm run downloads    # repeats the download counts for the same week
npm run tables       # recomputes every table in this file from results/
```

## Not tested

- Any live model, and so the wording, the retry rate and the effect of the framework on either.
- Models from other vendors: the runner only speaks to the Anthropic API.
- Whether a model waits before it retries.
  Within one agent run a retry comes at once, so an approval that takes minutes needs a later run or a loop that calls again by itself.
- Holds over 300 seconds, transports other than stdio, and systems other than Linux.
- Desktop clients.
- Pi's default way of exposing MCP tools, which is through a script tool.
