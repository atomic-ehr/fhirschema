import { describe, expect, it } from 'bun:test';
import { fromSchemas, validate as legacyValidate } from '../support/legacy-validate';
import { sd, testContext } from '../support/sd';
import type {
  FHIRSchema,
  StructureDefinition,
  StructureDefinitionElement,
} from '../../src/converter/types';
import { generateSnapshot, toStructureDefinition, translate, validate } from '../../src/index';

// What a type entry (ElementDefinition.type) says beyond its code: the targets of a
// reference and the `type-must-support` marks — on a target and on a type of a
// `value[x]`. docs/type-entries.md.

const H = 'http://hl7.org/fhir/StructureDefinition/';
const TMS = `${H}elementdefinition-type-must-support`;
const mark = (value: boolean) => ({ extension: [{ url: TMS, valueBoolean: value }] });

const profile = (
  rows: StructureDefinitionElement[],
  more: Partial<StructureDefinition> = {},
): StructureDefinition =>
  ({
    resourceType: 'StructureDefinition',
    url: 'http://test/P',
    name: 'P',
    status: 'active',
    kind: 'resource',
    type: 'Thing',
    derivation: 'constraint',
    baseDefinition: 'http://test/Thing',
    differential: { element: [{ path: 'Thing' }, ...rows] },
    ...more,
  }) as StructureDefinition;

const reference = (targets: string[], marks?: Array<boolean | null>) => ({
  code: 'Reference',
  targetProfile: targets.map((name) => `${H}${name}`),
  ...(marks && { _targetProfile: marks.map((m) => (m === null ? null : mark(m))) }),
});

const elementsOf = (rows: StructureDefinitionElement[], mode?: 'all') =>
  (translate(profile(rows), mode ? { mode } : undefined).elements ?? {}) as Record<
    string,
    Record<string, unknown>
  >;
const back = (rows: StructureDefinitionElement[]) =>
  toStructureDefinition(translate(profile(rows))).differential?.element.slice(1);

