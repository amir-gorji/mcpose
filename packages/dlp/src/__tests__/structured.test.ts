import { describe, it, expect } from 'vitest';
import { detect, redact, redactValue } from '../index.js';
import { growth, LINEAR_BELOW } from './growth.js';

/**
 * A value under a telling property name is judged by the same rules whether
 * it arrives as JSON text or as a structured object.
 */

/** Joins fixture parts, so no secret-shaped literal sits in the source. */
const j = (...parts: string[]): string => parts.join('');

const SECRET = j('Tr0ub4dor', '&3xyz');
const TOKEN = j('q8Zt', '41LmPx07');
const MARK = '[REDACTED:CREDENTIAL]';

const value = (input: unknown): unknown => redactValue(input).value;

const expectUntouched = (input: unknown): void => {
  expect(redactValue(input)).toEqual({ value: input, findings: 0 });
};

describe('redactValue: values under a telling property name', () => {
  it.each([
    'password',
    'Password',
    'db_password',
    'DB_PASS',
    'userPassword',
    'dbpassword',
    'secret',
    'clientSecret',
    'client-secret',
    'passphrase',
    'credentials',
    'password2',
    'user_pw',
    'рassword', // the first letter is Cyrillic
  ])('redacts a plain word under %s', (name) => {
    expect(redactValue({ [name]: 'hunter' })).toEqual({
      value: { [name]: MARK },
      findings: 1,
    });
  });

  it.each([
    'token',
    'accessToken',
    'access_token',
    'accesstoken',
    'userAPIToken',
    'apiKey',
    'api_key',
    'APIKey',
    'x-api-key',
    'Authorization',
    'sessionId',
    'cookie',
    'signature',
  ])('redacts a generated value under %s', (name) => {
    expect(value({ [name]: TOKEN })).toEqual({ [name]: MARK });
  });

  it('redacts at any depth, and leaves the siblings alone', () => {
    expect(
      value({
        rows: [{ id: 7, conn: { host: 'db.corp.test', password: SECRET } }],
      }),
    ).toEqual({
      rows: [{ id: 7, conn: { host: 'db.corp.test', password: MARK } }],
    });
  });

  it('redacts every element of an array under a telling name', () => {
    expect(
      redactValue({
        password: [SECRET, 'hunter', [SECRET]],
        passwords: ['hunter'],
        api_keys: [TOKEN],
        tokens: [TOKEN],
        secrets: { database: 'hunter', email: 'hunter' },
      }),
    ).toEqual({
      value: {
        password: [MARK, MARK, [MARK]],
        passwords: [MARK],
        api_keys: [MARK],
        tokens: [MARK],
        secrets: { database: MARK, email: MARK },
      },
      findings: 8,
    });
  });

  it('carries the name into an object under it', () => {
    expect(
      value({
        password: { current: 'hunter', next: { value: 'hunter' } },
        credentials: {
          type: 'basic',
          username: 'rosa',
          region: 'us-east-1',
          value: 'hunter',
          key: TOKEN,
        },
        token: { value: TOKEN, note: 'rotated 2026-01-15' },
      }),
    ).toEqual({
      password: { current: MARK, next: { value: MARK } },
      credentials: {
        type: 'basic',
        username: 'rosa',
        region: 'us-east-1',
        value: MARK,
        key: MARK,
      },
      token: { value: MARK, note: 'rotated 2026-01-15' },
    });
  });

  it('carries a token name into a map or a list of records', () => {
    expect(
      value({
        tokens: { access: TOKEN, email: TOKEN },
        api_keys: { prod: TOKEN },
        apiKeys: [{ id: 'k-10293847', name: 'ci', value: TOKEN }],
        auth: { value: TOKEN, device: 'Pixel-10293' },
        pass: TOKEN,
      }),
    ).toEqual({
      tokens: { access: MARK, email: MARK },
      api_keys: { prod: MARK },
      apiKeys: [{ id: 'k-10293847', name: 'ci', value: MARK }],
      auth: { value: MARK, device: 'Pixel-10293' },
      pass: MARK,
    });
  });

  it('redacts numbers', () => {
    expect(
      value({
        password: 48213377,
        pass_code: 1,
        token: 4821337755,
        pwd: [901],
      }),
    ).toEqual({ password: MARK, pass_code: 1, token: MARK, pwd: [MARK] });
  });

  it('keeps the more precise kind when a detector names the whole value', () => {
    const key = j('ghp_', 'a1B2'.repeat(9));
    expect(value({ token: key })).toEqual({ token: '[REDACTED:API_KEY]' });
    expect(value({ password: `pre ${key} post` })).toEqual({ password: MARK });
  });

  it('honors kinds and replacement', () => {
    expect(value({ password: SECRET })).toEqual({ password: MARK });
    expect(
      redactValue({ password: SECRET }, { kinds: ['email'] }).findings,
    ).toBe(0);
    expect(
      redactValue(
        { password: SECRET },
        { kinds: ['credential'], replacement: (kind) => `<${kind}>` },
      ).value,
    ).toEqual({ password: '<credential>' });
  });

  it('is stable: a second pass finds nothing', () => {
    const once = value({ password: SECRET, tokens: [TOKEN] });
    expectUntouched(once);
  });

  it('uses the name as the cue a national id or phone number needs', () => {
    expect(
      value({
        ssn: 412558192,
        ssn_number: '412 55 8192',
        phoneNumber: '2125550123',
      }),
    ).toEqual({
      ssn: '[REDACTED:NATIONAL_ID]',
      ssn_number: '[REDACTED:NATIONAL_ID]',
      phoneNumber: '[REDACTED:PHONE]',
    });
    expectUntouched({ order: 412558192, phone: 'n/a', cell: 'B12' });
    expect(redactValue({ ssn: 412558192 }, { kinds: ['email'] }).findings).toBe(
      0,
    );
  });
});

