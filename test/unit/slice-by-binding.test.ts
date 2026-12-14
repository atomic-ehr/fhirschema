import { describe, expect, it } from 'bun:test';
import type { FHIRSchema } from '../../src/converter/types';
import { validate, fromSchemas } from '../../src/index';

// A slicing with two discriminators, where a slice states a fixed value for one of them
// and only a required binding for the other. Whether an item is in the slice depends on
// the value set, so the fixed value alone does not put it there: the slice is not
// recognised, its rules are not applied, and the result lists it as not checked.
// (fhir-test-cases `patient-au-5`: an identifier with the Medicare system but a type
// coding of another code system got the rules of the Medicare slice.) DESIGN.md §10.1.

const H = 'http://hl7.org/fhir/StructureDefinition/';
const P = 'http://test/P';

const registry = (identifier: unknown): Record<string, FHIRSchema> => {
  const list = [
    {
      url: 'http://test/Thing',
      name: 'Thing',
      type: 'Thing',
      kind: 'resource',
      elements: {
        resourceType: { type: 'code' },
        meta: { elements: { profile: { type: 'canonical', array: true } } },
        identifier: {
          array: true,
          elements: {
            system: { type: 'uri' },
            value: { type: 'string' },
            kind: { elements: { code: { type: 'code' }, text: { type: 'string' } } },
          },
        },
      },
    },
    {
      url: P,
      name: 'P',
      type: 'Thing',
      kind: 'resource',
      base: 'http://test/Thing',
      derivation: 'constraint',
      elements: { identifier },
    },
    ...['code', 'string', 'canonical', 'uri'].map((name) => ({
      url: `${H}${name}`,
      name,
      type: name,
      kind: 'primitive-type',
    })),
  ] as unknown as FHIRSchema[];
  const out: Record<string, FHIRSchema> = {};
  for (const schema of list) {
    out[schema.url as string] = schema;
    out[schema.name as string] = schema;
  }
  return out;
};

async function run(identifier: unknown, items: unknown[]) {
  const schemas = registry(identifier);
  const result = await validate(
    { resolve: fromSchemas((ref) => schemas[ref]) },
    [],
    { resourceType: 'Thing', meta: { profile: [P] }, identifier: items },
    { fhirpath: false },
  );
  return {
    issues: result.issues.map((i) => `${i.code} ${i.path.join('.')}`),
    notChecked: (result.notChecked ?? [])
      .filter((n) => n.rule === 'slicing')
      .map((n) => `${n.path ?? ''} ${n.key ?? ''}`),
  };
}

const MEDICARE = 'http://test/medicare';
const bound = { binding: { strength: 'required', valueSet: 'http://test/ValueSet/kinds' } };
const sliced = (
  discriminator: Array<{ type: string; path: string }>,
  kind: Record<string, unknown>,
  more: Record<string, unknown> = {},
) => ({
  slicing: {
    discriminator,
    rules: 'open',
    slices: {
      medicare: {
        match: { system: MEDICARE },
        min: 1,
        max: 1,
        schema: {
          elements: {
            system: { fixed: { type: 'uri', value: MEDICARE } },
            kind: { ...kind, elements: { text: { fixed: { type: 'string', value: 'Medicare' } } } },
          },
          required: ['value'],
        },
        ...more,
      },
    },
  },
});
const BOTH = [
  { type: 'value', path: 'system' },
  { type: 'value', path: 'kind' },
];
const item = { system: MEDICARE, kind: { code: 'other', text: 'Something else' } };

describe('a slice told apart by a required binding', () => {
  it('is not recognised by the fixed value of the other discriminator', async () => {
    const r = await run(sliced(BOTH, bound), [item]);
    // Neither the fixed `kind.text` of the slice nor its required `value`, nor "found 0".
    expect(r).toEqual({ issues: [], notChecked: ['identifier medicare'] });
  });

  it('its cardinality is not checked either', async () => {
    const r = await run(sliced(BOTH, bound), [item, item]);
    expect(r).toEqual({ issues: [], notChecked: ['identifier medicare'] });
  });

  it('closed slicing does not reject an item that may belong to it', async () => {
    const closed = sliced(BOTH, bound);
    (closed.slicing as { rules: string }).rules = 'closed';
    const r = await run(closed, [{ system: 'http://test/other', value: '1' }]);
    expect(r.issues).toEqual([]);
  });

  it('the discriminator at `$this`: the slice itself carries the binding', async () => {
    const profile = {
      slicing: {
        discriminator: [
          { type: 'value', path: 'system' },
          { type: 'pattern', path: '$this' },
        ],
        rules: 'open',
        slices: {
          medicare: {
            match: { system: MEDICARE },
            min: 1,
            schema: { ...bound, elements: { system: { fixed: { type: 'uri', value: MEDICARE } } } },
          },
        },
      },
    };
    const r = await run(profile, [{ system: 'http://test/other' }]);
    expect(r).toEqual({ issues: [], notChecked: ['identifier medicare'] });
  });
});

describe('a slice whose discriminators all have a value is recognised as before', () => {
  it('one discriminator, the binding is on another element', async () => {
    const r = await run(sliced([{ type: 'value', path: 'system' }], bound), [item]);
    expect(r.issues).toEqual(['fs301 identifier.0.value', 'fs206 identifier.0.kind.text']);
    expect(r.notChecked).toEqual([]);
  });

  it('two discriminators, the second element has no binding', async () => {
    const r = await run(sliced(BOTH, {}), [item]);
    expect(r.issues).toEqual(['fs301 identifier.0.value', 'fs206 identifier.0.kind.text']);
  });

  it('a binding that is not required decides nothing', async () => {
    const extensible = {
      binding: { strength: 'extensible', valueSet: 'http://test/ValueSet/kinds' },
    };
    const r = await run(sliced(BOTH, extensible), [item]);
    expect(r.issues).toEqual(['fs301 identifier.0.value', 'fs206 identifier.0.kind.text']);
  });

  it('a fixed value next to the binding is what tells the slice apart', async () => {
    const withValue = sliced(BOTH, {
      ...bound,
      fixed: { type: 'BackboneElement', value: { code: 'mc' } },
    });
    const slice = (withValue.slicing.slices as Record<string, { match: unknown }>).medicare;
    if (slice) slice.match = { system: MEDICARE, kind: { code: 'mc' } };
    expect((await run(withValue, [item])).issues).toEqual(['fs902 identifier']);
  });
});