describe('refers: the targets of a reference are objects', () => {
  it('one object per target, in the order of the source', () => {
    const { owner } = elementsOf([
      { path: 'Thing.owner', type: [reference(['Patient', 'Device', 'Group'])] },
    ]);
    expect(owner).toEqual({
      type: 'Reference',
      refers: [{ profile: `${H}Patient` }, { profile: `${H}Device` }, { profile: `${H}Group` }],
      index: 0,
    });
  });

  it('canonical and CodeableReference have targets too', () => {
    const elements = elementsOf([
      { path: 'Thing.plan', type: [{ code: 'canonical', targetProfile: [`${H}PlanDefinition`] }] },
      {
        path: 'Thing.reason',
        type: [{ code: 'CodeableReference', targetProfile: [`${H}Condition`] }],
      },
    ]);
    expect(elements.plan?.refers).toEqual([{ profile: `${H}PlanDefinition` }]);
    expect(elements.reason?.refers).toEqual([{ profile: `${H}Condition` }]);
  });

  it('the mark of a target is its mustSupport: true, false, or not stated', () => {
    const { owner } = elementsOf([
      {
        path: 'Thing.owner',
        mustSupport: true,
        type: [reference(['Patient', 'Group', 'Device'], [true, false, null])],
      },
    ]);
    expect(owner?.refers).toEqual([
      { profile: `${H}Patient`, mustSupport: true },
      { profile: `${H}Group`, mustSupport: false },
      { profile: `${H}Device` },
    ]);
    // The element's own flag is another thing and stays where it was.
    expect(owner?.mustSupport).toBe(true);
    expect(owner?.typeMustSupport).toBeUndefined();
  });

  it('a list where every target is marked false is kept as it is', () => {
    const { owner } = elementsOf([
      { path: 'Thing.owner', type: [reference(['Patient', 'Group'], [false, false])] },
    ]);
    expect(owner?.refers).toEqual([
      { profile: `${H}Patient`, mustSupport: false },
      { profile: `${H}Group`, mustSupport: false },
    ]);
  });

  it('a target named twice is one target; it takes the first mark stated', () => {
    const { owner } = elementsOf([
      {
        path: 'Thing.owner',
        type: [reference(['Device', 'Metric', 'Device'], [null, null, true])],
      },
    ]);
    expect(owner?.refers).toEqual([
      { profile: `${H}Device`, mustSupport: true },
      { profile: `${H}Metric` },
    ]);
  });

  it('several Reference entries: marks are read by position inside each entry', () => {
    const { owner } = elementsOf([
      {
        path: 'Thing.owner',
        type: [reference(['Patient'], [true]), reference(['Group', 'Device'], [null, false])],
      },
    ]);
    expect(owner?.refers).toEqual([
      { profile: `${H}Patient`, mustSupport: true },
      { profile: `${H}Group` },
      { profile: `${H}Device`, mustSupport: false },
    ]);
  });

  it('an extension of a target that is not the mark is not a mark', () => {
    const { owner } = elementsOf([
      {
        path: 'Thing.owner',
        type: [
          {
            code: 'Reference',
            targetProfile: [`${H}Patient`],
            _targetProfile: [{ extension: [{ url: 'http://test/other', valueBoolean: true }] }],
          },
        ],
      },
    ]);
    expect(owner?.refers).toEqual([{ profile: `${H}Patient` }]);
  });

  it('written back: targetProfile, and _targetProfile only when a target is marked', () => {
    expect(back([{ path: 'Thing.owner', type: [reference(['Patient', 'Group'])] }])).toEqual([
      { path: 'Thing.owner', type: [reference(['Patient', 'Group'])] },
    ]);
    const marked = [
      {
        path: 'Thing.owner',
        type: [reference(['Patient', 'Group', 'Device'], [true, false, null])],
      },
    ];
    expect(back(marked)).toEqual(marked);
    const allFalse = [
      { path: 'Thing.owner', type: [reference(['Patient', 'Group'], [false, false])] },
    ];
    expect(back(allFalse)).toEqual(allFalse);
  });
});

