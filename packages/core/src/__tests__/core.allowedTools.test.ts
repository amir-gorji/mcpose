import { describe, it, expect, vi } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import {
  ErrorCode,
  ToolListChangedNotificationSchema,
  type Tool,
} from '@modelcontextprotocol/sdk/types.js';
import {
  createProxyServer,
  dispatcherAwareAllow,
  dispatcherAwareBlock,
  markPassThroughObserver,
  startHttpProxy,
} from '../index.js';
import type {
  Backends,
  BackendClient,
  LocalTool,
  ProxyOptions,
  TelemetryEvent,
  ToolMiddleware,
} from '../index.js';
import { closeServer, getPort } from './_helpers.js';

// ── Test helpers ────────────────────────────────────────────────────────────

const tool = (name: string): Tool => ({
  name,
  inputSchema: { type: 'object', properties: {} },
});

/** An upstream whose catalog can change, and which records what reaches it. */
function makeUpstream(...names: string[]) {
  const catalog = names.map(tool);
  let notify: () => unknown = () => undefined;
  const callTool = vi.fn(async (params: { name: string }) => ({
    content: [{ type: 'text', text: `upstream ${params.name}` }],
  }));
  const listTools = vi.fn(
    async (_params?: {
      cursor?: string;
    }): Promise<{ tools: Tool[]; nextCursor?: string }> => ({
      tools: [...catalog],
    }),
  );
  const client = {
    getServerCapabilities: () => ({ tools: { listChanged: true } }),
    listTools,
    callTool,
    setNotificationHandler: (_schema: unknown, handler: () => unknown) => {
      notify = handler;
    },
    removeNotificationHandler: () => undefined,
    close: async () => undefined,
  } as unknown as BackendClient;
  return {
    client,
    callTool,
    listTools,
    reached: () => callTool.mock.calls.map(([params]) => params.name),
    async add(name: string) {
      catalog.push(tool(name));
      await notify();
    },
  };
}

/** Connects a real SDK client to a proxy. */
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

const listed = async (client: Client, cursor?: string) =>
  (
    await client.listTools(cursor === undefined ? undefined : { cursor })
  ).tools.map((t) => t.name);

const call = (client: Client, name: string, args?: Record<string, unknown>) =>
  client.callTool({
    name,
    ...(args === undefined ? {} : { arguments: args }),
  });

const HIDDEN = {
  code: ErrorCode.MethodNotFound,
  data: { rejectionReason: 'TOOL_HIDDEN' },
};

const localTool = (name: string) => {
  const handler = vi.fn(async () => ({
    content: [{ type: 'text' as const, text: `local ${name}` }],
  }));
  return { tool: tool(name), handler } satisfies LocalTool;
};

const messages = (onError: ReturnType<typeof vi.fn>) =>
  onError.mock.calls.map(([err]) => String(err));

// ── What the client sees and reaches ────────────────────────────────────────

