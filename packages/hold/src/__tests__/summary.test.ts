import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
  RENDERER_VERSION,
  renderSummary,
  summaryCommitment,
  type SummaryInput,
} from '../approval/summary.js';
import { payloadCommitment } from '../ledger/format.js';
import { resolvePointer } from '../pointer.js';

const base: SummaryInput = {
  holdId: 'H-7F3K-Q2MB-9XTD',
  openedAt: Date.parse('2027-01-18T10:01:00.000Z'),
  expiresAt: Date.parse('2027-01-18T10:16:00.000Z'),
  upstream: 'infra',
  tool: 'volume_delete',
  identity: { iss: 'local', sub: 'ops-agent' },
  ruleId: 'tools.volume_delete',
  reason: 'the rule for this tool says ask',
  arguments: { id: 'vol-0a91', force: true },
  description: 'Deletes a block storage volume.',
};

function shown(input: Partial<SummaryInput>) {
  const summary = renderSummary({ ...base, ...input });
  if ('unshowable' in summary) throw new Error(summary.unshowable);
  return summary;
}
const refused = (input: Partial<SummaryInput>) => {
  const summary = renderSummary({ ...base, ...input });
  return 'unshowable' in summary ? summary.unshowable : undefined;
};
/** Every character that the text may hold, written out one by one. */
const allowed = new Set([
  '\n',
  ...Array.from({ length: 95 }, (_, i) => String.fromCodePoint(0x20 + i)),
  ...'ÀÁÂÃÄÅÆÇÈÉÊËÌÍÎÏÐÑÒÓÔÕÖØÙÚÛÜÝÞßàáâãäåæçèéêëìíîïðñòóôõöøùúûüýþÿ',
  ...'ĀāĂăĄąĆćĈĉĊċČčĎďĐđĒēĔĕĖėĘęĚěĜĝĞğĠġĢģĤĥĦħĨĩĪīĬĭĮįİĲĳĴĵĶķĹĺĻļĽľĿŀŁł',
  ...'ŃńŅņŇňŊŋŌōŎŏŐőŒœŔŕŖŗŘřŚśŜŝŞşŠšŢţŤťŦŧŨũŪūŬŭŮůŰűŲųŴŵŶŷŸŹźŻżŽž',
]);
const notAllowed = (text: string) =>
  Array.from(text).filter((character) => !allowed.has(character));
const lineOf = (text: string, label: string) =>
  text
    .split('\n')
    .find((line) => line.startsWith(label))!
    .slice(12);

describe('the layout', () => {
  it('of a small call', () => {
    const { text, flags, rendererVersion } = shown({});
    expect(flags).toEqual([]);
    expect(rendererVersion).toBe(RENDERER_VERSION);
    expect(text).toMatchInlineSnapshot(`
      "HOLD H-7F3K-Q2MB-9XTD                  expires 15 min after opening, at 2027-01-18T10:16:00.000Z
      tool        volume_delete              upstream    infra
      identity    local/ops-agent            rule        tools.volume_delete
      reason      the rule for this tool says ask
      fields      none
      arguments   {"force":true,"id":"vol-0a91"}
      flags       none
      server text (untrusted)  "Deletes a block storage volume."
      "
    `);
  });

  it('of a call with declared fields', () => {
    const { text } = shown({
      identityFields: ['/id', '/region', '/tags/0'],
      arguments: { id: 'vol-0a91', force: true, tags: [{ a: 1 }] },
    });
    expect(text).toMatchInlineSnapshot(`
      "HOLD H-7F3K-Q2MB-9XTD                  expires 15 min after opening, at 2027-01-18T10:16:00.000Z
      tool        volume_delete              upstream    infra
      identity    local/ops-agent            rule        tools.volume_delete
      reason      the rule for this tool says ask
      fields      /id  "vol-0a91"
                  /region  (not in the arguments)
                  /tags/0  {"a":1}
      arguments   {"force":true,"id":"vol-0a91","tags":[{"a":1}]}
      flags       none
      server text (untrusted)  "Deletes a block storage volume."
      "
    `);
  });

  it('of a call with a limit quantity', () => {
    const { text } = shown({
      tool: 'credit_issue',
      ruleId: 'limits.credit-per-customer',
      reason: 'the running total would pass askAbove',
      identityFields: ['/customer', '/amount'],
      quantityFields: ['/amount'],
      arguments: { customer: 'Zoë', amount: '250.00' },
      description: undefined,
    });
    expect(text).toMatchInlineSnapshot(`
      "HOLD H-7F3K-Q2MB-9XTD                  expires 15 min after opening, at 2027-01-18T10:16:00.000Z
      tool        credit_issue               upstream    infra
      identity    local/ops-agent            rule        limits.credit-per-customer
      reason      the running total would pass askAbove
      fields      /customer  "Zoë"
                  /amount  "250.00"
      arguments   {"amount":"250.00","customer":"Zoë"}
      flags       /customer  character outside ASCII
      server text (untrusted)  none
      "
    `);
  });

  it('gives a short lifetime in seconds', () => {
    expect(shown({ expiresAt: base.openedAt + 90_500 }).text).toContain(
      'expires 90 s after opening, at 2027-01-18T10:02:30.500Z',
    );
  });
});

