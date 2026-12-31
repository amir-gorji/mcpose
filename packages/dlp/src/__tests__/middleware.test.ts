import { describe, it, expect, vi } from 'vitest';
import { createProxyContext } from 'mcpose';
import type { ProxyContext } from 'mcpose';
import {
  createEgressGuard,
  createEgressRuleCheck,
  createRedactionMiddleware,
} from '../index.js';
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

  it('redacts a legacy toolResult, whatever its shape', async () => {
    const legacy = (toolResult: unknown) => ({ toolResult }) as Result;
    expect(await run(legacy('alice@corp.example'))).toEqual({
      toolResult: '[REDACTED:EMAIL]',
    });
    expect(await run(legacy({ rows: [{ password: 'hunter' }], n: 1 }))).toEqual(
      {
        toolResult: { rows: [{ password: '[REDACTED:CREDENTIAL]' }], n: 1 },
      },
    );
    const clean = legacy('ok');
    expect(await run(clean)).toBe(clean);
  });

  it('redacts result keys it does not know, and result-level _meta', async () => {
    const onRedaction = vi.fn();
    const out = await run(
      {
        content: [{ type: 'text', text: 'ok' }],
        isError: true,
        debug: { sql: "email = 'alice@corp.example'" },
        _meta: { trace: 'alice@corp.example', progressToken: 'p-10293847' },
      },
      { onRedaction },
    );
    expect(out).toEqual({
      content: [{ type: 'text', text: 'ok' }],
      isError: true,
      debug: { sql: "email = '[REDACTED:EMAIL]'" },
      _meta: { trace: '[REDACTED:EMAIL]', progressToken: 'p-10293847' },
    });
    expect(onRedaction).toHaveBeenCalledWith({
      tool: 'lookup',
      findings: 2,
      dropped: 0,
    });
  });

  it('redacts block-level _meta and annotations on every kept block', async () => {
    const _meta = { owner: 'alice@corp.example' };
    const clean = { owner: '[REDACTED:EMAIL]' };
    const out = await run(
      {
        content: [
          { type: 'text', text: 'ok', _meta },
          {
            type: 'resource',
            resource: { uri: 'file:///a.txt', text: 'ok', _meta },
            _meta,
          },
          { type: 'image', data: 'AAAA', mimeType: 'image/png', _meta },
          {
            type: 'resource',
            resource: { uri: 'file:///a.bin', blob: 'AAAA', _meta },
          },
        ],
      },
      { nonText: 'keep' },
    );
    expect(out.content).toEqual([
      { type: 'text', text: 'ok', _meta: clean },
      {
        type: 'resource',
        resource: { uri: 'file:///a.txt', text: 'ok', _meta: clean },
        _meta: clean,
      },
      { type: 'image', data: 'AAAA', mimeType: 'image/png', _meta: clean },
      {
        type: 'resource',
        resource: { uri: 'file:///a.bin', blob: 'AAAA', _meta: clean },
      },
    ]);
  });

  it('redacts the uri of an embedded resource and keeps its content', async () => {
    const out = await run({
      content: [
        {
          type: 'resource',
          resource: { uri: 'crm://people/412-55-8192', text: 'active' },
        },
      ],
    });
    expect(out.content).toEqual([
      {
        type: 'resource',
        resource: {
          uri: 'crm://people/[REDACTED:NATIONAL_ID]',
          text: 'active',
        },
      },
    ]);
  });

  it('drops a kept resource link whose uri carries private data', async () => {
    const link = (uri: string) => ({
      type: 'resource_link' as const,
      uri,
      name: 'record of alice@corp.example',
    });
    const reports: RedactionReport[] = [];
    const out = await run(
      { content: [link('crm://people/412-55-8192'), link('crm://people/7')] },
      { nonText: 'keep', onRedaction: (report) => reports.push(report) },
    );
    expect(out.content).toEqual([
      {
        type: 'resource_link',
        uri: 'crm://people/7',
        name: 'record of [REDACTED:EMAIL]',
      },
    ]);
    expect(reports).toEqual([{ tool: 'lookup', findings: 1, dropped: 1 }]);
  });

  it('does not let a text field carry a blob past the drop', async () => {
    const both = {
      type: 'resource',
      resource: { uri: 'file:///a', text: 'ok', blob: 'AAAA' },
    } as never;
    const out = await run({ content: [both] });
    expect(out.content).toEqual([
      { type: 'resource', resource: { uri: 'file:///a', text: 'ok' } },
    ]);
  });

  describe('a call that fails', () => {
    const fail = async (
      thrown: unknown,
      options?: Parameters<typeof createRedactionMiddleware>[0],
    ): Promise<unknown> => {
      try {
        await createRedactionMiddleware(options)(
          call('lookup'),
          async () => {
            throw thrown;
          },
          createProxyContext(),
        );
      } catch (err) {
        return err;
      }
      throw new Error('expected the call to fail');
    };

    /** Shaped like the SDK's McpError, which is what an upstream error is. */
    class UpstreamError extends Error {
      constructor(
        readonly code: number,
        message: string,
        readonly data?: unknown,
      ) {
        super(message);
        this.name = 'UpstreamError';
      }
    }

    it('redacts the message, data, and stack, and keeps type and code', async () => {
      const reports: RedactionReport[] = [];
      const thrown = new UpstreamError(-32603, 'duplicate SSN 412-55-8192', {
        row: { email: 'alice@corp.example', password: 'hunter' },
        table: 'people',
      });
      const err = (await fail(thrown, {
        onRedaction: (report) => reports.push(report),
      })) as UpstreamError;
      expect(err).toBeInstanceOf(UpstreamError);
      expect(err.name).toBe('UpstreamError');
      expect(err.code).toBe(-32603);
      expect(err.message).toBe('duplicate SSN [REDACTED:NATIONAL_ID]');
      expect(err.data).toEqual({
        row: { email: '[REDACTED:EMAIL]', password: '[REDACTED:CREDENTIAL]' },
        table: 'people',
      });
      expect(err.stack).not.toContain('412-55-8192');
      expect(err.stack).toContain('middleware.test.ts');
      expect(reports).toEqual([{ tool: 'lookup', findings: 3, dropped: 0 }]);
      // The caller's own object is not rewritten under it.
      expect(thrown.message).toBe('duplicate SSN 412-55-8192');
    });

    it('rethrows an error with nothing to redact as the same object', async () => {
      const onRedaction = vi.fn();
      const refusal = new UpstreamError(-32600, 'Tool not found: x', {
        rejectionReason: 'TOOL_HIDDEN',
      });
      expect(await fail(refusal, { onRedaction })).toBe(refusal);
      expect(await fail(undefined)).toBe(undefined);
      expect(onRedaction).not.toHaveBeenCalled();
    });

    it('keeps a governance reason a host pattern would match', async () => {
      const options = { extraPatterns: [/[A-Z_]{6,}/] };
      const refusal = (reason: string) =>
        new UpstreamError(-32600, 'refused', { rejectionReason: reason });
      expect(await fail(refusal('POLICY_DENIED'), options)).toMatchObject({
        data: { rejectionReason: 'POLICY_DENIED' },
      });
      // Outside the union it is upstream text like any other.
      expect(await fail(refusal('SOMETHING_ELSE'), options)).toMatchObject({
        data: { rejectionReason: '[REDACTED:CUSTOM]' },
      });
    });

    it('follows the cause chain, and gives up on an endless one', async () => {
      const inner = new Error('row alice@corp.example');
      const outer = (await fail(
        new Error('failed', { cause: inner }),
      )) as Error;
      expect((outer.cause as Error).message).toBe('row [REDACTED:EMAIL]');
      const loop = new Error('alice@corp.example');
      loop.cause = loop;
      let at: unknown = await fail(loop);
      let hops = 0;
      while (at instanceof Error) {
        expect(at.message).toBe('[REDACTED:EMAIL]');
        at = at.cause;
        hops++;
      }
      expect(at).toBeUndefined();
      expect(hops).toBeLessThan(20);
    });

    it('covers other fields, a frozen error, and values that are not errors', async () => {
      const pg = Object.assign(new Error('unique violation'), {
        detail: 'Key (email)=(alice@corp.example) already exists.',
      });
      expect(await fail(pg)).toMatchObject({
        detail: 'Key (email)=([REDACTED:EMAIL]) already exists.',
      });
      const frozen = Object.freeze(new UpstreamError(1, 'ip 10.1.2.3'));
      expect(await fail(frozen)).toMatchObject({
        code: 1,
        message: 'ip [REDACTED:IP]',
      });
      expect(await fail('ip 10.1.2.3')).toBe('ip [REDACTED:IP]');
      expect(await fail({ message: 'ip 10.1.2.3' })).toEqual({
        message: 'ip [REDACTED:IP]',
      });
    });

    it('keeps symbol-keyed markers on the error', async () => {
      const mark = Symbol.for('test.mark');
      const thrown = Object.defineProperty(new Error('ip 10.1.2.3'), mark, {
        value: true,
      });
      const err = (await fail(thrown)) as Record<symbol, unknown>;
      expect(err[mark]).toBe(true);
    });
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

  describe('private data inside the destination', () => {
    const named: Partial<EgressGuardOptions> = {
      tools: { http_post: { destination: 'url' } },
    };
    const API = 'https://api.internal.corp.test/v1';

    it.each([
      ['an email in the query', '?mail=alice@corp.example'],
      ['a card in the query', '?q=4111111111111111'],
      ['a card with spaces as plus signs', '?q=4111+1111+1111+1111'],
      ['a percent-encoded value', '?q=alice%40corp.example'],
      ['a password by name', '?user=rosa&password=hunter'],
      ['a value under a parameter name in brackets', '?a[password]=hunter'],
      ['a value in the fragment', '#mail=alice@corp.example'],
      ['a value in the fragment after a query', '?x=1#ssn=412-55-8192'],
      ['private data as a parameter name', '?alice@corp.example'],
    ])('refuses %s, however the rule finds it', async (_n, tail) => {
      for (const options of [named, {}]) {
        const { forwarded, ctx, error } = await run(
          call('http_post', { url: API + tail }),
          options,
        );
        expect(forwarded).toBeUndefined();
        expect(ctx.policy?.ruleId).toBe('dlp:secret-in-destination');
        expect((error as Error).message).not.toContain(tail);
      }
    });

    it('forwards an ordinary query untouched', async () => {
      for (const options of [named, {}]) {
        const request = call('http_post', {
          url: API + '?page=2&page_token=CAUQAA8Zx41&next=%2Fhome#top',
        });
        const { forwarded } = await run(request, options);
        expect(forwarded).toBe(request);
      }
    });

    it('leaves alone what the host itself listed', async () => {
      const hook = ['https://hooks.corp.test/in?token=', 'q8Zt41LmPx07'].join(
        '',
      );
      const options = {
        trustedDestinations: [
          { destination: hook, match: 'exact' as const },
          { destination: 'alerts@internal.corp.test', match: 'exact' as const },
        ],
      };
      for (const url of [hook, 'alerts@internal.corp.test']) {
        for (const tools of [named, {}]) {
          const request = call('http_post', { url });
          const { forwarded } = await run(request, { ...options, ...tools });
          expect(forwarded).toBe(request);
        }
      }
    });

    it('refuses private data in the path when a function derived it', async () => {
      const url = API + '/people/alice@corp.example';
      expect((await run(call('http_post', { url }))).ctx.policy?.ruleId).toBe(
        'dlp:secret-in-destination',
      );
      // Named by argument, the path is the documented blind spot.
      expect((await run(call('http_post', { url }), named)).error).toBe(
        undefined,
      );
    });
  });

  describe('a rule that matches no tool', () => {
    it('warns once when a call looks like the namespaced form of a rule', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      try {
        const guard = createEgressGuard(base);
        const next = async (): Promise<Result> => ok;
        const go = (name: string) =>
          guard(call(name, { to: 'x' }), next, createProxyContext());
        await go('crm__send_email');
        await go('crm__send_email');
        await go('mail__send_email');
        await go('resend_email');
        expect(warn).toHaveBeenCalledTimes(1);
        expect(warn.mock.calls[0]?.[0]).toMatch(/crm__send_email.*send_email/);
      } finally {
        warn.mockRestore();
      }
    });

    const list = async (
      pages: string[][],
      options: Parameters<typeof createEgressRuleCheck>[0] = base,
      report?: Parameters<typeof createEgressRuleCheck>[1],
    ): Promise<void> => {
      const check = createEgressRuleCheck(options, report);
      for (const [i, names] of pages.entries()) {
        const page = {
          tools: names.map((name) => ({
            name,
            inputSchema: { type: 'object' as const },
          })),
          ...(i < pages.length - 1 ? { nextCursor: String(i) } : {}),
        };
        expect(
          await check(
            { method: 'tools/list' },
            async () => page,
            createProxyContext(),
          ),
        ).toBe(page);
      }
    };

    it('reports the rules a complete listing does not contain', async () => {
      const report = vi.fn();
      await list([['a', 'send_email'], ['http_post']], base, report);
      expect(report).not.toHaveBeenCalled();
      await list([['m__send_email'], ['http_post']], base, report);
      expect(report.mock.calls).toEqual([[['send_email']]]);
    });

    it('reports a misspelled tool scope too, once, and survives the reporter', async () => {
      const scoped: EgressGuardOptions = {
        tools: {},
        trustedDestinations: [
          { destination: 'x', match: 'exact', tools: ['sned'] },
        ],
      };
      const report = vi.fn(() => {
        throw new Error('down');
      });
      await list([['send']], scoped, report);
      expect(report.mock.calls).toEqual([[['sned']]]);
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      try {
        const check = createEgressRuleCheck(scoped);
        for (let i = 0; i < 2; i++) {
          await check(
            { method: 'tools/list' },
            async () => ({ tools: [] }),
            createProxyContext(),
          );
        }
        expect(warn).toHaveBeenCalledTimes(1);
        expect(warn.mock.calls[0]?.[0]).toContain('sned');
      } finally {
        warn.mockRestore();
      }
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
