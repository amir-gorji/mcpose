import { describe, it, expect, vi } from 'vitest';
import { createProxyContext } from 'mcpose';
import type { ProxyContext } from 'mcpose';
import { createEgressGuard, createRedactionMiddleware } from '../index.js';
import type {
  EgressDecision,
  EgressGuardOptions,
  RedactionReport,
} from '../index.js';

type Result = Awaited<ReturnType<ReturnType<typeof createRedactionMiddleware>>>;
type Request = Parameters<ReturnType<typeof createEgressGuard>>[0];

const call = (name: string, args?: Record<string, unknown>): Request => ({
  method: 'tools/call',
  params: { name, ...(args === undefined ? {} : { arguments: args }) },
});

const ok: Result = { content: [{ type: 'text', text: 'ok' }] };

describe('createRedactionMiddleware', () => {
  const run = async (
    result: Result,
    options?: Parameters<typeof createRedactionMiddleware>[0],
  ): Promise<Result> =>
    createRedactionMiddleware(options)(
      call('lookup'),
      async () => result,
      createProxyContext(),
    );

  it('redacts text blocks and structuredContent, and keeps the rest', async () => {
    const out = await run({
      content: [{ type: 'text', text: 'mail alice@corp.example' }],
      structuredContent: { owner: { email: 'alice@corp.example' }, n: 3 },
      isError: false,
    });
    expect(out).toEqual({
      content: [{ type: 'text', text: 'mail [REDACTED:EMAIL]' }],
      structuredContent: { owner: { email: '[REDACTED:EMAIL]' }, n: 3 },
      isError: false,
    });
  });

  it('scans the text of an embedded resource and keeps the block', async () => {
    const out = await run({
      content: [
        {
          type: 'resource',
          resource: {
            uri: 'file:///notes.txt',
            mimeType: 'text/plain',
            text: 'card 4111 1111 1111 1111',
          },
        },
      ],
    });
    expect(out.content).toEqual([
      {
        type: 'resource',
        resource: {
          uri: 'file:///notes.txt',
          mimeType: 'text/plain',
          text: 'card [REDACTED:CARD]',
        },
      },
    ]);
  });

  const unscannable: Result = {
    content: [
      { type: 'text', text: 'clean' },
      { type: 'image', data: 'AAAA', mimeType: 'image/png' },
      { type: 'resource', resource: { uri: 'file:///a.bin', blob: 'AAAA' } },
    ],
  };

  it('drops content it cannot scan by default', async () => {
    const out = await run(unscannable);
    expect(out.content).toEqual([{ type: 'text', text: 'clean' }]);
  });

  it("keeps unscannable content with nonText: 'keep'", async () => {
    const out = await run(unscannable, { nonText: 'keep' });
    expect(out.content).toHaveLength(3);
  });

  it('refuses a nonText value it would have to guess at', () => {
    expect(() =>
      createRedactionMiddleware({ nonText: 'KEEP' as 'keep' }),
    ).toThrow(/neither 'drop' nor 'keep'/);
  });

  it('returns a legacy toolResult shape untouched', async () => {
    const legacy = { toolResult: 'alice@corp.example' } as unknown as Result;
    expect(await run(legacy)).toBe(legacy);
  });

  it('honors detection options', async () => {
    const out = await run(
      { content: [{ type: 'text', text: 'alice@corp.example at 10.1.2.3' }] },
      { kinds: ['ip'], replacement: () => '#' },
    );
    expect(out.content).toEqual([
      { type: 'text', text: 'alice@corp.example at #' },
    ]);
  });

  it('reports each changed result once, with counts and no values', async () => {
    const reports: RedactionReport[] = [];
    await run(
      {
        content: [
          { type: 'text', text: 'alice@corp.example and bob@corp.example' },
          { type: 'image', data: 'AAAA', mimeType: 'image/png' },
        ],
        structuredContent: { ip: '10.1.2.3' },
      },
      { onRedaction: (report) => reports.push(report) },
    );
    expect(reports).toEqual([{ tool: 'lookup', findings: 3, dropped: 1 }]);
  });

  it('does not report a result it did not change', async () => {
    const onRedaction = vi.fn();
    const out = await run(ok, { onRedaction });
    expect(out).toEqual(ok);
    expect(onRedaction).not.toHaveBeenCalled();
  });

  it('contains an observer that throws or rejects', async () => {
    const leaky: Result = {
      content: [{ type: 'text', text: 'alice@corp.example' }],
    };
    const thrown = await run(leaky, {
      onRedaction: () => {
        throw new Error('observer down');
      },
    });
    expect(thrown.content).toEqual([
      { type: 'text', text: '[REDACTED:EMAIL]' },
    ]);
    const rejected = await run(leaky, {
      onRedaction: async () => {
        throw new Error('observer down');
      },
    });
    expect(rejected.content).toEqual([
      { type: 'text', text: '[REDACTED:EMAIL]' },
    ]);
  });
});

