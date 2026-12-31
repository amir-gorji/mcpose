import { describe, it, expect } from 'vitest';
import { chainPreimageFields } from '../chain.js';
import { verifyAuditChain, verifyManifestSignature } from '../verify.js';
import { recordedSigningKey, recordings, replay } from './fixtures/recorded.js';

describe.each(recordings)(
  'the trail recorded by 3.1.0 for session $sessionId',
  (recording) => {
    it('still verifies', async () => {
      expect(
        await verifyAuditChain(recording.events, recordedSigningKey),
      ).toEqual({ valid: true });
      expect(recording.manifest !== undefined).toBe(
        recording.sessionId !== undefined,
      );
      if (recording.manifest !== undefined) {
        expect(
          await verifyManifestSignature(recording.manifest, recordedSigningKey),
        ).toBe(true);
      }
    });

    it('is reproduced field for field', async () => {
      const { events } = await replay(recording);
      expect(events).toHaveLength(recording.events.length);
      for (const [i, recorded] of recording.events.entries()) {
        // A high-tier call that threw is recorded differently since #337.
        const { tier, throw: thrown } = recording.calls[i]!;
        if (tier === 'high' && thrown !== undefined) continue;
        expect(chainPreimageFields(events[i]!)).toEqual(
          chainPreimageFields(recorded),
        );
      }
    });
  },
);

it.each(['plaintext', undefined])(
  'a plaintext trail is reproduced byte for byte (session %s)',
  async (sessionId) => {
    const recording = recordings.find((r) => r.sessionId === sessionId)!;
    const { events, manifest } = await replay(recording);
    expect(JSON.stringify(events)).toBe(JSON.stringify(recording.events));
    expect(JSON.stringify(manifest)).toBe(JSON.stringify(recording.manifest));
  },
);
