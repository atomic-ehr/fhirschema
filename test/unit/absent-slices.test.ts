import { describe, expect, it } from 'bun:test';
import type { FHIRSchema, StructureDefinition } from '../../src/converter/types';
import { translate, type ValidateSettings, validate, fromSchemas } from '../../src/index';
import { buildResolverMap, loadPackageFixtures, packageFixturesAvailable } from '../test-helpers';

// A slice that needs at least one item (`Observation.category:lab`, min 1) is short of it
// when the array is not in the data at all — not only when the array is there without
// the item. The element itself may be optional. DESIGN.md §10.

const P = 'http://example.org/StructureDefinition/p';
const Q = 'http://example.org/StructureDefinition/q';
const STYLE = 'http://hl7.org/fhir/StructureDefinition/rendering-style';

type Row = Record<string, unknown>;
const profile = (type: string, rows: Row[], more: Row = {}): FHIRSchema =>
  translate({
    resourceType: 'StructureDefinition',
    url: P,
    name: 'P',
    status: 'active',
    kind: 'resource',
    abstract: false,
    type,
    baseDefinition: `http://hl7.org/fhir/StructureDefinition/${type}`,
    derivation: 'constraint',
    differential: { element: [{ id: type, path: type }, ...rows] },
    ...more,
  } as unknown as StructureDefinition);
const row = (id: string, more: Row = {}): Row => ({
  id,
  path: id.replace(/:[^.]+/g, ''),
  ...more,
});
const sliced = (id: string, discriminator: Row, rules = 'open'): Row =>
  row(id, { slicing: { discriminator: [discriminator], rules } });

const LAB = { coding: [{ system: 'http://example.org/cat', code: 'lab' }] };
const category: Row[] = [
  sliced('Observation.category', { type: 'pattern', path: '$this' }),
  row('Observation.category:lab', { sliceName: 'lab', min: 1, patternCodeableConcept: LAB }),
];
const observation = (more: Row = {}) => ({
  resourceType: 'Observation',
  meta: { profile: [P] },
  status: 'final',
  code: { text: 'x' },
  ...more,
});
const patient = (more: Row = {}) => ({ resourceType: 'Patient', meta: { profile: [P] }, ...more });