describe('typeMustSupport: the mark of a type of a value[x]', () => {
  const choice: StructureDefinitionElement = {
    path: 'Thing.value[x]',
    mustSupport: true,
    type: [
      { code: 'dateTime' },
      { ...mark(true), code: 'Period' },
      { ...mark(false), code: 'Timing' },
    ],
  };

  it('is on the variant of that type: true, false, or not stated', () => {
    const elements = elementsOf([choice]);
    expect(elements.valueDateTime?.typeMustSupport).toBeUndefined();
    expect(elements.valuePeriod?.typeMustSupport).toBe(true);
    expect(elements.valueTiming?.typeMustSupport).toBe(false);
    expect(elements.value?.typeMustSupport).toBeUndefined();
  });

  it('is not mustSupport: that one is the flag of the value[x] row, on every variant', () => {
    const elements = elementsOf([choice]);
    expect(elements.value?.mustSupport).toBe(true);
    for (const name of ['valueDateTime', 'valuePeriod', 'valueTiming']) {
      expect(elements[name]?.mustSupport).toBe(true);
    }
    // A choice that is not must-support itself may still mark a type (mCODE does).
    const plain = elementsOf([
      { path: 'Thing.value[x]', type: [{ ...mark(true), code: 'Quantity' }, { code: 'string' }] },
    ]);
    expect(plain.valueQuantity).toEqual({
      type: 'Quantity',
      choiceOf: 'value',
      typeMustSupport: true,
      index: 2,
    });
    expect(plain.valueString?.typeMustSupport).toBeUndefined();
  });

  it('the same in mode all', () => {
    expect(elementsOf([choice], 'all').valuePeriod?.typeMustSupport).toBe(true);
    expect(elementsOf([choice], 'all').valueDateTime?.typeMustSupport).toBeUndefined();
  });

  it('a variant that is a reference carries both: its own mark and the marks of its targets', () => {
    const { valueReference } = elementsOf([
      {
        path: 'Thing.value[x]',
        type: [
          { ...mark(true), ...reference(['Patient', 'Group'], [true, false]) },
          { code: 'string' },
        ],
      },
    ]);
    expect(valueReference).toMatchObject({
      type: 'Reference',
      typeMustSupport: true,
      refers: [
        { profile: `${H}Patient`, mustSupport: true },
        { profile: `${H}Group`, mustSupport: false },
      ],
    });
  });

  it('an element that is not a choice keeps the mark of its type entry too', () => {
    const rows = [{ path: 'Thing.status', type: [{ ...mark(true), code: 'code' }] }];
    expect(elementsOf(rows).status).toEqual({ type: 'code', typeMustSupport: true, index: 0 });
    expect(back(rows)).toEqual(rows);
  });

  it('a type slice of a choice (value[x]:valueQuantity)', () => {
    const { valueQuantity } = elementsOf([
      {
        path: 'Thing.value[x]',
        slicing: { discriminator: [{ type: 'type', path: '$this' }], rules: 'open' },
      },
      {
        path: 'Thing.value[x]',
        sliceName: 'valueQuantity',
        type: [{ ...mark(true), code: 'Quantity' }],
      },
    ] as StructureDefinitionElement[]);
    expect(valueQuantity).toMatchObject({ type: 'Quantity', typeMustSupport: true });
  });

  it('written back on the value[x] row, once — the mark makes no row of its own', () => {
    const rows = back([choice]);
    expect(rows).toEqual([
      {
        path: 'Thing.value[x]',
        mustSupport: true,
        type: [
          { code: 'dateTime' },
          { ...mark(true), code: 'Period' },
          { ...mark(false), code: 'Timing' },
        ],
      },
    ]);
  });

  it('a type slice next to a type list takes the mark of its type from the list', () => {
    const rows = [
      choice,
      {
        path: 'Thing.value[x]',
        sliceName: 'valuePeriod',
        short: 'when',
        type: [{ code: 'Period' }],
      },
    ] as StructureDefinitionElement[];
    expect(elementsOf(rows).valuePeriod).toMatchObject({
      type: 'Period',
      typeMustSupport: true,
      short: 'when',
    });
    // Written back: the mark once, on the `value[x]` row; the variant's row repeats the
    // type without it.
    const written = back(rows);
    expect(written?.map((row) => row.path)).toEqual(['Thing.value[x]', 'Thing.valuePeriod']);
    expect(written?.[0]?.type?.[1]).toEqual({ ...mark(true), code: 'Period' });
    expect(written?.[1]?.type).toEqual([{ code: 'Period' }]);
  });

  it('a type slice that states a mark of its own keeps it', () => {
    const rows = [
      choice,
      {
        path: 'Thing.value[x]',
        sliceName: 'valuePeriod',
        type: [{ ...mark(false), code: 'Period' }],
      },
    ] as StructureDefinitionElement[];
    expect(elementsOf(rows).valuePeriod?.typeMustSupport).toBe(false);
  });

  it('a choice with one type', () => {
    const rows = [{ path: 'Thing.value[x]', type: [{ ...mark(true), code: 'Quantity' }] }];
    expect(back(rows)).toEqual(rows);
  });

  it('is not written into the row as a field', () => {
    for (const row of back([choice]) ?? []) {
      expect(Object.keys(row)).not.toContain('typeMustSupport');
    }
  });
});

