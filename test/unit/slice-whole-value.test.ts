import { describe, expect, it } from 'bun:test';
import { buildSliceMatch } from '../../src/converter/slice-match';
import type { FHIRSchema, StructureDefinition } from '../../src/converter/types';
import { translate, validate, fromSchemas } from '../../src/index';

// A slice may state its value as a whole, on itself — `fixedContactPoint: { use: 'home' }`
// — while the discriminator points inside that value (`value: use`). What the value holds
// at the discriminator path is what the slice is recognised by. DESIGN.md §10.1.

const H = 'http://hl7.org/fhir/StructureDefinition/';
const P = 'http://test/P';

describe('buildSliceMatch: the value a slice states as a whole', () => {
  const by = (...paths: string[]) => paths.map((path) => ({ type: 'value', path }));
  const whole = (kind: 'fixed' | 'pattern', value: unknown, type = 'ContactPoint') => ({
    [kind]: { type, value },
  });

  it('a fixed value: the match is what it holds at the path', () => {
    expect(buildSliceMatch(by('use'), whole('fixed', { use: 'home' }))).toEqual({ use: 'home' });
  });

  it('a pattern value, and a discriminator of type `pattern`', () => {
    const slice = whole('pattern', { use: 'home', system: 'phone' });
    expect(buildSliceMatch(by('use'), slice)).toEqual({ use: 'home' });
    expect(buildSliceMatch([{ type: 'pattern', path: 'system' }], slice)).toEqual({
      system: 'phone',
    });
  });

  it('two discriminators: both values are in the match', () => {
    expect(
      buildSliceMatch(by('use', 'system'), whole('pattern', { use: 'home', system: 'phone' })),
    ).toEqual({ use: 'home', system: 'phone' });
  });

  it('a list on the way is kept as a list', () => {
    const slice = whole(
      'pattern',
      { type: { coding: [{ system: 's', code: 'MR' }] } },
      'Identifier',
    );
    expect(buildSliceMatch(by('type.coding.code'), slice)).toEqual({
      type: { coding: [{ code: 'MR' }] },
    });
  });

  it('two discriminators into one item of a list are one item of the match', () => {
    const slice = whole(
      'pattern',
      { type: { coding: [{ system: 's', code: 'MR' }] } },
      'Identifier',
    );
    expect(buildSliceMatch(by('type.coding.code', 'type.coding.system'), slice)).toEqual({
      type: { coding: [{ code: 'MR', system: 's' }] },
    });
  });

  it('two discriminators into one object are merged, not replaced', () => {
    const slice = whole('pattern', { period: { start: '2020', end: '2021' } });
    expect(buildSliceMatch(by('period.start', 'period.end'), slice)).toEqual({
      period: { start: '2020', end: '2021' },
    });
  });

  it('the path may end at an object or a list: it is taken whole', () => {
    const slice = whole(
      'pattern',
      { type: { coding: [{ code: 'MR' }, { code: 'XX' }] } },
      'Identifier',
    );
    expect(buildSliceMatch(by('type'), slice)).toEqual({
      type: { coding: [{ code: 'MR' }, { code: 'XX' }] },
    });
  });

  it('a list of several items on the way is not guessed', () => {
    const slice = whole(
      'pattern',
      { type: { coding: [{ code: 'MR' }, { code: 'XX' }] } },
      'Identifier',
    );
    expect(buildSliceMatch(by('type.coding.code'), slice)).toEqual({});
  });

  it('a value that says nothing at the path gives no match', () => {
    expect(buildSliceMatch(by('system'), whole('fixed', { use: 'home' }))).toEqual({});
    expect(buildSliceMatch(by('use.x'), whole('fixed', { use: 'home' }))).toEqual({});
    expect(buildSliceMatch(by('use'), whole('fixed', { use: null }))).toEqual({});
    expect(buildSliceMatch(by('use'), whole('fixed', 'home', 'code'))).toEqual({});
  });

  it('a `null` on the way gives no match', () => {
    expect(buildSliceMatch(by('use.x'), whole('fixed', { use: null }))).toEqual({});
  });

  it('a slice without a value of its own gives no match', () => {
    expect(buildSliceMatch(by('use'), {})).toEqual({});
  });

  it('the whole value comes before a value found through a required inner slice', () => {
    const slice = {
      ...whole('pattern', { use: 'home' }),
      elements: {
        use: {
          slicing: {
            slices: { only: { min: 1, schema: { fixed: { type: 'code', value: 'work' } } } },
          },
        },
      },
    };
    expect(buildSliceMatch(by('use'), slice)).toEqual({ use: 'home' });
  });

  it('of two discriminators the one the value answers is in the match', () => {
    expect(buildSliceMatch(by('use', 'system'), whole('fixed', { use: 'home' }))).toEqual({
      use: 'home',
    });
  });

  it('a value stated on the child itself comes first', () => {
    const slice = {
      ...whole('pattern', { use: 'home' }),
      elements: { use: { pattern: { type: 'code', value: 'work' } } },
    };
    expect(buildSliceMatch(by('use'), slice)).toEqual({ use: 'work' });
  });

  it('`$this` still means the whole value', () => {
    expect(buildSliceMatch(by('$this'), whole('pattern', { use: 'home' }))).toEqual({
      use: 'home',
    });
  });

  it('a discriminator of another type is not answered from the value', () => {
    expect(
      buildSliceMatch([{ type: 'exists', path: 'use' }], whole('fixed', { use: 'home' })),
    ).toEqual({});
  });
});