const R4 = 'hl7.fhir.r4.core';
describe.skipIf(!packageFixturesAvailable(R4))('a required slice of an absent array', () => {
  // (bun runs the body of a skipped describe too: no fixtures, nothing to load)
  const core = packageFixturesAvailable(R4) ? loadPackageFixtures(R4) : [];
  const run = async (schemas: FHIRSchema[], data: unknown, settings?: ValidateSettings) => {
    const map = buildResolverMap([...core, ...schemas]);
    const result = await validate(
      { resolve: fromSchemas((ref) => map.get(ref)), ...(settings ? { settings } : {}) },
      [],
      data,
      { fhirpath: false },
    );
    return {
      result,
      issues: result.issues.map((i) => `${i.code} ${i.severity} ${i.path.join('.')}`),
    };
  };

  it('the array is not there: the slice is short of its minimum', async () => {
    const { result, issues } = await run([profile('Observation', category)], observation());
    expect(issues).toEqual(['fs902 error category']);
    expect(result.issues[0]).toMatchObject({
      code: 'fs902',
      path: ['category'],
      rule: { rule: 'slicing', schema: P, path: 'category', key: 'lab' },
      expected: { slice: 'lab', min: 1 },
      got: 0,
    });
  });

  it('says the same as for an array that is there without the item', async () => {
    const schemas = [profile('Observation', category)];
    const absent = await run(schemas, observation());
    const without = await run(schemas, observation({ category: [{ text: 'other' }] }));
    expect(without.issues).toEqual(absent.issues);
    expect(without.result.issues[0]?.rule).toEqual(absent.result.issues[0]?.rule);
    expect((await run(schemas, observation({ category: [LAB] }))).issues).toEqual([]);
  });

  it('a slice with no minimum, or min 0, asks for nothing', async () => {
    const optional = [
      category[0] as Row,
      row('Observation.category:lab', { sliceName: 'lab', min: 0, patternCodeableConcept: LAB }),
      row('Observation.category:other', {
        sliceName: 'other',
        patternCodeableConcept: { coding: [{ system: 'http://example.org/cat', code: 'x' }] },
      }),
    ];
    expect((await run([profile('Observation', optional)], observation())).issues).toEqual([]);
  });

  it('every required slice of the array is reported, each by its own address', async () => {
    const two = [
      ...category,
      row('Observation.category:exam', {
        sliceName: 'exam',
        min: 2,
        patternCodeableConcept: { coding: [{ system: 'http://example.org/cat', code: 'exam' }] },
      }),
    ];
    const { result } = await run([profile('Observation', two)], observation());
    expect(result.issues.map((i) => [i.rule?.key, i.expected, i.got])).toEqual([
      ['lab', { slice: 'lab', min: 1 }, 0],
      ['exam', { slice: 'exam', min: 2 }, 0],
    ]);
  });

  it('the element is required too: both rules are broken, as the reference validator says', async () => {
    const required = [{ ...(category[0] as Row), min: 1 }, category[1] as Row];
    const { issues } = await run([profile('Observation', required)], observation());
    expect(issues).toEqual(['fs301 error category', 'fs902 error category']);
  });

  describe('where the slice is required', () => {
    const coding: Row[] = [
      sliced('Observation.code.coding', { type: 'pattern', path: '$this' }),
      row('Observation.code.coding:loinc', {
        sliceName: 'loinc',
        min: 1,
        patternCoding: { system: 'http://loinc.org', code: '1-1' },
      }),
    ];

    it('inside an object that is there', async () => {
      const { issues } = await run([profile('Observation', coding)], observation());
      expect(issues).toEqual(['fs902 error code.coding']);
    });

    it('not inside an object that is absent', async () => {
      // `component` is optional and absent: nothing is required of its `code.coding`.
      const inComponent = coding.map((r) => ({
        ...r,
        id: (r.id as string).replace('Observation.code', 'Observation.component.code'),
        path: (r.path as string).replace('Observation.code', 'Observation.component.code'),
      }));
      const schemas = [profile('Observation', inComponent)];
      expect((await run(schemas, observation())).issues).toEqual([]);
      // …and of each component that is there.
      const data = observation({
        component: [
          { code: { text: 'a' } },
          { code: { coding: [{ system: 'http://loinc.org', code: '1-1' }] } },
        ],
      });
      expect((await run(schemas, data)).issues).toEqual(['fs902 error component.0.code.coding']);
    });

    it('in a resource inside a Bundle', async () => {
      const bundle = {
        resourceType: 'Bundle',
        type: 'collection',
        entry: [
          { fullUrl: 'urn:uuid:8d1cd5b2-9b5c-4d04-a3a6-3ba8ba3b7fd1', resource: observation() },
        ],
      };
      expect((await run([profile('Observation', category)], bundle)).issues).toEqual([
        'fs902 error entry.0.resource.category',
      ]);
    });
  });

  describe('extensions', () => {
    const must = (element: string): Row[] => [
      sliced(`${element}.extension`, { type: 'value', path: 'url' }),
      row(`${element}.extension:style`, {
        sliceName: 'style',
        min: 1,
        type: [{ code: 'Extension', profile: [STYLE] }],
      }),
    ];
    const style = { url: STYLE, valueString: 'color: red' };

    it('a required extension of a resource with no `extension`', async () => {
      const schemas = [profile('Patient', must('Patient'))];
      expect((await run(schemas, patient())).issues).toEqual(['fs902 error extension']);
      expect((await run(schemas, patient({ extension: [style] }))).issues).toEqual([]);
    });

    it('a required extension of a primitive: the value is there, `_field` is not', async () => {
      const schemas = [profile('Patient', must('Patient.birthDate'))];
      expect((await run(schemas, patient({ birthDate: '2020-01-01' }))).issues).toEqual([
        'fs902 error _birthDate.extension',
      ]);
      // `_field` is there without `extension`
      const idOnly = patient({ birthDate: '2020-01-01', _birthDate: { id: 'a' } });
      expect((await run(schemas, idOnly)).issues).toEqual(['fs902 error _birthDate.extension']);
      const ok = patient({ birthDate: '2020-01-01', _birthDate: { extension: [style] } });
      expect((await run(schemas, ok)).issues).toEqual([]);
      // The element is absent: nothing is required of it.
      expect((await run(schemas, patient())).issues).toEqual([]);
    });
  });

  describe('what does not make a slice required', () => {
    it('an element another profile forbids', async () => {
      const forbids = profile('Observation', [row('Observation.category', { max: '0' })], {
        url: Q,
        name: 'Q',
        baseDefinition: P,
      });
      const data = { ...observation(), meta: { profile: [Q] } };
      expect((await run([profile('Observation', category), forbids], data)).issues).toEqual([]);
    });

    it('the rule switched off: nothing is reported, and the result lists it', async () => {
      const skip = [{ rule: 'slicing' as const, schema: P, path: 'category', key: 'lab' }];
      const { result, issues } = await run([profile('Observation', category)], observation(), {
        skip,
      });
      expect(issues).toEqual([]);
      expect(result.notChecked).toEqual([{ ...skip[0], count: 1 }]);
    });

    it('a level set for the rule is kept', async () => {
      const severity = [{ rule: 'slicing' as const, schema: P, level: 'warning' as const }];
      const { result, issues } = await run([profile('Observation', category)], observation(), {
        severity,
      });
      expect(issues).toEqual(['fs902 warning category']);
      expect(result.valid).toBe(true);
    });
  });

  // Schemas written by hand: translate() does not keep `min: 0`, and never puts a slicing
  // block on a variant of a choice.
  describe('hand-written schemas', () => {
    const handWritten = (elements: Record<string, unknown>) =>
      ({
        url: P,
        name: 'P',
        type: 'Observation',
        kind: 'resource',
        class: 'profile',
        derivation: 'constraint',
        base: 'http://hl7.org/fhir/StructureDefinition/Observation',
        elements,
      }) as unknown as FHIRSchema;

    it('`min: 0` stated on a slice asks for nothing', async () => {
      const schema = handWritten({
        category: { slicing: { slices: { lab: { match: LAB, min: 0 } } } },
      });
      expect((await run([schema], observation())).issues).toEqual([]);
    });

    it('a variant of a choice is absent whenever another one is chosen', async () => {
      const schema = handWritten({
        valueCodeableConcept: {
          choiceOf: 'value',
          slicing: { slices: { a: { match: { text: 'a' }, min: 1 } } },
        },
      });
      expect((await run([schema], observation({ valueString: 'x' }))).issues).toEqual([]);
      expect((await run([schema], observation())).issues).toEqual([]);
    });
  });

  it('a slice the validator cannot recognise is still short when there are no items', async () => {
    // Told apart by `exists`: with items around nobody can say which slice an item is in,
    // and the count is not checked. With no items there is nothing to tell apart.
    const byExists = [
      sliced('Observation.category', { type: 'exists', path: 'text' }),
      row('Observation.category:named', { sliceName: 'named', min: 1 }),
      row('Observation.category:named.text', { min: 1 }),
    ];
    const schemas = [profile('Observation', byExists)];
    expect((await run(schemas, observation())).issues).toEqual(['fs902 error category']);
    const present = await run(schemas, observation({ category: [{ text: 'a' }] }));
    expect(present.issues).toEqual([]);
    expect(present.result.notChecked).toEqual([
      { rule: 'slicing', schema: P, path: 'category', key: 'named', count: 1 },
    ]);
  });
});

