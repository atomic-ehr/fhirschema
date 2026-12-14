import { describe, expect, it } from 'bun:test';
import { toStructureDefinition, translate } from '../../src/converter';
import type {
  FHIRSchema,
  StructureDefinition,
  StructureDefinitionElement,
} from '../../src/converter/types';
import { fromSchemas, validate } from '../../src/validator/index';

// A profile may narrow an inherited array to one item (`Coverage.payor ..1`). The row
// looks like a scalar in isolation, so translate() used to keep nothing and the validator
// accepted a second item. A profile row that states max=1 now keeps `max: 1`.

function sd(
  derivation: 'constraint' | 'specialization',
  elements: Partial<StructureDefinitionElement>[],
): StructureDefinition {
  return {
    resourceType: 'StructureDefinition',
    url: `http://example.org/StructureDefinition/${derivation}`,
    name: derivation,
    status: 'active',
    kind: 'resource',
    abstract: false,
    type: 'Coverage',
    baseDefinition:
      derivation === 'constraint'
        ? 'http://example.org/StructureDefinition/Coverage'
        : 'http://hl7.org/fhir/StructureDefinition/DomainResource',
    derivation,
    differential: { element: [{ path: 'Coverage' }, ...elements] as StructureDefinitionElement[] },
  } as StructureDefinition;
}

const row = (out: StructureDefinition, path: string) =>
  out.differential?.element.find((e) => e.path === path && !e.sliceName);

describe('translate: a profile row with max=1 keeps max', () => {
  it('..1 on a profile row -> max: 1, no array', () => {
    const schema = translate(sd('constraint', [{ path: 'Coverage.payor', max: '1' }]));
    expect(schema.elements?.payor).toEqual({ max: 1, index: 0 });
  });

  it('1..1 on a profile row -> required and max: 1', () => {
    const schema = translate(sd('constraint', [{ path: 'Coverage.payor', min: 1, max: '1' }]));
    expect(schema.elements?.payor.max).toBe(1);
    expect(schema.required).toEqual(['payor']);
  });

  it('a profile row that states no max gets none', () => {
    const schema = translate(sd('constraint', [{ path: 'Coverage.payor', min: 1 }]));
    expect(schema.elements?.payor.max).toBeUndefined();
  });

  it('a base definition stays sparse: 0..1 there is just a scalar', () => {
    const schema = translate(
      sd('specialization', [
        { path: 'Coverage.status', min: 0, max: '1', type: [{ code: 'code' }] },
        { path: 'Coverage.payor', min: 1, max: '*', type: [{ code: 'Reference' }] },
      ]),
    );
    expect(schema.elements?.status).toEqual({ type: 'code', index: 0 });
    expect(schema.elements?.payor).toMatchObject({ array: true, min: 1 });
  });

  it('a slice row keeps its max on the slice, not on the element', () => {
    const schema = translate(
      sd('constraint', [
        { path: 'Coverage.class', slicing: { rules: 'open' } },
        { path: 'Coverage.class', sliceName: 'group', max: '1' },
      ]),
    );
    expect(schema.elements?.class.max).toBeUndefined();
    expect(schema.elements?.class.slicing?.slices?.group.max).toBe(1);
  });
});

describe('roundtrip: a profile row gets back the cardinality it stated, nothing more', () => {
  const cases: Array<
    [string, Partial<StructureDefinitionElement>, number | undefined, string | undefined]
  > = [
    ['..1', { max: '1' }, undefined, '1'],
    ['1..1', { min: 1, max: '1' }, 1, '1'],
    // min only: writing max=1 here would narrow an inherited array
    ['1..', { min: 1 }, 1, undefined],
    ['1..*', { min: 1, max: '*' }, 1, '*'],
  ];
  for (const [name, cardinality, min, max] of cases) {
    it(name, () => {
      const source = sd('constraint', [
        { path: 'Coverage.payor', mustSupport: true, ...cardinality },
      ]);
      const schema = translate(source);
      const back = toStructureDefinition(schema);
      expect(row(back, 'Coverage.payor')?.min).toBe(min);
      expect(row(back, 'Coverage.payor')?.max).toBe(max);
      const again = translate(back);
      expect(again.elements?.payor.max).toBe(schema.elements?.payor.max);
      expect(again.elements?.payor.array).toBe(schema.elements?.payor.array);
      expect(again.required).toEqual(schema.required);
    });
  }

  it('a prohibited row of a profile comes back as ..0, without an invented min', () => {
    const back = toStructureDefinition(
      translate(sd('constraint', [{ path: 'Coverage.payor', max: '0' }])),
    );
    const out = row(back, 'Coverage.payor');
    expect(out?.max).toBe('0');
    expect(out?.min).toBeUndefined();
  });

  it('a base definition gets 0..1 back on its optional scalars', () => {
    const source = sd('specialization', [
      { path: 'Coverage.status', min: 0, max: '1', type: [{ code: 'code' }] },
      { path: 'Coverage.kind', min: 1, max: '1', type: [{ code: 'code' }] },
    ]);
    const back = toStructureDefinition(translate(source));
    expect(row(back, 'Coverage.status')).toMatchObject({ min: 0, max: '1' });
    expect(row(back, 'Coverage.kind')).toMatchObject({ min: 1, max: '1' });
  });
});

describe('translate -> validate: an array narrowed to one item', () => {
  const base: FHIRSchema = {
    url: 'http://example.org/StructureDefinition/Coverage',
    name: 'Coverage',
    type: 'Coverage',
    kind: 'resource',
    class: 'resource',
    elements: { resourceType: { type: 'code' }, payor: { type: 'string', array: true } },
  };
  const profile = translate(sd('constraint', [{ path: 'Coverage.payor', max: '1' }]));
  const ctx = {
    resolve: fromSchemas((ref: string) =>
      ref === base.url || ref === base.name ? base : undefined,
    ),
  };
  const codes = async (payor: string[]): Promise<string[]> => {
    const result = await validate(
      ctx,
      [profile],
      { resourceType: 'Coverage', payor },
      { fhirpath: false },
    );
    return result.issues.map((issue) => `${issue.code}@${issue.path.join('.')}`);
  };

  it('one item is valid', async () => {
    expect(await codes(['a'])).toEqual([]);
  });

  it('a second item is fs302', async () => {
    expect(await codes(['a', 'b'])).toEqual(['fs302@payor']);
  });
});
