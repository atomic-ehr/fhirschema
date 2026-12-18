import { describe, expect, it } from 'bun:test';
import { mergeFHIRSchema } from '../../src/converter/merge';
import type { FHIRSchema, StructureDefinition } from '../../src/converter/types';
import { formatSchemaPath, toStructureDefinition, translate, validate } from '../../src/index';
import { packageAvailable, packageContext, type SdRows, sd, testContext } from '../support/sd';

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

  it('a variant whose only content is an invariant (ele-1 too) is a row when constrained variants are written', () => {
    // No invariant key is special to the reverse converter: ele-1 stated on a variant is
    // content like any other.
    const sd = definition([
      {
        id: 'T.value[x]',
        path: 'T.value[x]',
        min: 0,
        max: '1',
        type: [{ code: 'string' }, { code: 'integer' }],
      },
      {
        id: 'T.value[x]:valueString',
        path: 'T.value[x]',
        sliceName: 'valueString',
        type: [{ code: 'string' }],
        constraint: [
          {
            key: 'ele-1',
            severity: 'error',
            human: 'All FHIR elements must have a @value or children',
            expression: 'hasValue() or (children().count() > id.count())',
          },
        ],
      },
    ]);
    const paths = (emitChoiceVariants: 'all' | 'constrained' | 'strict') =>
      toStructureDefinition(translate(sd), { emitChoiceVariants }).differential?.element?.map(
        (e) => e.id ?? e.path,
      );
    expect(paths('constrained')).toEqual(['T', 'T.value[x]', 'T.valueString']);
    expect(paths('strict')).toEqual(['T', 'T.value[x]']);
  });

  // What a variant repeats from its `value[x]` row is inherited from there, whatever
  // the text says: no `short` ("Value of extension") and no invariant key is special.
  const constrainedPaths = (rows: unknown[]) =>
    toStructureDefinition(translate(definition(rows)), {
      emitChoiceVariants: 'constrained',
    }).differential?.element?.map((e) => e.id ?? e.path);
  const inv = (expression: string) => ({
    key: 'ele-1',
    severity: 'error',
    human: 'All FHIR elements must have a @value or children',
    expression,
  });

  it('a variant that only repeats its value[x] row is not a row when constrained variants are written', () => {
    expect(
      constrainedPaths([
        {
          path: 'T.value[x]',
          min: 0,
          max: '1',
          short: 'Any text',
          mustSupport: true,
          binding: { strength: 'required', valueSet: 'http://test/vs' },
          constraint: [inv('hasValue()')],
          type: [{ code: 'string' }, { code: 'code' }],
        },
      ]),
    ).toEqual(['T', 'T.value[x]']);
  });

  it('a variant stating a same-name invariant of its own is a row when constrained variants are written', () => {
    expect(
      constrainedPaths([
        {
          id: 'T.value[x]',
          path: 'T.value[x]',
          min: 0,
          max: '1',
          constraint: [inv('hasValue()')],
          type: [{ code: 'string' }, { code: 'integer' }],
        },
        {
          id: 'T.value[x]:valueString',
          path: 'T.value[x]',
          sliceName: 'valueString',
          type: [{ code: 'string' }],
          constraint: [inv('hasValue() or children().exists()')],
        },
      ]),
    ).toEqual(['T', 'T.value[x]', 'T.valueString']);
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
const primitive = (name: string) => sd({ type: name, kind: 'primitive-type' });

const model = (amount: SdRows[string]): StructureDefinition[] => [
  sd({ type: 'T' }, { 'T.amount': { min: 0, max: '1', ...amount } }),
  sd(
    { type: 'Quantity', kind: 'complex-type' },
    {
      Quantity: {
        constraint: [{ key: 'qty-x', expression: 'qty-x', human: 'qty-x', severity: 'error' }],
      } as never,
      'Quantity.value': { min: 0, max: '1', type: [{ code: 'decimal' }] },
      'Quantity.comparator': { min: 0, max: '1', type: [{ code: 'code' }] },
    },
  ),
  sd(
    { type: 'Quantity', url: SQ, name: 'SimpleQuantity', kind: 'complex-type', base: 'Quantity' },
    { 'Quantity.comparator': { max: '0' } },
  ),
  sd(
    { type: 'Quantity', url: 'http://test/Positive', kind: 'complex-type', base: 'Quantity' },
    { 'Quantity.value': { min: 1 } },
  ),
  primitive('decimal'),
  primitive('code'),
];

async function check(
  amount: SdRows[string],
  data: unknown,
  options: { strict?: boolean; drop?: string } = {},
) {
  const evaluated: string[] = [];
  const ctx = await testContext(
    model(amount).filter((d) => d.url !== options.drop),
    {
      fhirpath: {
        evaluate(expression: string) {
          evaluated.push(expression);
          return [true];
        },
      } as never,
    },
  );
  const result = await validate(
    ctx,
    { resourceType: 'T', amount: data },
    { ...(options.strict ? { strict: true } : {}) },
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
  const withProfile = { type: [{ code: 'Quantity', profile: [SQ] }] };

  it('without `profiles` the rules of the profile do not apply', async () => {
    const r = await check({ type: [{ code: 'Quantity' }] }, { value: 1, comparator: '<' });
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
    const profile = [SQ, 'http://test/Positive'];
    const fits = await check(
      { type: [{ code: 'Quantity', profile }] },
      { value: 1, comparator: '<' },
    );
    expect(fits.issues).toEqual([]);
    expect(fits.notChecked).toEqual([]);
    const none = await check({ type: [{ code: 'Quantity', profile }] }, { comparator: '<' });
    expect(none.issues).toEqual([
      'fs704/error amount',
      'fs207/error amount.comparator',
      'fs301/error amount.value',
    ]);
  });
});

describe('validate: a profile of a primitive type', () => {
  const definitions = [
    sd(
      { type: 'T' },
      {
        'T.short': {
          min: 0,
          max: '1',
          type: [{ code: 'string', profile: ['http://test/ShortString'] }],
        },
        'T.plain': { min: 0, max: '1', type: [{ code: 'string', profile: [`${H}string`] }] },
      },
    ),
    sd({ type: 'string', url: 'http://test/ShortString', kind: 'primitive-type', base: 'string' }),
    primitive('string'),
    primitive('code'),
  ];

  it('is not applied, and the result says so; the type itself as a profile is nothing to apply', async () => {
    const ctx = await testContext(definitions, { fhirpath: false });
    const r = await validate(ctx, { resourceType: 'T', short: 'a long string', plain: 'x' });
    expect(r.issues).toEqual([]);
    expect(r.notChecked).toEqual([{ rule: 'profile', key: 'http://test/ShortString', count: 1 }]);
  });
});

const REAL = packageAvailable('hl7.fhir.r4.core');

describe.skipIf(!REAL)('on real schemas (R4 core)', () => {
  const context = () => packageContext(['hl7.fhir.r4.core']);
  const observation = (low: unknown) => ({
    resourceType: 'Observation',
    status: 'final',
    code: { text: 'x' },
    referenceRange: [{ low }],
  });

  it('Observation.referenceRange.low carries the SimpleQuantity profile', async () => {
    const observationSchema = (await (await context()).fhirschema.resolve(`${H}Observation`)) as
      | FHIRSchema
      | undefined;
    const low = observationSchema?.elements?.referenceRange?.elements?.low;
    expect(low).toMatchObject({ type: 'Quantity', profiles: [{ schema: SQ }] });
  });

  it('a comparator there is reported, with the invariant of the profile', async () => {
    const r = await validate(await context(), observation({ value: 1, comparator: '<' }));
    const errors = r.issues
      .filter((i) => i.severity === 'error')
      .map((i) => `${i.code} ${i.path.join('.')} ${i.rule.key ?? ''}`.trim());
    expect(errors).toEqual([
      'fs601 referenceRange.0.low sqty-1',
      'fs207 referenceRange.0.low.comparator',
    ]);
  });

  it('a quantity without a comparator is not', async () => {
    const r = await validate(await context(), observation({ value: 1, unit: 'mg' }));
    expect(r.issues.filter((i) => i.severity === 'error')).toEqual([]);
  });
});
