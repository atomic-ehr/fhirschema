import { describe, expect, it } from 'bun:test';
import type { FHIRSchema, StructureDefinition } from '../../src/converter/types';
import { toStructureDefinition, translate, validate, fromSchemas } from '../../src/index';
import { buildResolverMap, loadPackageFixtures, packageFixturesAvailable } from '../test-helpers';

// A slice row that opens its element — `Patient.extension:race`, or `Observation.category:us-core`,
// with no row for `Patient.extension` / `Observation.category` in the same differential —
// states the slice. What it says (cardinality, type, url, pattern, flags) must not land on
// the element itself, where it would hold for every item of the array.

const H = 'http://hl7.org/fhir/StructureDefinition/';

const profile = (elements: unknown[]): StructureDefinition =>
  ({
    resourceType: 'StructureDefinition',
    url: 'http://test/P',
    name: 'P',
    status: 'active',
    kind: 'resource',
    type: 'T',
    derivation: 'constraint',
    baseDefinition: 'http://test/T',
    differential: { element: elements },
  }) as unknown as StructureDefinition;

const own = (schema: FHIRSchema, name: string) => {
  const {
    slicing: _slicing,
    index: _index,
    ...rest
  } = (schema.elements?.[name] ?? {}) as Record<string, unknown>;
  return rest;
};
const slices = (schema: FHIRSchema, name: string) =>
  (
    schema.elements?.[name]?.slicing as unknown as {
      slices: Record<string, { min?: number; max?: number; schema: Record<string, unknown> }>;
    }
  ).slices;

const extension = (name: string, more: Record<string, unknown> = {}) => ({
  path: 'T.extension',
  sliceName: name,
  min: 0,
  max: '1',
  type: [{ code: 'Extension', profile: [`http://test/${name}`] }],
  ...more,
});

describe('translate: a slice row that opens its element', () => {
  it('an extension slice leaves the slot empty', () => {
    const schema = translate(profile([extension('race', { mustSupport: true })]));
    // The slot is `extension` itself: it states nothing besides its slices.
    const {
      slices: extensionSlices,
      index: _index,
      ...slot
    } = (schema.elements?.extension ?? {}) as Record<string, unknown>;
    expect(slot).toEqual({});
    expect((extensionSlices as Record<string, unknown>).race).toEqual({
      url: 'http://test/race',
      max: 1,
      mustSupport: true,
      index: 0,
    });
  });

  it('a slice with a pattern leaves the pattern on the slice', () => {
    const schema = translate(
      profile([
        {
          path: 'T.tag',
          sliceName: 'a',
          min: 0,
          max: '1',
          mustSupport: true,
          patternCoding: { system: 'http://a' },
        },
      ]),
    );
    expect(own(schema, 'tag')).toEqual({});
    expect(slices(schema, 'tag').a?.schema).toMatchObject({
      mustSupport: true,
      pattern: { type: 'Coding', value: { system: 'http://a' } },
    });
  });

  it('a slice with min 1 still makes its array required', () => {
    const schema = translate(profile([{ path: 'T.tag', sliceName: 'a', min: 1, max: '1' }]));
    expect(schema.required).toEqual(['tag']);
    expect(own(schema, 'tag')).toEqual({});
    expect(slices(schema, 'tag').a).toMatchObject({ min: 1, max: 1 });
  });

  it('the element keeps its place among the rows', () => {
    const schema = translate(
      profile([
        { path: 'T.name', mustSupport: true },
        { path: 'T.tag', sliceName: 'a', max: '1' },
        { path: 'T.status', mustSupport: true },
      ]),
    );
    expect(Object.keys(schema.elements ?? {})).toEqual(['name', 'tag', 'status']);
  });

  it('with a row for the element before the slice nothing changes', () => {
    const schema = translate(
      profile([
        { path: 'T.tag', mustSupport: true },
        { path: 'T.tag', sliceName: 'a', max: '1', patternCoding: { system: 'http://a' } },
      ]),
    );
    expect(own(schema, 'tag')).toEqual({ mustSupport: true });
  });

  it('a slice row of a choice keeps the choice a choice', () => {
    const schema = translate(
      profile([
        {
          path: 'T.born[x]',
          sliceName: 'BornAge',
          max: '1',
          type: [{ code: 'Period' }, { code: 'date' }],
        },
      ]),
    );
    expect(schema.elements?.born?.choices).toEqual(['bornPeriod', 'bornDate']);
    expect(schema.elements?.bornPeriod).toMatchObject({ type: 'Period', choiceOf: 'born' });
  });

  it('the roundtrip gives the slice row back', () => {
    const rows = toStructureDefinition(
      translate(profile([extension('race'), extension('ethnicity')])),
    ).differential?.element?.filter((e) => e.sliceName);
    expect(rows?.map((e) => [e.sliceName, e.max, e.type?.[0]?.profile?.[0]])).toEqual([
      ['race', '1', 'http://test/race'],
      ['ethnicity', '1', 'http://test/ethnicity'],
    ]);
  });
});

