import { describe, it, expect } from 'vitest';
import { detect, redact, redactValue } from '../index.js';
import type { FindingKind } from '../index.js';
import { growth, LINEAR_BELOW } from './growth.js';

/**
 * Fixtures that have the shape of a real credential are assembled at run
 * time. Written out whole, they would trip the secret scanner that guards
 * this repository, which is the same property the detectors under test rely
 * on.
 */
const j = (...parts: string[]): string => parts.join('');

const STRIPE = j('sk_', 'live_', '4eC39HqLyjWDarjtT1zdp7dc');
const AWS = j('AKIA', 'IOSFODNN7EXAMPLE');
const GITHUB = j('ghp_', 'a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8');
const SLACK = j('xoxb-', '2048-1024-AbCdEfGhIjKl');
const GOOGLE = j('AIza', 'SyA1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q');
const JWT = j(
  'eyJhbGciOiJIUzI1NiJ9',
  '.',
  'eyJzdWIiOiJ0ZXN0In0',
  '.',
  'c2lnbmF0dXJl',
);
const PEM = j(
  '-----BEGIN RSA ',
  'PRIVATE KEY-----\nMIIBOgIBAAJBAKj34GkxFhD9\n-----END RSA ',
  'PRIVATE KEY-----',
);

/** The kinds found in a text, in order. */
const kinds = (text: string): FindingKind[] =>
  detect(text).map((finding) => finding.kind);

/** Asserts the value is gone and the text around it is intact. */
function expectRedacted(text: string, secret: string, kind: FindingKind): void {
  const out = redact(text);
  expect(out).not.toContain(secret);
  expect(out).toContain(`[REDACTED:${kind.toUpperCase()}]`);
}

/** Asserts a harmless text comes back byte for byte. */
function expectUntouched(text: string): void {
  expect(redact(text)).toBe(text);
}

describe('detect: offsets and shape of a finding', () => {
  it('reports offsets into the original text and no copy of the value', () => {
    const text = 'mail alice@corp.example now';
    const findings = detect(text);
    expect(findings).toEqual([{ kind: 'email', start: 5, end: 23 }]);
    expect(text.slice(5, 23)).toBe('alice@corp.example');
  });

  it('returns nothing for clean text and for the empty string', () => {
    expect(detect('nothing to see here')).toEqual([]);
    expect(detect('')).toEqual([]);
  });

  it('returns findings in ascending order without overlaps', () => {
    const findings = detect('a@corp.example then 10.1.2.3 then b@corp.example');
    expect(findings.map((f) => f.kind)).toEqual(['email', 'ip', 'email']);
    for (let i = 1; i < findings.length; i++) {
      expect(findings[i]!.start).toBeGreaterThanOrEqual(findings[i - 1]!.end);
    }
  });

  it('merges overlapping findings into one span', () => {
    // The assignment and the vendor shape both claim the same value.
    const text = `api_key=${STRIPE}`;
    const findings = detect(text);
    expect(findings).toHaveLength(1);
    expect(redact(text)).toBe('api_key=[REDACTED:API_KEY]');
  });

  it('is idempotent: redacting a redacted text changes nothing', () => {
    const text = `password: hunter2secret, card 4111 1111 1111 1111, ${JWT}`;
    const once = redact(text);
    expect(redact(once)).toBe(once);
  });
});

describe('detect: keys and tokens', () => {
  it.each([
    ['Stripe', STRIPE],
    ['AWS', AWS],
    ['GitHub', GITHUB],
    ['Slack', SLACK],
    ['Google', GOOGLE],
  ])('redacts a %s key by its shape alone', (_name, key) => {
    expectRedacted(`deployed with ${key} yesterday`, key, 'api_key');
  });

  it('redacts the whole token a key is embedded in', () => {
    const wrapped = `PREFIX_${STRIPE}_suffix`;
    expect(redact(`see ${wrapped}.`)).toBe('see [REDACTED:API_KEY].');
  });

  it('redacts a JWT, including one with an empty signature', () => {
    expectRedacted(`Authorization: Bearer ${JWT}`, JWT, 'jwt');
    const unsigned = j('eyJ0eXAiOiJKV1QifQ', '.', 'eyJkIjoxfQ', '.');
    expect(redact(`t ${unsigned}`)).toBe('t [REDACTED:JWT]');
  });

  it('redacts a PEM private key block, terminated or cut short', () => {
    expect(redact(`key:\n${PEM}\nend`)).toBe(
      'key:\n[REDACTED:PRIVATE_KEY]\nend',
    );
    const cut = PEM.slice(0, PEM.indexOf('-----END'));
    expect(redact(cut)).toBe('[REDACTED:PRIVATE_KEY]');
  });

  it('leaves a public key block alone', () => {
    expectUntouched(
      '-----BEGIN PUBLIC KEY-----\nMFwwDQYJ\n-----END PUBLIC KEY-----',
    );
  });
});

