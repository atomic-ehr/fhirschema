import { describe, expect, it } from 'bun:test';
import { translate } from '../../src/converter';
import type { StructureDefinition, StructureDefinitionElement } from '../../src/converter/types';

// `_required` and `_excluded` are internal marks the translator uses to hoist an element
// into its parent's required[] / excluded[]. They must not appear in translate() output.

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

const slicing = { discriminator: [{ type: 'pattern', path: '$this' }], rules: 'open' };

describe('translate: no internal marks in the output', () => {
  it('a 1..1 slice leaves no _required in its schema; min / max stay on the slice', () => {
    const schema = translate(
      profile([
        { path: 'Observation.category', min: 1, slicing },
        { path: 'Observation.category', sliceName: 'lab', min: 1, max: '1', mustSupport: true },
      ]),
    );
    expect(JSON.stringify(schema)).not.toContain('_required');
    expect(schema.required).toEqual(['category']);
    expect(schema.elements?.category.slicing?.slices?.lab).toMatchObject({
      min: 1,
      max: 1,
      schema: { mustSupport: true },
    });
  });

  it('a required extension slice leaves no _required: it is named in `required`', () => {
    const schema = translate(
      profile([
        { path: 'Observation.extension', sliceName: 'a', min: 1, max: '1' },
        { path: 'Observation.extension.url', fixedUri: 'a' },
      ]),
    );
    expect(JSON.stringify(schema)).not.toContain('_required');
    expect(schema.elements?.extension).toMatchObject({
      required: ['a'],
      slices: { a: { url: 'a', max: 1 } },
    });
  });

  it('a prohibited slice (max 0) leaves no _excluded in its schema; max 0 stays on the slice', () => {
    const schema = translate(
      profile([
        { path: 'Observation.category', slicing },
        { path: 'Observation.category', sliceName: 'lab', max: '0' },
      ]),
    );
    expect(JSON.stringify(schema)).not.toContain('_excluded');
    expect(schema.elements?.category.slicing?.slices?.lab.max).toBe(0);
    expect(schema.excluded).toBeUndefined();
  });

  it('nested slices are clean too', () => {
    const schema = translate(
      profile([
        { path: 'Observation.component', sliceName: 'x', min: 1, max: '1' },
        { path: 'Observation.component.extension', sliceName: 'e', min: 1, max: '1' },
      ]),
    );
    const text = JSON.stringify(schema);
    expect(text).not.toContain('_required');
    expect(text).not.toContain('_excluded');
  });
});
