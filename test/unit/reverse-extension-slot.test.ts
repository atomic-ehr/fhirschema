import { describe, expect, it } from 'bun:test';
import { toStructureDefinition } from '../../src/converter/to-structure-definition';
import type { FHIRSchema } from '../../src/converter/types';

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