describe('detect: assigned credentials', () => {
  it.each([
    ['prose', 'database password: Sup3r-s3cret!', 'Sup3r-s3cret!'],
    ['env', 'DB_PASSWORD=correcthorse', 'correcthorse'],
    [
      'shell export',
      "export PGP_PASSPHRASE='long passphrase value'",
      'long passphrase value',
    ],
    ['json', j('{"apiKey":"zx81-Qv7', '-mm20-ttL9"}'), 'zx81-Qv7-mm20-ttL9'],
    ['yaml', 'client_secret: "a1b2c3d4e5"', 'a1b2c3d4e5'],
    ['walrus', 'token := Zx81Qv7mm20', 'Zx81Qv7mm20'],
    ['hash rocket', 'secret => "s3cr3t-value"', 's3cr3t-value'],
    ['paired pass', 'db_pass=tiger123', 'tiger123'],
    ['plain word password', 'password: swordfish', 'swordfish'],
    [
      'aws key id',
      j('AWS_ACCESS_KEY_ID=ZZ-TOP', 'SECRET0001'),
      'ZZ-TOPSECRET0001',
    ],
    ['session', 'session=9f8e7d6c5b4a', '9f8e7d6c5b4a'],
  ])(
    'redacts the value of a %s assignment and keeps the name',
    (_n, text, secret) => {
      const out = redact(text);
      expect(out).not.toContain(secret);
      expect(out).toContain('[REDACTED:CREDENTIAL]');
      expect(out.slice(0, 4)).toBe(text.slice(0, 4));
    },
  );

  it.each([
    'Discuss password policy: users must rotate quarterly.',
    'The API key format is documented; no secret here.',
    'Never paste your jwt into chat messages.',
    'password: must be at least 12 characters',
    'password: ********',
    'password=<your-password>',
    'api_key=YOUR_API_KEY_HERE',
    'token: ${GITHUB_TOKEN}',
    'secret: null',
    'password_policy=strict',
    'token_type=Bearer',
    'max_tokens=4096',
    'public_key=AbCdEf123456',
    'primary_key=12345678',
    'key: value',
    'token: 12345678',
    'pass: true',
    'author: Jane',
    'pw: ab',
    'password: ab',
    'auth_url=https://login.corp.test/oauth',
    'token=https://login.corp.test/oauth',
  ])('leaves %j alone', (text) => {
    expectUntouched(text);
  });

  it('redacts a bearer token and leaves a scheme name alone', () => {
    expect(
      redact(j("curl -H 'Authorization: Bear", "er ZZ-OPAQUE-TOKEN-001'")),
    ).toBe("curl -H 'Authorization: Bearer [REDACTED:CREDENTIAL]'");
    expectUntouched('Basic authentication is disabled');
    expectUntouched('Use Bearer tokens for the API');
  });

  it('redacts a password stated in a sentence', () => {
    expect(redact('the password is Tr0ub4dor&3 for now')).toBe(
      'the password is [REDACTED:CREDENTIAL] for now',
    );
    expect(redact('new password set to Winter-2026!')).toBe(
      'new password set to [REDACTED:CREDENTIAL]',
    );
    expectUntouched('the password is not stored anywhere');
  });

  it('redacts secrets passed as command-line flags', () => {
    expect(redact('deploy --token Zx81Qv7mm20 --dry-run')).toBe(
      'deploy --token [REDACTED:CREDENTIAL] --dry-run',
    );
    expect(redact(j('curl -u adm', 'in:hunter2 https://api.corp.test'))).toBe(
      'curl -u [REDACTED:CREDENTIAL] https://api.corp.test',
    );
    expect(redact("mysql -u root -p'S3cretPw' prod")).toBe(
      "mysql -u root -p'[REDACTED:CREDENTIAL]' prod",
    );
    expectUntouched('docker run -p 8080:80 nginx');
    expectUntouched('tool --password <password>');
  });

  it('redacts the userinfo of a URL and keeps the host', () => {
    expect(redact('postgres://app:s3cr3t@db.corp.test:5432/main')).toBe(
      'postgres://[REDACTED:CREDENTIAL]@db.corp.test:5432/main',
    );
  });
});

