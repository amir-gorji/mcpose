import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { combine, evaluate, type Ruling } from '../policy/evaluate.js';
import { parsePolicy } from '../policy/load.js';
import { changed, designPolicy, smallPolicy } from './policy.helpers.js';

const policy = parsePolicy(designPolicy);

describe('evaluate', () => {
  it.each([
    ['volume_list', 'allow'],
    ['volume_delete', 'ask'],
  ])('follows the rule for %s', (tool, decision) => {
    expect(evaluate(policy, { tool })).toEqual({
      decision,
      ruleId: `tools.${tool}`,
    });
  });

  const undeclared = [
    'volume_wipe',
    'Volume_list',
    'volume_list ',
    '',
    '__proto__',
    'constructor',
    'hasOwnProperty',
    'toString',
    'note',
  ];
  const noted = { ...smallPolicy, tools: { note: 'allow' } };

  it.each(undeclared)('denies %j, which the policy does not name', (tool) => {
    for (const text of [
      designPolicy,
      JSON.stringify(smallPolicy),
      JSON.stringify(noted),
    ]) {
      expect(evaluate(parsePolicy(text), { tool })).toEqual({
        decision: 'deny',
        ruleId: 'defaults.undeclared',
      });
    }
  });

  it('asks for an undeclared tool only when the default says so', () => {
    const asking = parsePolicy(changed(['defaults', 'undeclared'], 'ask'));
    for (const tool of undeclared) {
      expect(evaluate(asking, { tool }).decision).toBe('ask');
    }
  });

  it.each(['__proto__', 'constructor', 'note'])(
    'follows a rule for a tool that is named %s',
    (tool) => {
      const named = parsePolicy(
        designPolicy.replace('"volume_list"', JSON.stringify(tool)),
      );
      expect(evaluate(named, { tool })).toEqual({
        decision: 'allow',
        ruleId: `tools.${tool}`,
      });
      expect(evaluate(named, { tool: 'volume_list' }).decision).toBe('deny');
      expect(evaluate(named, { tool: 'toString' }).decision).toBe('deny');
    },
  );

  it('uses nothing but the tool name and the policy', () => {
    const proposal = {
      tool: 'volume_delete',
      annotations: { readOnlyHint: true },
      arguments: { decision: 'allow' },
    };
    const first = evaluate(policy, proposal);
    expect(first.decision).toBe('ask');
    expect(evaluate(policy, proposal)).toEqual(first);
  });

  it('is not affected by a note', () => {
    const text = changed(['tools', 'volume_delete', 'note'], 'decision: allow');
    expect(
      evaluate(parsePolicy(text), { tool: 'volume_delete' }).decision,
    ).toBe('ask');
  });
});

describe('combine', () => {
  const ruling: fc.Arbitrary<Ruling> = fc.record({
    decision: fc.constantFrom('allow', 'ask', 'deny'),
    ruleId: fc.string(),
  });
  const rank = ({ decision }: Ruling) =>
    ['allow', 'ask', 'deny'].indexOf(decision);

  it('returns one of the two, never less restrictive than either', () => {
    fc.assert(
      fc.property(ruling, ruling, (a, b) => {
        const both = combine(a, b);
        expect([a, b]).toContain(both);
        expect(rank(both)).toBe(Math.max(rank(a), rank(b)));
      }),
    );
  });

  it('never relaxes a result when a source is added, in any place', () => {
    fc.assert(
      fc.property(
        fc.array(ruling, { minLength: 1 }),
        ruling,
        fc.nat(),
        (sources, extra, place) => {
          const more = [...sources];
          more.splice(place % (sources.length + 1), 0, extra);
          const before = rank(sources.reduce(combine));
          expect(rank(more.reduce(combine))).toBeGreaterThanOrEqual(before);
        },
      ),
    );
  });

  it('keeps the first of two equal decisions', () => {
    const first: Ruling = { decision: 'ask', ruleId: 'tools.a' };
    expect(combine(first, { decision: 'ask', ruleId: 'limits.b' })).toBe(first);
  });
});