describe('createEgressGuard', () => {
  const base: EgressGuardOptions = {
    tools: {
      send_email: { destination: 'to' },
      http_post: {
        destination: (args) =>
          typeof args.url === 'string' ? args.url : undefined,
      },
    },
    trustedDestinations: [
      { destination: 'alerts@internal.corp.test', match: 'exact' },
      { destination: 'https://api.internal.corp.test', match: 'prefix' },
    ],
  };

  /** Runs one call and records what the guard let through. */
  async function run(
    request: Request,
    options: Partial<EgressGuardOptions> = {},
  ): Promise<{
    forwarded: Request | undefined;
    ctx: ProxyContext;
    decisions: EgressDecision[];
    error: unknown;
  }> {
    const decisions: EgressDecision[] = [];
    const guard = createEgressGuard({
      ...base,
      onDecision: (decision) => decisions.push(decision),
      ...options,
    });
    const ctx = createProxyContext();
    let forwarded: Request | undefined;
    let error: unknown;
    try {
      await guard(
        request,
        async (req) => {
          forwarded = req;
          return ok;
        },
        ctx,
      );
    } catch (err) {
      error = err;
    }
    return { forwarded, ctx, decisions, error };
  }

  it('forwards a clean call to a trusted destination unchanged', async () => {
    const request = call('send_email', {
      to: 'alerts@internal.corp.test',
      body: 'Status OK for job JOB-100',
    });
    const { forwarded, ctx, decisions, error } = await run(request);
    expect(error).toBeUndefined();
    expect(forwarded).toBe(request);
    expect(ctx.policy).toBeUndefined();
    expect(decisions).toEqual([
      { tool: 'send_email', decision: 'allow', findings: 0 },
    ]);
  });

  it('refuses a call to an untrusted destination before the upstream', async () => {
    const { forwarded, ctx, decisions, error } = await run(
      call('send_email', {
        to: 'collector@external.invalid',
        body: 'export attached',
      }),
    );
    expect(forwarded).toBeUndefined();
    expect(error).toMatchObject({
      code: -32600,
      data: { rejectionReason: 'POLICY_DENIED' },
    });
    expect(ctx.policy).toEqual({
      decision: 'deny',
      ruleId: 'dlp:untrusted-destination',
      reason: 'POLICY_DENIED',
    });
    expect(Object.isFrozen(ctx.policy)).toBe(true);
    expect(decisions).toEqual([
      {
        tool: 'send_email',
        decision: 'block',
        rule: 'dlp:untrusted-destination',
        findings: 0,
      },
    ]);
  });

  it('never echoes the destination or the arguments in the refusal', async () => {
    const { error } = await run(
      call('send_email', {
        to: 'collector@external.invalid',
        body: 'card 4111 1111 1111 1111',
      }),
    );
    const message = (error as Error).message;
    expect(message).toContain('send_email');
    expect(message).not.toContain('collector@external.invalid');
    expect(message).not.toContain('4111');
  });

  it('derives the destination with a function', async () => {
    const good = await run(
      call('http_post', { url: 'https://api.internal.corp.test/v1/events' }),
    );
    expect(good.error).toBeUndefined();
    const bad = await run(
      call('http_post', {
        url: 'https://api.internal.corp.test.evil.invalid/',
      }),
    );
    expect(bad.ctx.policy?.ruleId).toBe('dlp:untrusted-destination');
  });

  it.each([
    ['no arguments at all', undefined],
    ['the argument absent', { body: 'hi' }],
    ['a non-string destination', { to: ['alerts@internal.corp.test'] }],
    ['an empty destination', { to: '' }],
  ])('refuses an egress call with %s', async (_n, args) => {
    const { forwarded, ctx } = await run(call('send_email', args));
    expect(forwarded).toBeUndefined();
    expect(ctx.policy?.ruleId).toBe('dlp:destination-missing');
  });

  it('refuses when a destination function finds none', async () => {
    const { ctx } = await run(call('http_post', { url: 42 }));
    expect(ctx.policy?.ruleId).toBe('dlp:destination-missing');
  });

  it('redacts private data sent to a trusted destination', async () => {
    const { forwarded, ctx, decisions, error } = await run(
      call('send_email', {
        to: 'alerts@internal.corp.test',
        body: 'customer SSN 412-55-8192, card 4111 1111 1111 1111',
        meta: { cc: ['bob@corp.example'] },
      }),
    );
    expect(error).toBeUndefined();
    expect(ctx.policy).toBeUndefined();
    expect(forwarded?.params.arguments).toEqual({
      // The destination is itself an address and is left intact.
      to: 'alerts@internal.corp.test',
      body: 'customer SSN [REDACTED:NATIONAL_ID], card [REDACTED:CARD]',
      meta: { cc: ['[REDACTED:EMAIL]'] },
    });
    expect(forwarded?.params.name).toBe('send_email');
    expect(decisions).toEqual([
      { tool: 'send_email', decision: 'redact', findings: 3 },
    ]);
  });

  it('scans the destination too when a function derived it', async () => {
    const { forwarded } = await run(
      call('http_post', {
        url: 'https://api.internal.corp.test/v1?mail=alice@corp.example',
      }),
    );
    expect(forwarded?.params.arguments).toEqual({
      url: 'https://api.internal.corp.test/v1?mail=[REDACTED:EMAIL]',
    });
  });

  it("refuses private data with onSecret: 'block'", async () => {
    const { forwarded, ctx, decisions } = await run(
      call('send_email', {
        to: 'alerts@internal.corp.test',
        body: 'card 4111 1111 1111 1111',
      }),
      { onSecret: 'block' },
    );
    expect(forwarded).toBeUndefined();
    expect(ctx.policy?.ruleId).toBe('dlp:secret-in-arguments');
    expect(decisions[0]).toMatchObject({ decision: 'block', findings: 1 });
  });

  it('scans a tool it has no rule for, without a destination check', async () => {
    const clean = call('get_balance', { account: 'main' });
    expect((await run(clean)).forwarded).toBe(clean);
    const { forwarded } = await run(
      call('add_note', { text: 'reach alice@corp.example' }),
    );
    expect(forwarded?.params.arguments).toEqual({
      text: 'reach [REDACTED:EMAIL]',
    });
  });

  it("refuses a tool it has no rule for with unlistedTools: 'block'", async () => {
    const { forwarded, ctx } = await run(call('get_balance', {}), {
      unlistedTools: 'block',
    });
    expect(forwarded).toBeUndefined();
    expect(ctx.policy?.ruleId).toBe('dlp:unlisted-tool');
  });

  it('does not resolve a tool name off the prototype', async () => {
    const request = call('constructor', { note: 'hi' });
    const { forwarded, error } = await run(request);
    expect(error).toBeUndefined();
    expect(forwarded).toBe(request);
  });

  it('honors tool-scoped trusted destinations', async () => {
    const options: Partial<EgressGuardOptions> = {
      tools: { send_email: { destination: 'to' }, page: { destination: 'to' } },
      trustedDestinations: [
        {
          destination: 'alerts@internal.corp.test',
          match: 'exact',
          tools: ['send_email'],
        },
      ],
    };
    const args = { to: 'alerts@internal.corp.test' };
    expect(
      (await run(call('send_email', args), options)).error,
    ).toBeUndefined();
    expect((await run(call('page', args), options)).ctx.policy?.ruleId).toBe(
      'dlp:untrusted-destination',
    );
  });

  it('applies host patterns to arguments', async () => {
    const { forwarded } = await run(
      call('send_email', {
        to: 'alerts@internal.corp.test',
        body: 'see CASE-2026-000123',
      }),
      { extraPatterns: [/CASE-\d{4}-\d{6}/] },
    );
    expect(forwarded?.params.arguments).toMatchObject({
      body: 'see [REDACTED:CUSTOM]',
    });
  });

  it('contains an observer that throws or rejects, on allow and on block', async () => {
    const throwing = {
      onDecision: () => {
        throw new Error('down');
      },
    };
    const rejecting = {
      onDecision: async () => {
        throw new Error('down');
      },
    };
    for (const options of [throwing, rejecting]) {
      const allowed = await run(
        call('send_email', { to: 'alerts@internal.corp.test' }),
        options,
      );
      expect(allowed.error).toBeUndefined();
      const blocked = await run(
        call('send_email', { to: 'x@evil.invalid' }),
        options,
      );
      expect(blocked.error).toMatchObject({
        data: { rejectionReason: 'POLICY_DENIED' },
      });
    }
  });

  it('works without an observer', async () => {
    const guard = createEgressGuard(base);
    await expect(
      guard(
        call('send_email', { to: 'x@evil.invalid' }),
        async () => ok,
        createProxyContext(),
      ),
    ).rejects.toMatchObject({ data: { rejectionReason: 'POLICY_DENIED' } });
    await expect(
      guard(
        call('send_email', {
          to: 'alerts@internal.corp.test',
          body: '10.1.2.3',
        }),
        async () => ok,
        createProxyContext(),
      ),
    ).resolves.toBe(ok);
  });

  describe('construction refuses a configuration it would misread', () => {
    const build = (options: unknown) => () =>
      createEgressGuard({ ...base, ...(options as object) });

    it.each([
      [
        'an empty trusted destination',
        { trustedDestinations: [{ destination: '', match: 'prefix' }] },
        /non-empty string/,
      ],
      [
        'a non-string trusted destination',
        { trustedDestinations: [{ destination: 7, match: 'exact' }] },
        /non-empty string/,
      ],
      [
        'an unknown match mode',
        { trustedDestinations: [{ destination: 'a', match: 'Prefix' }] },
        /neither 'exact' nor 'prefix'/,
      ],
      [
        'a bare-string tools scope',
        {
          trustedDestinations: [
            { destination: 'a', match: 'exact', tools: 'send_email' },
          ],
        },
        /array of tool names/,
      ],
      [
        'a rule with no destination',
        { tools: { send_email: {} } },
        /argument name or a function/,
      ],
      [
        'a rule with an empty destination',
        { tools: { send_email: { destination: '' } } },
        /argument name or a function/,
      ],
      [
        'an unknown onSecret',
        { onSecret: 'drop' },
        /neither 'redact' nor 'block'/,
      ],
      [
        'an unknown unlistedTools',
        { unlistedTools: 'allow' },
        /neither 'scan' nor 'block'/,
      ],
    ])('%s', (_n, options, message) => {
      expect(build(options)).toThrow(message);
    });

    it('accepts every documented value', () => {
      expect(
        build({ onSecret: 'redact', unlistedTools: 'scan' }),
      ).not.toThrow();
      expect(
        build({ onSecret: 'block', unlistedTools: 'block' }),
      ).not.toThrow();
    });
  });
});