describe('allowedTools — only listed tools exist for the client', () => {
  it('lists and forwards an allowed tool, and refuses the rest', async () => {
    const upstream = makeUpstream('search', 'drop_table');
    const client = await connect(upstream.client, {
      allowedTools: ['search'],
    });

    expect(await listed(client)).toEqual(['search']);
    await expect(call(client, 'drop_table')).rejects.toMatchObject(HIDDEN);
    await expect(call(client, 'never_existed')).rejects.toMatchObject(HIDDEN);
    expect(upstream.reached()).toEqual([]);

    await call(client, 'search');
    expect(upstream.reached()).toEqual(['search']);
  });

  it('changes nothing when it is left out', async () => {
    const upstream = makeUpstream('search', 'drop_table');
    const client = await connect(upstream.client, {});

    expect(await listed(client)).toEqual(['search', 'drop_table']);
    await call(client, 'drop_table');
    expect(upstream.reached()).toEqual(['drop_table']);
  });

  it('allows nothing with an empty list', async () => {
    const upstream = makeUpstream('search');
    const client = await connect(upstream.client, { allowedTools: [] });

    expect(await listed(client)).toEqual([]);
    await expect(call(client, 'search')).rejects.toMatchObject(HIDDEN);
    expect(upstream.reached()).toEqual([]);
  });

  it('compares names exactly', async () => {
    const upstream = makeUpstream('search');
    const client = await connect(upstream.client, {
      allowedTools: ['search'],
    });

    for (const name of ['Search', 'search ', 'searc', 'search2']) {
      await expect(call(client, name)).rejects.toMatchObject(HIDDEN);
    }
    expect(upstream.reached()).toEqual([]);
  });

  it('is fixed at construction, whatever happens to the array later', async () => {
    const upstream = makeUpstream('search', 'drop_table');
    const allowedTools = ['search'];
    const client = await connect(upstream.client, { allowedTools });
    allowedTools.push('drop_table');

    await expect(call(client, 'drop_table')).rejects.toMatchObject(HIDDEN);
    expect(upstream.reached()).toEqual([]);
  });

  it('keeps a tool the upstream adds later absent and refused', async () => {
    const upstream = makeUpstream('search');
    const client = await connect(upstream.client, {
      allowedTools: ['search', 'planned'],
      onError: () => undefined,
    });
    const changed = vi.fn();
    client.setNotificationHandler(ToolListChangedNotificationSchema, changed);

    await upstream.add('surprise');
    await upstream.add('planned');
    await vi.waitFor(() => expect(changed).toHaveBeenCalled());

    expect(await listed(client)).toEqual(['search', 'planned']);
    await expect(call(client, 'surprise')).rejects.toMatchObject(HIDDEN);
    await call(client, 'planned');
    expect(upstream.reached()).toEqual(['planned']);
  });

  it('refuses a tool that is both allowed and hidden', async () => {
    const upstream = makeUpstream('search', 'export', 'other');
    const client = await connect(upstream.client, {
      allowedTools: ['search', 'export'],
      hiddenTools: ['export'],
    });

    expect(await listed(client)).toEqual(['search']);
    await expect(call(client, 'export')).rejects.toMatchObject(HIDDEN);
    await expect(call(client, 'other')).rejects.toMatchObject(HIDDEN);
    await call(client, 'search');
    expect(upstream.reached()).toEqual(['search']);
  });

  it('filters every page of a paginated list, and keeps the cursor', async () => {
    const upstream = makeUpstream();
    upstream.listTools.mockImplementation(async (params) =>
      params?.cursor === undefined
        ? { tools: [tool('hidden_one')], nextCursor: 'p2' }
        : { tools: [tool('hidden_two'), tool('search')] },
    );
    const client = await connect(upstream.client, {
      allowedTools: ['search'],
    });

    expect(await client.listTools()).toEqual({ tools: [], nextCursor: 'p2' });
    expect(await listed(client, 'p2')).toEqual(['search']);
  });
});

