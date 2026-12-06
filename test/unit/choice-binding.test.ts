import { describe, expect, it } from 'bun:test';
import { toStructureDefinition, translate } from '../../src/converter';
import type { StructureDefinition, StructureDefinitionElement } from '../../src/converter/types';

// A binding declared on a `value[x]` row applies to the variants that can be bound
// (coded types, Quantity, string, uri). It used to be dropped — unless the input SD
// carried a snapshot, which translate() then read (against its own contract).

function sd(elements: Partial<StructureDefinitionElement>[]): StructureDefinition {
  return {
    resourceType: 'StructureDefinition',
    id: 'p',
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

const binding = { strength: 'required' as const, valueSet: 'urn:vs:codes' };

describe('translate: binding on a value[x] row', () => {
  it('goes to the variants that can be bound, not to the others', () => {
    const schema = translate(
      sd([
        {
          path: 'Observation.value[x]',
          type: [{ code: 'CodeableConcept' }, { code: 'Reference' }, { code: 'boolean' }],
          binding,
        },
      ]),
    );
    expect(schema.elements?.valueCodeableConcept.binding).toEqual(binding);
    expect(schema.elements?.valueReference.binding).toBeUndefined();
    expect(schema.elements?.valueBoolean.binding).toBeUndefined();
    expect(schema.elements?.value.binding).toBeUndefined();
  });

  it('single-type value[x] (the usual extension shape)', () => {
    const schema = translate(
      sd([{ path: 'Observation.value[x]', min: 1, type: [{ code: 'code' }], binding }]),
    );
    expect(schema.elements?.valueCode).toMatchObject({ type: 'code', binding });
  });

  it('does not depend on the snapshot of the input', () => {
    const source = sd([
      { path: 'Observation.value[x]', type: [{ code: 'CodeableConcept' }, { code: 'Reference' }] },
    ]);
    const withSnapshot = {
      ...source,
      snapshot: {
        element: [
          { path: 'Observation' },
          { path: 'p.value[x]', binding: { strength: 'required', valueSet: 'urn:vs:snapshot' } },
        ],
      },
    } as StructureDefinition;
    expect(translate(withSnapshot)).toEqual(translate(source));
  });
});

describe('roundtrip: binding on a value[x] row', () => {
  it('comes back on the value[x] row, with no extra variant rows', () => {
    const source = sd([
      {
        path: 'Observation.value[x]',
        type: [{ code: 'CodeableConcept' }, { code: 'Reference' }],
        binding,
      },
    ]);
    const schema = translate(source);
    const out = toStructureDefinition(schema).differential?.element.slice(1) ?? [];
    expect(out.map((e) => e.path)).toEqual(['Observation.value[x]']);
    expect(out[0].binding).toEqual(binding);
    const again = translate(toStructureDefinition(schema));
    expect(again.elements?.valueCodeableConcept.binding).toEqual(binding);
    expect(again.elements?.valueReference.binding).toBeUndefined();
  });
});
