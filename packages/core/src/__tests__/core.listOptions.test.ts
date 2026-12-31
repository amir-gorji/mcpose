/** Validation of the options that take a list of tool names or resource URIs. */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import {
  createProxyServer,
  dispatcherAwareBlock,
  startHttpProxy,
} from '../index.js';
import type { ProxyOptions, ToolMiddleware } from '../index.js';
import { createMockBackendClient } from '../testing.js';
import { closeServer } from './_helpers.js';

const TOOLS = ['wire', 'read', 'glob*'];
const URIS = ['file:///a', 'file:///b', 'file:///*'];

const makeBackend = () =>
  createMockBackendClient({
    tools: TOOLS.map((name) => ({ name, inputSchema: { type: 'object' } })),
    callToolResponse: (params) => ({
      content: [{ type: 'text', text: params.name }],
    }),
    resources: URIS.map((uri) => ({ uri, name: uri })),
    readResourceResponse: { contents: [] },
  });

const clients: Client[] = [];
afterEach(async () => {
  await Promise.all(clients.splice(0).map((client) => client.close()));
});

/** Connects a real SDK client to a proxy. */
async function connect(options: Partial<ProxyOptions>): Promise<Client> {
  const server = createProxyServer(makeBackend(), {
    name: 'proxy',
    ...options,
  });
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'test', version: '1' });
  await Promise.all([server.connect(a), client.connect(b)]);
  clients.push(client);
  return client;
}

/** What an untyped caller, or a value read from configuration, can pass. */
const untyped = (option: string, value: unknown) =>
  ({ [option]: value }) as Partial<ProxyOptions>;

const OPTIONS = [
  ['hiddenTools', 'wire', 'visible'],
  ['hiddenResources', 'file:///a', 'visible'],
  ['passThroughTools', 'wire', 'pass through'],
  ['passThroughResources', 'file:///a', 'pass through'],
] as const;

describe.each(OPTIONS)('%s — construction', (option, entry, consequence) => {
  const build = (value: unknown) => () =>
    createProxyServer(makeBackend(), {
      name: 'proxy',
      ...untyped(option, value),
    });

  it.each([
    ['a bare string', entry],
    ['a bare string of one character', 'w'],
    ['an empty string', ''],
    ['an object', { [entry]: true }],
    ['a boolean', true],
    ['a number', 7],
    ['an iterator, which can be read only once', [entry].values()],
  ])('refuses %s', (_label, value) => {
    expect(build(value)).toThrow(`mcpose: ${option} must be an array of`);
    expect(build(value)).toThrow(`got ${JSON.stringify(value)}, so`);
    expect(build(value)).toThrow(consequence);
  });

  it.each([
    ['an empty entry', ''],
    ['a blank entry', '  '],
    ['an entry that is not a string', 7],
    ['an undefined entry', undefined],
  ])('refuses %s beside a valid one', (_label, bad) => {
    expect(build([entry, bad])).toThrow(
      `mcpose: ${option} contains ${JSON.stringify(bad)}, which would match no `,
    );
  });

  it('fails startHttpProxy at startup, not on the first session', () => {
    expect(() =>
      startHttpProxy(
        makeBackend(),
        { name: 'proxy', ...untyped(option, entry) },
        { port: 0 },
      ),
    ).toThrow(`mcpose: ${option} must be an array of`);
  });

  it.each([
    ['undefined', undefined],
    ['null', null],
    ['an empty array', []],
  ])('reads %s as an empty list', async (_label, value) => {
    const client = await connect(untyped(option, value));

    expect((await client.listTools()).tools).toHaveLength(TOOLS.length);
    expect((await client.listResources()).resources).toHaveLength(URIS.length);

    const server = await startHttpProxy(
      makeBackend(),
      { name: 'proxy', ...untyped(option, value) },
      { port: 0 },
    );
    await closeServer(server);
  });
});

// A Set is outside the declared type, and always did what its author wrote.
describe.each([
  ['an array', (entry: string) => [entry]],
  ['a Set', (entry: string) => new Set([entry])],
])('a list option given as %s', (_label, list) => {
  // "*" is a character like any other here: names are compared exactly.
  it.each(['wire', 'glob*'])('hides the tool %s', async (name) => {
    const client = await connect(untyped('hiddenTools', list(name)));

    expect((await client.listTools()).tools.map((t) => t.name)).toEqual(
      TOOLS.filter((t) => t !== name),
    );
    await expect(client.callTool({ name })).rejects.toMatchObject({
      data: { rejectionReason: 'TOOL_HIDDEN' },
    });
  });

  it.each(['file:///a', 'file:///*'])('hides the resource %s', async (uri) => {
    const client = await connect(untyped('hiddenResources', list(uri)));

    await expect(client.readResource({ uri })).rejects.toMatchObject({
      data: { rejectionReason: 'RESOURCE_HIDDEN' },
    });
    await client.readResource({ uri: 'file:///b' });
  });

  it('passes a tool through', async () => {
    const seen = vi.fn();
    const middleware: ToolMiddleware = (req, next) => {
      seen(req.params.name);
      return next(req);
    };
    const client = await connect({
      ...untyped('passThroughTools', list('wire')),
      toolMiddleware: [middleware],
    });

    await client.callTool({ name: 'wire' });
    await client.callTool({ name: 'read' });
    expect(seen.mock.calls).toEqual([['read']]);
  });

  it('passes a resource through', async () => {
    const seen = vi.fn();
    const client = await connect({
      ...untyped('passThroughResources', list('file:///a')),
      resourceMiddleware: [
        (req, next) => {
          seen(req.params.uri);
          return next(req);
        },
      ],
    });

    await client.readResource({ uri: 'file:///a' });
    await client.readResource({ uri: 'file:///b' });
    expect(seen.mock.calls).toEqual([['file:///b']]);
  });

  it('is read by dispatcherAwareBlock', () => {
    const isHidden = dispatcherAwareBlock({
      tools: list('wire') as string[],
      dispatchers: list('run') as string[],
      argPath: 'name',
    });

    expect(isHidden('wire', {})).toBe(true);
    expect(isHidden('run', { name: 'wire' })).toBe(true);
    expect(isHidden('run', { name: 'read' })).toBe(false);
  });
});

describe('dispatcherAwareBlock — construction', () => {
  const valid = { tools: ['wire'], dispatchers: ['run'], argPath: 'name' };
  const build = (list: string, value: unknown) =>
    dispatcherAwareBlock({ ...valid, [list]: value });

  it.each([
    ['tools', 'visible'],
    ['dispatchers', 'unchecked'],
  ])('refuses %s that is not a list of names', (list, consequence) => {
    const label = `mcpose: dispatcherAwareBlock ${list}`;
    expect(() => build(list, 'wire')).toThrow(
      `${label} must be an array of tool names, got "wire", so`,
    );
    expect(() => build(list, 'wire')).toThrow(consequence);
    expect(() => build(list, ['wire', ''])).toThrow(`${label} contains ""`);
  });

  it.each([undefined, null, []])('reads %j as an empty list', (value) => {
    expect(build('tools', value)('run', { name: 'wire' })).toBe(false);
    expect(build('dispatchers', value)('run', { name: 'wire' })).toBe(false);
    expect(build('dispatchers', value)('wire', {})).toBe(true);
  });
});
