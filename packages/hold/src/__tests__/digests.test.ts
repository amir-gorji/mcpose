import { createHmac } from 'node:crypto';
import { canonicalJson } from '@mcpose/audit';
import { describe, expect, it } from 'vitest';
import { authorizationDigest } from '../engine/digests.js';
import { digestOf } from './ledger.helpers.js';

const key = Buffer.alloc(32, 7);
const call = {
  actionId: 'a-1',
  upstream: 'infra',
  tool: 'volume_delete',
  identity: { iss: 'local', sub: 'ops-agent' },
  arguments: { id: 'vol-1', force: true },
  definitionDigest: digestOf('definition'),
  policyDigest: digestOf('policy'),
  expiresAt: '2027-01-18T10:15:00.000Z',
};

/** The preimage as ADR-0026 writes it, with none of the code under test. */
const specified = (fields: object) =>
  createHmac('sha256', key)
    .update(
      canonicalJson({
        d: 'mcpose-hold/t1/authz',
        v: 1,
        stopEpoch: 0,
        ...fields,
      }),
    )
    .digest('hex');

describe('the authorization digest', () => {
  it('is the one of the specification', () => {
    expect(authorizationDigest(key, call)).toBe(specified(call));
    const { expiresAt: _, ...withoutHold } = call;
    expect(authorizationDigest(key, withoutHold)).toBe(specified(withoutHold));
  });

  it.each<[string, object]>([
    ['the action', { actionId: 'a-2' }],
    ['the upstream', { upstream: 'other' }],
    ['the tool', { tool: 'volume_restore' }],
    ['the subject', { identity: { iss: 'local', sub: 'other' } }],
    ['the issuer', { identity: { iss: 'other', sub: 'ops-agent' } }],
    ['one argument', { arguments: { id: 'vol-1', force: false } }],
    ['the definition', { definitionDigest: digestOf('changed') }],
    ['the policy', { policyDigest: digestOf('changed') }],
    ['the expiry', { expiresAt: '2027-01-18T10:15:00.001Z' }],
  ])('differs when %s differs', (_, change) => {
    expect(authorizationDigest(key, { ...call, ...change })).not.toBe(
      authorizationDigest(key, call),
    );
  });

  it('takes nothing of the identity but issuer and subject', () => {
    const identity = { ...call.identity, roles: ['admin'] };
    expect(authorizationDigest(key, { ...call, identity })).toBe(
      authorizationDigest(key, call),
    );
  });
});