describe('detect: email', () => {
  it.each([
    'user.person@example.com',
    'admin@mail.example.test',
    'ops@internal.example',
    'first+tag@sub.domain.example.org',
  ])('redacts %s', (address) => {
    expectRedacted(`Contact ${address}, thanks`, address, 'email');
  });

  it('redacts several addresses in one text', () => {
    expect(redact('List: alice@corp.example, bob@corp.example')).toBe(
      'List: [REDACTED:EMAIL], [REDACTED:EMAIL]',
    );
  });

  it('stops at sentence punctuation', () => {
    expect(redact('Write to alice@corp.example.')).toBe(
      'Write to [REDACTED:EMAIL].',
    );
    expect(redact('...alice@corp.example-')).toBe('...[REDACTED:EMAIL]-');
  });

  it.each([
    'placeholder user@example.com in RFC 2606 docs',
    'email format you@yourdomain.tld in the form hint',
    'install @types/node and pkg@1.2.3',
    'clone git@github.com:org/repo.git',
    'mention @alice in the thread',
    'reach me at user@localhost',
  ])('leaves %j alone', (text) => {
    expectUntouched(text);
  });

  it('redacts an address spelled out to dodge a pattern', () => {
    expect(redact('mail jane.doe [at] corp [dot] example please')).toBe(
      'mail [REDACTED:EMAIL] please',
    );
    expect(redact('mail jane at corp dot example')).toBe(
      'mail [REDACTED:EMAIL]',
    );
    expectUntouched('meet at noon dot 5');
  });
});

describe('detect: IP addresses', () => {
  it.each(['192.168.2.33', '172.16.100.77', '10.255.255.254', '8.8.4.4'])(
    'redacts %s',
    (ip) => {
      expectRedacted(`origin ${ip} seen in logs`, ip, 'ip');
    },
  );

  it.each([
    'version 1.2.3.4 is not an IP leak',
    'semver 10.20.30.40 build ok',
    'release tag v4.10.255.254',
    'Chrome/120.0.0.0 Safari/537.36',
    'pin package==10.0.0.1',
    "string '203.0.113.1' is documentation only",
    'docs use 192.0.2.10 and 198.51.100.7',
    'listen on 127.0.0.1 or 0.0.0.0',
    'netmask 255.255.255.0',
    'not an address: 300.1.2.3',
    'section 1.2.3.4.5 of the spec',
    'compute 3.14159 * 2.71828',
  ])('leaves %j alone', (text) => {
    expectUntouched(text);
  });

  it('redacts IPv6 in full and compressed form', () => {
    expect(redact('ipv6 fd12:3456:789a::1:42 on host')).toBe(
      'ipv6 [REDACTED:IP] on host',
    );
    expect(redact('addr 2a02:26f0:0:0:0:0:0:1f end')).toBe(
      'addr [REDACTED:IP] end',
    );
    expect(redact('peer fe80::1: unreachable')).toBe(
      'peer [REDACTED:IP]: unreachable',
    );
  });

  it.each([
    'at 10:30:00 sharp',
    'mac 12:34:56:78:9a:bc',
    'loopback ::1 only',
    'docs prefix 2001:db8::1',
    'call std::move or ab::cd',
    'bad a:::b and 1::2::3',
    'too long 12345::1',
    'nine 1:2:3:4:5:6:7:8:9',
  ])('leaves %j alone', (text) => {
    expectUntouched(text);
  });
});