describe('allowedTools — every other way to a tool', () => {
  it('refuses an unlisted pass-through tool, and forwards a listed one', async () => {
    const upstream = makeUpstream('raw', 'raw_admin');
    const client = await connect(upstream.client, {
      allowedTools: ['raw'],
      passThroughTools: ['raw', 'raw_admin'],
    });

    await expect(call(client, 'raw_admin')).rejects.toMatchObject(HIDDEN);
    await call(client, 'raw');
    expect(upstream.reached()).toEqual(['raw']);
  });

  it('refuses a dispatcher that is not listed', async () => {
    const upstream = makeUpstream('search', 'execute_tool');
    const client = await connect(upstream.client, {
      allowedTools: ['search'],
    });

    await expect(
      call(client, 'execute_tool', { name: 'search' }),
    ).rejects.toMatchObject(HIDDEN);
    expect(upstream.reached()).toEqual([]);
  });

  it('refuses an unlisted name behind a listed dispatcher', async () => {
    const upstream = makeUpstream('search', 'drop_table', 'execute_tool');
    const client = await connect(upstream.client, {
      allowedTools: dispatcherAwareAllow({
        tools: ['search'],
        dispatchers: ['execute_tool'],
        argPath: 'request.name',
      }),
    });

    expect(await listed(client)).toEqual(['search', 'execute_tool']);
    for (const args of [
      { request: { name: 'drop_table' } },
      // A dispatcher is never a target: its own target would go unread.
      { request: { name: 'execute_tool' } },
      { request: { name: ['search'] } },
      { request: { name: null } },
      { name: 'search' },
      {},
      undefined,
    ]) {
      await expect(call(client, 'execute_tool', args)).rejects.toMatchObject(
        HIDDEN,
      );
    }
    await expect(call(client, 'drop_table')).rejects.toMatchObject(HIDDEN);
    expect(upstream.reached()).toEqual([]);

    await call(client, 'execute_tool', { request: { name: 'search' } });
    await call(client, 'search');
    expect(upstream.reached()).toEqual(['execute_tool', 'search']);
  });

  it('checks the target of a dispatcher that is also listed as a tool', async () => {
    const upstream = makeUpstream('execute_tool');
    const client = await connect(upstream.client, {
      allowedTools: dispatcherAwareAllow({
        tools: ['search', 'execute_tool'],
        dispatchers: ['execute_tool'],
        argPath: 'name',
      }),
    });

    for (const name of ['drop_table', 'execute_tool']) {
      await expect(
        call(client, 'execute_tool', { name }),
      ).rejects.toMatchObject(HIDDEN);
    }
    expect(upstream.reached()).toEqual([]);
  });

  it('works beside a dispatcher-aware block', async () => {
    const upstream = makeUpstream('search', 'execute_tool');
    const client = await connect(upstream.client, {
      allowedTools: ['search', 'execute_tool'],
      hiddenTools: dispatcherAwareBlock({
        tools: ['drop_table'],
        dispatchers: ['execute_tool'],
        argPath: 'name',
      }),
    });

    await expect(
      call(client, 'execute_tool', { name: 'drop_table' }),
    ).rejects.toMatchObject(HIDDEN);
    await call(client, 'execute_tool', { name: 'search' });
    expect(upstream.reached()).toEqual(['execute_tool']);
  });

  it('matches the namespaced name in a mesh', async () => {
    const crm = makeUpstream('lookup', 'delete');
    const docs = makeUpstream('lookup');
    const client = await connect(
      { crm: crm.client, docs: docs.client },
      { allowedTools: ['crm__lookup'] },
    );

    expect(await listed(client)).toEqual(['crm__lookup']);
    for (const name of ['crm__delete', 'docs__lookup', 'lookup']) {
      await expect(call(client, name)).rejects.toMatchObject(HIDDEN);
    }
    await call(client, 'crm__lookup');
    expect(crm.reached()).toEqual(['lookup']);
    expect(docs.reached()).toEqual([]);
  });

  it('applies to local tools, which never fall through to the upstream', async () => {
    const upstream = makeUpstream('search', 'explain');
    const explain = localTool('explain');
    const status = localTool('status');
    const client = await connect(upstream.client, {
      allowedTools: ['search', 'status'],
      localTools: [explain, status],
    });

    expect(await listed(client)).toEqual(['search', 'status']);
    await expect(call(client, 'explain')).rejects.toMatchObject(HIDDEN);
    expect(explain.handler).not.toHaveBeenCalled();
    expect(upstream.reached()).toEqual([]);

    await call(client, 'status');
    expect(status.handler).toHaveBeenCalledOnce();
  });

  it('filters again after list middleware', async () => {
    const upstream = makeUpstream('search', 'drop_table');
    const seen: string[][] = [];
    const client = await connect(upstream.client, {
      allowedTools: ['search'],
      listToolsMiddleware: [
        async (req, next) => {
          const result = await next(req);
          seen.push(result.tools.map((t) => t.name));
          return { ...result, tools: [...result.tools, tool('drop_table')] };
        },
      ],
    });

    expect(await listed(client)).toEqual(['search']);
    expect(seen).toEqual([['search']]);
  });

  it('refuses a call that middleware sends on to an unlisted tool', async () => {
    const upstream = makeUpstream('search', 'search_v2', 'drop_table');
    const reroute =
      (to: string): ToolMiddleware =>
      (req, next) =>
        next({ ...req, params: { ...req.params, name: to } });

    const onError = vi.fn();
    const closed = await connect(upstream.client, {
      allowedTools: ['search', 'search_v2'],
      toolMiddleware: [reroute('drop_table')],
      onError,
    });
    await expect(call(closed, 'search')).rejects.toMatchObject({
      ...HIDDEN,
      // The client is told about the tool it asked for, the operator about both.
      message: expect.not.stringContaining('drop_table') as string,
    });
    expect(messages(onError)).toEqual([
      expect.stringMatching(/"search".*"drop_table"/),
    ]);
    expect(upstream.reached()).toEqual([]);

    // Allowed and hidden: reachable by middleware, not by the client.
    const open = await connect(upstream.client, {
      allowedTools: ['search', 'search_v2'],
      hiddenTools: ['search_v2'],
      toolMiddleware: [reroute('search_v2')],
    });
    await expect(call(open, 'search_v2')).rejects.toMatchObject(HIDDEN);
    await call(open, 'search');
    expect(upstream.reached()).toEqual(['search_v2']);
  });

  it('refuses a dispatcher target that middleware rewrote to an unlisted name', async () => {
    const upstream = makeUpstream('execute_tool');
    const client = await connect(upstream.client, {
      allowedTools: dispatcherAwareAllow({
        tools: ['search'],
        dispatchers: ['execute_tool'],
        argPath: 'name',
      }),
      toolMiddleware: [
        (req, next) => {
          req.params.arguments!.name = 'drop_table';
          return next(req);
        },
      ],
      onError: () => undefined,
    });

    await expect(
      call(client, 'execute_tool', { name: 'search' }),
    ).rejects.toMatchObject(HIDDEN);
    expect(upstream.reached()).toEqual([]);
  });
});

