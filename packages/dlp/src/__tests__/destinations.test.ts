import { describe, it, expect } from 'vitest';
import { isTrustedDestination } from '../index.js';
import type { TrustedDestination } from '../index.js';
import { growth, LINEAR_BELOW } from './growth.js';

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

  it.each([
    '/var/team/workspace/..%2fsecrets',
    '/var/team/workspace/..%2Fsecrets',
    '/var/team/workspace/a%2f..%2f..%2fb',
    '/var/team/workspace/..%5csecrets',
    '/var/team/workspace/%2e%2e%2fsecrets',
    '/var/team/workspace/%252e%252e%252fsecrets',
    '/var/team/workspace/%25252e%25252e/secrets',
    '/var/team/workspace/%25%32%65%25%32%65/secrets',
    '/var/team/workspace/.%00./secrets',
    '/var/team/workspace/.. /secrets',
    '/var/team/workspace/.. ',
    '/var/team/workspace/..;/secrets',
    '/var/team/workspace/．．/secrets',
    '/var/team/workspace/%ef%bc%8e%ef%bc%8e/secrets',
    '/var/team/workspace/‥/secrets',
    '/var/team/workspace/.\u{200b}./secrets',
    '/var/team/workspace/%c0%ae%c0%ae/secrets',
    '/var/team/workspace/%u002e%u002e/secrets',
  ])('refuses %j, an encoded or disguised climb', (destination) => {
    expect(trusted(destination)).toBe(false);
  });

  it('refuses an escape nested deeper than it is willing to decode', () => {
    const deep = '%' + '25'.repeat(9) + '41';
    expect(trusted('/var/team/workspace/' + deep)).toBe(false);
  });

  it.each(['\t', '\n', '\r', '\0', '\x1f', '\x7f', '\x85'])(
    'refuses a raw control character: %j',
    (control) => {
      expect(trusted('/var/team/workspace/.' + control + './x')).toBe(false);
      expect(trusted('/var/team/workspace/a' + control + 'b')).toBe(false);
      expect(trusted('https://api.internal.corp.test/v1' + control)).toBe(
        false,
      );
    },
  );

  it.each([
    '/var/team/workspace/a%2fb.txt',
    '/var/team/workspace/a b.txt',
    '/var/team/workspace/100%25.txt',
    '/var/team/workspace/100%.txt',
    '/var/team/workspace/r%C3%A9sum%C3%A9.txt',
    'https://api.internal.corp.test/v1?text=line%201%0Aline%202',
    'https://api.internal.corp.test/v1?next=%2Fhome%2Fx',
  ])('still trusts %j', (destination) => {
    expect(trusted(destination)).toBe(true);
  });

  // The oracle is the WHATWG parser itself: whatever is trusted must still
  // be under the entry once a fetch-based tool has resolved it.
  it('never trusts a URL that resolves outside its entry', () => {
    const base = 'https://api.internal.corp.test/v1/';
    const entries: TrustedDestination[] = [
      { destination: base, match: 'prefix' },
    ];
    const atoms = [
      ...['.', '..', '/', '\\', '%2e', '%2E', '%2f', '%5c', '%25', '2e'],
      ...['\t', '\n', ' ', '\0', 'a', '?', '#', ';', '@', ':', '．'],
    ];
    let seed = 7;
    const random = (n: number): number => {
      seed = (seed * 1103515245 + 12345) % 2147483648;
      return Math.floor((seed / 2147483648) * n);
    };
    let accepted = 0;
    for (let i = 0; i < 20_000; i++) {
      const tail = Array.from(
        { length: 1 + random(6) },
        () => atoms[random(atoms.length)],
      ).join('');
      if (!isTrustedDestination(base + tail, entries)) continue;
      accepted++;
      expect(new URL(base + tail).href.startsWith(base), tail).toBe(true);
    }
    expect(accepted).toBeGreaterThan(1_000);
  });

  it('stays linear on a long destination', () => {
    const cost = (n: number): number => {
      const inputs = ['%25', '../', '. ', '%2e'].map(
        (unit) => '/var/team/workspace/x' + unit.repeat(n),
      );
      let best = Infinity;
      for (let run = 0; run < 3; run++) {
        const started = performance.now();
        for (const input of inputs) trusted(input);
        best = Math.min(best, performance.now() - started);
      }
      return best;
    };
    expect(growth(() => cost(100_000) / cost(25_000))).toBeLessThan(
      LINEAR_BELOW,
    );
  }, 60_000);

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
