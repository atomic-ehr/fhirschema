import { describe, expect, it } from 'bun:test';
import { toStructureDefinition, translate } from '../../src/converter';
import { PRIMITIVE_TYPE_NAMES, suffixOfType, typeOfSuffix } from '../../src/converter/type-suffix';
import type { StructureDefinition, StructureDefinitionElement } from '../../src/converter/types';
import { PRIMITIVE_TYPES } from '../../src/validator/primitives';

// The name of a type inside the name of an element (`valueDateTime`, `patternInteger64`) is
// one rule written once (src/converter/type-suffix.ts). It used to be four tables, and they
// had drifted: two of them did not know integer64.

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

describe('the suffix of a type', () => {
  it('every primitive type goes to its suffix and back', () => {
    for (const type of PRIMITIVE_TYPE_NAMES) {
      const suffix = suffixOfType(type);
      expect(suffix).toBe(type.charAt(0).toUpperCase() + type.slice(1));
      expect(typeOfSuffix(suffix)).toBe(type);
    }
    expect(suffixOfType('integer64')).toBe('Integer64');
    expect(typeOfSuffix('Integer64')).toBe('integer64');
  });

  it('a complex type is written the same both ways, whatever its name', () => {
    for (const type of ['Quantity', 'CodeableConcept', 'Reference', 'ATypeOfTomorrow']) {
      expect(suffixOfType(type)).toBe(type);
      expect(typeOfSuffix(type)).toBe(type);
    }
    expect(suffixOfType('')).toBe('');
  });

  it('the primitives of the converter are the primitives of the validator', () => {
    expect([...PRIMITIVE_TYPE_NAMES].sort()).toEqual([...PRIMITIVE_TYPES].sort());
  });
});

describe('the suffix of a type in the converter', () => {
  it('a pattern and a fixed value of every primitive type have that type', () => {
    for (const type of PRIMITIVE_TYPE_NAMES) {
      const suffix = suffixOfType(type);
      const schema = translate(
        profile([
          { path: 'Observation.a', [`pattern${suffix}`]: 'x' } as never,
          { path: 'Observation.b', [`fixed${suffix}`]: 'x' } as never,
        ]),
      );
      expect(schema.elements?.a?.pattern).toEqual({ type, value: 'x' });
      expect(schema.elements?.b?.fixed).toEqual({ type, value: 'x' });
    }
  });

  it('a pattern of a complex type has that type', () => {
    const schema = translate(
      profile([{ path: 'Observation.a', patternQuantity: { unit: 'kg' } } as never]),
    );
    expect(schema.elements?.a?.pattern).toEqual({ type: 'Quantity', value: { unit: 'kg' } });
  });

  it('value[x] of integer64 goes to the schema and back to the StructureDefinition', () => {
    const sd = profile([
      { path: 'Observation.value[x]', type: [{ code: 'integer64' }, { code: 'Quantity' }] },
      { path: 'Observation.code', patternInteger64: '7' } as never,
    ]);
    const schema = translate(sd);
    expect(schema.elements?.value?.choices).toEqual(['valueInteger64', 'valueQuantity']);
    expect(schema.elements?.valueInteger64?.type).toBe('integer64');
    expect(schema.elements?.valueQuantity?.type).toBe('Quantity');

    const back = toStructureDefinition(schema).differential?.element.slice(1) ?? [];
    const value = back.find((e) => e.path === 'Observation.value[x]');
    expect(value?.type?.map((t) => t.code)).toEqual(['integer64', 'Quantity']);
    const code = back.find((e) => e.path === 'Observation.code') as Record<string, unknown>;
    expect(code.patternInteger64).toBe('7');
  });

  it('a typed variant row of integer64 comes back under its own name', () => {
    const back =
      toStructureDefinition(
        translate(
          profile([
            { path: 'Observation.value[x]', type: [{ code: 'integer64' }, { code: 'string' }] },
            { path: 'Observation.valueInteger64', short: 'A big number' },
          ]),
        ),
      ).differential?.element.slice(1) ?? [];
    expect(back.map((e) => e.path)).toContain('Observation.valueInteger64');
    expect(back.find((e) => e.path === 'Observation.valueInteger64')?.type?.[0]?.code).toBe(
      'integer64',
    );
  });
});