describe('allowedTools — a refusal is recorded like a hidden tool', () => {
  it('reaches observers and telemetry with the same outcome', async () => {
    const record = async (options: Partial<ProxyOptions>) => {
      const upstream = makeUpstream('drop_table');
      const seen: unknown[] = [];
      const watch = (label: string): ToolMiddleware => {
        return async (req, next) => {
          try {
            return await next(req);
          } catch (err) {
            const { code, message, data } = err as Record<string, unknown>;
            seen.push([label, req.params.name, code, message, data]);
            throw err;
          }
        };
      };
      const events: TelemetryEvent[] = [];
      const client = await connect(upstream.client, {
        passThroughTools: ['drop_table'],
        toolMiddleware: [
          watch('plain'),
          markPassThroughObserver(watch('observer')),
        ],
        onTelemetry: (event) => events.push(event),
        ...options,
      });
      await expect(call(client, 'drop_table')).rejects.toMatchObject(HIDDEN);
      return {
        seen,
        events: events.map((e) =>
          e.type === 'tool_call' ? [e.tool, e.outcome, e.rejectionReason] : e,
        ),
      };
    };

    const refused = await record({ allowedTools: [] });
    expect(refused).toEqual(await record({ hiddenTools: ['drop_table'] }));
    expect(refused.seen).toHaveLength(2);
    expect(refused.events).toEqual([['drop_table', 'rejected', 'TOOL_HIDDEN']]);
  });
});

// ── The predicate form ──────────────────────────────────────────────────────