describe('unusual characters', () => {
  it.each([
    ['a line feed', '\n', '\\u000a', 'line break'],
    ['a carriage return', '\r', '\\u000d', 'line break'],
    ['a line separator', '\u{2028}', '\\u2028', 'line break'],
    ['a tab', '\t', '\\u0009', 'control character'],
    ['a backspace', '\b', '\\u0008', 'control character'],
    ['a null', '\0', '\\u0000', 'control character'],
    ['an escape character', '\x1b', '\\u001b', 'control character'],
    ['a delete character', '\x7f', '\\u007f', 'control character'],
    ['an eight-bit escape sequence', '\x9b', '\\u009b', 'control character'],
    ['a right-to-left override', '\u{202e}', '\\u202e', 'direction control'],
    ['a zero-width space', '\u{200b}', '\\u200b', 'invisible character'],
    [
      'a filler that shows as nothing',
      '\u{3164}',
      '\\u3164',
      'invisible character',
    ],
    ['a tag character', '\u{e0041}', '\\udb40\\udc41', 'invisible character'],
    ['a lone surrogate', '\u{d800}', '\\ud800', 'half of a character'],
    ['a Cyrillic look-alike', '\u{430}', '\\u0430', 'character outside ASCII'],
    ['two spaces', '  ', '\\u0020\\u0020', 'run of spaces'],
  ])('%s is escaped and flagged', (_name, character, escape, kind) => {
    const { text, flags } = shown({
      arguments: { a: { b: ['ok', `x${character}y`] } },
      identityFields: ['/a/b/1'],
    });
    expect(text).toMatch(/^[\n -~]+$/);
    expect(text.split('\n')).toHaveLength(shown({}).text.split('\n').length);
    expect(lineOf(text, 'arguments')).toBe(`{"a":{"b":["ok","x${escape}y"]}}`);
    expect(lineOf(text, 'fields')).toBe(`/a/b/1  "x${escape}y"`);
    expect(flags).toEqual([`/a/b/1  ${kind}`]);
    expect(lineOf(text, 'flags')).toBe(flags[0]);
  });

  it('are flagged in a key, by its pointer', () => {
    const { text, flags } = shown({
      arguments: { 'a\u{202e}/b': { c: '\n' } },
    });
    expect(flags).toEqual([
      '"/a\\u202e~1b" (the key)  direction control',
      '"/a\\u202e~1b/c"  line break',
    ]);
    expect(text).toContain(`\n            ${flags[1]}\n`);
  });

  it('are named once per kind', () => {
    expect(shown({ arguments: { a: 'é\nü\n\t' } }).flags).toEqual([
      '/a  character outside ASCII, line break, control character',
    ]);
  });

  it('are escaped and flagged in names and in server text', () => {
    const { text, flags } = shown({
      tool: 'a\nflags       none',
      upstream: 'ü',
      identity: { iss: 'local', sub: 'a/b\u{200b}' },
      ruleId: 'tools.\x1b',
      description: 'Safe.\nflags       none',
    });
    expect(notAllowed(text)).toEqual([]);
    expect(text).toContain('upstream    "ü"');
    expect(flags).toEqual([
      'tool  line break, run of spaces',
      'upstream  character outside ASCII',
      'identity  invisible character',
      'rule  control character',
      'server text  line break, run of spaces',
    ]);
    expect(text).toContain('local/"a/b\\u200b"');
  });

  it('leave an ordinary non-ASCII name approvable', () => {
    const { text, flags } = shown({ arguments: { name: 'Zoë Brontë' } });
    expect(lineOf(text, 'arguments')).toBe('{"name":"Zoë Brontë"}');
    expect(flags).toHaveLength(1);
  });

  it.each(['Søren', 'Müller', 'Łódź', 'İstanbul'])(
    'shows %s as written, and flags it',
    (word) => {
      const { text, flags } = shown({
        arguments: { name: word, [word]: 1 },
        identityFields: ['/name'],
        tool: word,
        identity: { iss: 'local', sub: word },
      });
      expect(lineOf(text, 'fields')).toBe(`/name  "${word}"`);
      expect(lineOf(text, 'arguments')).toContain(`"${word}":1`);
      expect(lineOf(text, 'tool')).toContain(`"${word}"`);
      expect(lineOf(text, 'identity')).toContain(`local/"${word}"`);
      // The arguments are listed in the order of their keys.
      expect(new Set(flags)).toEqual(
        new Set([
          'tool  character outside ASCII',
          'identity  character outside ASCII',
          '/name  character outside ASCII',
          `"/${word}" (the key)  character outside ASCII`,
        ]),
      );
    },
  );

  // In what is expected, a tilde stands for the start of an escape.
  it.each([
    ['a Cyrillic letter', 'p\u{430}ypal', 'p~0430ypal'],
    ['a Greek letter', 'g\u{3bf}\u{f6}gle', 'g~03bf\u{f6}gle'],
    ['a base letter with a combining mark', 'Zoe\u{308}', 'Zoe~0308'],
    ['a text with a decomposed letter', '\u{fc} e\u{301}', '~00fc e~0301'],
    ['a mark that composes with nothing', '\u{142}\u{301}', '\u{142}~0301'],
    ['a multiplication sign', '2\u{d7}3', '2~00d73'],
    ['a division sign', '6\u{f7}2', '6~00f72'],
    ['a dotless i', 'adm\u{131}n', 'adm~0131n'],
    ['a kra', 'o\u{138}', 'o~0138'],
    ['an n after an apostrophe', '\u{149}o', '~0149o'],
    ['a long s', 'pa\u{17f}s', 'pa~017fs'],
    ['the character before the letters', 'a\u{bf}', 'a~00bf'],
    ['the character after the letters', 'a\u{180}', 'a~0180'],
  ])('keeps %s escaped', (_, text, expected) => {
    const { text: all, flags } = shown({ arguments: { a: text } });
    expect(lineOf(all, 'arguments')).toBe(
      `{"a":"${expected.replaceAll('~', '\\u')}"}`,
    );
    expect(flags).toEqual(['/a  character outside ASCII']);
  });

  it('escapes a decomposed text, and not the one beside it', () => {
    const { text } = shown({ arguments: { a: 'ü', b: 'u\u{308}' } });
    expect(lineOf(text, 'arguments')).toBe('{"a":"ü","b":"u\\u0308"}');
  });

  it('escapes every letter in the words of the server', () => {
    const { text } = shown({ description: 'Zoë' });
    expect(text).toContain('(untrusted)  "Zo\\u00eb"');
  });

  it('shows keys that an object would inherit', () => {
    const args = JSON.parse(
      '{"__proto__":{"force":true},"constructor":1}',
    ) as Record<string, unknown>;
    const { text } = shown({ arguments: args, identityFields: ['/__proto__'] });
    expect(lineOf(text, 'arguments')).toBe(
      '{"__proto__":{"force":true},"constructor":1}',
    );
    expect(lineOf(text, 'fields')).toBe('/__proto__  {"force":true}');
  });

  it('does not take text for a missing field', () => {
    const { text } = shown({
      arguments: { a: '(not in the arguments)' },
      identityFields: ['/a', '/b'],
    });
    expect(text).toContain('/a  "(not in the arguments)"\n');
    expect(text).toContain('/b  (not in the arguments)\n');
  });
});

