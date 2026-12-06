import { describe, expect, it } from 'bun:test';
import { toStructureDefinition, translate } from '../../src/converter';
import type { StructureDefinition, StructureDefinitionElement } from '../../src/converter/types';

// Row order of the reverse converter follows the FHIR convention: an element, then its
// own children, then its slices (each followed by its children). Prohibited children
// (max=0, kept in excluded[]) come back as rows, also inside a slice.

function profile(
  type: string,
  elements: Partial<StructureDefinitionElement>[],
): StructureDefinition {
  return {
    resourceType: 'StructureDefinition',
    url: 'http://example.org/StructureDefinition/p',
    name: 'p',
    status: 'active',
    kind: 'resource',
    abstract: false,
    type,
    baseDefinition: `http://hl7.org/fhir/StructureDefinition/${type}`,
    derivation: 'constraint',
    differential: { element: [{ path: type }, ...elements] as StructureDefinitionElement[] },
  } as StructureDefinition;
}

const rows = (sd: StructureDefinition): string[] =>
  toStructureDefinition(translate(sd))
    .differential?.element.slice(1)
    .map((e) => `${e.path}${e.sliceName ? `:${e.sliceName}` : ''}`) ?? [];

describe('reverse converter: row order', () => {
  it("an element's own children come before its slices", () => {
    const out = rows(
      profile('Provenance', [
        {
          path: 'Provenance.agent',
          slicing: { discriminator: [{ type: 'value', path: 'type' }], rules: 'open' },
        },
        { path: 'Provenance.agent.type', mustSupport: true },
        { path: 'Provenance.agent.who', mustSupport: true },
        { path: 'Provenance.agent', sliceName: 'author', mustSupport: true },
        { path: 'Provenance.agent.type', min: 1, mustSupport: true },
        { path: 'Provenance.agent', sliceName: 'transmitter', mustSupport: true },
        { path: 'Provenance.agent.type', min: 1, mustSupport: true },
      ]),
    );
    expect(out).toEqual([
      'Provenance.agent',
      'Provenance.agent.type',
      'Provenance.agent.who',
      'Provenance.agent:author',
      'Provenance.agent.type',
      'Provenance.agent:transmitter',
      'Provenance.agent.type',
    ]);
  });
});

describe('reverse converter: prohibited children', () => {
  it('a max=0 child of a slice comes back as a row under that slice', () => {
    const sd = profile('Extension', [
      { path: 'Extension.extension', sliceName: 'substance', min: 1, max: '1' },
      { path: 'Extension.extension.extension', max: '0' },
      { path: 'Extension.extension.url', fixedUri: 'substance' },
    ]);
    const out = toStructureDefinition(translate(sd)).differential?.element ?? [];
    const at = out.findIndex((e) => e.sliceName === 'substance');
    expect(out[at + 1]).toMatchObject({ path: 'Extension.extension.extension', max: '0' });
    expect(out[at + 2]).toMatchObject({ path: 'Extension.extension.url' });
  });

  it('a prohibited extension row is the first child, other prohibited rows the last', () => {
    const out = rows(
      profile('Extension', [
        { path: 'Extension.extension', max: '0' },
        { path: 'Extension.url', fixedUri: 'http://example.org/e' },
        { path: 'Extension.valueString', max: '0' },
      ]),
    );
    expect(out).toEqual(['Extension.extension', 'Extension.url', 'Extension.valueString']);
  });

  it('nested: prohibited extension of a backbone child comes first under it', () => {
    const out = rows(
      profile('Observation', [
        { path: 'Observation.component.extension', max: '0' },
        { path: 'Observation.component.code', mustSupport: true },
      ]),
    );
    expect(out).toEqual([
      'Observation.component',
      'Observation.component.extension',
      'Observation.component.code',
    ]);
  });
});