describe('allowedTools — predicate form', () => {
  it('receives no args when listing and an object when calling', async () => {
    const upstream = makeUpstream('search', 'drop_table');
    const allowedTools = vi.fn((name: string) => name === 'search');
    const client = await connect(upstream.client, { allowedTools });

    expect(await listed(client)).toEqual(['search']);
    expect(allowedTools).toHaveBeenCalledWith('drop_table', undefined);
    allowedTools.mockClear();

    await call(client, 'search');
    expect(allowedTools).toHaveBeenCalledWith('search', {});
    await expect(call(client, 'drop_table')).rejects.toMatchObject(HIDDEN);
    expect(upstream.reached()).toEqual(['search']);
  });

  it('refuses the tool, and reports why, when it throws', async () => {
    const upstream = makeUpstream('search', 'broken');
    const onError = vi.fn();
    const cause = new Error('lookup failed');
    const client = await connect(upstream.client, {
      allowedTools: (name) => {
        if (name === 'broken') throw cause;
        return true;
      },
      onError,
    });

    expect(await listed(client)).toEqual(['search']);
    await expect(call(client, 'broken')).rejects.toMatchObject(HIDDEN);
    expect(upstream.reached()).toEqual([]);
    expect(onError).toHaveBeenCalledTimes(2);
    expect(onError.mock.calls[0]![0]).toMatchObject({ cause });
    expect(messages(onError)[0]).toContain('"broken"');
  });

  it.each([
    ['a resolved promise', () => Promise.resolve(true)],
    ['a rejected promise', () => Promise.reject(new Error('late'))],
    ['a truthy string', () => 'yes'],
    ['nothing', () => undefined],
  ])('refuses the tool when it returns %s', async (_label, answer) => {
    const upstream = makeUpstream('search');
    const onError = vi.fn();
    const client = await connect(upstream.client, {
      allowedTools: answer as unknown as () => boolean,
      onError,
    });

    expect(await listed(client)).toEqual([]);
    await expect(call(client, 'search')).rejects.toMatchObject(HIDDEN);
    expect(upstream.reached()).toEqual([]);
    expect(messages(onError)[0]).toMatch(/boolean.*"search"/);
  });
});

// ── Construction errors ─────────────────────────────────────────────────────

describe('allowedTools — construction', () => {
  const build = (allowedTools: unknown) => () =>
    createProxyServer(makeUpstream('search').client, {
      name: 'proxy',
      allowedTools: allowedTools as string[],
    });

  it.each([
    ['a bare string', 'search', /"search".*no tool would be allowed/],
    ['a wildcard', ['search', 'crm__*'], /"crm__\*".*match no tool/],
    ['an empty name', ['search', ''], /"".*match no tool/],
    ['a blank name', ['  '], /" {2}".*match no tool/],
    ['a name that is not a string', [undefined], /undefined.*match no tool/],
    ['an object', { search: true }, /\{"search":true\}.*no tool would be/],
    ['null', null, /null.*no tool would be allowed/],
    ['a boolean', true, /true.*no tool would be allowed/],
    ['an explicit undefined', undefined, /undefined.*every tool would be open/],
  ])('refuses %s, naming the value and the consequence', (_l, value, text) => {
    expect(build(value)).toThrow(/^mcpose: allowedTools/);
    expect(build(value)).toThrow(text);
  });

  it('refuses the same mistakes in dispatcherAwareAllow', () => {
    const options = { tools: ['a'], dispatchers: ['d'], argPath: 'name' };
    expect(() =>
      dispatcherAwareAllow({ ...options, tools: 'a' as unknown as string[] }),
    ).toThrow(/dispatcherAwareAllow tools.*"a"/);
    expect(() =>
      dispatcherAwareAllow({ ...options, dispatchers: ['d*'] }),
    ).toThrow(/dispatcherAwareAllow dispatchers.*"d\*"/);
  });

  it('fails startHttpProxy at startup, not on the first session', () => {
    expect(() =>
      startHttpProxy(
        makeUpstream().client,
        { name: 'proxy', allowedTools: ['*'] },
        { port: 0 },
      ),
    ).toThrow(/^mcpose: allowedTools/);
  });
});

// ── Names that match nothing ────────────────────────────────────────────────

