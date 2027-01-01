# How clients treat a held tool call

When a tool call needs approval, `mcpose-hold` lets the client wait, by default up to 45 seconds.
When nobody has answered by then, the client gets an error that says the call is held and has not run, and asks it to call again later with the same arguments.

Two things decide how well that works: how long the client waits, and whether the model calls again.
**The first is measured. The second is not.**

## How models behave is not measured yet

No live model was run against a held call.
So we do not know how often a model calls again with the same arguments, changes them, gives up, or calls again at once and many times.
We also do not know which wording of the reply works best.

What the package does in each case is tested, without a model:

| The client | What happens |
|---|---|
| Calls again with the same arguments | The call joins the hold, or uses the approval that came meanwhile. |
| Calls again with other arguments | It is a new call with a hold of its own, and the old hold expires. |
| Calls again many times | The calls join the hold. |
| Gives up | The hold stays until it expires, and nothing is sent. |

Until there are results, rely on a person who answers within the wait, or on [a loop that you own](../../packages/hold/README.md#hold-calls-in-your-own-loop), which calls again by itself.

## How long clients wait

Measured on 2026-12-31 on Linux with Node.js 24.21.0, over stdio.
The server was a stub that waits before it replies, and not `mcpose-hold` itself.
The steps were 10, 30, 45, 60, 90, 120 and 300 seconds, so "45" means that 45 worked and 60 did not.

| Client or framework | Version | Settings | Longest hold, in seconds | With progress notifications |
|---|---|---|---|---|
| MCP SDK v1 client | `@modelcontextprotocol/sdk` 1.32.3 | defaults | 45 | 45 |
| MCP SDK v1 client | the same | `onprogress` and `resetTimeoutOnProgress` | 45 | 300 or more |
| MCP SDK v2 client | `@modelcontextprotocol/client` 2.6.0 | defaults | 45 | 45 |
| MCP SDK v2 client | the same | `onprogress` and `resetTimeoutOnProgress` | 45 | 300 or more |
| Vercel AI SDK, `generateText` loop | `ai` 7.1.23, `@ai-sdk/mcp` 2.0.122 | defaults | 300 or more | 300 or more |
| Claude Agent SDK, `query` loop | `@anthropic-ai/claude-agent-sdk` 0.3.358 | defaults | 300 or more | 300 or more |
| Pi, agent session loop | `@earendil-works/pi-coding-agent` 1.12.0 | defaults | 45 | 300 or more |
| Pi, MCP client called directly | `@earendil-works/pi-mcp` 1.12.0 | defaults | 10 | 10 |
| Pi, MCP client called directly | the same | `onProgress` | 10 | 300 or more |
| TanStack AI, MCP tool called directly | `@tanstack/ai-mcp` 1.6.0 | defaults | 45 | 45 |
| TanStack AI, MCP tool called directly | the same | `resetTimeoutOnProgress` | 45 | 300 or more |
| LangChain, MCP tool called directly | `@langchain/mcp-adapters` 2.0.3 | defaults, or `onProgress` | 45 | 45 |

- The stub sent a progress notification every 5 seconds.
  The wrapper sends one every 10 seconds while a call is held, when the client asked for progress.
- The loops ran with a scripted stand-in for the model, which shows that the reply reaches the model and not what a model does with it.
- Clients that gave up sent a cancellation.
  The wrapper does not end the hold for that, so a later identical call joins it.

The method, the raw logs and the rows that are left out here are in [`spikes/held-call`](../../spikes/held-call/README.md).

## What to set

- The default wait of 45 seconds fits all rows above but the Pi MCP client when it is called directly with its defaults, which gives up at 30 seconds.
- Set `defaults.holdWait` in the policy below the timeout of your client, or raise the timeout of the client.
- When approvals usually take minutes, a longer wait does not help most clients.
  Use a loop that calls again.

## Not measured

- Any live model.
- Desktop clients.
- Holds of more than 300 seconds, clients that connect over HTTP, and systems other than Linux.
