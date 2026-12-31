import type { ServerResponse } from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { httpRoute } from '../mcp/http.js';
import { connect, type Upstream } from '../mcp/upstream.js';
import { HttpUpstream } from './http-upstream.js';

vi.setConfig({ testTimeout: 20_000 });

const TOKEN = 'tok"en/with-\\odd+characters';
const headers = { authorization: `Bearer ${TOKEN}` };

let server: HttpUpstream;
let upstream: Upstream | undefined;
let said: string[];

afterEach(async () => {
  await upstream?.close();
  upstream = undefined;
  await server.stop();
});

async function connected(
  era: 'legacy' | 'modern' = 'legacy',
  checkAfterMs?: number,
) {
  server = await new HttpUpstream(era).start();
  return open(checkAfterMs);
}

async function open(checkAfterMs?: number) {
  said = [];
  upstream = await connect(
    httpRoute({ url: new URL(server.url), headers }, checkAfterMs),
    (text) => said.push(text),
  );
  return upstream;
}

const call = (to: Upstream, name = 'change', timeoutMs = 10_000) =>
  to.call({ name, arguments: {} }, { timeoutMs });

const ok = {
  seen: 'result',
  result: { content: [{ type: 'text', text: 'ok' }] },
};

/** Begins an event stream and ends it without the answer. */
const endStream = (_: unknown, response: ServerResponse) => {
  response.writeHead(200, { 'content-type': 'text/event-stream' });
  response.end(': nothing\n\n');
};
const drop = (_: unknown, response: ServerResponse) => void response.destroy();
const breakOff = (_: unknown, response: ServerResponse) => {
  response.writeHead(200, { 'content-type': 'application/json' });
  response.write('{', () => response.destroy());
};
const answer =
  (status: number, body = '', more = {}) =>
  (_: unknown, response: ServerResponse) => {
    response.writeHead(status, more);
    response.end(body);
  };

describe.each(['legacy', 'modern'] as const)(
  'a server of the %s era',
  (era) => {
    it('gets the header with every request', async () => {
      const to = await connected(era);
      expect(await call(to)).toMatchObject(ok);
      expect(server.effects).toBe(1);
      expect(server.received.length).toBeGreaterThan(2);
      for (const { headers: arrived } of server.received) {
        expect(arrived.authorization).toBe(headers.authorization);
      }
    });

    it.each([
      ['drops the connection', drop],
      ['ends the stream', endStream],
      ['breaks off its JSON', breakOff],
    ])('is lost when it %s after it got the call', async (_, instead) => {
      const to = await connected(era);
      server.next('tools/call', instead);
      const started = performance.now();
      expect((await call(to)).seen).toMatch(/^(?:disconnect|unreadable)$/);
      expect(performance.now() - started).toBeLessThan(5_000);
      // It is never sent a second time.
      expect(server.count('tools/call')).toBe(1);
      expect(await call(to)).toMatchObject(ok);
    });

    it('was sent nothing while it is down, and is used again after', async () => {
      const to = await connected(era);
      await server.stop();
      // The client has to notice first that its open connections are gone.
      await delay(100);
      expect(await call(to)).toEqual({ seen: 'not-written' });
      await server.start();
      expect(await call(to)).toMatchObject(ok);
      expect(server.effects).toBe(1);
    });
  },
);

describe('a dropped connection', () => {
  it.each([drop, endStream])('is a disconnect', async (instead) => {
    const to = await connected();
    server.next('tools/call', instead);
    expect(await call(to)).toEqual({ seen: 'disconnect' });
  });
});

