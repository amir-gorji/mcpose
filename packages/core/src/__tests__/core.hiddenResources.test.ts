import { describe, it, expect, vi } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { ErrorCode } from '@modelcontextprotocol/sdk/types.js';
import { createProxyServer } from '../core.js';
import type { ProxyOptions, ResourceMiddleware } from '../core.js';
import type { BackendClient } from '../backendClient.js';
import type { Backends } from '../mesh.js';
import { normalizeResourceUri } from '../resourceUri.js';

// ── Test helpers ────────────────────────────────────────────────────────────

function makeUpstream(...uris: string[]) {
  const readResource = vi.fn(async (params: { uri: string }) => ({
    contents: [{ uri: params.uri, text: 'content' }],
  }));
  const client = {
    getServerCapabilities: () => ({ resources: {} }),
    listResources: async () => ({
      resources: uris.map((uri) => ({ uri, name: uri })),
    }),
    readResource,
    setNotificationHandler: () => undefined,
    removeNotificationHandler: () => undefined,
    close: async () => undefined,
  } as unknown as BackendClient;
  return {
    client,
    reached: () => readResource.mock.calls.map(([params]) => params.uri),
  };
}

async function connect(
  backends: Backends,
  options: Partial<ProxyOptions>,
): Promise<Client> {
  const server = createProxyServer(backends, { name: 'proxy', ...options });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(a);
  const client = new Client({ name: 'test', version: '1' });
  await client.connect(b);
  return client;
}

const HIDDEN = {
  code: ErrorCode.InvalidRequest,
  data: { rejectionReason: 'RESOURCE_HIDDEN' },
};

/** One row per rule: a hidden entry, an equivalent spelling, and its twin. */
const RULES: ReadonlyArray<
  [rule: string, entry: string, equivalent: string, other: string]
> = [
  [
    'lowercases the scheme',
    'file:///data/a.md',
    'FILE:///data/a.md',
    'FILE:///data/b.md',
  ],
  [
    'lowercases the host',
    'https://docs.test/a',
    'https://Docs.TEST/a',
    'https://Docs.TEST/A',
  ],
  [
    'decodes unreserved characters',
    'file:///data/a.md',
    'file:///data/%61%2Emd',
    'file:///data/%62%2Emd',
  ],
  [
    'decodes to a fixed point',
    'file:///data/a.md',
    'file:///data/%%36%31.md',
    'file:///data/%%36%32.md',
  ],
  [
    'ignores the case of the remaining percent-encoding',
    'file:///data/a%2Fb',
    'file:///data/a%2fb',
    'file:///data/a%2fc',
  ],
  [
    'removes dot segments',
    'file:///data/a.md',
    'file:///data/./x/../a.md',
    'file:///data/./x/../b.md',
  ],
  [
    'applies to the configured entry too',
    'FILE:///data/x/../%61.md',
    'file:///data/a.md',
    'file:///data/x/a.md',
  ],
];

// ── The read check ──────────────────────────────────────────────────────────

describe('hiddenResources — matched on a normalized URI', () => {
  it.each(RULES)('%s', async (_rule, entry, equivalent, other) => {
    const upstream = makeUpstream();
    const client = await connect(upstream.client, { hiddenResources: [entry] });

    for (const uri of [entry, equivalent]) {
      await expect(client.readResource({ uri })).rejects.toMatchObject(HIDDEN);
    }
    expect(upstream.reached()).toEqual([]);

    // Compared in normal form, forwarded as the client wrote it.
    await client.readResource({ uri: other });
    expect(upstream.reached()).toEqual([other]);
  });

  it.each(RULES)('in a mesh: %s', async (_rule, entry, equivalent, other) => {
    const docs = makeUpstream();
    const wiki = makeUpstream();
    const client = await connect(
      { docs: docs.client, wiki: wiki.client },
      { hiddenResources: [`mcpose://docs/${entry}`] },
    );

    for (const uri of [entry, equivalent]) {
      await expect(
        client.readResource({ uri: `mcpose://docs/${uri}` }),
      ).rejects.toMatchObject(HIDDEN);
    }
    expect(docs.reached()).toEqual([]);

    await client.readResource({ uri: `mcpose://docs/${other}` });
    expect(docs.reached()).toEqual([other]);
    // The entry names one backend, not the resource everywhere.
    await client.readResource({ uri: `mcpose://wiki/${equivalent}` });
    expect(wiki.reached()).toEqual([equivalent]);
  });

  it('normalizes the mesh part of an exposed URI', async () => {
    const docs = makeUpstream();
    const client = await connect(
      { docs: docs.client },
      { hiddenResources: ['mcpose://docs/file:///a.md'] },
    );
    for (const uri of [
      'MCPOSE://docs/file:///a.md',
      'mcpose://DOCS/file:///a.md',
      'mcpose://docs/./file:///a.md',
    ]) {
      await expect(client.readResource({ uri })).rejects.toMatchObject(HIDDEN);
    }
    expect(docs.reached()).toEqual([]);
  });

  it('refuses a hidden resource that is also pass-through', async () => {
    const upstream = makeUpstream();
    const client = await connect(upstream.client, {
      hiddenResources: ['file:///a.md'],
      passThroughResources: ['file:///./a.md', 'file:///./b.md'],
    });
    await expect(
      client.readResource({ uri: 'file:///./a.md' }),
    ).rejects.toMatchObject(HIDDEN);
    await client.readResource({ uri: 'file:///./b.md' });
    expect(upstream.reached()).toEqual(['file:///./b.md']);
  });
});

