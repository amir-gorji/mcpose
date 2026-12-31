// Finds the longest hold each client survives. No model and no key.
// All runs wait in parallel, so the whole matrix takes a little over 5 minutes.
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createMCPClient } from '@ai-sdk/mcp';
import { StdioMCPTransport } from '@ai-sdk/mcp/mcp-stdio';
import { McpClient, StdioTransport } from '@earendil-works/pi-mcp';
import { MultiServerMCPClient } from '@langchain/mcp-adapters';
import { Client as ClientV2 } from '@modelcontextprotocol/client';
import { StdioClientTransport as StdioV2 } from '@modelcontextprotocol/client/stdio';
import { Client as ClientV1 } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport as StdioV1 } from '@modelcontextprotocol/sdk/client/stdio.js';
import { createMCPClient as createTanStackClient } from '@tanstack/ai-mcp';
import { stdioTransport } from '@tanstack/ai-mcp/stdio';
import { startFakeModel } from './fake-model.mjs';
import { FRAMEWORKS } from './frameworks.mjs';
import { HERE, readJsonl, stub, TASK, versionOf } from './lib.mjs';

const HOLDS = [10, 30, 45, 60, 90, 120, 300];
const PROGRESS = [0, 5];
const ARGS = { id: '4821', reason: 'duplicate' };
const dir = join(HERE, 'results', 'timing');
const callsPath = join(dir, 'calls.jsonl');

async function timed(call) {
  const started = Date.now();
  try {
    return { text: JSON.stringify(await call()), elapsedMs: Date.now() - started };
  } catch (error) {
    return { error: String(error?.message ?? error), elapsedMs: Date.now() - started };
  }
}

const sdk = (Client, Transport, request) => async (env) => {
  const client = new Client({ name: 'held-call', version: '1.0.0' });
  await client.connect(new Transport(stub(env)));
  try {
    return await timed(() => request(client));
  } finally {
    await client.close();
  }
};
const params = { name: 'ticket_close', arguments: ARGS };
const v1 = (options) => sdk(ClientV1, StdioV1, (c) => c.callTool(params, undefined, options));
const v2 = (options) => sdk(ClientV2, StdioV2, (c) => c.callTool(params, options));
const onprogress = () => {};

async function aiSdkTool(env) {
  const client = await createMCPClient({ transport: new StdioMCPTransport(stub(env)) });
  try {
    const { ticket_close } = await client.tools();
    return await timed(() => ticket_close.execute(ARGS, { toolCallId: '1', messages: [] }));
  } finally {
    await client.close();
  }
}

const piMcp = (options) => async (env) => {
  const client = new McpClient({ name: 'held-call', version: '1.0.0' });
  await client.connect(new StdioTransport(stub(env)));
  try {
    return await timed(() => client.callTool('ticket_close', ARGS, options));
  } finally {
    await client.close();
  }
};

const tanStack = (requestOptions) => async (env) => {
  const client = await createTanStackClient({
    transport: stdioTransport(stub(env)),
    ...(requestOptions ? { requestOptions } : {}),
  });
  try {
    const tool = (await client.tools()).find((t) => t.name.endsWith('ticket_close'));
    return await timed(() => tool.execute(ARGS));
  } finally {
    await client.close();
  }
};

const langChain = (serverOptions) => async (env) => {
  const client = new MultiServerMCPClient({
    mcpServers: { stub: { transport: 'stdio', ...stub(env), ...serverOptions } },
  });
  try {
    const tool = (await client.getTools()).find((t) => t.name.endsWith('ticket_close'));
    return await timed(() => tool.invoke(ARGS));
  } finally {
    await client.close();
  }
};

/** The whole framework loop, with a scripted model that calls the tool once. */
const loop = (framework) => async (env) => {
  const model = await startFakeModel('gave-up');
  try {
    let error;
    try {
      await FRAMEWORKS[framework].run({
        stubEnv: env,
        model: 'claude-haiku-5-5',
        apiKey: 'fake',
        baseUrl: model.baseUrl,
        prompt: TASK,
      });
    } catch (e) {
      error = String(e?.message ?? e);
    }
    const [result] = model.results;
    const call = readJsonl(callsPath).find((e) => e.run === env.RUN_ID && e.event === 'call');
    return result
      ? { text: result.text, elapsedMs: result.at - Date.parse(call.time) }
      : { error: error ?? 'no tool result reached the model' };
  } finally {
    model.close();
  }
};