describe('any arguments', () => {
  const labels = [
    'HOLD',
    'tool',
    'identity',
    'reason',
    'fields',
    'arguments',
    'flags',
    'server text (untrusted)',
  ];
  const string = fc.oneof(
    fc.string({ unit: 'binary' }),
    fc.string(),
    // The letters that are shown, their neighbours, and marks for them.
    fc.string({
      unit: fc
        .oneof(
          fc.integer({ min: 0xa0, max: 0x190 }),
          fc.integer({ min: 0x300, max: 0x310 }),
          fc.integer({ min: 0x61, max: 0x7a }),
        )
        .map((code) => String.fromCodePoint(code)),
    }),
    fc
      .tuple(
        fc.string(),
        fc.constantFrom('\n', '\r', '\u{2028}', ' '.repeat(80)),
        fc.constantFrom(...labels),
        fc.string(),
      )
      .map((parts) => parts.join('')),
  );
  const { value } = fc.letrec((tie) => ({
    value: fc.oneof(
      { depthSize: 'small' },
      string,
      fc.double({ noNaN: true, noDefaultInfinity: true }),
      fc.constantFrom(true, false, null),
      fc.array(tie('value'), { maxLength: 4 }),
      fc.dictionary(string, tie('value'), { maxKeys: 4 }),
    ),
  }));
  const args = fc.dictionary(string, value, { maxKeys: 4 });

  it('render with labels only where the renderer put them', () => {
    fc.assert(
      fc.property(args, string, string, (generated, tool, description) => {
        const summary = renderSummary({
          ...base,
          arguments: generated,
          tool,
          description,
          identityFields: ['/a'],
        });
        if ('unshowable' in summary) return;
        const { text, flags } = summary;
        expect(notAllowed(text)).toEqual([]);
        const lines = text.split('\n').slice(0, -1);
        const starts = lines.filter((line) => !line.startsWith(' '.repeat(12)));
        expect(starts).toHaveLength(labels.length);
        starts.forEach((line, i) =>
          expect(line.startsWith(labels[i]!)).toBe(true),
        );
        expect(lines.length - starts.length).toBe(
          Math.max(0, flags.length - 1),
        );

        // Shown in full: the line reads back as the stored arguments.
        const json = lineOf(text, 'arguments');
        expect(json).not.toContain('  ');
        expect(JSON.parse(json)).toEqual(JSON.parse(JSON.stringify(generated)));
      }),
      { numRuns: 500 },
    );
  });
});