describe('translate: a child row that repeats the name of its slice', () => {
  // `path: T.tag.system, sliceName: phone` under `T.tag:phone` is a plain child of the
  // slice, not a slice of `system`.
  const elements = (childId?: string) => [
    {
      path: 'T.tag',
      slicing: { discriminator: [{ type: 'value', path: 'system' }], rules: 'open' },
    },
    { path: 'T.tag', sliceName: 'phone' },
    {
      ...(childId ? { id: childId } : {}),
      path: 'T.tag.system',
      sliceName: 'phone',
      fixedUri: 'p',
    },
  ];

  it('is a child of the slice, with or without an id', () => {
    for (const id of [undefined, 'T.tag:phone.system']) {
      const phone = slices(translate(profile(elements(id))), 'tag').phone;
      expect(phone).toMatchObject({
        match: { system: 'p' },
        schema: { elements: { system: { fixed: { type: 'uri', value: 'p' } } } },
      });
      expect(JSON.stringify(phone?.schema)).not.toContain('slicing');
    }
  });

  it('an id that ends in the slice name marks a real nested slice of the same name', () => {
    const schema = translate(
      profile([
        { path: 'T.extension', sliceName: 'x', type: [{ code: 'Extension' }] },
        {
          id: 'T.extension:x.extension:x',
          path: 'T.extension.extension',
          sliceName: 'x',
          type: [{ code: 'Extension' }],
        },
      ]),
    );
    const outer = (
      schema.elements?.extension as unknown as {
        slices: Record<string, { elements?: Record<string, { slices?: object }> }>;
      }
    ).slices;
    expect(Object.keys(outer.x?.elements?.extension?.slices ?? {})).toEqual(['x']);
  });
});

// A small model for the validator: a resource with an extension slot and a profile that
// slices it by two different extensions, each 0..1.
const primitive = (name: string) =>
  ({ url: `${H}${name}`, name, type: name, kind: 'primitive-type' }) as unknown as FHIRSchema;

async function check(extensions: string[]) {
  const schemas: Record<string, FHIRSchema> = {};
  const add = (schema: FHIRSchema) => {
    schemas[schema.url as string] = schema;
    schemas[schema.name as string] = schema;
  };
  add({
    url: 'http://test/T',
    name: 'T',
    type: 'T',
    kind: 'resource',
    elements: {
      resourceType: { type: 'code' },
      extension: { type: 'Extension', array: true },
      meta: { elements: { profile: { type: 'canonical', array: true } } },
    },
  } as unknown as FHIRSchema);
  add({
    url: `${H}Extension`,
    name: 'Extension',
    type: 'Extension',
    kind: 'complex-type',
    elements: { url: { type: 'uri' }, valueString: { type: 'string' } },
  } as unknown as FHIRSchema);
  for (const name of ['code', 'uri', 'string', 'canonical']) add(primitive(name));
  add(translate(profile([extension('race'), extension('ethnicity')])));

  const result = await validate(
    { resolve: fromSchemas((ref) => schemas[ref]) },
    [],
    {
      resourceType: 'T',
      meta: { profile: ['http://test/P'] },
      extension: extensions.map((name) => ({ url: `http://test/${name}`, valueString: 'x' })),
    },
    { fhirpath: false },
  );
  return result.issues
    .filter((i) => i.severity === 'error')
    .map((i) => `${i.code} ${i.path.join('.')} ${i.rule.key ?? ''}`.trim());
}

describe('validate: a profile that slices the extension slot', () => {
  it('two different extensions, each allowed once, are valid together', async () => {
    expect(await check(['race', 'ethnicity'])).toEqual([]);
  });

  it('an extension the profile does not name is valid next to them', async () => {
    expect(await check(['race', 'other'])).toEqual([]);
  });

  it('the same extension twice is one too many — of that slice', async () => {
    expect(await check(['race', 'race'])).toEqual(['fs902 extension race']);
  });
});

const REAL = ['hl7.fhir.r4.core', 'hl7.fhir.us.core'].every(packageFixturesAvailable);

describe.skipIf(!REAL)('on real schemas (US Core 5.0.1)', () => {
  const U = 'http://hl7.org/fhir/us/core/StructureDefinition/';
  const map = REAL
    ? buildResolverMap([
        ...loadPackageFixtures('hl7.fhir.us.core'),
        ...loadPackageFixtures('hl7.fhir.r4.core'),
      ])
    : new Map<string, FHIRSchema>();
  const omb = (code: string, display: string) => [
    {
      url: 'ombCategory',
      valueCoding: { system: 'urn:oid:2.16.840.1.113883.6.238', code, display },
    },
    { url: 'text', valueString: display },
  ];
  const race = { url: `${U}us-core-race`, extension: omb('2054-5', 'Black or African American') };
  const ethnicity = {
    url: `${U}us-core-ethnicity`,
    extension: omb('2186-5', 'Not Hispanic or Latino'),
  };
  const errors = async (extension: unknown[]) =>
    (
      await validate(
        { resolve: fromSchemas((ref) => map.get(ref)) },
        [],
        {
          resourceType: 'Patient',
          meta: { profile: [`${U}us-core-patient`] },
          identifier: [{ system: 'http://example.org', value: '1' }],
          name: [{ family: 'Smith', given: ['Jane'] }],
          gender: 'female',
          extension,
        },
        { fhirpath: false },
      )
    ).issues
      .filter((i) => i.severity === 'error')
      .map((i) => `${i.code} ${i.path.join('.')} ${i.rule.key ?? ''}`.trim());

  it('us-core-patient: the extension slot carries nothing of its first slice', () => {
    const slot = map.get(`${U}us-core-patient`)?.elements?.extension as Record<string, unknown>;
    // The slot holds its slices and nothing of the first slice row (`max: 1` of race).
    expect(Object.keys(slot).filter((key) => key !== 'slices' && key !== 'index')).toEqual([]);
  });

  it('us-core-patient: race and ethnicity together are valid', async () => {
    expect(await errors([race, ethnicity])).toEqual([]);
  });

  it('us-core-patient: race twice is reported for the race slice', async () => {
    expect(await errors([race, race])).toEqual(['fs902 extension race']);
  });
});
