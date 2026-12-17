// A slice of primitive values by `$this` (FHIR-102): the slice is recognised by the value
// itself — `fixedString: Dr` makes the match `'Dr'`, not `{ value: 'Dr' }`.
import { describe, expect, it } from 'bun:test';
import { translate } from '../../src/converter/index.js';
import type { StructureDefinition } from '../../src/converter/types.js';
import { validate } from '../../src/index.js';
import { sd, testContext } from '../support/sd.js';

const THING = sd(
  { type: 'Thing' },
  { 'Thing.tag': { min: 0, max: '*', type: [{ code: 'string' }] } },
);
const STRING = sd({ type: 'string', kind: 'primitive-type' });

const profile = (discriminator: { type: string; path: string }[], rules = 'closed') =>
  sd(
    { type: 'Thing', url: 'http://example.org/P', base: 'Thing' },
    {
      'Thing.tag': { slicing: { discriminator, rules } as never },
      'Thing.tag:dr': { sliceName: 'dr', fixedString: 'Dr' } as never,
      'Thing.tag:mr': { sliceName: 'mr', patternString: 'Mr', min: 1 } as never,
    },
  );

const slicesOf = (definition: StructureDefinition) =>
  (
    translate(definition) as never as {
      elements: { tag: { slicing: { slices: Record<string, { match: unknown }> } } };
    }
  ).elements.tag.slicing.slices;

describe('translate: a slice of primitives by $this', () => {
  it('the match is the value itself, fixed or pattern', () => {
    const slices = slicesOf(profile([{ type: 'value', path: '$this' }]));
    expect(slices.dr?.match).toBe('Dr');
    expect(slices.mr?.match).toBe('Mr');
  });

  it('next to another discriminator the value stays under `value`', () => {
    const slices = slicesOf(
      profile([
        { type: 'value', path: '$this' },
        { type: 'type', path: '$this' },
      ]),
    );
    expect(slices.dr?.match).toEqual({ value: 'Dr' });
  });
});

describe('validate: a slice of primitives by $this', () => {
  const run = async (tag: string[], rules = 'closed') => {
    const ctx = await testContext(
      [THING, STRING, profile([{ type: 'value', path: '$this' }], rules)],
      {
        fhirpath: false,
      },
    );
    const result = await validate(
      ctx,
      { resourceType: 'Thing', tag },
      { profiles: ['http://example.org/P'] },
    );
    return result.issues.map((i) => `${i.code} ${i.path.join('.')}`);
  };

  it('every item in a slice: valid', async () => {
    expect(await run(['Dr', 'Mr'])).toEqual([]);
  });

  it('a required slice missing: fs902', async () => {
    expect(await run(['Dr'])).toEqual(['fs902 tag']);
  });

  it('an item in no slice of a closed slicing: fs901', async () => {
    expect(await run(['Xx', 'Mr'])).toEqual(['fs901 tag.0']);
  });

  it('an item in no slice of an open slicing: valid', async () => {
    expect(await run(['Xx', 'Mr'], 'open')).toEqual([]);
  });
});

describe('translate: false and 0 are values of a slice too (FHIR-102, review)', () => {
  const one = (row: Record<string, unknown>, type: string) =>
    sd(
      { type: 'Thing', url: 'http://example.org/P', base: 'Thing' },
      {
        'Thing.tag': {
          type: [{ code: type }],
          slicing: { discriminator: [{ type: 'value', path: '$this' }], rules: 'closed' },
        } as never,
        'Thing.tag:only': { sliceName: 'only', min: 1, ...row } as never,
      },
    );

  it('fixedBoolean false: the match is false', () => {
    expect(slicesOf(one({ fixedBoolean: false }, 'boolean')).only?.match).toBe(false);
  });

  it('patternInteger 0: the match is 0', () => {
    expect(slicesOf(one({ patternInteger: 0 }, 'integer')).only?.match).toBe(0);
  });
});
