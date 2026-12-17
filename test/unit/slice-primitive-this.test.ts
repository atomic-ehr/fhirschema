// A slice of primitive values by `$this` (FHIR-102): the slice is recognised by the value
// itself — `fixedString: Dr` makes the match `'Dr'`, not `{ value: 'Dr' }`.
import { describe, expect, it } from 'bun:test';
import { translate } from '../../src/converter/index.js';
import type { StructureDefinition } from '../../src/converter/types.js';

const profile = (discriminator: { type: string; path: string }[]) =>
  ({
    resourceType: 'StructureDefinition',
    url: 'http://example.org/P',
    name: 'P',
    type: 'Thing',
    kind: 'resource',
    abstract: false,
    derivation: 'constraint',
    baseDefinition: 'http://hl7.org/fhir/StructureDefinition/Thing',
    differential: {
      element: [
        { id: 'Thing', path: 'Thing' },
        { id: 'Thing.tag', path: 'Thing.tag', slicing: { discriminator, rules: 'closed' } },
        { id: 'Thing.tag:dr', path: 'Thing.tag', sliceName: 'dr', fixedString: 'Dr' },
        { id: 'Thing.tag:mr', path: 'Thing.tag', sliceName: 'mr', patternString: 'Mr', min: 1 },
      ],
    },
  }) as unknown as StructureDefinition;

const slicesOf = (definition: StructureDefinition) =>
  (
    translate(definition) as never as {
      elements: { tag: { slicing: { slices: Record<string, { match: unknown }> } } };
    }
  ).elements.tag.slicing.slices;

describe('translate: a slice of primitives by $this', () => {
  it('the match is the value itself, fixed or pattern', () => {
    const slices = slicesOf(profile([{ type: 'value', path: '$this' }]));
    expect(slices.dr?.match).toBe('Dr');
    expect(slices.mr?.match).toBe('Mr');
  });

  it('next to another discriminator the value stays under `value`', () => {
    const slices = slicesOf(
      profile([
        { type: 'value', path: '$this' },
        { type: 'type', path: '$this' },
      ]),
    );
    expect(slices.dr?.match).toEqual({ value: 'Dr' });
  });
});
