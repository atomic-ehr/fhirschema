import { describe, expect, it } from 'bun:test';
import {
  mergeFHIRSchemaChain,
  resolveFHIRSchemaChain,
  snapshotSchema,
} from '../../src/converter/merge';
import type { FHIRSchema, FHIRSchemaElement } from '../../src/converter/types';
import { buildResolverMap, loadPackageFixtures, packageFixturesAvailable } from '../test-helpers';

// snapshotSchema(schema, { resolve }) = the schema merged with its whole `base` chain.
// It is a plain fold of mergeFHIRSchema: no datatype expansion, `type` stays a reference.

type Elements = Record<string, FHIRSchemaElement>;

function schema(name: string, body: Partial<FHIRSchema> & { elements?: Elements }): FHIRSchema {
  return {
    url: `http://example.org/StructureDefinition/${name}`,
    name,
    type: 'Thing',
    kind: 'resource',
    class: body.base ? 'profile' : 'resource',
    ...(body.base ? { derivation: 'constraint' as const } : {}),
    ...body,
  } as FHIRSchema;
}

function context(...schemas: FHIRSchema[]) {
  const byUrl = new Map(schemas.map((s) => [s.url, s]));
  return { resolve: (ref: string) => byUrl.get(ref) };
}

const BASE = 'http://example.org/StructureDefinition/Thing';
const MID = 'http://example.org/StructureDefinition/Mid';