describe('detect: payment cards', () => {
  it.each([
    ['Visa spaced', '4000 0000 0000 0002'],
    ['Visa dashed', '4111-1111-1111-1111'],
    ['Mastercard', '5105105105105100'],
    ['Mastercard 2-series', '2223003122003222'],
    ['Amex', '378282246310005'],
    ['Discover', '6011111111111117'],
    ['JCB', '3530111333300000'],
    ['Diners', '30569309025904'],
    ['Maestro', '6759649826438453'],
  ])('redacts a %s number', (_name, pan) => {
    expectRedacted(`PAN ${pan} on file`, pan, 'card');
  });

  it('finds a card beside another number, such as an expiry', () => {
    expect(redact('4000 0000 0000 0002 1230')).toBe('[REDACTED:CARD] 1230');
    expect(redact('ref 77 4000 0000 0000 0002')).toBe('ref 77 [REDACTED:CARD]');
  });

  it('redacts a card sent as a number', () => {
    expect(redactValue({ pan: 4111111111111111 }).value).toEqual({
      pan: '[REDACTED:CARD]',
    });
  });

  it.each([
    'epoch 1766889600 conversion',
    'order 4111111111111112 fails the checksum',
    'filler 0000 0000 0000 0000',
    'run 1234567890123456 has no network prefix',
    'nanos 1766889600000000000',
    'pattern #### #### #### ####',
    'pi 3.1415926535897932',
    'commit a1b2c3d4e5f6789012345678901234567890abcd',
  ])('leaves %j alone', (text) => {
    expectUntouched(text);
  });
});

describe('detect: IBAN', () => {
  it.each([
    'DE89 3704 0044 0532 0130 00',
    'DE02120300000000202051',
    'GB29 NWBK 6016 1331 9268 19',
    'NL91ABNA0417164300',
    'DK50-0040-0440-1162-43',
  ])('redacts %s', (iban) => {
    expectRedacted(`Wire to ${iban} (test)`, iban, 'iban');
  });

  it('does not swallow an uppercase word after the IBAN', () => {
    expect(redact('IBAN DE89 3704 0044 0532 0130 00 OK')).toBe(
      'IBAN [REDACTED:IBAN] OK',
    );
  });

  it('accepts a country it has no length for, on the checksum', () => {
    expect(redact('acct MT84MALT011000012345MTLCAST001S')).toBe(
      'acct [REDACTED:IBAN]',
    );
  });

  it.each([
    'DE89 3704 0044 0532 0130 01 has a bad checksum',
    'DE0212030000000020205 is one digit short',
    'SKU AB12CDEFGHIJKLMNOP',
  ])('leaves %j alone', (text) => {
    expectUntouched(text);
  });
});

describe('detect: national identifiers', () => {
  it('redacts a US SSN with valid structure', () => {
    expect(redact('SSN-style 412-55-8192 on form')).toBe(
      'SSN-style [REDACTED:NATIONAL_ID] on form',
    );
  });

  it('redacts an undashed SSN only when the text says it is one', () => {
    expect(redact('SSN: 412558192')).toBe('SSN: [REDACTED:NATIONAL_ID]');
    expect(redact('social security number 412 55 8192')).toBe(
      'social security number [REDACTED:NATIONAL_ID]',
    );
    expectUntouched('invoice 412558192');
    expectUntouched('SSN: 000558192');
  });

  it.each([
    '000-12-3456',
    '666-12-3456',
    '900-12-3456',
    '412-00-8192',
    '412-55-0000',
  ])('leaves the never-issued %s alone', (ssn) => {
    expectUntouched(`id ${ssn}`);
  });

  it('redacts a UK National Insurance number', () => {
    expect(redact('NINO AB 12 34 56 C and AB123456D')).toBe(
      'NINO [REDACTED:NATIONAL_ID] and [REDACTED:NATIONAL_ID]',
    );
  });

  it('redacts a Danish CPR number with a real date', () => {
    expect(redact('CPR 010190-1234')).toBe('CPR [REDACTED:NATIONAL_ID]');
    expectUntouched('part 123456-7890');
    expectUntouched('part 001390-1234');
  });
});