describe('redactValue: harmless lookalikes', () => {
  it.each<[string, unknown]>([
    ['a reference to a secret', { secretName: 'ingress-tls' }],
    ['a Kubernetes secret volume', { secret: { secretName: 'ingress-tls' } }],
    [
      'a Kubernetes key reference',
      { secretKeyRef: { name: 'db', key: 'password' } },
    ],
    ['image pull secrets', { imagePullSecrets: [{ name: 'regcred' }] }],
    ['a secret ARN', { secretArn: 'arn:aws:secretsmanager:eu-west-1:1:x' }],
    ['booleans and null', { password: true, secret: false, token: null }],
    ['empty values', { password: '', secret: '  ', token: [], key: {} }],
    [
      'placeholders',
      {
        password: '<password>',
        secret: '\${SECRET}',
        api_key: 'YOUR_API_KEY_HERE',
        token: '********',
        passwd: 'changeme',
      },
    ],
    [
      'token counts',
      {
        max_tokens: 4096,
        tokens: 123456789,
        total_tokens: 987654321,
        token_count: 12345678,
        token: 128000,
        usage: { prompt_tokens: 1200, completion_tokens: 340 },
      },
    ],
    [
      'a JSON schema',
      {
        type: 'object',
        required: ['username', 'password'],
        properties: {
          password: {
            type: 'string',
            title: 'Password',
            description: 'The password of the account',
            format: 'password',
            minLength: 12,
            maxLength: 256,
            pattern: '^\\S+$',
          },
          token: { type: ['string', 'null'], description: 'Bearer token 2' },
        },
      },
    ],
    [
      'a type map',
      { password: 'string', secret: 'string | null', pwd: 'str?' },
    ],
    [
      'metadata about a password',
      {
        password_updated_at: '2026-01-15T10:30:00Z',
        passwordChangedAt: 1766889600,
        password_policy: 'rotate-90d',
        password_strength: 'strong',
        password_reset_required: true,
      },
    ],
    [
      'pagination and idempotency keys',
      {
        nextPageToken: 'CAUQAA8Zx41',
        page_token: 'CAUQAA8Zx41',
        nextToken: 'CAUQAA8Zx41',
        continuationToken: 'CAUQAA8Zx41',
        syncToken: 'CAUQAA8Zx41',
        idempotencyKey: j('8e03978e-40d5-43e8', '-bc93-6894a57f9324'),
        cache_key: 'user:42:profile9',
      },
    ],
    [
      'an ordinary key',
      { key: 'PROJ-12345', entries: [{ key: 'uploads/2026/q1.csv' }] },
    ],
    ['a test tally', { pass: 'all', passed: 12, fail: 0 }],
    [
      'a path',
      {
        PWD: '/home/rosa/project1',
        password: '/run/secrets/db_password',
        secret: 'C:\\certs\\db 1.pem',
      },
    ],
    ['a list of property names', { keys: ['id_12345678', 'PROJ-12345678'] }],
    ['a public key', { publicKey: 'MFkwEwYHKoZIzj0CAQYIKoZI9' }],
    ['a session title', { session: 'Standup at 9 in room 4' }],
    ['a date under a weak name', { session: '2026-01-15' }],
    ['a word under a weak name', { token: 'plain', auth: 'oauth2' }],
  ])('leaves %s alone', (_n, input) => {
    expectUntouched(input);
  });

  it('still redacts a generated value under a bare key', () => {
    expect(value({ key: j('Zk81', 'mQx0Lp', 'Vt57Bn2w') })).toEqual({
      key: MARK,
    });
    expect(value({ key: '9f8e7d6c'.repeat(4) })).toEqual({
      key: MARK,
    });
  });

  it('never invents a prototype', () => {
    const input = JSON.parse('{"__proto__":{"password":"hunter"}}') as object;
    const out = value(input) as object;
    expect(Object.getPrototypeOf(out)).toBe(Object.prototype);
    expect(JSON.stringify(out)).toBe(`{"__proto__":{"password":"${MARK}"}}`);
  });
});