describe('snapshotSchema: handmade chains', () => {
  const thing = schema('Thing', {
    required: ['code'],
    elements: {
      code: { type: 'code', binding: { strength: 'extensible', valueSet: 'urn:vs:base' } },
      note: { type: 'string', array: true },
      name: { type: 'HumanName', elements: { family: { type: 'string' } } },
      value: { choices: ['valueString', 'valueQuantity'] },
      valueString: { type: 'string', choiceOf: 'value' },
      valueQuantity: { type: 'Quantity', choiceOf: 'value' },
    } as Elements,
  });

  it('inherits elements and keeps the header of the leaf', () => {
    const leaf = schema('Leaf', {
      base: BASE,
      elements: { code: { mustSupport: true } } as Elements,
    });
    const merged = snapshotSchema(leaf, context(thing));

    expect(merged.url).toBe(leaf.url);
    expect(merged.name).toBe('Leaf');
    expect(merged.base).toBe(BASE);
    expect(merged.derivation).toBe('constraint');
    expect(merged.class).toBe('profile');
    expect(Object.keys(merged.elements ?? {})).toEqual(Object.keys(thing.elements ?? {}));
    // Fields of the same element come from both layers.
    expect(merged.elements?.code).toMatchObject({ type: 'code', mustSupport: true });
    expect(merged.elements?.note).toEqual({ type: 'string', array: true });
  });

  it('merges nested elements', () => {
    const leaf = schema('Leaf', {
      base: BASE,
      elements: {
        name: { elements: { family: { mustSupport: true }, given: { max: 1 } } },
      } as Elements,
    });
    const merged = snapshotSchema(leaf, context(thing));
    expect(merged.elements?.name).toMatchObject({
      type: 'HumanName',
      elements: { family: { type: 'string', mustSupport: true }, given: { max: 1 } },
    });
  });

  it('unions required and excluded over the whole chain', () => {
    const mid = schema('Mid', { base: BASE, required: ['note'], excluded: ['name'] });
    const leaf = schema('Leaf', { base: MID, required: ['value'], excluded: ['valueString'] });
    const merged = snapshotSchema(leaf, context(thing, mid));
    expect(new Set(merged.required)).toEqual(new Set(['code', 'note', 'value']));
    expect(new Set(merged.excluded)).toEqual(new Set(['name', 'valueString']));
  });

  it('narrows cardinality: bounds of the derived layer land on the inherited array', () => {
    const mid = schema('Mid', { base: BASE, elements: { note: { min: 1, max: 5 } } as Elements });
    const leaf = schema('Leaf', { base: MID, elements: { note: { max: 2 } } as Elements });
    const merged = snapshotSchema(leaf, context(thing, mid));
    expect(merged.elements?.note).toEqual({ type: 'string', array: true, min: 1, max: 2 });
  });

  it('choice: the derived `choices` list replaces the inherited one', () => {
    const leaf = schema('Leaf', {
      base: BASE,
      elements: {
        value: { choices: ['valueQuantity'] },
        valueQuantity: { mustSupport: true },
      } as Elements,
    });
    const merged = snapshotSchema(leaf, context(thing));
    expect(merged.elements?.value.choices).toEqual(['valueQuantity']);
    expect(merged.elements?.valueQuantity).toEqual({
      type: 'Quantity',
      choiceOf: 'value',
      mustSupport: true,
    });
    // The variant element that is no longer allowed stays in `elements`: `choices` is the gate.
    expect(merged.elements?.valueString).toEqual({ type: 'string', choiceOf: 'value' });
  });

  it('binding: inherited when not restated, replaced as a whole when restated', () => {
    const silent = schema('Silent', {
      base: BASE,
      elements: { code: { mustSupport: true } } as Elements,
    });
    expect(snapshotSchema(silent, context(thing)).elements?.code.binding).toEqual({
      strength: 'extensible',
      valueSet: 'urn:vs:base',
    });

    const strict = schema('Strict', {
      base: BASE,
      elements: {
        code: { binding: { strength: 'required', valueSet: 'urn:vs:leaf' } },
      } as Elements,
    });
    expect(snapshotSchema(strict, context(thing)).elements?.code.binding).toEqual({
      strength: 'required',
      valueSet: 'urn:vs:leaf',
    });
  });

  it('slicing: a derived layer adds a slice next to the inherited ones', () => {
    const slicing = (slices: Record<string, unknown>) => ({
      discriminator: [{ type: 'value', path: '$this' }],
      rules: 'open',
      slices,
    });
    const mid = schema('Mid', {
      base: BASE,
      elements: {
        note: { slicing: slicing({ a: { match: 'a', min: 1 } }) },
      } as unknown as Elements,
    });
    const leaf = schema('Leaf', {
      base: MID,
      elements: {
        note: { slicing: slicing({ b: { match: 'b', max: 1 } }) },
      } as unknown as Elements,
    });
    const merged = snapshotSchema(leaf, context(thing, mid));
    expect(merged.elements?.note.slicing).toEqual({
      discriminator: [{ type: 'value', path: '$this' }],
      rules: 'open',
      slices: { a: { match: 'a', min: 1 }, b: { match: 'b', max: 1 } },
    } as unknown as FHIRSchemaElement['slicing']);
  });

  it('constraint: invariants of every layer are kept, the derived layer wins per key', () => {
    const inv = (human: string) => ({ expression: 'true', human, severity: 'error' });
    const root = schema('Thing', {
      constraint: { 'dom-2': inv('root'), 'dom-3': inv('root') },
      elements: { code: { type: 'code', constraint: { 'ele-1': inv('root') } } } as Elements,
    });
    const mid = schema('Mid', { base: BASE, constraint: { 'mid-1': inv('mid') } });
    const leaf = schema('Leaf', {
      base: MID,
      constraint: { 'dom-3': inv('leaf') },
      elements: { code: { constraint: { 'leaf-1': inv('leaf') } } } as Elements,
    });
    const merged = snapshotSchema(leaf, context(root, mid));
    expect(Object.keys(merged.constraint ?? {})).toEqual(['dom-2', 'dom-3', 'mid-1']);
    expect(merged.constraint?.['dom-3'].human).toBe('leaf');
    expect(Object.keys(merged.elements?.code.constraint ?? {})).toEqual(['ele-1', 'leaf-1']);
  });

  // A derived row for an inherited slice name constrains that slice. translate() gives
  // such a layer no discriminator and an empty match; with `sliceIsConstraining` the flag
  // rides on the slice schema. The merge does not look at the flag: a slice re-declared
  // under an inherited name is merged the same way with or without it.
  for (const flag of [true, undefined]) {
    const label = flag ? 'with sliceIsConstraining' : 'without sliceIsConstraining';
    it(`slicing: a re-declared slice tightens the inherited one (${label})`, () => {
      const mid = schema('Mid', {
        base: BASE,
        elements: {
          note: {
            slicing: {
              discriminator: [{ type: 'value', path: '$this' }],
              rules: 'open',
              slices: { a: { match: 'a', min: 0, schema: { mustSupport: true } } },
            },
          },
        } as unknown as Elements,
      });
      const own = flag ? { sliceIsConstraining: true } : { short: 'no more a' };
      const leaf = schema('Leaf', {
        base: MID,
        elements: {
          note: { slicing: { slices: { a: { match: {}, max: 0, schema: own } } } },
        } as unknown as Elements,
      });
      const slicing = snapshotSchema(leaf, context(thing, mid)).elements?.note.slicing;
      // Inherited: discriminator, rules, the slice's match and min. Tightened: max.
      expect(slicing?.discriminator).toEqual([{ type: 'value', path: '$this' }]);
      expect(slicing?.rules).toBe('open');
      expect(slicing?.slices?.a).toMatchObject({ match: 'a', min: 0, max: 0 });
      // Known limit (docs/converter-status.md, open questions): the slice `schema` is the
      // derived layer's own — the inherited slice schema (`mustSupport` here) is replaced,
      // not merged.
      expect(slicing?.slices?.a.schema).toEqual(own as FHIRSchemaElement);
    });
  }

  it('a schema without base is returned as it is', () => {
    expect(snapshotSchema(thing, context())).toEqual(thing);
  });

  it('does not modify the schemas it reads', () => {
    const leaf = schema('Leaf', {
      base: BASE,
      required: ['note'],
      elements: { code: { max: 1 } } as Elements,
    });
    const before = JSON.stringify([thing, leaf]);
    snapshotSchema(leaf, context(thing));
    expect(JSON.stringify([thing, leaf])).toBe(before);
  });
});