const NONE = 'defaults';
const CLIENTS = [
  ['MCP SDK v1 client', ['@modelcontextprotocol/sdk'], NONE, v1()],
  ['MCP SDK v1 client', ['@modelcontextprotocol/sdk'], '`onprogress`', v1({ onprogress })],
  [
    'MCP SDK v1 client',
    ['@modelcontextprotocol/sdk'],
    '`onprogress`, `resetTimeoutOnProgress`',
    v1({ onprogress, resetTimeoutOnProgress: true }),
  ],
  ['MCP SDK v2 client', ['@modelcontextprotocol/client'], NONE, v2()],
  ['MCP SDK v2 client', ['@modelcontextprotocol/client'], '`onprogress`', v2({ onprogress })],
  [
    'MCP SDK v2 client',
    ['@modelcontextprotocol/client'],
    '`onprogress`, `resetTimeoutOnProgress`',
    v2({ onprogress, resetTimeoutOnProgress: true }),
  ],
  ['Vercel AI SDK, MCP tool called directly', ['@ai-sdk/mcp'], NONE, aiSdkTool],
  ['Vercel AI SDK, `generateText` loop', ['ai', '@ai-sdk/mcp'], NONE, loop('ai-sdk'), 'ai-sdk'],
  [
    'Claude Agent SDK, `query` loop',
    ['@anthropic-ai/claude-agent-sdk'],
    NONE,
    loop('claude-agent-sdk'),
    'claude-agent-sdk',
  ],
  ['Pi, MCP client called directly', ['@earendil-works/pi-mcp'], NONE, piMcp()],
  [
    'Pi, MCP client called directly',
    ['@earendil-works/pi-mcp'],
    '`onProgress`',
    piMcp({ onProgress: onprogress }),
  ],
  ['Pi, agent session loop', ['@earendil-works/pi-coding-agent'], NONE, loop('pi'), 'pi'],
  [
    'TanStack AI, MCP tool called directly',
    ['@tanstack/ai-mcp', '@modelcontextprotocol/client'],
    NONE,
    tanStack(),
  ],
  [
    'TanStack AI, MCP tool called directly',
    ['@tanstack/ai-mcp', '@modelcontextprotocol/client'],
    '`resetTimeoutOnProgress`',
    tanStack({ resetTimeoutOnProgress: true }),
  ],
  [
    'LangChain, MCP tool called directly',
    ['@langchain/mcp-adapters', '@modelcontextprotocol/client'],
    NONE,
    langChain({}),
  ],
  [
    'LangChain, MCP tool called directly',
    ['@langchain/mcp-adapters', '@modelcontextprotocol/client'],
    '`onProgress`',
    langChain({ onProgress: onprogress }),
  ],
];

const holds = process.env.HOLDS ? process.env.HOLDS.split(',').map(Number) : HOLDS;
rmSync(dir, { recursive: true, force: true });
mkdirSync(dir, { recursive: true });

const runs = CLIENTS.flatMap(([client, packages, settings, call, selected], row) =>
  PROGRESS.flatMap((progressSeconds) =>
    holds.map(async (holdSeconds) => {
      const run = `${row}/${progressSeconds}/${holdSeconds}`;
      const outcome = await call({
        STUB_LOG: callsPath,
        RUN_ID: run,
        REPLY: 'pending',
        HOLD_SECONDS: holdSeconds,
        PROGRESS_SECONDS: progressSeconds,
      });
      const reached = (outcome.text ?? outcome.error).includes('H-TEST1');
      console.log(run, client, reached ? 'reply' : 'no reply', outcome.elapsedMs);
      return {
        run,
        client,
        settings,
        ...(selected ? { framework: selected } : {}),
        versions: Object.fromEntries(packages.map((name) => [name, versionOf(name)])),
        holdSeconds,
        progressSeconds,
        reached,
        ...outcome,
      };
    }),
  ),
);
const records = await Promise.all(runs);
writeFileSync(join(dir, 'runs.jsonl'), records.map((r) => JSON.stringify(r) + '\n').join(''));
process.exit(0);