const US = 'hl7.fhir.us.core';
describe.skipIf(![R4, US].every(packageFixturesAvailable))('on US Core', () => {
  const map = buildResolverMap(
    [R4, US].every(packageFixturesAvailable)
      ? [...loadPackageFixtures(R4), ...loadPackageFixtures(US)]
      : [],
  );
  const BMI = 'http://hl7.org/fhir/us/core/StructureDefinition/us-core-bmi';
  const VITALS = 'http://hl7.org/fhir/us/core/StructureDefinition/us-core-vital-signs';

  it('us-core-bmi without `category`: the required slice VSCat', async () => {
    const data = {
      resourceType: 'Observation',
      meta: { profile: [BMI] },
      status: 'final',
      code: { coding: [{ system: 'http://loinc.org', code: '39156-5' }] },
      subject: { reference: 'Patient/1' },
      effectiveDateTime: '2020-01-01',
      valueQuantity: {
        value: 20,
        unit: 'kg/m2',
        system: 'http://unitsofmeasure.org',
        code: 'kg/m2',
      },
    };
    const result = await validate({ resolve: fromSchemas((ref) => map.get(ref)) }, [], data, {
      fhirpath: false,
    });
    // `category` itself is required too (fs301, by a rule of another schema).
    expect(result.issues.map((i) => `${i.code} ${i.path.join('.')}`)).toEqual([
      'fs301 category',
      'fs902 category',
    ]);
    expect(result.issues[1]?.rule).toEqual({
      rule: 'slicing',
      schema: VITALS,
      path: 'category',
      key: 'VSCat',
    });
  });
});