describe('resolveFHIRSchemaChain', () => {
  const thing = schema('Thing', {});
  const mid = schema('Mid', { base: BASE });
  const leaf = schema('Leaf', { base: MID });

  it('returns the chain root first, the schema itself last', () => {
    expect(resolveFHIRSchemaChain(leaf, context(thing, mid)).map((s) => s.name)).toEqual([
      'Thing',
      'Mid',
      'Leaf',
    ]);
  });

  it('accepts a versioned canonical in `base`', () => {
    const v1 = schema('Thing', { version: '1.0.0' });
    const pinned = schema('Pinned', { base: `${BASE}|1.0.0` });
    expect(resolveFHIRSchemaChain(pinned, context(v1)).map((s) => s.name)).toEqual([
      'Thing',
      'Pinned',
    ]);
    // The version of its package is its version when it states none.
    const ofPackage = schema('Thing', { package_name: 'pkg', package_version: '1.0.0' });
    expect(resolveFHIRSchemaChain(pinned, context(ofPackage)).map((s) => s.name)).toEqual([
      'Thing',
      'Pinned',
    ]);
  });

  it('a schema that states no version is not the pinned version of `base`', () => {
    const pinned = schema('Pinned', { base: `${BASE}|1.0.0` });
    expect(() => resolveFHIRSchemaChain(pinned, context(thing))).toThrow(
      `Unable to resolve base: ${BASE}|1.0.0 (the resolver has a schema that states no version)`,
    );
  });

  it('a pinned version of `base` must be the version of the schema', () => {
    const v2 = schema('Thing', { version: '2.0.0' });
    const ok = schema('Pinned', { base: `${BASE}|2.0.0` });
    expect(resolveFHIRSchemaChain(ok, context(v2)).map((s) => s.name)).toEqual(['Thing', 'Pinned']);

    // Another version is never used in its place — also when the resolver hands it out
    // for the pinned reference itself.
    const pinned = schema('Pinned', { base: `${BASE}|1.0.0` });
    const message = `Unable to resolve base: ${BASE}|1.0.0 (the resolver has version 2.0.0)`;
    expect(() => resolveFHIRSchemaChain(pinned, context(v2))).toThrow(message);
    expect(() => resolveFHIRSchemaChain(pinned, { resolve: () => v2 })).toThrow(message);
  });

  it('throws when a base cannot be resolved', () => {
    expect(() => resolveFHIRSchemaChain(leaf, context(thing))).toThrow('Unable to resolve base');
  });

  it('throws on a circular chain', () => {
    const a = schema('A', { base: 'http://example.org/StructureDefinition/B' });
    const b = schema('B', { base: 'http://example.org/StructureDefinition/A' });
    expect(() => resolveFHIRSchemaChain(a, context(a, b))).toThrow('Circular base chain');
    // A resolver that answers with a new object every time: the same url is the same schema.
    const copies = { resolve: (ref: string) => ({ ...(ref === a.url ? a : b) }) };
    expect(() => resolveFHIRSchemaChain(a, copies)).toThrow(
      'Circular base chain detected at http://example.org/StructureDefinition/A',
    );
  });

  it('`maxDepth` is how many bases a schema may have', () => {
    const mid = schema('Mid', { base: BASE });
    const top = schema('Top', { base: MID });
    const known = context(thing, mid);
    expect(resolveFHIRSchemaChain(top, { ...known, maxDepth: 2 }).map((s) => s.name)).toEqual([
      'Thing',
      'Mid',
      'Top',
    ]);
    expect(() => resolveFHIRSchemaChain(top, { ...known, maxDepth: 1 })).toThrow(
      'Base chain depth exceeded maxDepth=1 while resolving http://example.org/StructureDefinition/Top',
    );
  });

  it('mergeFHIRSchemaChain rejects an empty list', () => {
    expect(() => mergeFHIRSchemaChain([])).toThrow('empty schema chain');
  });
});

