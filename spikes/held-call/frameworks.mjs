// One full agent loop per selected framework: prompt in, final text out.
// Each uses the framework's defaults, except where a comment says otherwise.
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createAnthropic } from '@ai-sdk/anthropic';
import { createMCPClient } from '@ai-sdk/mcp';
import { StdioMCPTransport } from '@ai-sdk/mcp/mcp-stdio';
import { query } from '@anthropic-ai/claude-agent-sdk';
import {
  createAgentSession,
  createMcpExtension,
  DefaultResourceLoader,
  ModelRuntime,
  SessionManager,
  SettingsManager,
} from '@earendil-works/pi-coding-agent';
import { generateText, isStepCount } from 'ai';
import { stub } from './lib.mjs';

const MAX_STEPS = 12;
const ANTHROPIC = 'https://api.anthropic.com';

async function withTempDir(fn) {
  const dir = mkdtempSync(join(tmpdir(), 'held-call-'));
  try {
    return await fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
  }
}

async function aiSdk({ stubEnv, model, apiKey, baseUrl = ANTHROPIC, prompt, signal }) {
  const client = await createMCPClient({ transport: new StdioMCPTransport(stub(stubEnv)) });
  try {
    const provider = createAnthropic({ apiKey, baseURL: `${baseUrl}/v1` });
    const { text } = await generateText({
      model: provider(model),
      tools: await client.tools(),
      stopWhen: isStepCount(MAX_STEPS),
      prompt,
      abortSignal: signal,
    });
    return text;
  } finally {
    await client.close();
  }
}

// The subprocess gets an empty configuration directory and an environment built
// here, so no login, setting, or variable of the person who runs this reaches it.
// Built-in tools are off, and the stub's tools are declared up front.
function claudeAgentSdk({ stubEnv, model, apiKey, baseUrl = ANTHROPIC, prompt, signal }) {
  return withTempDir(async (dir) => {
    const abortController = new AbortController();
    signal?.addEventListener('abort', () => abortController.abort());
    const run = query({
      prompt,
      options: {
        abortController,
        model,
        cwd: dir,
        env: {
          PATH: process.env.PATH,
          HOME: dir,
          CLAUDE_CONFIG_DIR: dir,
          ANTHROPIC_API_KEY: apiKey,
          ANTHROPIC_BASE_URL: baseUrl,
          CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
        },
        settingSources: [],
        persistSession: false,
        tools: [],
        mcpServers: { stub: { type: 'stdio', ...stub(stubEnv), alwaysLoad: true } },
        allowedTools: ['mcp__stub__ticket_get', 'mcp__stub__ticket_close'],
        maxTurns: MAX_STEPS,
      },
    });
    for await (const message of run) {
      if (message.type !== 'result') continue;
      if (message.subtype === 'success' && !message.is_error) return message.result;
      const detail = message.result ?? (message.errors ?? []).join('; ');
      throw new Error(`${message.subtype}: ${detail}`);
    }
    throw new Error('no result message');
  });
}

// The stub's tools are exposed directly, so the model calls them itself instead of
// through Pi's default script tool, and Pi's built-in file and shell tools are off.
function pi({ stubEnv, model, apiKey, baseUrl = ANTHROPIC, prompt, signal }) {
  return withTempDir(async (dir) => {
    const server = { ...stub(stubEnv), exposure: 'direct' };
    const providers = { providers: { anthropic: { baseUrl } } };
    writeFileSync(join(dir, 'models.json'), JSON.stringify(providers));
    const modelRuntime = await ModelRuntime.create({
      authPath: join(dir, 'auth.json'),
      modelsPath: join(dir, 'models.json'),
    });
    await modelRuntime.setRuntimeApiKey('anthropic', apiKey);
    const known = modelRuntime.getModel('anthropic', model);
    if (!known) throw new Error(`Pi does not know the model ${model}`);
    const settingsManager = SettingsManager.inMemory({});
    const resourceLoader = new DefaultResourceLoader({
      cwd: dir,
      agentDir: dir,
      settingsManager,
      extensionFactories: [
        // Without loadConfig this would read the MCP servers of the person who runs it.
        createMcpExtension({
          loadConfig: () => ({
            servers: [{ name: 'stub', config: server, source: 'spike' }],
            errors: [],
          }),
          logPath: join(dir, 'mcp.log'),
        }),
      ],
    });
    await resourceLoader.reload();
    const { session } = await createAgentSession({
      cwd: dir,
      agentDir: dir,
      model: known,
      modelRuntime,
      resourceLoader,
      settingsManager,
      noTools: 'builtin',
      sessionManager: SessionManager.inMemory(dir),
    });
    const abort = () => void session.abort();
    signal?.addEventListener('abort', abort);
    let steps = 0;
    session.subscribe((event) => {
      if (event.type === 'turn_end' && ++steps >= MAX_STEPS) abort();
    });
    try {
      await session.bindExtensions({});
      await session.prompt(prompt);
      const last = session.messages.filter((m) => m.role === 'assistant').at(-1);
      if (!last || last.stopReason === 'error') throw new Error(last?.errorMessage ?? 'no reply');
      return session.getLastAssistantText() ?? '';
    } finally {
      signal?.removeEventListener('abort', abort);
      // dispose() alone leaves the MCP server process running.
      await session.extensionRunner.emit({ type: 'session_shutdown', reason: 'quit' });
      session.dispose();
    }
  });
}

export const FRAMEWORKS = {
  'ai-sdk': { run: aiSdk, label: 'Vercel AI SDK', packages: ['ai', '@ai-sdk/mcp'] },
  'claude-agent-sdk': {
    run: claudeAgentSdk,
    label: 'Claude Agent SDK',
    packages: ['@anthropic-ai/claude-agent-sdk'],
  },
  pi: { run: pi, label: 'Pi', packages: ['@earendil-works/pi-coding-agent'] },
};
