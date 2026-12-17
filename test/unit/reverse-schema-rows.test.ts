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

// Review of d4ef8d9: what the first fix still left out.
describe('a slice recognised by a value deeper than one step, or by itself', () => {
  it('coding.system: the pattern goes on the element at that path', () => {
    const schema = profile({
      elements: {
        code: {
          type: 'CodeableConcept',
          array: true,
          slicing: {
            rules: 'open',
            discriminator: [{ type: 'value', path: 'coding.system' }],
            slices: { a: { match: { coding: { system: 'urn:a' } }, schema: {} } },
          },
        },
      },
    });
    expect(rowsOf(schema)).toContainEqual({
      path: 'Thing.code.coding.system',
      patternString: 'urn:a',
    });
    expect(back(schema).elements.code.slicing.slices.a.match).toEqual({
      coding: { system: 'urn:a' },
    });
  });

  it('$this: the slice row itself carries the pattern', () => {
    const schema = profile({
      elements: {
        tag: {
          type: 'Coding',
          array: true,
          slicing: {
            rules: 'open',
            discriminator: [{ type: 'value', path: '$this' }],
            slices: { a: { match: { system: 'urn:a' }, schema: {} } },
          },
        },
      },
    });
    const row = rowsOf(schema).find((r) => r.sliceName === 'a');
    expect(row?.patternCoding).toEqual({ system: 'urn:a' });
    expect(back(schema).elements.tag.slicing.slices.a.match).toEqual({ system: 'urn:a' });
  });

  it('a slice that states its value as a whole: the match read from it is not written again', () => {
    const schema = profile({
      elements: {
        telecom: {
          type: 'ContactPoint',
          array: true,
          slicing: {
            rules: 'open',
            discriminator: [{ type: 'value', path: 'use' }],
            slices: {
              a: {
                match: { use: 'home' },
                schema: { fixed: { type: 'ContactPoint', value: { use: 'home' } } },
              },
            },
          },
        },
      },
    });
    const rows = rowsOf(schema);
    expect(rows.find((r) => r.sliceName === 'a')?.fixedContactPoint).toEqual({ use: 'home' });
    expect(rows.some((r) => r.path === 'Thing.telecom.use')).toBe(false);
    expect(back(schema).elements.telecom.slicing.slices.a.match).toEqual({ use: 'home' });
  });

  it('$this on a primitive: the match `{ value }` or the value itself is the pattern', () => {
    const sliced = (match: unknown) =>
      profile({
        elements: {
          kind: {
            type: 'code',
            array: true,
            slicing: {
              rules: 'open',
              discriminator: [{ type: 'value', path: '$this' }],
              slices: { a: { match, schema: {} } },
            },
          },
        },
      });
    for (const match of [{ value: 'x' }, 'x']) {
      expect(rowsOf(sliced(match)).find((r) => r.sliceName === 'a')?.patternCode).toBe('x');
    }
    // Back from the rows, the match of a primitive is the value itself (FHIR-102).
    expect(back(sliced({ value: 'x' })).elements.kind.slicing.slices.a.match).toBe('x');
  });

  it('a match on url of an Attachment is not a patternUri of the Attachment', () => {
    const sliced = (discriminator?: unknown[]) =>
      profile({
        elements: {
          content: {
            type: 'Attachment',
            array: true,
            slicing: {
              rules: 'open',
              ...(discriminator ? { discriminator } : {}),
              slices: { a: { match: { url: 'http://x' }, schema: {} } },
            },
          },
        },
      });
    const withPath = rowsOf(sliced([{ type: 'value', path: 'url' }]));
    expect(withPath.find((r) => r.sliceName === 'a')?.patternUri).toBeUndefined();
    expect(withPath).toContainEqual({ path: 'Thing.content.url', patternString: 'http://x' });
    const without = rowsOf(sliced());
    expect(without.find((r) => r.sliceName === 'a')?.patternUri).toBeUndefined();
    expect(without.some((r) => r.path === 'Thing.content.url')).toBe(false);
  });
});

describe('an extension slot that does not name its type', () => {
  it('the slice row is an Extension with the profile of its schema', () => {
    const schema = definition({
      elements: {
        extension: {
          array: true,
          slicing: {
            rules: 'open',
            discriminator: [{ type: 'value', path: 'url' }],
            slices: { a: { match: { url: 'http://x' }, schema: { url: 'http://x' } } },
          },
        },
      },
    });
    const row = rowsOf(schema).find((r) => r.sliceName === 'a');
    expect(row?.type).toEqual([{ code: 'Extension', profile: ['http://x'] }]);
  });
});

describe('a variant of a choice that only requires a child', () => {
  it('valueQuantity required value, no elements: a `min 1` row under the variant', () => {
    const schema = profile({
      type: 'Observation',
      base: 'http://hl7.org/fhir/StructureDefinition/Observation',
      elements: {
        value: { choices: ['valueQuantity'] },
        valueQuantity: { type: 'Quantity', choiceOf: 'value', required: ['value'] },
      },
    });
    expect(rowsOf(schema)).toContainEqual({ path: 'Observation.valueQuantity.value', min: 1 });
    expect(back(schema).elements.valueQuantity.required).toEqual(['value']);
  });
});