// Real profiles, from the translate() fixtures (hl7.fhir.r4.core 4.0.1 + hl7.fhir.us.core 5.0.1).
const fixtures =
  packageFixturesAvailable('hl7.fhir.r4.core') && packageFixturesAvailable('hl7.fhir.us.core');

describe.skipIf(!fixtures)('snapshotSchema: US Core profiles', () => {
  const US = 'http://hl7.org/fhir/us/core/StructureDefinition/';
  const map = fixtures
    ? buildResolverMap([
        ...loadPackageFixtures('hl7.fhir.r4.core'),
        ...loadPackageFixtures('hl7.fhir.us.core'),
      ])
    : new Map<string, FHIRSchema>();
  const ctx = { resolve: (ref: string) => map.get(ref) };
  const merged = (name: string) => snapshotSchema(map.get(US + name) as FHIRSchema, ctx);
  const chainOf = (name: string) =>
    resolveFHIRSchemaChain(map.get(US + name) as FHIRSchema, ctx).map((s) => s.name);

  it('us-core-patient: Patient elements plus the profile constraints', () => {
    expect(chainOf('us-core-patient')).toEqual([
      'Resource',
      'DomainResource',
      'Patient',
      'USCorePatientProfile',
    ]);
    const s = merged('us-core-patient');
    expect(s.url).toBe(`${US}us-core-patient`);
    expect(s.type).toBe('Patient');
    expect(new Set(s.required)).toEqual(new Set(['gender', 'identifier', 'name']));
    // type / array from Patient, mustSupport and required children from the profile.
    expect(s.elements?.identifier).toMatchObject({
      type: 'Identifier',
      array: true,
      mustSupport: true,
      required: ['system', 'value'],
    });
    // binding from Patient survives a profile row that only adds mustSupport.
    expect(s.elements?.gender).toMatchObject({
      type: 'code',
      mustSupport: true,
      binding: {
        strength: 'required',
        valueSet: 'http://hl7.org/fhir/ValueSet/administrative-gender',
      },
    });
    // Elements the profile never mentions are inherited (Resource, DomainResource, Patient).
    for (const name of ['id', 'meta', 'text', 'contained', 'active', 'managingOrganization']) {
      expect(s.elements?.[name]).toBeDefined();
    }
    expect(s.elements?.deceased.choices).toEqual(['deceasedBoolean', 'deceasedDateTime']);
  });

  it('us-core-blood-pressure: five layers, required and slices from different layers', () => {
    expect(chainOf('us-core-blood-pressure')).toEqual([
      'Resource',
      'DomainResource',
      'Observation',
      'observation-vitalsigns',
      'USCoreVitalSignsProfile',
      'USCoreBloodPressureProfile',
    ]);
    const s = merged('us-core-blood-pressure');
    // code/status from Observation, category/effective/subject from the vital-signs
    // layers, component (2..*) from the leaf.
    expect(new Set(s.required)).toEqual(
      new Set(['code', 'status', 'category', 'effective', 'subject', 'component']),
    );
    const component = s.elements?.component;
    expect(component).toMatchObject({ type: 'BackboneElement', array: true, min: 2 });
    expect(Object.keys(component?.slicing?.slices ?? {})).toEqual(['systolic', 'diastolic']);
    expect(component?.slicing?.slices?.systolic).toMatchObject({ min: 1, max: 1 });
    // Children of the backbone come from Observation; the leaf only adds slices.
    expect(component?.elements?.code).toBeDefined();
    expect(component?.elements?.dataAbsentReason).toBeDefined();
    // The category slice is declared two layers above the leaf.
    expect(Object.keys(s.elements?.category.slicing?.slices ?? {})).toEqual(['VSCat']);
    expect(s.elements?.code.pattern).toEqual({
      type: 'CodeableConcept',
      value: { coding: [{ system: 'http://loinc.org', code: '85354-9' }] },
    });
  });

  it('us-core-observation-lab: slice on an inherited array, inherited bindings', () => {
    const s = merged('us-core-observation-lab');
    expect(new Set(s.required)).toEqual(new Set(['code', 'status', 'category', 'subject']));
    const category = s.elements?.category;
    expect(category).toMatchObject({ type: 'CodeableConcept', array: true, mustSupport: true });
    expect(category?.slicing?.slices?.Laboratory).toMatchObject({
      min: 1,
      max: 1,
      match: {
        coding: [
          {
            system: 'http://terminology.hl7.org/CodeSystem/observation-category',
            code: 'laboratory',
          },
        ],
      },
    });
    expect(s.elements?.status.binding).toEqual({
      strength: 'required',
      valueSet: 'http://hl7.org/fhir/ValueSet/observation-status',
    });
  });
});
