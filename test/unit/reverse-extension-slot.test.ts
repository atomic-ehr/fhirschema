import { describe, expect, it } from 'bun:test';
import { translate } from '../../src/converter/index';
import { toStructureDefinition } from '../../src/converter/to-structure-definition';
import type { FHIRSchema, StructureDefinition } from '../../src/converter/types';

const ASSERTED = 'http://hl7.org/fhir/StructureDefinition/condition-assertedDate';

// FHIRSchema folds a single added extension onto elements.extension (carrying its url
// + a slicing entry). The snapshot must split that into a generic 0..* base slot plus
// a named slice — the base must never inherit the specific extension's url/max.
function schemaWithExtension(): FHIRSchema {
  return {
    url: 'http://example.org/cond',
    name: 'cond',
    type: 'Condition',
    kind: 'resource',
    derivation: 'constraint',
    class: 'profile',
    elements: {
      extension: {
        type: 'Extension',
        max: 1,
        mustSupport: true,
        url: ASSERTED,
        slicing: {
          rules: 'open',
          // biome-ignore lint/suspicious/noExplicitAny: test fixture
          slices: { assertedDate: { max: 1, schema: { type: 'Extension', url: ASSERTED } } } as any,
        },
      },
    },
  };
}

describe('reverse converter: resource extension slot', () => {
  it('emits a generic 0..* Extension base slot (no url, max=*)', () => {
    const sd = toStructureDefinition(schemaWithExtension());
    const base = (sd.differential?.element || []).find(
      (e) => e.path === 'Condition.extension' && !e.sliceName,
    );
    expect(base).toBeDefined();
    expect(base?.min).toBe(0);
    expect(base?.max).toBe('*');
    expect((base?.type || []).map((t) => t.code)).toEqual(['Extension']);
    // base slot must not carry the specific profile
    expect(base?.type?.[0].profile).toBeUndefined();
  });

  it('keeps the specific extension as a named slice with its profile', () => {
    const sd = toStructureDefinition(schemaWithExtension());
    const slice = (sd.differential?.element || []).find(
      (e) => e.path === 'Condition.extension' && e.sliceName === 'assertedDate',
    );
    expect(slice).toBeDefined();
    expect(slice?.type?.[0].code).toBe('Extension');
    expect(slice?.type?.[0].profile).toEqual([ASSERTED]);
  });
});

// The extension node can carry the url of ONE extension (folded onto it by translate, or
// inherited through a merge). A slice that has no type of its own gets the type code of
// the sliced element — never that other extension's profile.
describe('reverse converter: a slice does not borrow the profile of another extension', () => {
  const RACE = 'http://hl7.org/fhir/us/core/StructureDefinition/us-core-race';
  const schema: FHIRSchema = {
    url: 'http://example.org/patient',
    name: 'patient',
    type: 'Patient',
    kind: 'resource',
    derivation: 'constraint',
    class: 'profile',
    elements: {
      extension: {
        type: 'Extension',
        url: RACE,
        slicing: {
          slices: {
            race: { schema: { type: 'Extension', url: RACE } },
            // re-declared by a derived profile: only a flag, no type of its own
            birthsex: { schema: { mustSupport: true } },
            // biome-ignore lint/suspicious/noExplicitAny: test fixture
          } as any,
        },
      },
    },
  };
  const rows = toStructureDefinition(schema).differential?.element || [];
  const slice = (name: string) => rows.find((e) => e.sliceName === name);

  it('the slice with its own url keeps its profile', () => {
    expect(slice('race')?.type).toEqual([{ code: 'Extension', profile: [RACE] }]);
  });

  it('the slice without a type gets the bare Extension type', () => {
    expect(slice('birthsex')?.type).toEqual([{ code: 'Extension' }]);
  });
});

// The cardinality of the extension slot itself (`Patient.extension 1..2`) is the slot's,
// not its slices': translate keeps it on the node and the reverse writes it back on the
// slot row (FHIR-108). A slot whose min comes only from a required slice stays 0..*.
describe('reverse converter: the cardinality of a sliced extension slot', () => {
  const H = 'http://hl7.org/fhir/StructureDefinition/';
  const profile = (slot: { min?: number; max?: string }, sliceMin = 0, sliced = true) =>
    ({
      resourceType: 'StructureDefinition',
      url: 'http://test/P',
      name: 'P',
      type: 'Patient',
      kind: 'resource',
      derivation: 'constraint',
      baseDefinition: `${H}Patient`,
      abstract: false,
      differential: {
        element: [
          { id: 'Patient', path: 'Patient' },
          {
            id: 'Patient.extension',
            path: 'Patient.extension',
            ...slot,
            ...(sliced && {
              slicing: { discriminator: [{ type: 'value', path: 'url' }], rules: 'open' },
            }),
          },
          {
            id: 'Patient.extension:a',
            path: 'Patient.extension',
            sliceName: 'a',
            min: sliceMin,
            max: '1',
            type: [{ code: 'Extension', profile: ['http://test/A'] }],
          },
        ],
      },
    }) as unknown as StructureDefinition;
  const slotRow = (sd: StructureDefinition) =>
    sd.differential?.element?.find((e) => e.path === 'Patient.extension' && !e.sliceName);

  for (const [label, slot, row] of [
    ['1..2', { min: 1, max: '2' }, { min: 1, max: '2' }],
    ['1..*', { min: 1, max: '*' }, { min: 1, max: '*' }],
    ['min 1 without max', { min: 1 }, { min: 1 }],
    ['0..2', { max: '2' }, { min: 0, max: '2' }],
  ] as const) {
    it(`${label}: the slot row comes back and translate gives the same schema`, () => {
      const schema = translate(profile(slot));
      const back = toStructureDefinition(schema);
      const r = slotRow(back);
      expect(r?.min).toBe(row.min);
      expect(r?.max).toBe('max' in row ? row.max : undefined);
      expect(translate(back as never)).toEqual(schema);
    });
  }

  it('a slot whose min comes only from a required slice stays without a min', () => {
    const schema = translate(profile({}, 1));
    const back = toStructureDefinition(schema);
    expect(slotRow(back)?.min).toBeUndefined();
    expect(slotRow(back)?.max).toBeUndefined();
    expect(translate(back as never)).toEqual(schema);
  });

  // Without a slicing row translate keeps the slot's min only as `required: ['extension']`
  // on the parent. With no required slice that name is the slot's, and comes back as a row.
  for (const [label, slot, row] of [
    ['min 1 without slicing', { min: 1 }, { min: 1 }],
    ['1..1 without slicing', { min: 1, max: '1' }, { min: 1, max: '1' }],
  ] as const) {
    it(`${label}: the slot keeps its min after the round trip`, () => {
      const schema = translate(profile(slot, 0, false));
      expect(schema.required).toEqual(['extension']);
      const back = toStructureDefinition(schema);
      const r = slotRow(back);
      expect(r?.min).toBe(row.min);
      expect(r?.max).toBe('max' in row ? row.max : undefined);
      // The reverse writes the slicing row, so translate now also keeps min on the node:
      // the same meaning, and from here the round trip is stable.
      const again = translate(back as never);
      expect(again.required).toEqual(['extension']);
      expect(toStructureDefinition(again)).toEqual(back);
    });
  }

  it('with a required slice the slot gets no invented min', () => {
    const schema = translate(profile({ min: 1 }, 1, false));
    const back = toStructureDefinition(schema);
    expect(slotRow(back)?.min).toBeUndefined();
    expect(back.differential?.element?.find((e) => e.sliceName === 'a')?.min).toBe(1);
  });
});
