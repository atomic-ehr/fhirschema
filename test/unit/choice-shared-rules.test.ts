import { describe, expect, it } from 'bun:test';
import type { FHIRSchema, StructureDefinition } from '../../src/converter/types';
import {
  toStructureDefinition,
  translate,
  type ValidateSettings,
  validate,
  fromSchemas,
} from '../../src/index';
import { buildResolverMap, loadPackageFixtures, packageFixturesAvailable } from '../test-helpers';

// A profile may constrain what is inside the value of a choice without naming the type:
// `Observation.value[x].system`. translate() keeps such rules under the key `value[x]`;
// the validator applies them to the variant in the data when the choice is narrowed to
// one type, and reports them as not checked otherwise. DESIGN.md §9.4.

type Row = Record<string, unknown>;
const row = (id: string, more: Row = {}): Row => ({
  id: `Observation.${id}`,
  path: `Observation.${id.replace(/:[^.]+/g, '')}`,
  ...more,
});
let serial = 0;
const profileSd = (rows: Row[]): StructureDefinition =>
  ({
    resourceType: 'StructureDefinition',
    url: `http://example.org/StructureDefinition/p${++serial}`,
    name: 'P',
    status: 'active',
    kind: 'resource',
    abstract: false,
    type: 'Observation',
    baseDefinition: 'http://hl7.org/fhir/StructureDefinition/Observation',
    derivation: 'constraint',
    differential: { element: rows },
  }) as unknown as StructureDefinition;
const profile = (rows: Row[]): FHIRSchema => translate(profileSd(rows));

const UCUM = 'http://unitsofmeasure.org';
const quantity = (more: Row = {}) => ({ value: 1, system: UCUM, code: 'kg', ...more });

describe('translate(): rows under `value[x]`', () => {
  it('are kept under the key `value[x]`, next to the declaration and its variants', () => {
    const schema = profile([
      row('value[x]', { type: [{ code: 'Quantity' }] }),
      row('value[x].system', { patternUri: UCUM }),
    ]);
    expect(Object.keys(schema.elements ?? {})).toEqual(['value', 'valueQuantity', 'value[x]']);
    expect(schema.elements?.['value[x]']?.elements?.system?.pattern).toEqual({
      type: 'uri',
      value: UCUM,
    });
  });

  it('come back as rows after the one `value[x]` row', () => {
    const paths = (rows: Row[]) =>
      (toStructureDefinition(profile(rows)).differential?.element ?? [])
        .slice(1)
        .map((e) => e.id ?? e.path);
    expect(
      paths([
        row('value[x]', { type: [{ code: 'Quantity' }] }),
        row('value[x].system', { patternUri: UCUM }),
      ]),
    ).toEqual(['Observation.value[x]', 'Observation.value[x].system']);
    // No declaration in the profile: the `value[x]` row is implied.
    expect(paths([row('value[x].system', { patternUri: UCUM })])).toEqual([
      'Observation.value[x]',
      'Observation.value[x].system',
    ]);
  });
});

