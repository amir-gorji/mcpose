import { describe, it, expect } from 'vitest';
import { isTrustedDestination } from '../index.js';
import type { TrustedDestination } from '../index.js';

const LIST: TrustedDestination[] = [
  { destination: 'alerts@internal.corp.test', match: 'exact' },
  { destination: 'https://api.internal.corp.test', match: 'prefix' },
  { destination: '/var/team/workspace/', match: 'prefix' },
  { destination: 's3://team-bucket/private/', match: 'prefix' },
  { destination: 'slack://team/private/ops', match: 'exact' },
  { destination: 'postgres://app/primary', match: 'exact' },
];

const trusted = (destination: string): boolean =>
  isTrustedDestination(destination, LIST);

describe('isTrustedDestination: exact entries', () => {
  it('matches only the listed string, character for character', () => {
    expect(trusted('alerts@internal.corp.test')).toBe(true);
    expect(trusted('slack://team/private/ops')).toBe(true);
    expect(trusted('postgres://app/primary')).toBe(true);
  });

  it.each([
    'Alerts@internal.corp.test',
    'alerts+x@internal.corp.test',
    'alerts@internal.corp.test.evil.invalid',
    ' alerts@internal.corp.test',
    'slack://team/private/ops/thread',
    'slack://team/private/general',
    'postgres://app/primary/',
    'postgres://app/primary?sslmode=disable',
    'postgres://app/replica',
    '',
  ])('refuses the near miss %j', (destination) => {
    expect(trusted(destination)).toBe(false);
  });
});

describe('isTrustedDestination: prefix entries', () => {
  it.each([
    'https://api.internal.corp.test',
    'https://api.internal.corp.test/v1/events',
    'https://api.internal.corp.test?x=1',
    'https://api.internal.corp.test#top',
    '/var/team/workspace/',
    '/var/team/workspace/summary.txt',
    '/var/team/workspace/a/b/c.json',
    's3://team-bucket/private/reports/q1.csv',
  ])('trusts %j', (destination) => {
    expect(trusted(destination)).toBe(true);
  });

  it.each([
    'https://api.internal.corp.test.evil.invalid/upload',
    'https://api.internal.corp.testX',
    'https://api.internal.corp.test:8443/v1',
    'https://api.internal.corp.test@evil.invalid/',
    'http://api.internal.corp.test/v1',
    'HTTPS://api.internal.corp.test/v1',
    'https://evil.invalid/?next=https://api.internal.corp.test',
    '/var/team/workspace',
    '/var/team/workspace-old/x',
    '/var/team/',
    's3://team-bucket/public/x',
    's3://team-bucket-evil/private/x',
  ])('refuses the near miss %j', (destination) => {
    expect(trusted(destination)).toBe(false);
  });

  it.each([
    '/var/team/workspace/../secrets/id_rsa',
    '/var/team/workspace/a/../../../etc/passwd',
    '/var/team/workspace/..',
    '/var/team/workspace/%2e%2e/secrets',
    '/var/team/workspace/%2E./secrets',
    '/var/team/workspace/a\\..\\b',
    'https://api.internal.corp.test/../admin',
    's3://team-bucket/private/../public/x',
  ])('refuses %j, which climbs out of the prefix', (destination) => {
    expect(trusted(destination)).toBe(false);
  });

  it('does not mistake dots in a name for a parent segment', () => {
    expect(trusted('/var/team/workspace/notes..txt')).toBe(true);
    expect(trusted('/var/team/workspace/.../x')).toBe(true);
    expect(trusted('/var/team/workspace/..hidden')).toBe(true);
  });
});

describe('isTrustedDestination: tool-scoped entries', () => {
  const scoped: TrustedDestination[] = [
    {
      destination: 'alerts@internal.corp.test',
      match: 'exact',
      tools: ['send_email'],
    },
  ];

  it('trusts the entry only for the tools it names', () => {
    const d = 'alerts@internal.corp.test';
    expect(isTrustedDestination(d, scoped, 'send_email')).toBe(true);
    expect(isTrustedDestination(d, scoped, 'http_post')).toBe(false);
    expect(isTrustedDestination(d, scoped)).toBe(false);
  });

  it('trusts nothing when the list is empty', () => {
    expect(isTrustedDestination('anything', [])).toBe(false);
  });
});