describe('snapshot: the marks are part of the type entry', () => {
  const sd = (
    type: string,
    elements: StructureDefinitionElement[],
    more: Partial<StructureDefinition> = {},
  ): StructureDefinition =>
    ({
      resourceType: 'StructureDefinition',
      url: `http://test/${type}`,
      name: type,
      status: 'active',
      kind: 'complex-type',
      type,
      derivation: 'specialization',
      differential: { element: [{ path: type, min: 0, max: '*' }, ...elements] },
      ...more,
    }) as StructureDefinition;

  const thing = sd(
    'Thing',
    [
      {
        path: 'Thing.owner',
        min: 0,
        max: '1',
        type: [reference(['Patient', 'Group', 'Device'])],
      },
      { path: 'Thing.value[x]', min: 0, max: '1', type: [{ code: 'string' }, { code: 'boolean' }] },
      { path: 'Thing.part[x]', min: 0, max: '1', type: [{ code: 'Name' }, { code: 'string' }] },
    ],
    { kind: 'resource' },
  );
  const name = sd('Name', [{ path: 'Name.use', min: 0, max: '1', type: [{ code: 'string' }] }], {
    url: `${H}Name`,
  });
  const primitives = ['string', 'boolean', 'Reference'].map((type) =>
    sd(type, [], {
      url: `${H}${type}`,
      kind: type === 'Reference' ? 'complex-type' : 'primitive-type',
    }),
  );
  const first = profile([
    {
      path: 'Thing.owner',
      mustSupport: true,
      type: [reference(['Patient', 'Group'], [true, false])],
    },
    {
      path: 'Thing.value[x]',
      mustSupport: true,
      type: [{ ...mark(true), code: 'string' }, { code: 'boolean' }],
    },
    { path: 'Thing.part[x]', type: [{ ...mark(true), code: 'Name' }, { code: 'string' }] },
  ]);
  const second = profile([{ path: 'Thing.owner', short: 'the owner' }], {
    url: 'http://test/P2',
    name: 'P2',
    baseDefinition: first.url,
  });
  const narrowed = profile([{ path: 'Thing.valueString', short: 'text' }], {
    url: 'http://test/P3',
    name: 'P3',
    baseDefinition: first.url,
  });
  const reached = profile([{ path: 'Thing.partName.use', mustSupport: true }], {
    url: 'http://test/P4',
    name: 'P4',
    baseDefinition: first.url,
  });
  const registry: Record<string, StructureDefinition> = {};
  for (const definition of [thing, name, first, second, narrowed, reached, ...primitives]) {
    registry[definition.url] = definition;
  }
  const rowsOf = async (definition: StructureDefinition) => {
    const generated = await generateSnapshot(definition, { resolver: registry });
    const out: Record<string, StructureDefinitionElement> = {};
    for (const row of generated.snapshot?.element ?? []) {
      out[row.sliceName ? `${row.path}:${row.sliceName}` : row.path] = row;
    }
    return out;
  };

  it('the profile that states them', async () => {
    const rows = await rowsOf(first);
    expect(rows['Thing.owner']?.type).toEqual([reference(['Patient', 'Group'], [true, false])]);
    expect(rows['Thing.value[x]']?.type).toEqual([
      { ...mark(true), code: 'string' },
      { code: 'boolean' },
    ]);
  });

  it('a derived profile that does not restate the type inherits them', async () => {
    const rows = await rowsOf(second);
    expect(rows['Thing.owner']?.type).toEqual([reference(['Patient', 'Group'], [true, false])]);
    expect(rows['Thing.owner']?.short).toBe('the owner');
    expect(rows['Thing.value[x]']?.type).toEqual([
      { ...mark(true), code: 'string' },
      { code: 'boolean' },
    ]);
  });

  it('a derived profile that restates the types without the mark keeps the inherited mark', async () => {
    const restated = profile(
      [{ path: 'Thing.value[x]', type: [{ code: 'string' }, { code: 'boolean' }] }],
      { url: 'http://test/P5', name: 'P5', baseDefinition: first.url },
    );
    registry[restated.url] = restated;
    const rows = await rowsOf(restated);
    expect(rows['Thing.value[x]']?.type).toEqual([
      { ...mark(true), code: 'string' },
      { code: 'boolean' },
    ]);
  });

  it('the type-slice row of a variant repeats the type entry with its mark', async () => {
    const rows = await rowsOf(narrowed);
    expect(rows['Thing.value[x]:valueString']?.type).toEqual([{ ...mark(true), code: 'string' }]);
    expect(rows['Thing.value[x]']?.type).toEqual([
      { ...mark(true), code: 'string' },
      { code: 'boolean' },
    ]);
  });

  it('… also when the profile reaches into the variant (a child of it is constrained)', async () => {
    const rows = await rowsOf(reached);
    expect(rows['Thing.part[x]:partName']?.type).toEqual([{ ...mark(true), code: 'Name' }]);
    expect(rows['Thing.part[x].use']?.mustSupport).toBe(true);
    expect(rows['Thing.part[x]']?.type).toEqual([
      { ...mark(true), code: 'Name' },
      { code: 'string' },
    ]);
  });
});