describe('an answer that is larger than over stdio', () => {
  const MIB = 1024 * 1024;
  /** Writes without an end, until the client has had enough. */
  const flood =
    (status: number, type: string, first = '') =>
    (_: unknown, response: ServerResponse) => {
      response.writeHead(status, { 'content-type': type });
      response.write(first);
      const more = () => {
        while (!response.destroyed && response.write('x'.repeat(MIB)));
      };
      response.on('drain', more);
      more();
    };

  describe.each(['legacy', 'modern'] as const)('in the %s era', (era) => {
    it.each<[string, ReturnType<typeof flood>]>([
      ['JSON', flood(200, 'application/json', '{"a":"')],
      ['an event', flood(200, 'text/event-stream', 'data: ')],
      [
        'an event that could be asked for again',
        flood(200, 'text/event-stream', 'id: 1\nretry: 1\ndata: \n\ndata: '),
      ],
      ['text', flood(200, 'text/plain')],
      ['an error', flood(500, 'text/event-stream', '\n\n')],
    ])('is not read as %s, and is a disconnect', async (_, instead) => {
      const to = await connected(era);
      server.next('tools/call', instead);
      expect(await call(to)).toEqual({ seen: 'disconnect' });
      expect(said.join()).toContain('more than 10 MiB');
      // Neither the call nor its answer is asked for again.
      await delay(50);
      expect(server.count('tools/call')).toBe(1);
      const again = server.received.filter(
        ({ headers: arrived }) => arrived['last-event-id'] !== undefined,
      );
      expect(again).toEqual([]);
      expect(await call(to)).toMatchObject(ok);
    });

    it('is one of more than 10 MiB, and not one just below', async () => {
      const to = await connected(era);
      server.text = 'x'.repeat(10 * MIB - 1_000);
      expect(await call(to)).toMatchObject({
        result: { content: [{ text: server.text }] },
      });
      server.text = 'x'.repeat(10 * MIB);
      expect(await call(to)).toEqual({ seen: 'disconnect' });
    });
  });

  it.each(['\n', '\r', '\r\n'])(
    'is not the sum of the events before it, with %j as line break',
    async (eol) => {
      const to = await connected();
      server.next('tools/call', ({ id }, response) => {
        response.writeHead(200, { 'content-type': 'text/event-stream' });
        for (let i = 0; i < 4; i++) {
          response.write(`: ${'x'.repeat(4 * MIB)}${eol}${eol}`);
        }
        const answered = { jsonrpc: '2.0', id, result: ok.result };
        response.write(`data: ${JSON.stringify(answered)}${eol}${eol}`);
        // After a lone \r a parser waits for what comes next.
        response.end(`: end${eol}`);
      });
      expect(await call(to)).toEqual(ok);
    },
  );
});

describe('a session that the server ended', () => {
  it('is replaced before a call is sent', async () => {
    const to = await connected('legacy', 0);
    server.endSessions();
    expect(await call(to)).toMatchObject(ok);
    expect(server.count('tools/call')).toBe(1);
    expect(server.count('initialize')).toBe(2);
    expect(server.effects).toBe(1);
  });

  it('is replaced once for calls in parallel', async () => {
    const to = await connected('legacy', 0);
    server.endSessions();
    const seen = await Promise.all([call(to), call(to), call(to, 'look')]);
    for (const one of seen) expect(one).toMatchObject(ok);
    expect(server.count('initialize')).toBe(2);
    expect(server.count('tools/call')).toBe(3);
  });

  it('is replaced for a list of the tools', async () => {
    const to = await connected();
    server.endSessions();
    expect(await to.listTools()).toHaveLength(2);
    expect(server.count('initialize')).toBe(2);
  });

  it('leaves a call that met it unknown, and serves the next one', async () => {
    const to = await connected();
    server.endSessions();
    expect(await call(to)).toEqual({ seen: 'unreadable' });
    expect(server.count('tools/call')).toBe(1);
    expect(await call(to)).toMatchObject(ok);
    expect(server.effects).toBe(1);
  });

  it('does not take the answer from a call that still waits', async () => {
    const to = await connected('legacy', 0);
    let release!: () => void;
    server.gate = new Promise<void>((resolve) => (release = resolve));
    const first = call(to);
    await vi.waitFor(() => expect(server.effects).toBe(1));
    server.endSessions();
    const second = call(to);
    await vi.waitFor(() => expect(server.effects).toBe(2));
    release();
    expect(await first).toMatchObject(ok);
    expect(await second).toMatchObject(ok);
  });

  it('means that nothing was sent when there is no new one', async () => {
    const to = await connected('legacy', 0);
    server.endSessions();
    server.next('server/discover', answer(503));
    expect(await call(to)).toEqual({ seen: 'not-written' });
    expect(server.count('tools/call')).toBe(0);
    expect(await call(to)).toMatchObject(ok);
  });

  it('is replaced first, and only then is a call checked for being late', async () => {
    const to = await connected('legacy', 0);
    let late = false;
    // The deadline passes while the wrapper waits for the session.
    server.next('ping', (...given) => {
      late = true;
      answer(404)(...given);
    });
    const options = { timeoutMs: 10_000, isLate: () => late };
    expect(await to.call({ name: 'change' }, options)).toEqual({
      seen: 'too-late',
    });
    expect(server.count('initialize')).toBe(2);
    expect(server.count('tools/call')).toBe(0);
    expect(server.effects).toBe(0);
    late = false;
    expect(await to.call({ name: 'change' }, options)).toMatchObject(ok);
  });

  it('does not keep a list waiting that nobody wants any more', async () => {
    const to = await connected('legacy', 0);
    server.next('ping', () => {});
    const started = performance.now();
    await expect(to.listTools(AbortSignal.timeout(100))).rejects.toThrow();
    expect(performance.now() - started).toBeLessThan(5_000);
  });

  it('is asked for only after a silence', async () => {
    const to = await connected('legacy', 60_000);
    await call(to);
    expect(server.count('ping')).toBe(0);
  });

  it('is not needed any more after close', async () => {
    const to = await connected();
    await to.close();
    expect(server.received.at(-1)).toMatchObject({ httpMethod: 'DELETE' });
  });
});

