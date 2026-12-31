import { createDecipheriv, createHmac } from 'node:crypto';
import type { AuditEvent, SigningKeyProvider } from '../../types.js';

/**
 * Reads one payload of a high-tier event the way the format documents it,
 * written out here so the tests do not check the package against itself.
 */
export async function decryptPayload(
  event: AuditEvent,
  side: 'input' | 'output',
  signingKey: SigningKeyProvider,
): Promise<unknown> {
  if (event.sensitivityTier !== 'high') throw new Error('not a high event');
  const root = await signingKey.sign(Buffer.from('mcpose/v2/enc'));
  const key = createHmac('sha256', root)
    .update(
      `mcpose/v2/eventkey\0${event.sessionId ?? ''}\0${event.replayManifestPosition}\0${event.id}`,
    )
    .digest();
  const sealed = Buffer.from(
    side === 'input' ? event.inputEncrypted : event.outputEncrypted,
    'base64',
  );
  const decipher = createDecipheriv('aes-256-gcm', key, sealed.subarray(0, 12));
  decipher.setAuthTag(sealed.subarray(12, 28));
  decipher.setAAD(Buffer.from(`mcpose/v2/aad\0${event.id}\0${side}`));
  return JSON.parse(
    Buffer.concat([
      decipher.update(sealed.subarray(28)),
      decipher.final(),
    ]).toString('utf8'),
  );
}