describe('validator: a target is allowed whatever its mark', () => {
  const thing = sd({ type: 'Thing', url: 'http://test/Thing', derivation: 'specialization' }, {
    'Thing.owner': {
      min: 0,
      max: '1',
      type: [reference(['Patient', 'Group', 'Device'], [true, false, null])],
    },
    'Thing.value[x]': {
      min: 0,
      max: '1',
      type: [
        { ...mark(true), code: 'string' },
        { ...mark(false), code: 'boolean' },
      ],
    },
  } as never);
  const definitions = [
    thing,
    sd(
      { type: 'Reference', kind: 'complex-type' },
      { 'Reference.reference': { min: 0, max: '1', type: [{ code: 'string' }] } },
    ),
    // The definitions of the targets: the validator reads the resource type from them.
    ...['Patient', 'Group', 'Device'].map((type) => sd({ type })),
  ];
  const issues = async (data: Record<string, unknown>) => {
    const ctx = await testContext(definitions);
    const result = await validate(
      ctx,
      { resourceType: 'Thing', ...data },
      { profiles: [thing.url] },
    );
    return result.issues.map((i) => `${i.code} ${i.path.join('.')}`);
  };

  it('fs1001 looks at the profile of the target, not at its mark', async () => {
    const ctx = await testContext(definitions);
    expect(await ctx.fhirschema.resolve(thing.url)).toBeDefined();
    expect(await issues({ owner: { reference: 'Patient/1' } })).toEqual([]);
    expect(await issues({ owner: { reference: 'Group/1' } })).toEqual([]);
    expect(await issues({ owner: { reference: 'Device/1' } })).toEqual([]);
    expect(await issues({ owner: { reference: 'Location/1' } })).toEqual([
      'fs1001 owner.reference',
    ]);
  });

  it('typeMustSupport: false does not forbid the type of a choice', async () => {
    expect(await issues({ valueBoolean: true })).toEqual([]);
    expect(await issues({ valueString: 'a' })).toEqual([]);
  });
});

// A schema of an older version, written by hand: a StructureDefinition cannot say it, so
// this one test still gives the schema directly (test/support/legacy-validate.ts).
describe('validator: refers of an older schema', () => {
  const schemas: Record<string, FHIRSchema> = {
    Thing: {
      url: 'http://test/Thing',
      name: 'Thing',
      type: 'Thing',
      kind: 'resource',
      class: 'resource',
      elements: {
        resourceType: { type: 'code' },
        owner: { type: 'Reference', refers: [`${H}Patient`] },
      },
    } as unknown as FHIRSchema,
    Reference: {
      url: `${H}Reference`,
      name: 'Reference',
      type: 'Reference',
      kind: 'complex-type',
      class: 'type',
      elements: { reference: { type: 'string' } },
    } as FHIRSchema,
  };
  const byUrl = new Map(Object.values(schemas).map((s) => [s.url, s]));

  it('refers written as strings (a schema of an older version) is an error, not a silent pass', async () => {
    const check = legacyValidate(
      { resolve: fromSchemas((ref: string) => schemas[ref] ?? byUrl.get(ref)) },
      ['Thing'],
      { resourceType: 'Thing', owner: { reference: 'Location/1' } },
    );
    await expect(check).rejects.toThrow(/regenerate the schema/);
  });
});
