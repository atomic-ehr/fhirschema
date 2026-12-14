import { describe, expect, it } from 'bun:test';
import type { FHIRSchema } from '../../src/converter/types';
import { validate, fromSchemas } from '../../src/index';

// Two things about slices the discriminator of which is not a fixed / pattern value:
//   - a slot that holds a resource, sliced by `type`: the slice is recognised by the
//     resource type its schema names;
//   - a slice the validator cannot recognise at all (`profile`, `exists`, `resolve()`, no
//     discriminator in the chain): its cardinality is not checked — no item is ever
//     counted for it, so "found 0" would blame correct data — and the result lists it in
//     `notChecked`.
// DESIGN.md §10.1.

const H = 'http://hl7.org/fhir/StructureDefinition/';
const P = 'http://test/P';

const schemas = (entry: unknown): Record<string, FHIRSchema> => {
  const list = [
    {
      url: 'http://test/Box',
      name: 'Box',
      type: 'Box',
      kind: 'resource',
      elements: {
        resourceType: { type: 'code' },
        meta: { elements: { profile: { type: 'canonical', array: true } } },
        entry: {
          array: true,
          elements: { resource: { type: 'Resource' }, note: { type: 'string' } },
        },
        ref: { array: true, elements: { reference: { type: 'string' } } },
      },
    },
    {
      url: P,
      name: 'P',
      type: 'Box',
      kind: 'resource',
      base: 'http://test/Box',
      ...(entry as object),
    },
    { url: `${H}Resource`, name: 'Resource', type: 'Resource', kind: 'resource', abstract: true },
    ...['Patient', 'Observation'].map((name) => ({
      url: `${H}${name}`,
      name,
      type: name,
      kind: 'resource',
      base: `${H}Resource`,
      derivation: 'specialization',
      elements: { resourceType: { type: 'code' }, id: { type: 'string' } },
    })),
    ...['code', 'string', 'canonical'].map((name) => ({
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

async function run(profile: unknown, data: Record<string, unknown>) {
  const registry = schemas(profile);
  const result = await validate(
    { resolve: fromSchemas((ref) => registry[ref]) },
    [],
    { resourceType: 'Box', meta: { profile: [P] }, ...data },
    { fhirpath: false },
  );
  return {
    issues: result.issues.map((i) => `${i.code} ${i.path.join('.')} ${i.rule.key ?? ''}`.trim()),
    notChecked: (result.notChecked ?? []).map((n) => `${n.rule} ${n.path ?? ''} ${n.key ?? ''}`),
  };
}

const resource = (resourceType: string, id = '1') => ({ resource: { resourceType, id } });
const slice = (type: string, more: Record<string, unknown> = {}) => ({
  match: {},
  schema: { elements: { resource: { type } } },
  ...more,
});

describe('a resource slot sliced by type', () => {
  const byType = (slices: Record<string, unknown>, rules = 'open') => ({
    elements: {
      entry: { slicing: { discriminator: [{ type: 'type', path: 'resource' }], rules, slices } },
    },
  });
  const profile = byType({
    patient: slice('Patient', { min: 1, max: 1 }),
    observations: slice('Observation'),
  });

  it('the required slice is found by the resource type of the item', async () => {
    const r = await run(profile, { entry: [resource('Observation'), resource('Patient')] });
    expect(r).toEqual({ issues: [], notChecked: [] });
  });

  it('… and missed when no item has that type', async () => {
    const r = await run(profile, { entry: [resource('Observation')] });
    expect(r.issues).toEqual(['fs902 entry patient']);
  });

  it('its maximum counts only the items of that type', async () => {
    const r = await run(profile, {
      entry: [resource('Patient', '1'), resource('Patient', '2'), resource('Observation')],
    });
    expect(r.issues).toEqual(['fs902 entry patient']);
  });

  it('closed slicing rejects a resource of a type no slice names', async () => {
    const closed = byType({ patient: slice('Patient', { min: 1 }) }, 'closed');
    const r = await run(closed, { entry: [resource('Patient'), resource('Observation')] });
    expect(r.issues).toEqual(['fs901 entry.1']);
  });

  it('two slices of the same type are not told apart by type: neither is checked', async () => {
    const twins = byType({
      first: slice('Observation', { min: 1 }),
      second: slice('Observation', { min: 1 }),
    });
    const r = await run(twins, { entry: [resource('Patient')] });
    expect(r.issues).toEqual([]);
    expect(r.notChecked).toEqual(['slicing entry first', 'slicing entry second']);
  });

  it('with a second discriminator next to `type` the type alone decides nothing', async () => {
    const two = {
      elements: {
        entry: {
          slicing: {
            discriminator: [
              { type: 'type', path: 'resource' },
              { type: 'value', path: 'resource.ofType(Observation).code' },
            ],
            rules: 'open',
            slices: { patient: slice('Patient', { min: 1 }) },
          },
        },
      },
    };
    const r = await run(two, { entry: [resource('Observation')] });
    expect(r.issues).toEqual([]);
    expect(r.notChecked).toEqual(['slicing entry patient']);
  });
});

describe('a slice the validator cannot recognise', () => {
  const unrecognisable = (discriminator: unknown, rules = 'open') => ({
    elements: {
      ref: {
        slicing: {
          ...(discriminator ? { discriminator } : {}),
          rules,
          slices: { special: { match: {}, min: 1, max: 1, schema: {} } },
        },
      },
    },
  });
  const data = { ref: [{ reference: 'Patient/1' }] };

  for (const [label, discriminator] of [
    ['discriminated by profile', [{ type: 'profile', path: 'resolve()' }]],
    ['discriminated by exists', [{ type: 'exists', path: 'reference' }]],
    ['with no discriminator anywhere', undefined],
  ] as const) {
    it(`${label}: its minimum is not reported, and the result says it was not checked`, async () => {
      const r = await run(unrecognisable(discriminator), data);
      expect(r.issues).toEqual([]);
      expect(r.notChecked).toEqual(['slicing ref special']);
    });
  }

  it('closed slicing does not reject an item that may belong to it', async () => {
    const r = await run(unrecognisable([{ type: 'profile', path: 'resolve()' }], 'closed'), data);
    expect(r.issues).toEqual([]);
  });

  it('a slice with a match next to it is still checked', async () => {
    const profile = {
      elements: {
        ref: {
          slicing: {
            discriminator: [{ type: 'value', path: 'reference' }],
            rules: 'open',
            slices: {
              known: { match: { reference: 'Patient/9' }, min: 1 },
              unknown: { match: {}, min: 1, schema: {} },
            },
          },
        },
      },
    };
    const r = await run(profile, data);
    expect(r.issues).toEqual(['fs902 ref known']);
    expect(r.notChecked).toEqual(['slicing ref unknown']);
  });
});

describe('an extension slice with no match keeps its url conventions', () => {
  const profile = {
    elements: {
      extension: {
        type: 'Extension',
        array: true,
        slicing: {
          slices: {
            byUrl: { match: {}, min: 1, schema: { url: 'http://test/a' } },
            byName: { match: {}, max: 0, schema: {} },
          },
        },
      },
    },
  };
  const extension = (...urls: string[]) => ({ extension: urls.map((url) => ({ url })) });

  it('it is recognised by the url of its schema, or by its name', async () => {
    const registry = schemas(profile);
    registry.Extension = {
      url: `${H}Extension`,
      name: 'Extension',
      type: 'Extension',
      kind: 'complex-type',
      elements: { url: { type: 'string' } },
    } as unknown as FHIRSchema;
    (
      registry['http://test/Box'] as unknown as { elements: Record<string, unknown> }
    ).elements.extension = { type: 'Extension', array: true };
    const check = async (data: Record<string, unknown>) =>
      (
        await validate(
          { resolve: fromSchemas((ref) => registry[ref]) },
          [],
          { resourceType: 'Box', meta: { profile: [P] }, ...data },
          { fhirpath: false },
        )
      ).issues
        .filter((i) => i.severity === 'error')
        .map((i) => `${i.code} ${i.path.join('.')} ${i.rule.key ?? ''}`.trim());
    expect(await check(extension('http://test/a'))).toEqual([]);
    expect(await check(extension('http://test/z'))).toEqual(['fs902 extension byUrl']);
    expect(await check(extension('http://test/a', 'byName'))).toEqual(['fs902 extension byName']);
  });
});