describe('the credential', () => {
  it.each(['legacy', 'modern'] as const)(
    'is removed from whatever a server of the %s era repeats',
    async (era) => {
      server = await new HttpUpstream(era).start();
      server.text = `you sent Bearer ${TOKEN}, or ${TOKEN}`;
      const to = await open();
      const seen = [await to.listTools(), await call(to)];
      const text = 'you sent [credential removed], or [credential removed]';
      expect(seen[1]).toMatchObject({ result: { content: [{ text }] } });
      expect(JSON.stringify(seen)).not.toContain('odd+characters');
    },
  );

  it.each([
    [401, 'check the header'],
    [403, 'check the header'],
    [404, 'HTTP status 404'],
    [500, 'HTTP status 500'],
  ])('is not in the error for status %d', async (status, expected) => {
    server = await new HttpUpstream().start();
    const echo = answer(status, `bad credential ${headers.authorization}`);
    server.next('server/discover', echo);
    server.next('initialize', echo);
    const error = await open().catch((e: unknown) => e as Error);
    expect(error).toMatchObject({ name: 'UpstreamError' });
    expect((error as Error).message).toContain(expected);
    expect(`${(error as Error).stack}${said.join()}`).not.toContain('odd');
  });

  it('is not in the error for an answer that cannot be read', async () => {
    const to = await connected();
    const json = { 'content-type': 'application/json' };
    server.next('tools/call', answer(200, headers.authorization, json));
    expect(await call(to)).toEqual({ seen: 'unreadable' });
    server.next('tools/call', answer(200, headers.authorization));
    expect(await call(to)).toEqual({ seen: 'unreadable' });
    expect(said.length).toBeGreaterThan(0);
    // A parser quotes the start of what it could not read.
    expect(said.join()).not.toMatch(/Bearer|odd/);
  });

  it.each([301, 302, 303, 307, 308])(
    'does not follow a redirect with status %d',
    async (status) => {
      const other = await new HttpUpstream().start();
      try {
        const to = await connected();
        const location = (at: string) => answer(status, '', { location: at });
        server.next('tools/call', location(other.url));
        expect(await call(to)).toEqual({ seen: 'unreadable' });
        // Not within the same origin either.
        server.next('tools/call', location('/elsewhere'));
        expect(await call(to)).toEqual({ seen: 'unreadable' });
        expect(other.received).toEqual([]);
        expect(server.count('tools/call')).toBe(2);
        expect(said.join()).toContain('a redirect is not followed');
      } finally {
        await other.stop();
      }
    },
  );
});