// A small model: a resource with a list of contact points, and a profile that slices it
// by `use` and states each slice as a whole value.
const primitive = (name: string) =>
  ({ url: `${H}${name}`, name, type: name, kind: 'primitive-type' }) as unknown as FHIRSchema;

type Slice = { name: string; min?: number; max?: string } & Record<string, unknown>;

const profile = (
  slices: Slice[],
  options: { rules?: string; discriminator?: string[] } = {},
): FHIRSchema =>
  translate({
    resourceType: 'StructureDefinition',
    url: P,
    name: 'P',
    status: 'active',
    kind: 'resource',
    abstract: false,
    type: 'T',
    baseDefinition: 'http://test/T',
    derivation: 'constraint',
    differential: {
      element: [
        {
          id: 'T.telecom',
          path: 'T.telecom',
          slicing: {
            discriminator: (options.discriminator ?? ['use']).map((path) => ({
              type: 'value',
              path,
            })),
            rules: options.rules ?? 'open',
          },
        },
        ...slices.map(({ name, min, max, ...value }) => ({
          id: `T.telecom:${name}`,
          path: 'T.telecom',
          sliceName: name,
          min: min ?? 0,
          max: max ?? '*',
          ...value,
        })),
      ],
    },
  } as unknown as StructureDefinition);

async function check(p: FHIRSchema, telecom: unknown[] | undefined) {
  const list = [
    p,
    {
      url: 'http://test/T',
      name: 'T',
      type: 'T',
      kind: 'resource',
      elements: {
        resourceType: { type: 'code' },
        telecom: { type: 'ContactPoint', array: true },
      },
    },
    {
      url: `${H}ContactPoint`,
      name: 'ContactPoint',
      type: 'ContactPoint',
      kind: 'complex-type',
      elements: {
        system: { type: 'code' },
        value: { type: 'string' },
        use: { type: 'code' },
      },
    },
    primitive('code'),
    primitive('string'),
  ] as unknown as FHIRSchema[];
  const schemas: Record<string, FHIRSchema> = {};
  for (const schema of list) {
    schemas[schema.url as string] = schema;
    schemas[schema.name as string] = schema;
  }
  const result = await validate({ resolve: fromSchemas((ref) => schemas[ref as string]) }, [p], {
    resourceType: 'T',
    ...(telecom && { telecom }),
  });
  return {
    issues: result.issues.map((i) => `${i.code}/${i.severity} ${i.path.join('.')}`),
    rules: result.issues.map((i) => i.rule),
    notChecked: (result.notChecked ?? []).filter((entry) => entry.rule === 'slicing'),
  };
}

const HOME = { use: 'home' };
const fixedHome = (rest: Partial<Slice> = {}): Slice => ({
  name: 'home',
  fixedContactPoint: HOME,
  ...rest,
});
const patternHome = (rest: Partial<Slice> = {}): Slice => ({
  name: 'home',
  patternContactPoint: HOME,
  ...rest,
});

describe('translate: a slice stated as a whole value', () => {
  const matchOf = (p: FHIRSchema, name: string) =>
    (p.elements?.telecom?.slicing?.slices?.[name] as { match?: unknown } | undefined)?.match;

  it('fixed: the match is read from the value', () => {
    expect(matchOf(profile([fixedHome()]), 'home')).toEqual(HOME);
  });

  it('pattern: the same', () => {
    expect(matchOf(profile([patternHome()]), 'home')).toEqual(HOME);
  });

  it('two discriminators', () => {
    const p = profile([{ name: 'home', patternContactPoint: { use: 'home', system: 'phone' } }], {
      discriminator: ['use', 'system'],
    });
    expect(matchOf(p, 'home')).toEqual({ use: 'home', system: 'phone' });
  });

  it('a value that does not answer the discriminator leaves the match empty', () => {
    expect(matchOf(profile([fixedHome()], { discriminator: ['system'] }), 'home')).toEqual({});
  });
});