describe('the text path and the structured path agree', () => {
  it.each<[string, string | number]>([
    ['password', SECRET],
    ['password', 'hunter'],
    ['password', 48213377],
    ['password', '<password>'],
    ['password', 'string'],
    ['token', TOKEN],
    ['token', 'plain'],
    ['token', 4821337755],
    ['token', 4096],
    ['max_tokens', 4096],
    ['secretName', 'ingress-tls'],
    ['nextPageToken', 'CAUQAA8Zx41'],
    ['key', 'PROJ-12345'],
    ['password_updated_at', '2026-01-15T10:30:00Z'],
    ['project_api_key', TOKEN],
    ['ssn', '412558192'],
  ])('%s: %j', (name, leaf) => {
    const asText = detect(JSON.stringify({ [name]: leaf })).length;
    expect(redactValue({ [name]: leaf }).findings).toBe(asText);
  });

  it('redacts the same value from both', () => {
    expect(redact(JSON.stringify({ password: SECRET }))).toBe(
      JSON.stringify(value({ password: SECRET })),
    );
  });
});

describe('redactValue: cost on hostile input', () => {
  const hostile = (n: number): unknown => ({
    password: ['.'.repeat(100_000 * n) + 'x', ')'.repeat(100_000 * n) + 'x'],
    ['A'.repeat(100_000 * n)]: 'x',
    ['aB'.repeat(50_000 * n)]: 1,
    list: Array.from({ length: 5_000 * n }, (_v, i) => ({ token: i })),
    text: `password=${'.'.repeat(100_000 * n)}x)${']'.repeat(100_000 * n)}x`,
  });
  const cost = (input: unknown): number => {
    let best = Infinity;
    for (let run = 0; run < 3; run++) {
      const started = performance.now();
      redactValue(input);
      best = Math.min(best, performance.now() - started);
    }
    return best;
  };

  it('grows linearly with the input, not quadratically', () => {
    const small = hostile(0.25);
    const large = hostile(1);
    expect(growth(() => cost(large) / cost(small))).toBeLessThan(LINEAR_BELOW);
  }, 120_000);
});
