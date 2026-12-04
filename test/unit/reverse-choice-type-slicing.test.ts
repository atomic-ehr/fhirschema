import { describe, expect, it } from 'bun:test';
import { toStructureDefinition, translate } from '../../src/index';
import type { StructureDefinition } from '../../src/converter/types';

// A value[x] sliced by type whose root declares no type list (the common IG shape:
// the differential only narrows the inherited choice). translate() collapses it into a
// choice declaration WITHOUT `choices` plus typed variants marked `choiceOf`. The way
// back must still find those variants, or they and their children are lost — which is
// what dropped Parameters.parameter.value[x] children in DaVinci HRex snapshots.
const sd: StructureDefinition = {
  resourceType: 'StructureDefinition',
  url: 'http://example.org/StructureDefinition/sliced-choice',
  name: 'SlicedChoice',
  status: 'active',
  kind: 'resource',
  abstract: false,
  type: 'Observation',
  baseDefinition: 'http://hl7.org/fhir/StructureDefinition/Observation',
  derivation: 'constraint',
  differential: {
    element: [
      { id: 'Observation', path: 'Observation' },
      {
        id: 'Observation.value[x]',
        path: 'Observation.value[x]',
        slicing: { discriminator: [{ type: 'type', path: '$this' }], rules: 'open' },
      },
      {
        id: 'Observation.value[x]:valueQuantity',
        path: 'Observation.value[x]',
        sliceName: 'valueQuantity',
        min: 1,
        max: '1',
        type: [{ code: 'Quantity' }],
      },
      {
        id: 'Observation.value[x]:valueQuantity.unit',
        path: 'Observation.value[x].unit',
        min: 1,
        mustSupport: true,
      },
    ],
  },
} as StructureDefinition;

describe('reverse converter: type-sliced choice without an explicit type list', () => {
  it('translate keeps the variant and its children, with no choices on the declaration', () => {
    const fs = translate(sd);
    expect(fs.elements?.value?.choices).toBeUndefined();
    expect(fs.elements?.valueQuantity?.choiceOf).toBe('value');
    expect(fs.elements?.valueQuantity?.elements?.unit).toBeDefined();
    expect(Object.keys(fs.elements ?? {})).not.toContain('value[x]');
  });

  it('toStructureDefinition emits the choice row, the variant and its children', () => {
    const back = toStructureDefinition(translate(sd));
    const paths = (back.differential?.element ?? []).map((e) => e.path);
    expect(paths).toContain('Observation.value[x]');
    expect(paths).toContain('Observation.valueQuantity');
    expect(paths).toContain('Observation.valueQuantity.unit');
    expect(paths).not.toContain('Observation.value');
  });

  it('does not invent a type list on the choice row', () => {
    const back = toStructureDefinition(translate(sd));
    const choice = (back.differential?.element ?? []).find((e) => e.path === 'Observation.value[x]');
    expect(choice).toBeDefined();
    expect(choice?.type).toBeUndefined();
  });
});
