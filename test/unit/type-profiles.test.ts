import { describe, expect, it } from 'bun:test';
import { mergeFHIRSchema } from '../../src/converter/merge';
import type { FHIRSchema, StructureDefinition } from '../../src/converter/types';
import {
  formatSchemaPath,
  toStructureDefinition,
  translate,
  validate,
  fromSchemas,
} from '../../src/index';
import { buildResolverMap, loadPackageFixtures, packageFixturesAvailable } from '../test-helpers';

// `ElementDefinition.type.profile` — a profile of the element's type — is kept next to
// the type name as `profiles`. The type keeps naming the FHIR type; the validator adds
// the profile's schema to the set at that node. DESIGN.md §3.4, §5.3.

const H = 'http://hl7.org/fhir/StructureDefinition/';
const SQ = `${H}SimpleQuantity`;

const definition = (elements: unknown[]): StructureDefinition =>
  ({
    resourceType: 'StructureDefinition',
    url: 'http://test/T',
    name: 'T',
    status: 'active',
    kind: 'resource',
    type: 'T',
    derivation: 'specialization',
    differential: { element: [{ path: 'T', min: 0, max: '*' }, ...elements] },
  }) as unknown as StructureDefinition;

const typeOf = (sd: StructureDefinition, path: string) =>
  toStructureDefinition(translate(sd)).differential?.element?.find((e) => e.path === path)?.type;

describe('translate: a profile of the type', () => {
  it('is kept as `profiles`, next to the type name', () => {
    const schema = translate(
      definition([
        { path: 'T.amount', min: 0, max: '1', type: [{ code: 'Quantity', profile: [SQ] }] },
      ]),
    );
    expect(schema.elements?.amount).toMatchObject({ type: 'Quantity', profiles: [{ schema: SQ }] });
  });

  it('on a choice it lands on the variant of that type only', () => {
    const schema = translate(
      definition([
        {
          path: 'T.value[x]',
          min: 0,
          max: '1',
          type: [{ code: 'Quantity', profile: [SQ] }, { code: 'Money' }],
        },
      ]),
    );
    expect(schema.elements?.valueQuantity?.profiles).toEqual([{ schema: SQ }]);
    expect(schema.elements?.valueMoney?.profiles).toBeUndefined();
    expect(schema.elements?.value?.profiles).toBeUndefined();
  });

  it('a Reference keeps both the profile of the type and its target profiles', () => {
    const schema = translate(
      definition([
        {
          path: 'T.who',
          min: 0,
          max: '1',
          type: [
            { code: 'Reference', profile: ['http://test/Rest'], targetProfile: [`${H}Patient`] },
          ],
        },
      ]),
    );
    expect(schema.elements?.who).toMatchObject({
      type: 'Reference',
      profiles: [{ schema: 'http://test/Rest' }],
      refers: [{ profile: `${H}Patient` }],
    });
  });

  it('an extension keeps its definition in `url`, not in `profiles`', () => {
    const schema = translate(
      definition([
        {
          path: 'T.extension',
          sliceName: 'race',
          min: 0,
          max: '1',
          type: [{ code: 'Extension', profile: ['http://test/race'] }],
        },
      ]),
    );
    const extension = schema.elements?.extension as unknown as {
      slices: Record<string, { url?: string }>;
    };
    expect(extension.slices.race?.url).toBe('http://test/race');
    expect(JSON.stringify(schema)).not.toContain('"profiles"');
  });
});

describe('toStructureDefinition: `profiles` goes back to type.profile', () => {
  it('on an element', () => {
    const sd = definition([
      { path: 'T.amount', min: 0, max: '1', type: [{ code: 'Quantity', profile: [SQ] }] },
    ]);
    expect(typeOf(sd, 'T.amount')).toEqual([{ code: 'Quantity', profile: [SQ] }]);
  });

  it('on the type of a choice that has it', () => {
    const sd = definition([
      {
        path: 'T.value[x]',
        min: 0,
        max: '1',
        type: [{ code: 'Quantity', profile: [SQ] }, { code: 'Money' }],
      },
    ]);
    expect(typeOf(sd, 'T.value[x]')).toEqual([
      { code: 'Quantity', profile: [SQ] },
      { code: 'Money' },
    ]);
  });

  it('a variant whose only content is the profile is not a row of its own', () => {
    const sd = definition([
      {
        path: 'T.value[x]',
        min: 0,
        max: '1',
        type: [{ code: 'Quantity', profile: [SQ] }, { code: 'Money' }],
      },
    ]);
    for (const emitChoiceVariants of ['all', 'constrained', 'strict'] as const) {
      const rows = toStructureDefinition(translate(sd), { emitChoiceVariants }).differential
        ?.element;
      expect(rows?.map((e) => e.path)).toEqual(['T', 'T.value[x]']);
    }
  });

  it('several profiles are all written back', () => {
    const profile = ['http://test/A', 'http://test/B'];
    const sd = definition([
      { path: 'T.item', min: 0, max: '1', type: [{ code: 'Resource', profile }] },
    ]);
    expect(typeOf(sd, 'T.item')).toEqual([{ code: 'Resource', profile }]);
  });
});