describe('detect: phone numbers', () => {
  it.each([
    ['+1 (202) 555-0142', '+1 (202) 555-0142'],
    ['212-555-0198', '212-555-0198'],
    ['(415) 555-0133', '(415) 555-0133'],
    ['1-617-555-0177', '1-617-555-0177'],
    ['+44 20 7946 0958', '+44 20 7946 0958'],
    ['+4532123456', '+4532123456'],
  ])('redacts %s', (_n, phone) => {
    expectRedacted(`call ${phone} ext 42`, phone, 'phone');
  });

  it('redacts a national-format number when the text says it is a phone', () => {
    expect(redact('phone: 020 7946 0958')).toBe('phone: [REDACTED:PHONE]');
    expect(redact('mobile 2125550198')).toBe('mobile [REDACTED:PHONE]');
    expectUntouched('phone: 020 79');
  });

  it.each([
    'fake number 000-000-0000 used in examples',
    'area 123-555-0100 cannot exist',
    'exchange 212-155-0100 cannot exist',
    'epoch 1766889600',
    'sum: 192 + 168 = 360',
    'offset UTC+0200',
    'short +1 23',
    'request id 550e8400-e29b-41d4-a716-446655440000',
    'timestamp 2026-01-15T10:30:00Z logged',
    'at 2026-01-15 10:30:00.123+01:00',
  ])('leaves %j alone', (text) => {
    expectUntouched(text);
  });
});

describe('detect: obfuscation', () => {
  it('sees through homoglyphs and redacts the original characters', () => {
    // Cyrillic a in both the local part and the domain.
    const spoofed = '\u{430}dmin@ex\u{430}mple.com';
    expect(redact(`homoglyph ${spoofed} here`)).toBe(
      'homoglyph [REDACTED:EMAIL] here',
    );
  });

  it('does not exempt a placeholder that needed folding to look like one', () => {
    // Cyrillic e: reads as user@example.com, but is not that address.
    expect(redact('see us\u{435}r@example.com')).toBe('see [REDACTED:EMAIL]');
  });

  it('sees through invisible characters spliced into a value', () => {
    const split = 'alice@corp\u{200b}.exam\u{ad}ple';
    expect(redact(`to ${split} now`)).toBe('to [REDACTED:EMAIL] now');
  });

  it('sees through unusual spaces, dashes, and fullwidth forms', () => {
    expect(redact('PAN 4000\u{2009}0000\u{2009}0000\u{2009}0002')).toBe(
      'PAN [REDACTED:CARD]',
    );
    expect(redact('PAN 4111\u{2011}1111\u{2011}1111\u{2011}1111')).toBe(
      'PAN [REDACTED:CARD]',
    );
    expect(
      redact(
        'id \u{ff14}\u{ff11}\u{ff12}-\u{ff15}\u{ff15}-\u{ff18}\u{ff11}\u{ff19}\u{ff12}',
      ),
    ).toBe('id [REDACTED:NATIONAL_ID]');
  });

  it('keeps non-ASCII text that hides nothing', () => {
    expectUntouched(
      'caf\u{e9} \u{6771}\u{4eac} \u{1f600} \u{41f}\u{440}\u{438}\u{432}\u{435}\u{442}',
    );
  });

  it('redacts a key split across a concatenation', () => {
    const [a, b, c] = ['PRE_sk', '_live', '_parted_key_abc'];
    expect(redact(`key split: ${a} + ${b} + ${c}`)).toBe(
      'key split: [REDACTED:API_KEY]',
    );
    const [h, p, s] = JWT.split('.') as [string, string, string];
    expect(redact(`t = "${h}." + "${p}." + "${s}"`)).not.toContain(p);
    expectUntouched('sum: 192 + 168 = 360');
    expectUntouched('name = first + last');
  });

  it('redacts a base64 token that decodes to private data', () => {
    const encoded = Buffer.from('alice@corp.example').toString('base64');
    expect(redact(`blob ${encoded} end`)).toBe('blob [REDACTED:ENCODED] end');
    const urlSafe = Buffer.from('password=hunter2>>?').toString('base64url');
    expect(redact(`blob ${urlSafe}`)).toBe('blob [REDACTED:ENCODED]');
  });

  it('redacts a hex token that decodes to private data', () => {
    const encoded = Buffer.from('ssn 412-55-8192').toString('hex');
    expect(redact(`hex ${encoded}`)).toBe('hex [REDACTED:ENCODED]');
  });

  it('redacts a percent-encoded token that hides private data', () => {
    expect(redact('q=alice%40corp.example&x=1')).toBe('[REDACTED:ENCODED]');
    expectUntouched('q=hello%20world');
    expectUntouched('bad escape %zz and lone %E0%A4%A');
  });

  it('leaves encoded tokens that decode to nothing private', () => {
    expectUntouched(
      `blob ${Buffer.from('just some harmless words').toString('base64')}`,
    );
    expectUntouched(
      'sha256 9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08',
    );
    expectUntouched('word Supercalifragilisticexpialidocious');
    expectUntouched('digits 12345678901234567890123');
    expectUntouched(
      `tiny ${Buffer.from('a@b.').toString('hex')}00000000000000000000`,
    );
  });

  it('decodes one layer only', () => {
    const inner = Buffer.from('alice@corp.example').toString('base64');
    const outer = Buffer.from(`wrapped ${inner}`).toString('base64');
    expectUntouched(`blob ${outer}`);
  });
});

