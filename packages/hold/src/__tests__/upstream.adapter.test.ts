import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readEffects, writeFaults } from '../../evidence/upstream/files.js';
import { digestOf } from './ledger.helpers.js';
import { connectUpstream, type Upstream } from '../mcp/upstream.js';
import { COUNTING, SCRIPTED } from './wrap.helpers.js';

vi.setConfig({ testTimeout: 20_000 });

let dir: string;
let upstream: Upstream | undefined;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'mcpose-hold-adapter-'));
});
afterEach(async () => {
  await upstream?.close();
  upstream = undefined;
  rmSync(dir, { recursive: true, force: true });
});

const at = (name: string) => join(dir, name);

async function connect(command = SCRIPTED, env: NodeJS.ProcessEnv = {}) {
  upstream = await connectUpstream(
    command,
    {
      ...process.env,
      EFFECTS_FILE: at('effects'),
      CONTROL_FILE: at('control'),
      LOG_FILE: at('log'),
      ...env,
    },
    () => {},
  );
  return upstream;
}

const call = (
  to: Upstream,
  args: Record<string, unknown> = {},
  {
    name = 'change',
    timeoutMs = 10_000,
    signal = undefined as AbortSignal | undefined,
  } = {},
) => to.call({ name, arguments: args }, { timeoutMs, signal });

describe('what the adapter sees', () => {
  it('is a result, without its _meta', async () => {
    expect(await call(await connect())).toEqual({
      seen: 'result',
      result: {
        content: [{ type: 'text', text: 'ok' }],
        extra: { kept: true },
      },
    });
  });

  it('is a JSON-RPC error with its code, message and data', async () => {
    const error = { code: -32603, message: 'no', data: [1] };
    expect(await call(await connect(), { answer: { error } })).toEqual({
      seen: 'error',
      error,
    });
  });

  it('is a result that is none', async () => {
    const answer = { result: { content: 'not a list' } };
    expect(await call(await connect(), { answer })).toEqual({
      seen: 'unreadable',
    });
  });

  it('is a request for more input, which it does not answer', async () => {
    const to = await connect(SCRIPTED, { ERA: 'modern' });
    const answer = {
      result: { resultType: 'input_required', requestState: 's' },
    };
    expect(await call(to, { answer })).toEqual({ seen: 'input-required' });
    const calls = readFileSync(at('log'), 'utf8').match(/"tools\/call"/g);
    expect(calls).toHaveLength(1);
  });

  it('is no answer in time', async () => {
    const to = await connect();
    const started = performance.now();
    expect(await call(to, { silent: true }, { timeoutMs: 300 })).toEqual({
      seen: 'timeout',
    });
    expect(performance.now() - started).toBeGreaterThanOrEqual(299);
    // The connection is still good.
    expect(await call(to)).toMatchObject({ seen: 'result' });
  });

  it('is nothing yet when the SDK would have given up', async () => {
    const to = await connect();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const seen = vi.fn();
      const done = call(to, { silent: true }, { timeoutMs: 90_000 }).then(seen);
      await vi.advanceTimersByTimeAsync(89_999);
      expect(seen).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1_000);
      await done;
      expect(seen).toHaveBeenCalledWith({ seen: 'timeout' });
    } finally {
      vi.useRealTimers();
    }
  });

  it('is that it was too late, and then nothing is written', async () => {
    const to = await connect();
    const late = { timeoutMs: 10_000, isLate: () => true };
    expect(await to.call({ name: 'change' }, late)).toEqual({
      seen: 'too-late',
    });
    expect(readFileSync(at('log'), 'utf8')).not.toContain('tools/call');
  });

  it('is a cancellation by the client', async () => {
    const to = await connect();
    const signal = AbortSignal.timeout(100);
    expect(await call(to, { silent: true }, { signal })).toEqual({
      seen: 'cancelled',
    });
  });

  it('is a connection that closes, and after that nothing is written', async () => {
    const to = await connect(COUNTING);
    writeFaults(at('control'), { volume_delete: 'act-then-drop' });
    const drop = () => call(to, { id: 'a' }, { name: 'volume_delete' });
    expect(await drop()).toEqual({ seen: 'disconnect' });
    await to.closed;
    expect(await drop()).toEqual({ seen: 'not-written' });
    expect(readEffects(at('effects')).lines).toHaveLength(1);
  });
});

it('names each tool by the digest of its definition', async () => {
  const to = await connect();
  expect(to.server).toMatchObject({ name: 'scripted' });
  // Written out, so that a change of the preimage is seen here.
  expect(to.definitionDigest('change')).toBe(
    digestOf(
      '{"description":"The tool change.","inputSchema":{"type":"object"},"name":"change"}',
    ),
  );
  expect(to.definitionDigest('unlisted')).toBe(digestOf('{"name":"unlisted"}'));
});

it('hides the places of the keys from the server, and nothing else', async () => {
  const script = `
    require('node:fs').writeFileSync(process.env.LOG_FILE, JSON.stringify(process.env));
  `;
  await expect(
    connect([process.execPath, '-e', script], {
      MCPOSE_HOLD_SECRET_FILE: '/keys/secret',
      API_TOKEN: 'for the server',
    }),
  ).rejects.toThrow('could not be started');
  expect(existsSync(at('log'))).toBe(true);
  const env = JSON.parse(readFileSync(at('log'), 'utf8')) as object;
  expect(env).toMatchObject({ API_TOKEN: 'for the server' });
  expect(env).not.toHaveProperty('MCPOSE_HOLD_SECRET_FILE');
});
