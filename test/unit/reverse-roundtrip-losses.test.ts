import { describe, expect, it } from 'bun:test';
import type { FHIRSchema } from '../../src/converter/types';
import { toStructureDefinition, translate } from '../../src/index';
import { CORE, sd } from '../support/sd';

// What toStructureDefinition lost on profiles as the FSH compiler (SUSHI) writes them
// (FHIR-103): the schema must come back from its StructureDefinition unchanged.
// `index` is the order of rows, not content.
const content = (value: unknown): unknown =>
  Array.isArray(value)
    ? value.map(content)
    : value !== null && typeof value === 'object'
      ? Object.fromEntries(
          Object.entries(value)
            .filter(([key]) => key !== 'index')
            .map(([key, v]) => [key, content(v)]),
        )
      : value;

const roundtrip = (schema: FHIRSchema): unknown =>
  content(translate(toStructureDefinition(schema)));

const extensionDefinition = (rows: Parameters<typeof sd>[1]) =>
  sd({ type: 'Extension', url: 'http://test/E', kind: 'complex-type', base: 'Extension' }, rows);

describe('toStructureDefinition → translate: the schema comes back', () => {
  it('a value[x] sliced by type keeps its slicing, and the binding stays on the variant', () => {
    const schema = translate(
      extensionDefinition({
        'Extension.value[x]': {
          slicing: {
            discriminator: [{ type: 'type', path: '$this' }],
            ordered: false,
            rules: 'open',
          },
          type: [{ code: 'CodeableConcept' }],
        },
        'Extension.valueCodeableConcept': {
          binding: { strength: 'required', valueSet: 'http://test/vs' },
        },
      }),
    );
    expect(schema.elements?.value?.slicing).toBeDefined();
    expect(roundtrip(schema)).toEqual(content(schema));
  });

  it('an extension slot the profile does not restate gets no type or cardinality', () => {
    const schema = translate(
      sd(
        { type: 'Condition', url: 'http://test/P', base: 'Condition' },
        {
          'Condition.extension:a': {
            sliceName: 'a',
            max: '1',
            type: [{ code: 'Extension', profile: ['http://test/ext/a'] }],
          },
        },
      ),
    );
    expect(roundtrip(schema)).toEqual(content(schema));
  });

  it('the description of a slicing comes back', () => {
    const schema = translate(
      sd(
        { type: 'Observation', url: 'http://test/P', base: 'Observation' },
        {
          'Observation.component': {
            slicing: {
              discriminator: [{ type: 'pattern', path: 'code' }],
              rules: 'open',
              description: 'Slice based on the component.code pattern',
            } as never,
          },
          'Observation.component:a': { sliceName: 'a', max: '1' },
        },
      ),
    );
    expect(roundtrip(schema)).toEqual(content(schema));
  });

  it('a slice declared without a slicing row gets no empty slicing row back', () => {
    const schema = translate(
      sd(
        { type: 'Observation', url: 'http://test/P', base: 'Observation' },
        {
          'Observation.category': { min: 2 },
          'Observation.category:a': {
            sliceName: 'a',
            max: '1',
            patternCodeableConcept: { text: 'a' },
          },
        },
      ),
    );
    const row = toStructureDefinition(schema).differential?.element?.find(
      (e) => e.path === 'Observation.category' && !e.sliceName,
    );
    expect(row?.slicing).toBeUndefined();
    expect(roundtrip(schema)).toEqual(content(schema));
  });

  it('a logical model whose type is a url writes its rows under the last segment of the url', () => {
    const url = 'http://test/StructureDefinition/Model';
    const schema = translate(
      sd(
        {
          type: url,
          url,
          root: 'Model',
          kind: 'logical',
          base: `${CORE}Base`,
          derivation: 'specialization',
        },
        {
          Model: { min: 0, max: '*' },
          'Model.code': { min: 1, max: '1', type: [{ code: 'code' }] },
        },
      ),
    );
    expect(toStructureDefinition(schema).differential?.element?.map((e) => e.path)).toEqual([
      'Model',
      'Model.code',
    ]);
    expect(roundtrip(schema)).toEqual(content(schema));
  });
});