describe('merge: the profiles belong to the type', () => {
  const base = {
    elements: { q: { type: 'Quantity', profiles: [{ schema: SQ }] } },
  } as unknown as FHIRSchema;
  const q = (overlay: unknown) =>
    (mergeFHIRSchema(base, { elements: { q: overlay } } as unknown as FHIRSchema) as FHIRSchema)
      .elements?.q;

  it('a layer that does not restate the type inherits them', () => {
    expect(q({ mustSupport: true })).toEqual({
      type: 'Quantity',
      profiles: [{ schema: SQ }],
      mustSupport: true,
    });
  });

  it('a layer that restates the type without profiles drops them', () => {
    expect(q({ type: 'Quantity' })).toEqual({ type: 'Quantity' });
  });

  it('a layer that states other profiles replaces them', () => {
    expect(q({ type: 'Quantity', profiles: [{ schema: 'http://test/Mine' }] })).toEqual({
      type: 'Quantity',
      profiles: [{ schema: 'http://test/Mine' }],
    });
  });

  it('the base schema is not modified', () => {
    q({ type: 'Quantity' });
    expect(base.elements?.q?.profiles).toEqual([{ schema: SQ }]);
  });
});

// A small model: Quantity, a profile of it that prohibits `comparator`, and a resource
// whose `amount` must be such a quantity.
const primitive = (name: string) =>
  ({ url: `${H}${name}`, name, type: name, kind: 'primitive-type' }) as unknown as FHIRSchema;

const model = (amount: unknown): Record<string, FHIRSchema> => {
  const list = [
    {
      url: 'http://test/T',
      name: 'T',
      type: 'T',
      kind: 'resource',
      elements: { resourceType: { type: 'code' }, amount },
    },
    {
      url: `${H}Quantity`,
      name: 'Quantity',
      type: 'Quantity',
      kind: 'complex-type',
      elements: { value: { type: 'decimal' }, comparator: { type: 'code' } },
      constraint: { 'qty-x': { expression: 'qty-x', human: 'qty-x', severity: 'error' } },
    },
    {
      url: SQ,
      name: 'SimpleQuantity',
      type: 'Quantity',
      kind: 'complex-type',
      derivation: 'constraint',
      base: `${H}Quantity`,
      excluded: ['comparator'],
      elements: {},
    },
    {
      url: 'http://test/Positive',
      name: 'Positive',
      type: 'Quantity',
      kind: 'complex-type',
      derivation: 'constraint',
      base: `${H}Quantity`,
      required: ['value'],
      elements: {},
    },
    primitive('decimal'),
    primitive('code'),
  ] as unknown as FHIRSchema[];
  const out: Record<string, FHIRSchema> = {};
  for (const schema of list) {
    out[schema.url as string] = schema;
    out[schema.name as string] = schema;
  }
  return out;
};

async function check(
  amount: unknown,
  data: unknown,
  options: { strict?: boolean; drop?: string } = {},
) {
  const schemas = model(amount);
  const evaluated: string[] = [];
  const result = await validate(
    { resolve: fromSchemas((ref) => (ref === options.drop ? undefined : schemas[ref])) },
    [],
    { resourceType: 'T', amount: data },
    {
      strict: options.strict,
      fhirpath: {
        evaluate(expression) {
          evaluated.push(expression);
          return [true];
        },
      },
    },
  );
  return {
    valid: result.valid,
    evaluated,
    notChecked: result.notChecked ?? [],
    issues: result.issues.map((i) => `${i.code}/${i.severity} ${i.path.join('.')}`),
    paths: result.issues.map((i) => (i.schemaPaths ?? []).map(formatSchemaPath)),
    rules: result.issues.map((i) => i.rule),
  };
}

