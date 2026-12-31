# @mcpose/hold

**Experimental. Nothing is enforced yet.**

This package is a scaffold: the `mcpose-hold` command prints its version and its help, and does nothing else.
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

## License

MIT
