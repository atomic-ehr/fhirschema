import { describe, expect, it } from 'bun:test';
import { toStructureDefinition, translate } from '../../src/converter';
import type { StructureDefinition, StructureDefinitionElement } from '../../src/converter/types';

// translate() expands a `value[x]` row into a declaration (`value`, with `choices`) and
// one element per type that repeats the declaration's fields. Going back, those copies
// are not rows of their own: the `value[x]` row with its type list says the same thing.

function profile(elements: Partial<StructureDefinitionElement>[]): StructureDefinition {
  return {
    resourceType: 'StructureDefinition',
    url: 'http://example.org/StructureDefinition/p',
    name: 'p',
    status: 'active',
    kind: 'resource',
    abstract: false,
    type: 'Observation',
    baseDefinition: 'http://hl7.org/fhir/StructureDefinition/Observation',
    derivation: 'constraint',
    differential: {
      element: [{ path: 'Observation' }, ...elements] as StructureDefinitionElement[],
    },
  } as StructureDefinition;
}

const roundtrip = (elements: Partial<StructureDefinitionElement>[]) =>
  toStructureDefinition(translate(profile(elements))).differential?.element.slice(1) ?? [];

describe('reverse converter: typed choice variants', () => {
  it('a value[x] row with several types comes back as that one row', () => {
    const out = roundtrip([
      {
        path: 'Observation.value[x]',
        short: 'Result',
        mustSupport: true,
        type: [{ code: 'Quantity' }, { code: 'string' }],
      },
    ]);
    expect(out.map((e) => e.path)).toEqual(['Observation.value[x]']);
    expect(out[0]).toMatchObject({
      short: 'Result',
      mustSupport: true,
      type: [{ code: 'Quantity' }, { code: 'string' }],
    });
  });

  it('targetProfile stays on the type entry of the value[x] row', () => {
    const out = roundtrip([
      {
        path: 'Observation.value[x]',
        type: [
          { code: 'CodeableConcept' },
          { code: 'Reference', targetProfile: ['http://example.org/StructureDefinition/P'] },
        ],
      },
    ]);
    expect(out.map((e) => e.path)).toEqual(['Observation.value[x]']);
    expect(out[0].type).toEqual([
      { code: 'CodeableConcept' },
      { code: 'Reference', targetProfile: ['http://example.org/StructureDefinition/P'] },
    ]);
  });

  it('a fixed value on a single-type value[x] comes back on the value[x] row', () => {
    const out = roundtrip([
      { path: 'Observation.value[x]', min: 1, type: [{ code: 'code' }], fixedCode: 'final' },
    ]);
    expect(out.map((e) => e.path)).toEqual(['Observation.value[x]']);
    expect(out[0]).toMatchObject({ min: 1, type: [{ code: 'code' }], fixedCode: 'final' });
  });

  it('children of a variant are still emitted under the typed path', () => {
    const out = roundtrip([
      { path: 'Observation.value[x]', type: [{ code: 'Quantity' }] },
      { path: 'Observation.valueQuantity.unit', mustSupport: true },
    ]);
    expect(out.map((e) => e.path)).toEqual([
      'Observation.value[x]',
      'Observation.valueQuantity.unit',
    ]);
  });

  it('the schema survives the roundtrip unchanged', () => {
    const strip = (v: unknown): unknown =>
      JSON.parse(JSON.stringify(v, (key, value) => (key === 'index' ? undefined : value)));
    for (const elements of [
      [
        {
          path: 'Observation.value[x]',
          mustSupport: true,
          type: [
            { code: 'Quantity' },
            { code: 'Reference', targetProfile: ['http://example.org/StructureDefinition/P'] },
          ],
        },
      ],
      [{ path: 'Observation.value[x]', min: 1, type: [{ code: 'code' }], fixedCode: 'final' }],
    ] as Partial<StructureDefinitionElement>[][]) {
      const schema = translate(profile(elements));
      const again = translate(toStructureDefinition(schema));
      expect(strip(again.elements)).toEqual(strip(schema.elements));
      expect(again.required).toEqual(schema.required);
    }
  });
});