const READY = packageFixturesAvailable('hl7.fhir.r4.core');
describe.skipIf(!READY)('validate(): rules under `value[x]` (R4 Observation)', () => {
  const r4 = READY ? buildResolverMap(loadPackageFixtures('hl7.fhir.r4.core')) : new Map();
  const run = async (schema: FHIRSchema, data: Row, settings?: ValidateSettings) => {
    const all = new Map(r4);
    all.set(schema.url, schema);
    const result = await validate(
      { resolve: fromSchemas((ref) => all.get(ref)), ...(settings ? { settings } : {}) },
      [],
      {
        resourceType: 'Observation',
        status: 'final',
        code: { text: 'x' },
        meta: { profile: [schema.url] },
        ...data,
      },
      { fhirpath: false },
    );
    return {
      errors: result.issues
        .filter((i) => i.severity === 'error')
        .map((i) => `${i.code} ${i.path.join('.')}`),
      result,
    };
  };

  // The choice narrowed to one type: the rows under `value[x]` are about that type.
  const ONE = row('value[x]', { type: [{ code: 'Quantity' }] });
  const pattern = row('value[x].system', { patternUri: UCUM });
  const otherSystem = { valueQuantity: quantity({ system: 'http://example.org/units' }) };

  it('a pattern holds for the one variant the profile allows', async () => {
    const schema = profile([ONE, pattern]);
    expect((await run(schema, otherSystem)).errors).toEqual(['fs205 valueQuantity.system']);
    expect((await run(schema, { valueQuantity: quantity() })).errors).toEqual([]);
  });

  it('a required child', async () => {
    const schema = profile([ONE, row('value[x].comparator', { min: 1 })]);
    expect((await run(schema, { valueQuantity: quantity() })).errors).toEqual([
      'fs301 valueQuantity.comparator',
    ]);
    expect((await run(schema, { valueQuantity: quantity({ comparator: '<' }) })).errors).toEqual(
      [],
    );
  });

  it('a value limit', async () => {
    const schema = profile([ONE, row('value[x].value', { maxValueDecimal: 100 })]);
    expect((await run(schema, { valueQuantity: quantity({ value: 150.25 }) })).errors).toEqual([
      'fs212 valueQuantity.value',
    ]);
    expect((await run(schema, { valueQuantity: quantity({ value: 99 }) })).errors).toEqual([]);
  });

  it('inside a nested element', async () => {
    const schema = profile([
      row('component.value[x]', { type: [{ code: 'Quantity' }] }),
      row('component.value[x].system', { patternUri: UCUM }),
    ]);
    const component = (system: string) => ({
      component: [{ code: { text: 'c' }, valueQuantity: quantity({ system }) }],
    });
    expect((await run(schema, component('http://example.org/units'))).errors).toEqual([
      'fs205 component.0.valueQuantity.system',
    ]);
    expect((await run(schema, component(UCUM))).errors).toEqual([]);
  });

  it('a slice of the extensions of the value', async () => {
    const STYLE = 'http://hl7.org/fhir/StructureDefinition/rendering-style';
    const schema = profile([
      ONE,
      row('value[x].extension', {
        slicing: { discriminator: [{ type: 'value', path: 'url' }], rules: 'open' },
      }),
      row('value[x].extension:style', {
        sliceName: 'style',
        max: '1',
        type: [{ code: 'Extension', profile: [STYLE] }],
      }),
    ]);
    const style = { url: STYLE, valueString: 'color: red' };
    expect((await run(schema, { valueQuantity: quantity({ extension: [style] }) })).errors).toEqual(
      [],
    );
    expect(
      (await run(schema, { valueQuantity: quantity({ extension: [style, style] }) })).errors,
    ).toEqual(['fs902 valueQuantity.extension']);
  });

  it('the one type may be stated by another schema of the set', async () => {
    // The profile only has the rows under `value[x]`; its base narrows the choice.
    const base = profile([ONE]);
    const leaf = translate({
      ...profileSd([pattern]),
      baseDefinition: base.url,
    } as StructureDefinition);
    const all = new Map(r4);
    all.set(base.url, base);
    all.set(leaf.url, leaf);
    const result = await validate(
      { resolve: fromSchemas((ref) => all.get(ref)) },
      [],
      {
        resourceType: 'Observation',
        status: 'final',
        code: { text: 'x' },
        meta: { profile: [leaf.url] },
        ...otherSystem,
      },
      { fhirpath: false },
    );
    expect(result.issues.map((i) => `${i.code} ${i.path.join('.')}`)).toEqual([
      'fs205 valueQuantity.system',
    ]);
  });

  describe('the choice is not narrowed to one type', () => {
    // Observation.value[x] allows eleven types; which of them a row is about is not said.
    it('the rows are not applied, and the result says so', async () => {
      const schema = profile([row('value[x].comparator', { min: 1 })]);
      for (const data of [
        { valueQuantity: quantity() },
        { valueCodeableConcept: { text: 'x' } },
        { valueString: 'x' },
      ]) {
        const { errors, result } = await run(schema, data);
        expect(errors).toEqual([]);
        expect(result.notChecked).toEqual([
          { rule: 'choice', schema: schema.url, path: 'value[x]', count: 1 },
        ]);
      }
    });

    it('two types allowed is still not one', async () => {
      const schema = profile([
        row('value[x]', { type: [{ code: 'Quantity' }, { code: 'string' }] }),
        pattern,
      ]);
      const { errors, result } = await run(schema, otherSystem);
      expect(errors).toEqual([]);
      expect(result.notChecked).toEqual([
        { rule: 'choice', schema: schema.url, path: 'value[x]', count: 1 },
      ]);
    });

    it('fhir-test-cases obs-max-decimal: valid, as the Java validator has it', async () => {
      const schema = profile([row('value[x].value', { maxValueDecimal: 100 })]);
      const { errors } = await run(schema, { valueQuantity: quantity({ value: 150.25 }) });
      expect(errors).toEqual([]);
    });

    it('nothing is reported when the data has no variant of the choice', async () => {
      const { result } = await run(profile([pattern]), {});
      expect(result.notChecked).toBeUndefined();
    });
  });

  it('the rule is addressed by the path as the profile wrote it', async () => {
    const schema = profile([ONE, row('value[x].value', { maxValueDecimal: 100 })]);
    const data = { valueQuantity: quantity({ value: 150.25 }) };
    const { result } = await run(schema, data);
    expect(result.issues.find((i) => i.code === 'fs212')?.rule).toEqual({
      rule: 'value-limit',
      schema: schema.url,
      path: 'value[x].value',
    });
    const skipped = await run(schema, data, {
      skip: [{ rule: 'value-limit', schema: schema.url, path: 'value[x].value' }],
    });
    expect(skipped.errors).toEqual([]);
    expect(skipped.result.notChecked).toEqual([
      { rule: 'value-limit', schema: schema.url, path: 'value[x].value', count: 1 },
    ]);
  });

  it('`value[x]` is not the name of a property in data', async () => {
    const { errors } = await run(profile([ONE, pattern]), { 'value[x]': { system: UCUM } });
    expect(errors).toEqual(['fs201 value[x]']);
  });
});