describe('validate: a profile of the type', () => {
  const withProfile = { type: 'Quantity', profiles: [{ schema: SQ }] };

  it('without `profiles` the rules of the profile do not apply', async () => {
    const r = await check({ type: 'Quantity' }, { value: 1, comparator: '<' });
    expect(r.issues).toEqual([]);
  });

  it('with `profiles` they do, and the issue says the profile brought the rule', async () => {
    const r = await check(withProfile, { value: 1, comparator: '<' });
    expect(r.issues).toEqual(['fs207/error amount.comparator']);
    expect(r.paths[0]).toEqual(['T (resourceType) → amount → profile SimpleQuantity']);
    expect(r.rules[0]).toEqual({ rule: 'excluded', schema: SQ, path: 'comparator' });
  });

  it('data that conforms to the profile is valid', async () => {
    const r = await check(withProfile, { value: 1 });
    expect(r.valid).toBe(true);
    expect(r.issues).toEqual([]);
  });

  it('the type is in the set once: its invariant runs once', async () => {
    const r = await check(withProfile, { value: 1 });
    expect(r.evaluated).toEqual(['qty-x']);
  });

  it('a profile that cannot be resolved is a warning; the node is validated by its type', async () => {
    const r = await check(withProfile, { value: 'one' }, { drop: SQ });
    expect(r.issues).toEqual(['fs701/warning amount', 'fs102/error amount.value']);
    expect(r.rules[0]).toEqual({ rule: 'profile', key: SQ });
  });

  it('… and an error with `strict`', async () => {
    const r = await check(withProfile, { value: 1 }, { drop: SQ, strict: true });
    expect(r.issues).toEqual(['fs701/error amount']);
    expect(r.valid).toBe(false);
  });

  // The whole behaviour: test/unit/type-profile-choice.test.ts.
  it('several profiles mean "at least one of": the ones the value conforms to apply', async () => {
    const profiles = [{ schema: SQ }, { schema: 'http://test/Positive' }];
    const fits = await check({ type: 'Quantity', profiles }, { value: 1, comparator: '<' });
    expect(fits.issues).toEqual([]);
    expect(fits.notChecked).toEqual([]);
    const none = await check({ type: 'Quantity', profiles }, { comparator: '<' });
    expect(none.issues).toEqual([
      'fs704/error amount',
      'fs207/error amount.comparator',
      'fs301/error amount.value',
    ]);
  });
});

describe('validate: a profile of a primitive type', () => {
  const schemas: Record<string, FHIRSchema> = {};
  for (const schema of [
    {
      url: 'http://test/T',
      name: 'T',
      type: 'T',
      kind: 'resource',
      elements: {
        resourceType: { type: 'code' },
        short: { type: 'string', profiles: [{ schema: 'http://test/ShortString' }] },
        plain: { type: 'string', profiles: [{ schema: `${H}string` }] },
      },
    },
    {
      url: 'http://test/ShortString',
      name: 'ShortString',
      type: 'string',
      kind: 'primitive-type',
      derivation: 'constraint',
      base: `${H}string`,
    },
    primitive('string'),
    primitive('code'),
  ] as unknown as FHIRSchema[]) {
    schemas[schema.url as string] = schema;
    schemas[schema.name as string] = schema;
  }

  it('is not applied, and the result says so; the type itself as a profile is nothing to apply', async () => {
    const r = await validate(
      { resolve: fromSchemas((ref) => schemas[ref]) },
      [],
      { resourceType: 'T', short: 'a long string', plain: 'x' },
      { fhirpath: false },
    );
    expect(r.issues).toEqual([]);
    expect(r.notChecked).toEqual([{ rule: 'profile', key: 'http://test/ShortString', count: 1 }]);
  });
});

const REAL = packageFixturesAvailable('hl7.fhir.r4.core');

describe.skipIf(!REAL)('on real schemas (R4 core)', () => {
  const map = REAL
    ? buildResolverMap(loadPackageFixtures('hl7.fhir.r4.core'))
    : new Map<string, FHIRSchema>();
  const observation = (low: unknown) => ({
    resourceType: 'Observation',
    status: 'final',
    code: { text: 'x' },
    referenceRange: [{ low }],
  });

  it('Observation.referenceRange.low carries the SimpleQuantity profile', () => {
    const low = map.get(`${H}Observation`)?.elements?.referenceRange?.elements?.low;
    expect(low).toMatchObject({ type: 'Quantity', profiles: [{ schema: SQ }] });
  });

  it('a comparator there is reported, with the invariant of the profile', async () => {
    const r = await validate(
      { resolve: fromSchemas((ref) => map.get(ref)) },
      [],
      observation({ value: 1, comparator: '<' }),
    );
    const errors = r.issues
      .filter((i) => i.severity === 'error')
      .map((i) => `${i.code} ${i.path.join('.')} ${i.rule.key ?? ''}`.trim());
    expect(errors).toEqual([
      'fs601 referenceRange.0.low sqty-1',
      'fs207 referenceRange.0.low.comparator',
    ]);
  });

  it('a quantity without a comparator is not', async () => {
    const r = await validate(
      { resolve: fromSchemas((ref) => map.get(ref)) },
      [],
      observation({ value: 1, unit: 'mg' }),
    );
    expect(r.issues.filter((i) => i.severity === 'error')).toEqual([]);
  });
});