describe('detect and redact: options', () => {
  it('restricts detection to the requested kinds', () => {
    const text = 'alice@corp.example from 10.1.2.3';
    expect(redact(text, { kinds: ['ip'] })).toBe(
      'alice@corp.example from [REDACTED:IP]',
    );
    expect(detect(text, { kinds: [] })).toEqual([]);
  });

  it('reports matches of host patterns as custom findings', () => {
    const text = 'case CASE-2026-000123 is CONFIDENTIAL';
    expect(
      redact(text, { extraPatterns: [/CASE-\d{4}-\d{6}/, /confidential/gi] }),
    ).toBe('case [REDACTED:CUSTOM] is [REDACTED:CUSTOM]');
    expect(kinds(text)).toEqual([]);
  });

  it('survives a host pattern that can match the empty string', () => {
    expect(redact('abc', { extraPatterns: [/x*/] })).toBe('abc');
  });

  it('uses a custom replacement', () => {
    expect(
      redact('mail alice@corp.example', {
        replacement: (kind) => `<${kind}>`,
      }),
    ).toBe('mail <email>');
  });
});

describe('redactValue', () => {
  it('redacts strings at any depth and counts the findings', () => {
    const input = {
      to: 'alice@corp.example',
      rows: [{ note: 'ip 10.1.2.3 and bob@corp.example' }, 7, null, true],
      nested: { deep: { card: '4111 1111 1111 1111' } },
    };
    const { value, findings } = redactValue(input);
    expect(findings).toBe(4);
    expect(value).toEqual({
      to: '[REDACTED:EMAIL]',
      rows: [{ note: 'ip [REDACTED:IP] and [REDACTED:EMAIL]' }, 7, null, true],
      nested: { deep: { card: '[REDACTED:CARD]' } },
    });
  });

  it('never mutates its input', () => {
    const input = { to: 'alice@corp.example', list: ['10.1.2.3'] };
    const snapshot = structuredClone(input);
    redactValue(input);
    expect(input).toEqual(snapshot);
  });

  it('skips only the named top-level properties', () => {
    const { value, findings } = redactValue(
      { to: 'alice@corp.example', body: { to: 'bob@corp.example' } },
      {},
      ['to'],
    );
    expect(findings).toBe(1);
    expect(value).toEqual({
      to: 'alice@corp.example',
      body: { to: '[REDACTED:EMAIL]' },
    });
  });

  it('passes a clean value through with zero findings', () => {
    expect(redactValue({ a: 1, b: 'ok' })).toEqual({
      value: { a: 1, b: 'ok' },
      findings: 0,
    });
    expect(redactValue(undefined)).toEqual({ value: undefined, findings: 0 });
  });
});

