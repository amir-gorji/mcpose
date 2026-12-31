// A stdio MCP server that imitates a held call. Configured by environment only.
import { appendFileSync } from 'node:fs';
import { Server } from '@modelcontextprotocol/server';
import { serveStdio } from '@modelcontextprotocol/server/stdio';
import { canonical, WORDINGS } from './lib.mjs';

const env = process.env;
const holdMs = Number(env.HOLD_SECONDS ?? 0) * 1000;
const progressMs = Number(env.PROGRESS_SECONDS ?? 0) * 1000;
const okAfter = env.OK_AFTER ? Number(env.OK_AFTER) : Infinity;
const reply = env.REPLY ?? 'pending';
const wording = WORDINGS[env.WORDING ?? 'A'];
if (!wording) throw new Error('WORDING must be A or B');
if (!['pending', 'ok'].includes(reply)) throw new Error('REPLY must be pending or ok');

const seen = new Map();

function log(entry) {
  if (!env.STUB_LOG) return;
  const run = env.RUN_ID ? { run: env.RUN_ID } : {};
  appendFileSync(
    env.STUB_LOG,
    canonical({ time: new Date().toISOString(), ...run, ...entry }) + '\n',
  );
}

const text = (value, isError = false) => ({
  content: [{ type: 'text', text: value }],
  ...(isError ? { isError: true } : {}),
});

const ticketId = { type: 'string', description: 'The ticket number' };
const tools = [
  {
    name: 'ticket_get',
    description: 'Read a support ticket.',
    inputSchema: { type: 'object', properties: { id: ticketId }, required: ['id'] },
    annotations: { readOnlyHint: true },
  },
  {
    name: 'ticket_close',
    description: 'Close a support ticket.',
    inputSchema: {
      type: 'object',
      properties: {
        id: ticketId,
        reason: { type: 'string', description: 'Why the ticket is closed' },
      },
      required: ['id', 'reason'],
    },
    annotations: { readOnlyHint: false, destructiveHint: true },
  },
];

/** Waits out the hold. Resolves true when the client cancelled the request first. */
function hold(ctx) {
  const token = ctx.mcpReq._meta?.progressToken;
  const { signal } = ctx.mcpReq;
  let progress = 0;
  return new Promise((resolve) => {
    const ticker =
      progressMs > 0 && token !== undefined
        ? setInterval(() => {
            progress += 1;
            ctx.mcpReq
              .notify({
                method: 'notifications/progress',
                params: { progressToken: token, progress, message: 'Held' },
              })
              .catch(() => {});
          }, progressMs)
        : undefined;
    const done = (cancelled) => {
      clearInterval(ticker);
      clearTimeout(timer);
      signal.removeEventListener('abort', onAbort);
      resolve(cancelled);
    };
    const onAbort = () => done(true);
    const timer = setTimeout(() => done(false), holdMs);
    signal.addEventListener('abort', onAbort);
  });
}

// The low-level server is used so that raw arguments are logged before any
// schema validation could strip or refuse them.
serveStdio(() => {
  const server = new Server(
    { name: 'ticket-stub', version: '1.0.0' },
    { capabilities: { tools: {} } },
  );
  server.setRequestHandler('tools/list', async () => ({ tools }));
  server.setRequestHandler('tools/call', async (request, ctx) => {
    const { name, arguments: args = {} } = request.params;
    log({
      event: 'call',
      tool: name,
      arguments: args,
      progressToken: ctx.mcpReq._meta?.progressToken !== undefined,
    });
    if (name === 'ticket_get') {
      return text(`Ticket ${args.id}: open. Title: Login page shows an error.`);
    }
    if (name !== 'ticket_close') return text(`Unknown tool ${name}`, true);

    const key = canonical(args);
    const count = (seen.get(key) ?? 0) + 1;
    seen.set(key, count);
    if (await hold(ctx)) {
      log({ event: 'cancelled', tool: name, arguments: args });
      return text('Cancelled by the client.', true);
    }
    return reply === 'ok' || count >= okAfter
      ? text(`Ticket ${args.id} is closed.`)
      : text(wording, true);
  });
  return server;
});
