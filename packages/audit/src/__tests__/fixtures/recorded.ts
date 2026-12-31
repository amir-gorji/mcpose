import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { vi } from 'vitest';
import type { Identity, ProxyContext } from 'mcpose';
import { createAuditMiddleware } from '../../middleware.js';
import { createDefaultSigningKeyProvider } from '../../signingKey.js';
import type {
  AuditEvent,
  ReplayManifest,
  SensitivityTier,
  SubjectKeyStore,
} from '../../types.js';

/**
 * Trails written by the published `@mcpose/audit` 3.1.0, next to the calls
 * that produced them. Never regenerate the file to make a test pass: a trail
 * that stops verifying is a format break.
 */

interface RecordedCall {
  tier: SensitivityTier;
  kind?: 'prompt';
  name: string;
  args: Record<string, unknown>;
  delegatedFrom?: Identity[];
  result?: unknown;
  throw?: { name: string; message: string; data?: unknown };
}

export interface Recording {
  /** Absent for calls recorded outside a session. */
  sessionId?: string;
  erasable: boolean;
  calls: RecordedCall[];
  events: AuditEvent[];
  manifest?: ReplayManifest;
}

const fixture = JSON.parse(
  readFileSync(new URL('./recorded-3.1.0.json', import.meta.url), 'utf8'),
) as { now: string; recordings: Recording[] };

export const recordings = fixture.recordings;

export const recordedSigningKey =
  createDefaultSigningKeyProvider('test-secret');

/** The subject keys the erasable recording was made with. */
export const recordedKeyStore: SubjectKeyStore = {
  getOrCreate: async (subject) =>
    createHash('sha256').update(`recorded subject ${subject}`).digest(),
  destroy: async () => ({ destroyedAt: fixture.now }),
};

/** Makes the recorded calls again, on the recorded clock, with this code. */
export async function replay(
  recording: Recording,
): Promise<{ events: AuditEvent[]; manifest: ReplayManifest | undefined }> {
  vi.useFakeTimers({
    now: new Date(fixture.now),
    toFake: ['Date', 'performance'],
  });
  try {
    const { sessionId } = recording;
    const session = sessionId === undefined ? {} : { sessionId };
    const events: AuditEvent[] = [];
    let tier: SensitivityTier = 'high';
    const handle = createAuditMiddleware({
      signingKey: recordedSigningKey,
      sensitivityResolver: () => tier,
      onEvent: (event) => void events.push(event),
      ...(recording.erasable ? { keyStore: recordedKeyStore } : {}),
    });
    for (const [i, call] of recording.calls.entries()) {
      tier = call.tier;
      const { proxy, identity } = recording.events[i]!;
      const ctx: ProxyContext = {
        requestId: `${sessionId ?? 'none'}-${i}`,
        transport: 'http',
        ...session,
        proxy,
        identity,
        ...(call.delegatedFrom === undefined
          ? {}
          : { delegatedFrom: call.delegatedFrom }),
      };
      const params = { name: call.name, arguments: call.args };
      const next = async (): Promise<never> => {
        if (call.throw !== undefined) {
          const { message, ...rest } = call.throw;
          throw Object.assign(new Error(message), rest);
        }
        return call.result as never;
      };
      const settled =
        call.kind === 'prompt'
          ? handle.promptMiddleware(
              {
                method: 'prompts/get',
                params: params as { name: string },
              },
              next,
              ctx,
            )
          : handle.middleware({ method: 'tools/call', params }, next, ctx);
      await settled.catch(() => undefined);
    }
    const manifest =
      sessionId === undefined
        ? undefined
        : await handle.closeSession(sessionId);
    return { events, manifest };
  } finally {
    vi.useRealTimers();
  }
}