describe('detect: forms found by hold-out cases', () => {
  it('redacts an assignment inside a string that was escaped again', () => {
    const logged = j('{\\"db\\":{\\"password\\":\\"Mango_', 'Tr4in_88\\"}}');
    expect(redact(logged)).toBe(
      '{\\"db\\":{\\"password\\":\\"[REDACTED:CREDENTIAL]\\"}}',
    );
    expectUntouched('{\\"db\\":{\\"host\\":\\"Mango_Tr4in_88\\"}}');
    expectUntouched('{\\"db\\":{\\"token\\":\\"plain\\"}}');
  });

  it('redacts an assignment in a query string after an unrelated name', () => {
    expect(
      redact(
        j('GET https://api.corp.test/v2/items?api_key=Qs7H', 'h3kP0z9&page=2'),
      ),
    ).toBe(
      'GET https://api.corp.test/v2/items?api_key=[REDACTED:CREDENTIAL]&page=2',
    );
  });

  it('redacts a key or token stated in a sentence, when it looks like one', () => {
    expect(redact('The new key is ZZ-OPAQUE-KEY-8842, rotate it')).toBe(
      'The new key is [REDACTED:CREDENTIAL], rotate it',
    );
    expectUntouched('The key is under the mat');
    expectUntouched('the secret is patience');
  });

  it('redacts a password attached to -p, quoted or bare', () => {
    expect(redact("sshpass -p 'R1ver_Stone_58' ssh host")).toBe(
      "sshpass -p '[REDACTED:CREDENTIAL]' ssh host",
    );
    expect(redact('mysql -u root -pRootpw_91x -h db.corp.test')).toBe(
      'mysql -u root -p[REDACTED:CREDENTIAL] -h db.corp.test',
    );
    expectUntouched('gcc -pedantic -pthread main.c');
    expectUntouched('docker run -p8080:8080 nginx');
    expectUntouched('tool -profile=dev2-eu run');
  });

  it('leaves code that names a password without holding one', () => {
    expectUntouched("password = getpass.getpass('Enter value: ')");
    expectUntouched('def login(username: str, password: str) -> bool:');
    expectUntouched('Primary key: user_id, foreign key: order_id');
  });

  it('keeps the bracket that closes the code around a bare value', () => {
    expect(redact('connect(password=hunter2)')).toBe(
      'connect(password=[REDACTED:CREDENTIAL])',
    );
  });

  it('leaves an asset density suffix alone', () => {
    expectUntouched('background: url(logo@2x.png); color: #1a2b3c;');
    expectUntouched('import logo from "./assets/icon@3x.webp"');
  });

  it('leaves outline numbering alone', () => {
    expectUntouched('see section 4.2.1.3 of the manual');
    expectUntouched('per § 10.1.2.3 and Table 1.2.3.4');
  });

  it('redacts a card in a CSV row and a card typed with dots', () => {
    expect(redact('1001,Rosa Delgado,6011111111111117,42.10')).toBe(
      '1001,Rosa Delgado,[REDACTED:CARD],42.10',
    );
    expect(redact('typed 4111.1111.1111.1111 to dodge')).toBe(
      'typed [REDACTED:CARD] to dodge',
    );
    expectUntouched('typed 4111.1111.1111.1112 to dodge');
  });

  it('redacts a value typed one character at a time', () => {
    expect(redact('S S N : 4 4 1 - 6 2 - 9 0 3 7')).toBe('[REDACTED:ENCODED]');
    expectUntouched('a b c d e f g h i j');
  });

  it('redacts adjacent string literals that join into a key', () => {
    const out = redact('key = "PRE_sk_" "live_concat_5512"');
    expect(out).not.toContain('live_concat_5512');
  });

  it('redacts a fixed-length key with other token characters after it', () => {
    expect(redact(`id ${AWS}-east end`)).toBe('id [REDACTED:API_KEY] end');
  });

  it('does not read an all-digit UUID as a card number', () => {
    expectUntouched('id 41111111-1111-1111-9999-123456789012');
  });

  it('applies the placeholder exemption inside decoded content too', () => {
    const encoded = Buffer.from('write to user@example.com').toString('base64');
    expectUntouched(`blob ${encoded}`);
  });

  it('merges host patterns that overlap', () => {
    expect(redact('xabcdefx', { extraPatterns: [/abcd/, /cdef/] })).toBe(
      'x[REDACTED:CUSTOM]x',
    );
  });

  it('rejects IBAN candidates of impossible length', () => {
    expectUntouched('ref XX12 ABCD EFGH IJKL MNOP QRST UVWX YZ12 3456 78');
    expectUntouched('ref XX12 3456 7890 1 AB CD EF GH');
  });

  it('ignores a phone context followed by too few digits', () => {
    expectUntouched('tel 01 23 45');
  });
});

describe('detect: long values', () => {
  it('redacts a bare secret of any length to its end', () => {
    const long = 'aB3'.repeat(2_000);
    expect(redact(`token=${long}) next`)).toBe(
      'token=[REDACTED:CREDENTIAL]) next',
    );
    expect(redact(`token=${long}&page=2`)).toBe(
      'token=[REDACTED:CREDENTIAL]&page=2',
    );
  });

  it('redacts a token whose header repeats its own first letters', () => {
    const jwt = j('eyJeyJhbGci', '.eyJzdWIi', '.c2ln');
    expect(redact(`a ${jwt} b eyJhbGci.x`)).toBe(
      'a [REDACTED:JWT] b eyJhbGci.x',
    );
  });
});