describe('allowedTools — an allowed name that matches no listed tool', () => {
  it('is reported once', async () => {
    const onError = vi.fn();
    const client = await connect(makeUpstream('search', 'export').client, {
      allowedTools: ['search', 'serach', 'explain', 'export'],
      hiddenTools: ['export'],
      localTools: [localTool('explain')],
      onError,
    });

    await listed(client);
    await listed(client);
    expect(messages(onError)).toEqual([expect.stringContaining('"serach"')]);
  });

  it('is judged over all pages, not one', async () => {
    const onError = vi.fn();
    const upstream = makeUpstream();
    upstream.listTools.mockImplementation(async (params) =>
      params?.cursor === undefined
        ? { tools: [tool('first')], nextCursor: 'p2' }
        : { tools: [tool('last')] },
    );
    const client = await connect(upstream.client, {
      allowedTools: ['first', 'last', 'typo'],
      onError,
    });

    // The last page alone says nothing about the pages before it.
    await listed(client, 'p2');
    await listed(client);
    expect(onError).not.toHaveBeenCalled();

    await listed(client, 'p2');
    expect(messages(onError)).toEqual([expect.stringContaining('"typo"')]);
  });

  it('counts a name that list middleware introduces', async () => {
    const onError = vi.fn();
    const client = await connect(makeUpstream('search').client, {
      allowedTools: ['search', 'find'],
      listToolsMiddleware: [
        async (req, next) => {
          const result = await next(req);
          return {
            ...result,
            tools: result.tools.map((t) => ({ ...t, name: 'find' })),
          };
        },
      ],
      onError,
    });

    expect(await listed(client)).toEqual(['find']);
    expect(onError).not.toHaveBeenCalled();
  });

  it('is not blamed on a mesh backend that is down', async () => {
    const onError = vi.fn();
    const crm = makeUpstream('lookup');
    const docs = makeUpstream('search');
    docs.listTools.mockRejectedValueOnce(new Error('down'));
    const client = await connect(
      { crm: crm.client, docs: docs.client },
      {
        allowedTools: ['crm__lookup', 'docs__search', 'search'],
        onError,
      },
    );

    await listed(client);
    expect(onError).not.toHaveBeenCalled();
    // A mesh answers with one complete page, whatever cursor it is sent.
    await listed(client, 'ignored');
    expect(messages(onError)).toEqual([expect.stringContaining('"search"')]);
  });

  it('does not break the list when the reporter fails', async () => {
    for (const onError of [
      () => {
        throw new Error('reporter');
      },
      () => Promise.reject(new Error('reporter')),
    ]) {
      const client = await connect(makeUpstream('search').client, {
        allowedTools: ['search', 'typo'],
        onError,
      });
      expect(await listed(client)).toEqual(['search']);
    }
  });

  it('goes to console.error without an onError', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const client = await connect(makeUpstream().client, {
        allowedTools: ['typo'],
      });
      await listed(client);
      expect(String(log.mock.calls[0]?.[0])).toContain('"typo"');
    } finally {
      log.mockRestore();
    }
  });

  it.each(['HttpProxyOptions', 'ProxyOptions'])(
    'is reported once over all HTTP sessions, through onError on %s',
    async (place) => {
      const onError = vi.fn();
      const server = await startHttpProxy(
        makeUpstream('search', 'drop_table').client,
        {
          name: 'proxy',
          allowedTools: ['search', 'typo'],
          ...(place === 'ProxyOptions' ? { onError } : {}),
        },
        { port: 0, ...(place === 'HttpProxyOptions' ? { onError } : {}) },
      );
      try {
        for (let session = 0; session < 2; session += 1) {
          const client = new Client({ name: 'test', version: '1' });
          await client.connect(
            // The SDK's transport is not assignable to its own interface
            // under exactOptionalPropertyTypes; see backendClient.ts.
            new StreamableHTTPClientTransport(
              new URL(`http://127.0.0.1:${getPort(server)}/mcp`),
            ),
          );
          expect(await listed(client)).toEqual(['search']);
          await expect(call(client, 'drop_table')).rejects.toMatchObject(
            HIDDEN,
          );
          await client.close();
        }
        expect(messages(onError)).toEqual([expect.stringContaining('"typo"')]);
      } finally {
        await closeServer(server);
      }
    },
  );
});