// ── The list filter ─────────────────────────────────────────────────────────

describe('hiddenResources — the list uses the same comparison', () => {
  it.each(RULES)('%s', async (_rule, entry, equivalent, other) => {
    const upstream = makeUpstream(entry, equivalent, other);
    const direct = await connect(upstream.client, { hiddenResources: [entry] });
    expect((await direct.listResources()).resources.map((r) => r.uri)).toEqual([
      other,
    ]);

    const mesh = await connect(
      { docs: upstream.client },
      { hiddenResources: [`mcpose://docs/${entry}`] },
    );
    expect((await mesh.listResources()).resources.map((r) => r.uri)).toEqual([
      `mcpose://docs/${other}`,
    ]);
  });
});

// ── The refusal ─────────────────────────────────────────────────────────────

describe('hiddenResources — refused inside the pipeline', () => {
  it('is seen by resourceMiddleware, and the upstream is not called', async () => {
    const upstream = makeUpstream();
    const seen: unknown[] = [];
    const observer: ResourceMiddleware = async (req, next) => {
      try {
        const result = await next(req);
        seen.push([req.params.uri, 'ok']);
        return result;
      } catch (err) {
        const { data } = err as { data?: unknown };
        seen.push([req.params.uri, data]);
        throw err;
      }
    };
    const client = await connect(upstream.client, {
      hiddenResources: ['file:///a.md'],
      passThroughResources: ['file:///a.md'],
      resourceMiddleware: [observer],
    });

    await expect(
      client.readResource({ uri: 'file:///a.md' }),
    ).rejects.toMatchObject(HIDDEN);
    expect(upstream.reached()).toEqual([]);
    await client.readResource({ uri: 'file:///b.md' });

    expect(seen).toEqual([
      ['file:///a.md', { rejectionReason: 'RESOURCE_HIDDEN' }],
      ['file:///b.md', 'ok'],
    ]);
  });

  it('stays refused when middleware changes the URI', async () => {
    const upstream = makeUpstream();
    const client = await connect(upstream.client, {
      hiddenResources: ['file:///a.md'],
      resourceMiddleware: [
        (req, next) =>
          next({ ...req, params: { ...req.params, uri: 'file:///b.md' } }),
      ],
    });
    await expect(
      client.readResource({ uri: 'file:///a.md' }),
    ).rejects.toMatchObject(HIDDEN);
    expect(upstream.reached()).toEqual([]);
  });
});

// ── The function itself ─────────────────────────────────────────────────────

describe('normalizeResourceUri()', () => {
  it.each([
    // RFC 3986, sections 5.2.4 and 6.2.2.
    ['http://h/a/b/c/./../../g', 'http://h/a/g'],
    ['example://a/b/c/%7Bfoo%7D', 'example://a/b/c/%7Bfoo%7D'],
    ['eXAMPLE://a/./b/../b/%63/%7bfoo%7d', 'example://a/b/c/%7Bfoo%7D'],
    ['http://h/a/..', 'http://h/'],
    ['http://h/a/.', 'http://h/a/'],
    ['http://h/../../a', 'http://h/a'],
    ['http://h/a//../b', 'http://h/a/b'],
    // The user part of an authority is case-sensitive, the host is not.
    ['http://User@HOST:80/P', 'http://User@host:80/P'],
    // A query and a fragment are not a path.
    ['http://h/a?x=/../Y#/../Z', 'http://h/a?x=/../Y#/../Z'],
    // Reserved characters keep their encoding: %2F is not a separator.
    ['http://h/a%2f..%2fb', 'http://h/a%2F..%2Fb'],
    ['http://h/%252e', 'http://h/%252e'],
    ['http://h/%zz%4', 'http://h/%zz%4'],
    ['urn:Case:Kept', 'urn:Case:Kept'],
    ['notes/../a', 'a'],
    ['', ''],
    [
      'mcpose://Hub/mcpose://CRM/FILE:///x/../a.md',
      'mcpose://hub/mcpose://crm/file:///a.md',
    ],
  ])('%s becomes %s', (uri, normal) => {
    expect(normalizeResourceUri(uri)).toBe(normal);
    expect(normalizeResourceUri(normal)).toBe(normal);
  });

  it('reaches the fixed point at any depth, in linear time', () => {
    const depth = 200_000;
    // Each layer encodes a digit of the one before it: %61, %%361, %%%3361.
    const nested = `x:${'%'.repeat(depth)}${'3'.repeat(depth - 1)}61`;
    const start = performance.now();
    expect(normalizeResourceUri(nested)).toBe('x:a');
    expect(performance.now() - start).toBeLessThan(2_000);
  });

  it('handles a long chain of mesh prefixes', () => {
    const chain = 'mcpose://a/'.repeat(50_000);
    expect(normalizeResourceUri(`${chain}FILE:///a`)).toBe(`${chain}file:///a`);
  });
});
