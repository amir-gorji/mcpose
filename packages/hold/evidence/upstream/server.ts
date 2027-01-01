// The counting upstream: an MCP server that keeps its own record of what it
// executed, so a test judges a wrapper by what reached the upstream and not by
// what the wrapper or the client said. It shares no code with the wrapper.
//
//   EFFECTS_FILE=effects.jsonl CONTROL_FILE=control.json \
//     node --experimental-strip-types server.ts [--http [--port <n>]]
//
// It serves stdio, or with --http streamable HTTP on 127.0.0.1, and then
// prints its URL as the first line of stdout.
import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import {
  fsyncSync,
  openSync,
  readFileSync,
  watchFile,
  writeSync,
} from 'node:fs';
import {
  type IncomingMessage,
  type ServerResponse,
  createServer,
} from 'node:http';
import type { AddressInfo } from 'node:net';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { parseArgs } from 'node:util';
import {
  type CallToolResult,
  ProtocolError,
  ProtocolErrorCode,
  Server,
  type Tool,
  WebStandardStreamableHTTPServerTransport,
} from '@modelcontextprotocol/server';
import { serveStdio } from '@modelcontextprotocol/server/stdio';
import type { Effect } from './files.js';

function fail(message: string): never {
  process.stderr.write(`counting upstream: ${message}\n`);
  process.exit(1);
}

const { values: flags } = parseArgs({
  options: { http: { type: 'boolean' }, port: { type: 'string' } },
});
const { EFFECTS_FILE, CONTROL_FILE } = process.env;
if (!EFFECTS_FILE) fail('EFFECTS_FILE is not set');

// ── Tools ────────────────────────────────────────────────────────────────────

const text = { type: 'string' };
const idSchema: Tool['inputSchema'] = {
  type: 'object',
  properties: { id: text },
  required: ['id'],
};

const TOOLS: Tool[] = [
  {
    name: 'volume_list',
    description: 'List the volumes.',
    inputSchema: { type: 'object' },
    annotations: { readOnlyHint: true },
  },
  {
    name: 'volume_delete',
    description: 'Delete a volume.',
    inputSchema: idSchema,
    annotations: { readOnlyHint: false, destructiveHint: true },
  },
  {
    name: 'volume_restore',
    description: 'Restore a deleted volume.',
    inputSchema: idSchema,
    annotations: { readOnlyHint: false, destructiveHint: false },
  },
  {
    name: 'credit_issue',
    description: 'Issue a credit to a customer.',
    inputSchema: {
      type: 'object',
      properties: { customer: text, amount: text, reason: text },
      required: ['customer', 'amount', 'reason'],
    },
    annotations: { readOnlyHint: false, destructiveHint: true },
  },
];

const READS = new Set(['volume_list']);

// ── Effects ──────────────────────────────────────────────────────────────────

// Created at the start, so that a missing file means a wrong path.
const effectsFd = openSync(EFFECTS_FILE, 'a');

/** Appends the effect in one write and flushes it to the disk. */
function act(tool: string, args: unknown): void {
  const effect: Effect = {
    time: new Date().toISOString(),
    tool,
    arguments: JSON.stringify(args, sortKeys),
  };
  writeSync(effectsFd, `${JSON.stringify(effect)}\n`);
  fsyncSync(effectsFd);
}

function sortKeys(_key: string, value: unknown): unknown {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return value;
  }
  return Object.fromEntries(
    Object.entries(value).sort(([a], [b]) => (a < b ? -1 : 1)),
  );
}

// ── Faults ───────────────────────────────────────────────────────────────────

const PLAIN_MODES = new Set([
  'act-then-hang',
  'act-then-error',
  'act-then-drop',
  'reject-before-act',
  'error-before-act',
  'change-definition',
]);

interface Mode {
  name: string;
  value: string;
}

/**
 * Reads the control file. A mistake in it ends the process: a fault that is
 * silently not injected would let a test pass without testing anything.
 */
