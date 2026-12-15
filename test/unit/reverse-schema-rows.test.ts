// FHIR-99: what the reverse converter used to lose, and gets back now. Each case is a
// schema → StructureDefinition (the rows it must write) → schema (what comes back).

import { describe, expect, it } from 'bun:test';
import { toStructureDefinition, translate } from '../../src/converter';
import type { FHIRSchema, StructureDefinition } from '../../src/converter/types';

const profile = (fields: Record<string, unknown>): FHIRSchema =>
  ({
    url: 'http://x/P',
    name: 'P',
    type: 'Thing',
    kind: 'resource',
    derivation: 'constraint',
    base: 'http://x/Thing',
    ...fields,
  }) as unknown as FHIRSchema;

const definition = (fields: Record<string, unknown>): FHIRSchema =>
  ({
    url: 'http://x/Thing',
    name: 'Thing',
    type: 'Thing',
    kind: 'resource',
    class: 'resource',
    derivation: 'specialization',
    base: 'http://hl7.org/fhir/StructureDefinition/DomainResource',
    ...fields,
  }) as unknown as FHIRSchema;

const rowsOf = (schema: FHIRSchema) =>
  (toStructureDefinition(schema, { mode: 'all' } as never).differential?.element ?? []).map(
    ({ id: _id, ...row }) => row,
  );

// biome-ignore lint/suspicious/noExplicitAny: the shape read back is checked field by field
type Loose = Record<string, any>;

const back = (schema: FHIRSchema): Loose =>
  translate(
    toStructureDefinition(schema, { mode: 'all' } as never) as StructureDefinition,
    {
      mode: 'all',
    } as never,
  ) as unknown as Loose;

describe('a required name with no element of its own', () => {
  it('at the root: a `min 1` row, and the name is required again', () => {
    const schema = profile({ required: ['code'] });
    expect(rowsOf(schema)).toContainEqual({ path: 'Thing.code', min: 1 });
    expect(back(schema).required).toEqual(['code']);
  });

  it('inside an element that has no elements of its own', () => {
    const schema = definition({
      elements: { node: { type: 'BackboneElement', array: true, required: ['name'] } },
    });
    expect(rowsOf(schema)).toContainEqual({ path: 'Thing.node.name', min: 1 });
    expect(back(schema).elements.node.required).toEqual(['name']);
  });

  it('a name that is excluded gets no `min 1` row', () => {
    const schema = profile({ required: ['code'], excluded: ['code'] });
    expect(rowsOf(schema)).not.toContainEqual({ path: 'Thing.code', min: 1 });
  });
});

describe('rules under a variant of a choice', () => {
  it('a limit on valueQuantity.value is a row of its own and comes back', () => {
    const schema = profile({
      type: 'Observation',
      base: 'http://hl7.org/fhir/StructureDefinition/Observation',
      elements: {
        value: { choices: ['valueQuantity'] },
        valueQuantity: {
          type: 'Quantity',
          choiceOf: 'value',
          elements: { value: { maxValueDecimal: 5 } },
        },
      },
    });
    expect(rowsOf(schema)).toContainEqual({
      path: 'Observation.valueQuantity.value',
      maxValueDecimal: 5,
    });
    expect(back(schema).elements.valueQuantity.elements.value.maxValueDecimal).toBe(5);
  });
});

describe('a slice', () => {
  const sliced = (slicing: Record<string, unknown>) =>
    profile({ elements: { item: { array: true, slicing } } });

  it('recognised by a value: the match is a pattern on the child the discriminator names', () => {
    const schema = sliced({
      rules: 'open',
      discriminator: [{ type: 'value', path: 'system' }],
      slices: { a: { match: { system: 'urn:a' }, min: 1, schema: { required: ['code'] } } },
    });
    const rows = rowsOf(schema);
    expect(rows).toContainEqual({ path: 'Thing.item.system', patternString: 'urn:a' });
    expect(rows).toContainEqual({ path: 'Thing.item.code', min: 1 });
    const slice = back(schema).elements.item.slicing.slices.a;
    expect(slice.match).toEqual({ system: 'urn:a' });
    expect(slice.schema.required).toEqual(['code']);
  });

  it('a slice that states the child itself keeps its own value', () => {
    const schema = sliced({
      rules: 'open',
      discriminator: [{ type: 'value', path: 'system' }],
      slices: {
        a: {
          match: { system: 'urn:a' },
          schema: { elements: { system: { fixed: { type: 'string', value: 'urn:a' } } } },
        },
      },
    });
    const rows = rowsOf(schema).filter((r) => r.path === 'Thing.item.system');
    expect(rows).toEqual([{ path: 'Thing.item.system', fixedString: 'urn:a' }]);
  });

  it('without a discriminator the match is not written: a StructureDefinition cannot say it', () => {
    const schema = sliced({
      rules: 'open',
      slices: { a: { match: { system: 'urn:a' }, schema: { required: ['code'] } } },
    });
    const rows = rowsOf(schema);
    expect(rows.some((r) => r.path === 'Thing.item.system')).toBe(false);
    expect(rows).toContainEqual({ path: 'Thing.item.code', min: 1 });
  });
});

describe('an extension slice that names its extension', () => {
  it('the url of its schema is the profile of the slice row, and the slice is that url again', () => {
    const schema = definition({
      elements: {
        extension: {
          type: 'Extension',
          array: true,
          slicing: {
            rules: 'open',
            slices: { byUrl: { match: {}, min: 1, schema: { url: 'http://test/a' } } },
          },
        },
      },
    });
    const row = rowsOf(schema).find((r) => r.sliceName === 'byUrl');
    expect(row?.type).toEqual([{ code: 'Extension', profile: ['http://test/a'] }]);
    expect(back(schema).elements.extension.slices.byUrl.url).toBe('http://test/a');
  });

  it('another slice does not take that profile', () => {
    const schema = definition({
      elements: {
        extension: {
          type: 'Extension',
          array: true,
          slicing: {
            rules: 'open',
            slices: {
              a: { match: {}, schema: { url: 'http://test/a' } },
              b: { match: {}, schema: {} },
            },
          },
        },
      },
    });
    const row = rowsOf(schema).find((r) => r.sliceName === 'b');
    expect(row?.type).toEqual([{ code: 'Extension' }]);
  });
});