describe('validate: a slice stated as a fixed value', () => {
  it('an item with that value is in the slice', async () => {
    const r = await check(profile([fixedHome({ min: 1, max: '1' })]), [{ use: 'home' }]);
    expect(r.issues).toEqual([]);
    expect(r.notChecked).toEqual([]);
  });

  it('… and has to equal the fixed value: more in it is fs206', async () => {
    const r = await check(profile([fixedHome({ min: 1, max: '1' })]), [
      { use: 'home', system: 'phone', value: '555' },
    ]);
    expect(r.issues).toEqual(['fs206/error telecom.0']);
    expect(r.rules[0]).toEqual({ rule: 'fixed', schema: P, path: 'telecom:home' });
  });

  it('an item with another value is not in the slice: open slicing lets it be', async () => {
    const r = await check(profile([fixedHome()]), [{ use: 'work', system: 'phone', value: '1' }]);
    expect(r.issues).toEqual([]);
  });

  it('… so a required slice is missing', async () => {
    const r = await check(profile([fixedHome({ min: 1 })]), [{ use: 'work' }]);
    expect(r.issues).toEqual(['fs902/error telecom']);
    expect(r.rules[0]).toEqual({ rule: 'slicing', schema: P, path: 'telecom', key: 'home' });
  });

  it('an item without the discriminating value is in no slice', async () => {
    const r = await check(profile([fixedHome({ min: 1 })]), [{ system: 'phone', value: '1' }]);
    expect(r.issues).toEqual(['fs902/error telecom']);
  });

  it('the maximum of the slice counts the items in it', async () => {
    const r = await check(profile([fixedHome({ max: '1' })]), [{ use: 'home' }, { use: 'home' }]);
    expect(r.issues).toEqual(['fs902/error telecom']);
  });

  it('closed slicing refuses the item of no slice', async () => {
    const r = await check(profile([fixedHome()], { rules: 'closed' }), [
      { use: 'home' },
      { use: 'work' },
    ]);
    expect(r.issues).toEqual(['fs901/error telecom.1']);
  });

  it('two slices: each item goes to its own', async () => {
    const p = profile([
      fixedHome({ max: '1' }),
      { name: 'work', max: '1', fixedContactPoint: { use: 'work' } },
    ]);
    expect((await check(p, [{ use: 'home' }, { use: 'work' }])).issues).toEqual([]);
    expect((await check(p, [{ use: 'work' }, { use: 'work' }])).issues).toEqual([
      'fs902/error telecom',
    ]);
  });

  it('an absent list misses the required slice', async () => {
    const r = await check(profile([fixedHome({ min: 1 })]), undefined);
    expect(r.issues).toEqual(['fs902/error telecom']);
  });
});

describe('validate: a slice stated as a pattern value', () => {
  it('the item may hold more than the pattern', async () => {
    const r = await check(profile([patternHome({ min: 1, max: '1' })]), [
      { use: 'home', system: 'phone', value: '555' },
    ]);
    expect(r.issues).toEqual([]);
    expect(r.notChecked).toEqual([]);
  });

  it('another value: not in the slice', async () => {
    const r = await check(profile([patternHome({ min: 1 })]), [{ use: 'work' }]);
    expect(r.issues).toEqual(['fs902/error telecom']);
  });

  it('two discriminators: both have to agree', async () => {
    const p = profile(
      [{ name: 'home', min: 1, patternContactPoint: { use: 'home', system: 'phone' } }],
      { discriminator: ['use', 'system'] },
    );
    expect((await check(p, [{ use: 'home', system: 'phone', value: '1' }])).issues).toEqual([]);
    expect((await check(p, [{ use: 'home', system: 'email' }])).issues).toEqual([
      'fs902/error telecom',
    ]);
    expect((await check(p, [{ use: 'home' }])).issues).toEqual(['fs902/error telecom']);
  });
});

describe('validate: a whole value that does not answer the discriminator', () => {
  it('the slice is not recognised, and the result says so', async () => {
    const r = await check(profile([fixedHome({ min: 1 })], { discriminator: ['system'] }), [
      { use: 'work' },
    ]);
    expect(r.issues).toEqual([]);
    expect(r.notChecked).toEqual([
      { rule: 'slicing', schema: P, path: 'telecom', key: 'home', count: 1 },
    ]);
  });
});