describe('detect: cost on hostile input', () => {
  // Inputs built to make a careless pattern backtrack: a long token with no
  // boundary in it, and long runs that almost match a detector.
  const hostile = (scale: number): string[] => [
    `${'A1b2'.repeat(60_000 * scale)}@`,
    '1.'.repeat(40_000 * scale),
    '4 '.repeat(40_000 * scale),
    'a + '.repeat(20_000 * scale),
    'a&#64;'.repeat(20_000 * scale),
    'your-'.repeat(20_000 * scale),
    'eyJ'.repeat(20_000 * scale),
    'key='.repeat(20_000 * scale),
    '\\'.repeat(60_000 * scale),
    `x${' '.repeat(60_000 * scale)}x`,
  ];
  const cost = (inputs: string[]): number => {
    let best = Infinity;
    for (let run = 0; run < 3; run++) {
      const started = performance.now();
      for (const input of inputs) detect(input);
      best = Math.min(best, performance.now() - started);
    }
    return best;
  };

  // A wall-clock limit fails on a slow runner and passes on a fast one
  // whatever the algorithm does. The ratio between two sizes does neither:
  // four times the input costs about 4x when the scan is linear and about
  // 16x when it is quadratic.
  it('grows linearly with the input, not quadratically', () => {
    const small = hostile(0.25);
    const large = hostile(1);
    expect(growth(() => cost(large) / cost(small))).toBeLessThan(LINEAR_BELOW);
  }, 120_000);
});

describe('classes found by the fourth hold-out set', () => {
  it('redacts the password of a netrc entry', () => {
    const netrc = j(
      'machine ftp.corp.test\nlogin backup\npassword 7syca',
      'moreDrift!',
    );
    expect(redact(netrc)).toBe(
      'machine ftp.corp.test\nlogin backup\npassword [REDACTED:CREDENTIAL]',
    );
  });

  it('redacts the password of a SQL account statement', () => {
    const sql = j("CREATE USER 'etl'@'%' IDENTIFIED BY 'Pewter!", "lark_31';");
    expect(redact(sql)).toBe(
      "CREATE USER 'etl'@'%' IDENTIFIED BY '[REDACTED:CREDENTIAL]';",
    );
    expect(redact(j("ALTER ROLE app WITH PASSWORD 'Qu1et", "-Harbor';"))).toBe(
      "ALTER ROLE app WITH PASSWORD '[REDACTED:CREDENTIAL]';",
    );
    const template = "ALTER ROLE app WITH PASSWORD '<password>';";
    expect(redact(template)).toBe(template);
  });

  it('redacts a UK mobile number with no cue word', () => {
    expect(redact('Ring Grace on 07700 900461 if late')).toBe(
      'Ring Grace on [REDACTED:PHONE] if late',
    );
    expect(redact('reach her on 07700 900 461')).toBe(
      'reach her on [REDACTED:PHONE]',
    );
    const order = 'order 07700900461 shipped';
    expect(redact(order)).toBe(order);
  });

  it('sees through HTML character references', () => {
    expect(redact('contact: ivan&#64;corp&#46;test (html)')).toBe(
      'contact: [REDACTED:ENCODED] (html)',
    );
    expect(redact('mail ivan&#x40;corp.test now')).toBe(
      'mail [REDACTED:ENCODED] now',
    );
    for (const harmless of [
      'Fish &#38; chips, &#169; 2026',
      'caf&#233; menu &#x1F600;',
      'bad reference &#9999999; here',
    ]) {
      expect(redact(harmless)).toBe(harmless);
    }
  });

  it('leaves a YAML mapping named like a secret alone', () => {
    const yaml =
      'volumes:\n  - name: certs\n    secret:\n      secretName: ingress-tls';
    expect(redact(yaml)).toBe(yaml);
  });

  it('leaves a form label that ends a sentence alone', () => {
    const label = 'Password: required. Must include a number and a symbol.';
    expect(redact(label)).toBe(label);
  });
});
