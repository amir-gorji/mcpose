/**
 * What a mesh exposes routes back to where it came from, for every record of
 * backends that the proxy accepts. See ADR-0013 and ADR-0022.
 */
import { describe, expect, it } from 'vitest';
import fc from 'fast-check';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import type { ServerCapabilities } from '@modelcontextprotocol/sdk/types.js';
import { createProxyServer, type BackendClient } from '../index.js';

type Surface = 'tools' | 'prompts' | 'resources';

/** An upstream that offers one entry and answers with who was asked for what. */
function makeUpstream(
  key: string,
  entry: string,
  capabilities: ServerCapabilities,
): BackendClient {
  const answer = (asked: string) => JSON.stringify([key, asked]);
  return {
    getServerCapabilities: () => capabilities,
    listTools: async () => ({
      tools: [{ name: entry, inputSchema: { type: 'object' } }],
    }),
    callTool: async ({ name }: { name: string }) => ({
      content: [{ type: 'text', text: answer(name) }],
    }),
    listPrompts: async () => ({ prompts: [{ name: entry }] }),
    getPrompt: async ({ name }: { name: string }) => ({
      messages: [],
      description: answer(name),
    }),
    listResources: async () => ({ resources: [{ uri: entry, name: 'r' }] }),
    readResource: async ({ uri }: { uri: string }) => ({
      contents: [{ uri, text: answer(uri) }],
    }),
    setNotificationHandler: () => undefined,
    removeNotificationHandler: () => undefined,
    close: async () => undefined,
  } as unknown as BackendClient;
}

/** Lists one surface through a real client, then asks for every entry on it. */
async function roundTrip(client: Client, surface: Surface): Promise<unknown[]> {
  const answers: string[] = [];
  if (surface === 'tools') {
    for (const { name } of (await client.listTools()).tools) {
      const { content } = await client.callTool({ name });
      answers.push((content as [{ text: string }])[0].text);
    }
  } else if (surface === 'prompts') {
    for (const { name } of (await client.listPrompts()).prompts) {
      answers.push((await client.getPrompt({ name })).description!);
    }
  } else {
    for (const { uri } of (await client.listResources()).resources) {
      const { contents } = await client.readResource({ uri });
      answers.push((contents[0] as { text: string }).text);
    }
  }
  return answers.map((answer) => JSON.parse(answer) as unknown);
}

// Few characters, so that separators, near-equal keys, and entries that start
// with an underscore are common. Keys the proxy refuses are generated too.
const keyArb = fc.string({
  unit: fc.constantFrom('a', 'b', '1', '_', '.', '-'),
  minLength: 1,
  maxLength: 5,
});
const entryArb = fc.oneof(
  fc.string({
    unit: fc.constantFrom('a', 'b', '_', '/', ':'),
    minLength: 1,
    maxLength: 6,
  }),
  fc.string({ minLength: 1, maxLength: 12 }),
);

describe('mesh routing — every exposed entry routes back to its origin', () => {
  it.each<[string, Surface, ServerCapabilities]>([
    ['tools', 'tools', { tools: {} }],
    ['prompts', 'prompts', { prompts: {} }],
    ['resources', 'resources', { tools: {}, resources: {} }],
    [
      'resources of a backend with nothing else',
      'resources',
      { resources: {} },
    ],
  ])(
    '%s',
    async (_label, surface, capabilities) => {
      await fc.assert(
        fc.asyncProperty(
          fc.uniqueArray(keyArb, { minLength: 2, maxLength: 2 }),
          fc.tuple(entryArb, entryArb),
          async (keys, entries) => {
            const origins = keys.map((key, i) => [key, entries[i]!] as const);
            const backends = Object.fromEntries(
              origins.map(([key, entry]) => [
                key,
                makeUpstream(key, entry, capabilities),
              ]),
            );
            let server: ReturnType<typeof createProxyServer>;
            try {
              server = createProxyServer(backends, { name: 'proxy' });
            } catch {
              // Refused at construction, so there is nothing to route.
              return fc.pre(false);
            }
            const [a, b] = InMemoryTransport.createLinkedPair();
            const client = new Client({ name: 'test', version: '1' });
            await Promise.all([server.connect(a), client.connect(b)]);
            try {
              const answers = await roundTrip(client, surface);
              expect(answers).toHaveLength(origins.length);
              expect(answers).toEqual(expect.arrayContaining([...origins]));
            } finally {
              await client.close();
            }
          },
        ),
        { numRuns: 300 },
      );
      // 300 proxies take over five seconds on a busy runner.
    },
    60_000,
  );
});