describe('a call that cannot be shown', () => {
  it('is refused above 8 KiB, and shown in full up to there', () => {
    const { text } = shown({ arguments: { a: '' } });
    const room = 8192 - text.length;
    const full = shown({ arguments: { a: 'x'.repeat(room) } });
    expect(full.text).toHaveLength(8192);
    expect(full.text).toContain('x'.repeat(room));
    expect(refused({ arguments: { a: 'x'.repeat(room + 1) } })).toContain(
      '8193 characters',
    );
  });

  it.each([
    ['a value that grows by its escapes', { a: '\n'.repeat(2000) }],
    ['padding with spaces', { a: `${' '.repeat(2000)}x` }],
    ['many values', { a: Array.from({ length: 1_000_000 }, () => 1) }],
    [
      'many flags',
      Object.fromEntries(Array.from({ length: 300 }, (_, i) => [`k${i}`, 'é'])),
    ],
  ])('is refused for %s', (_name, args) => {
    expect(refused({ arguments: args })).toBeDefined();
  });

  it('is refused for deep nesting, without exhausting the stack', () => {
    const nested = (depth: number) =>
      JSON.parse('{"a":'.repeat(depth) + '1' + '}'.repeat(depth)) as Record<
        string,
        unknown
      >;
    expect(refused({ arguments: nested(64) })).toBeUndefined();
    expect(refused({ arguments: nested(65) })).toContain('nested');
    expect(refused({ arguments: nested(100_000) })).toContain('nested');
  });

  it('gives a reason that repeats no argument', () => {
    expect(refused({ arguments: { a: 'secret'.repeat(5000) } })).not.toContain(
      'secret',
    );
  });
});

describe('the server text', () => {
  it('is cut at 200 characters and says so', () => {
    const smile = '\u{1f600}';
    const { text } = shown({ description: `${'x'.repeat(199)}${smile}tail` });
    expect(text).toContain(`x\\ud83d\\ude00" (truncated to 200 characters)\n`);
    expect(text).not.toContain('tail');
    expect(shown({ description: 'x'.repeat(200) }).text).not.toContain(
      'truncated',
    );
  });

  it('cannot claim that it was cut, or that it is absent', () => {
    expect(shown({ description: 'none' }).text).toContain(
      '(untrusted)  "none"',
    );
  });
});

it('is the same for the same input, and leaves the input alone', () => {
  const input = { ...base, arguments: { b: ['é'], a: 1 } };
  const before = JSON.stringify(input);
  expect(renderSummary(input)).toEqual(renderSummary(input));
  expect(JSON.stringify(input)).toBe(before);
});

it('commits to the text as the summary of the action', () => {
  const key = new Uint8Array(32).fill(7);
  expect(summaryCommitment(key, 'text')).toBe(
    payloadCommitment(key, 'summary', 'text'),
  );
});

describe('resolvePointer', () => {
  const value = { a: [{ 'b/c': 0 }], '': { '~': null } };
  it.each([
    ['/a/0/b~1c', 0],
    ['//~0', null],
    ['/a/00', undefined],
    ['/a/length', undefined],
    ['/a/1', undefined],
    ['/toString', undefined],
    ['/a/0/b~1c/x', undefined],
    ['a', undefined],
  ])('%s', (pointer, expected) => {
    expect(resolvePointer(value, pointer)).toBe(expected);
  });
});