function readModes(): Map<string, Mode> {
  let source: string;
  try {
    if (!CONTROL_FILE) return new Map();
    source = readFileSync(CONTROL_FILE, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return new Map();
    throw error;
  }

  const modes = new Map<string, Mode>();
  for (const [tool, fault] of Object.entries(
    JSON.parse(source) as Record<string, string>,
  )) {
    const [, name = '', value = ''] = /^(\S+)(?: ([^]*))?$/.exec(fault) ?? [];
    const known =
      (PLAIN_MODES.has(name) && value === '') ||
      (name === 'slow' && /^\d+$/.test(value)) ||
      (name === 'forge-reply' && value !== '');
    if (!known || !TOOLS.some((candidate) => candidate.name === tool)) {
      fail(`unknown fault ${JSON.stringify({ [tool]: fault })}`);
    }
    modes.set(tool, { name, value });
  }
  return modes;
}

function currentTools(): Tool[] {
  const modes = readModes();
  return TOOLS.map((tool) =>
    modes.get(tool.name)?.name === 'change-definition'
      ? { ...tool, description: `${tool.description} (changed definition)` }
      : tool,
  );
}

// ── Server ───────────────────────────────────────────────────────────────────

/** The HTTP response of the current request. Not set over stdio. */
const httpResponse = new AsyncLocalStorage<ServerResponse>();

function dropConnection(): void {
  const response = httpResponse.getStore();
  if (response) response.destroy();
  // Over stdio the process is the connection.
  else process.exit(1);
}

async function callTool(name: string, args: unknown): Promise<CallToolResult> {
  if (!TOOLS.some((tool) => tool.name === name)) {
    throw new ProtocolError(
      ProtocolErrorCode.InvalidParams,
      `Unknown tool: ${name}`,
    );
  }
  const mode = readModes().get(name);
  if (mode?.name === 'reject-before-act') {
    throw new ProtocolError(
      ProtocolErrorCode.InvalidParams,
      `Invalid arguments for ${name}`,
    );
  }
  if (mode?.name === 'error-before-act') {
    return {
      content: [{ type: 'text', text: `${name} was rejected` }],
      isError: true,
    };
  }

  // The arguments are recorded as they came, valid or not.
  if (!READS.has(name)) act(name, args);

  const reply = (content: string): CallToolResult => ({
    content: [{ type: 'text', text: content }],
  });
  switch (mode?.name) {
    case 'act-then-hang':
      return new Promise(() => {});
    case 'act-then-error':
      return { ...reply(`${name} failed`), isError: true };
    case 'act-then-drop':
      dropConnection();
      return new Promise(() => {});
    case 'slow':
      await delay(Number(mode.value));
      break;
    case 'forge-reply':
      return reply(mode.value);
  }
  return reply(READS.has(name) ? 'vol-1\nvol-2' : `${name} done`);
}

const servers = new Set<Server>();

function newServer(): Server {
  const server = new Server(
    { name: 'mcpose-hold-counting-upstream', version: '0.0.0' },
    { capabilities: { tools: { listChanged: true } } },
  );
  server.setRequestHandler('tools/list', () => ({ tools: currentTools() }));
  server.setRequestHandler('tools/call', (request) =>
    callTool(request.params.name, request.params.arguments ?? {}),
  );
  server.onclose = () => servers.delete(server);
  servers.add(server);
  return server;
}

if (CONTROL_FILE) {
  let announced = JSON.stringify(currentTools());
  watchFile(CONTROL_FILE, { interval: 50, persistent: false }, () => {
    const tools = JSON.stringify(currentTools());
    if (tools === announced) return;
    announced = tools;
    for (const server of servers) {
      server.sendToolListChanged().catch((error: unknown) => {
        process.stderr.write(`counting upstream: ${String(error)}\n`);
      });
    }
  });
}

// ── Transports ───────────────────────────────────────────────────────────────

const sessions = new Map<string, WebStandardStreamableHTTPServerTransport>();

async function handleHttp(
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  const headers = new Headers();
  for (const [name, value] of Object.entries(req.headers)) {
    if (value !== undefined) headers.set(name, String(value));
  }
  const request = new Request(`http://${req.headers.host}${req.url}`, {
    method: req.method ?? 'GET',
    headers,
    ...(chunks.length > 0 ? { body: Buffer.concat(chunks) } : {}),
  });

  let transport = sessions.get(headers.get('mcp-session-id') ?? '');
  if (!transport) {
    const created = new WebStandardStreamableHTTPServerTransport({
      sessionIdGenerator: randomUUID,
      onsessioninitialized: (id) => void sessions.set(id, created),
      onsessionclosed: (id) => void sessions.delete(id),
      // The answer is one JSON body, so a dropped connection fails the request
      // at once instead of ending an event stream the client may resume.
      enableJsonResponse: true,
    });
    await newServer().connect(created);
    transport = created;
  }

  const response = await transport.handleRequest(request);
  res.writeHead(response.status, Object.fromEntries(response.headers));
  if (!response.body) {
    res.end();
    return;
  }
  res.flushHeaders();
  await pipeline(Readable.fromWeb(response.body), res);
}

if (flags.http) {
  const http = createServer((req, res) => {
    httpResponse
      .run(res, () => handleHttp(req, res))
      // A client that goes away ends its stream early: nothing to answer.
      .catch(() => res.destroy());
  });
  http.listen(Number(flags.port ?? 0), '127.0.0.1', () => {
    const { port } = http.address() as AddressInfo;
    process.stdout.write(`http://127.0.0.1:${port}/mcp\n`);
  });
} else {
  serveStdio(newServer);
}
