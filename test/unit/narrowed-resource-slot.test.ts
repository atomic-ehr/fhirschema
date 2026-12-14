import { describe, expect, it } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { FHIRSchema } from '../../src/converter/types';
import { translate, type ValidateSettings, validate, fromSchemas } from '../../src/index';
import { fhirXmlToJson } from '../support/fhir-xml';
import {
  buildResolverMap,
  fhirTestCasesAvailable,
  loadPackageFixtures,
  loadProfileSchema,
  packageFixturesAvailable,
} from '../test-helpers';

// A profile narrows a slot that holds a resource (`Parameters.parameter.resource`,
// `contained`) to several resource types. translate() keeps an element with several types
// as a choice — `resource: { choices: [resourcePractitioner, …] }` — but the property is
// still `resource`: it satisfies `required` by itself, and the types say what
// `resourceType` may be. DESIGN.md §9.5.

const H = 'http://hl7.org/fhir/StructureDefinition/';
const T = 'http://test/';
const P = `${T}P`;
const TYPES = ['Patient', 'Practitioner', 'Organization'];

const registry = (profile: unknown, more: unknown[] = []): Record<string, FHIRSchema> => {
  const list = [
    {
      url: `${T}Box`,
      name: 'Box',
      type: 'Box',
      kind: 'resource',
      elements: {
        resourceType: { type: 'code' },
        meta: { elements: { profile: { type: 'canonical', array: true } } },
        resource: { type: 'Resource' },
        contained: { type: 'Resource', array: true },
        value: { choices: ['valueString', 'valueBoolean'] },
        valueString: { type: 'string', choiceOf: 'value' },
        valueBoolean: { type: 'boolean', choiceOf: 'value' },
      },
    },
    { url: P, name: 'P', type: 'Box', kind: 'resource', base: `${T}Box`, ...(profile as object) },
    { url: `${H}Resource`, name: 'Resource', type: 'Resource', kind: 'resource', abstract: true },
    ...TYPES.map((name) => ({
      url: `${H}${name}`,
      name,
      type: name,
      kind: 'resource',
      base: `${H}Resource`,
      derivation: 'specialization',
      elements: {
        resourceType: { type: 'code' },
        id: { type: 'string' },
        active: { type: 'boolean' },
      },
    })),
    ...['code', 'string', 'canonical', 'boolean'].map((name) => ({
      url: `${H}${name}`,
      name,
      type: name,
      kind: 'primitive-type',
    })),
    ...more,
  ] as unknown as FHIRSchema[];
  const out: Record<string, FHIRSchema> = {};
  for (const schema of list) {
    out[schema.url as string] = schema;
    if (schema.derivation !== 'constraint') out[schema.name as string] = schema;
  }
  return out;
};

async function run(profile: unknown, data: object, settings?: ValidateSettings, more?: unknown[]) {
  const schemas = registry(profile, more);
  const result = await validate(
    { resolve: fromSchemas((ref) => schemas[ref]), ...(settings ? { settings } : {}) },
    [],
    { resourceType: 'Box', meta: { profile: [P] }, ...data },
    { fhirpath: false },
  );
  return {
    result,
    issues: result.issues.map((i) =>
      `${i.code} ${i.path.join('.')}${i.got === undefined ? '' : ` got ${JSON.stringify(i.got)}`}`.trim(),
    ),
  };
}

// What translate() writes for `<slot>` with several types.
const narrowed = (slot: string, types: string[], more: Record<string, object> = {}) => ({
  elements: {
    [slot]: { choices: types.map((t) => `${slot}${t}`) },
    ...Object.fromEntries(
      types.map((t) => [`${slot}${t}`, { type: t, choiceOf: slot, ...(more[t] ?? {}) }]),
    ),
  },
});
const TWO = narrowed('resource', ['Practitioner', 'Organization']);
const practitioner = { resourceType: 'Practitioner', id: 'p' };
const patient = { resourceType: 'Patient', id: 'x' };

describe('validate(): a resource slot narrowed to several types', () => {
  it('translate() keeps the several types as a choice', () => {
    const schema = translate({
      resourceType: 'StructureDefinition',
      url: P,
      name: 'P',
      type: 'Parameters',
      kind: 'resource',
      derivation: 'constraint',
      baseDefinition: `${H}Parameters`,
      differential: {
        element: [
          { id: 'Parameters', path: 'Parameters' },
          {
            id: 'Parameters.parameter.resource',
            path: 'Parameters.parameter.resource',
            min: 1,
            type: [{ code: 'Practitioner' }, { code: 'Organization' }],
          },
        ],
      },
    } as never);
    expect(schema.elements?.parameter).toMatchObject({
      required: ['resource'],
      elements: {
        resource: { choices: ['resourcePractitioner', 'resourceOrganization'] },
        resourcePractitioner: { type: 'Practitioner', choiceOf: 'resource' },
        resourceOrganization: { type: 'Organization', choiceOf: 'resource' },
      },
    });
  });

  it('the property itself satisfies `required`', async () => {
    const { issues } = await run({ ...TWO, required: ['resource'] }, { resource: practitioner });
    expect(issues).toEqual([]);
  });

  it('a missing required resource is reported once, at the property', async () => {
    const { issues } = await run({ ...TWO, required: ['resource'] }, {});
    expect(issues).toEqual(['fs301 resource']);
  });

  it('a resource of a type that is not listed: fs801', async () => {
    const { result, issues } = await run(TWO, { resource: patient });
    expect(issues).toEqual(['fs801 resource got "Patient"']);
    expect(result.issues[0]).toMatchObject({
      expected: ['Practitioner', 'Organization'],
      rule: { rule: 'choice', schema: P, path: 'resource' },
    });
  });

  it('each listed type is accepted, and the resource is still validated', async () => {
    expect((await run(TWO, { resource: { resourceType: 'Organization' } })).issues).toEqual([]);
    const bad = { resourceType: 'Practitioner', active: 'yes' };
    expect((await run(TWO, { resource: bad })).issues).toEqual([
      'fs103 resource.active got "string"',
    ]);
  });

  it('the name of a variant is not a property', async () => {
    const { issues } = await run(
      { ...TWO, required: ['resource'] },
      { resourcePractitioner: practitioner },
    );
    expect(issues.sort()).toEqual([
      'fs201 resourcePractitioner got "resourcePractitioner"',
      'fs301 resource',
    ]);
  });

  it('a list of resources: every item is checked, the path names the item', async () => {
    const profile = narrowed('contained', ['Practitioner', 'Organization']);
    const { issues } = await run(profile, { contained: [practitioner, patient] });
    expect(issues).toEqual(['fs801 contained.1 got "Patient"']);
  });

  it('two profiles narrow the same slot: the type has to be in both lists', async () => {
    const Q = `${T}Q`;
    const other = {
      url: Q,
      name: 'Q',
      type: 'Box',
      kind: 'resource',
      base: `${T}Box`,
      derivation: 'constraint',
      ...narrowed('resource', ['Organization', 'Patient']),
    };
    const schemas = registry(TWO, [other]);
    const check = async (resource: object) =>
      (
        await validate(
          { resolve: fromSchemas((ref) => schemas[ref]) },
          [],
          { resourceType: 'Box', meta: { profile: [P, Q] }, resource },
          { fhirpath: false },
        )
      ).issues.map((i) => `${i.code} ${i.path.join('.')}`);
    expect(await check({ resourceType: 'Organization' })).toEqual([]);
    expect(await check(practitioner)).toEqual(['fs801 resource']);
    expect(await check(patient)).toEqual(['fs801 resource']);
  });

  it('the rule can be skipped by its address', async () => {
    const skip = [{ rule: 'choice' as const, schema: P, path: 'resource' }];
    expect((await run(TWO, { resource: patient }, { skip })).issues).toEqual([]);
  });

  it('what a variant says beyond the type is not applied, and the result says so', async () => {
    const profile = narrowed('resource', ['Practitioner', 'Organization'], {
      Practitioner: { profiles: [{ schema: `${T}ActivePractitioner` }] },
    });
    const { result, issues } = await run(profile, { resource: practitioner });
    expect(issues).toEqual([]);
    expect(result.notChecked).toEqual([
      { rule: 'choice', schema: P, path: 'resourcePractitioner', count: 1 },
    ]);
    // The other type has nothing more to say.
    const org = await run(profile, { resource: { resourceType: 'Organization' } });
    expect(org.result.notChecked).toBeUndefined();
  });

  it('an ordinary choice is untouched', async () => {
    const profile = { elements: { value: { choices: ['valueString'] } }, required: ['value'] };
    expect((await run(profile, { valueString: 'a' })).issues).toEqual([]);
    expect((await run(profile, { valueBoolean: true })).issues).toEqual([
      'fs801 valueBoolean got "valueBoolean"',
    ]);
    expect((await run(profile, { value: 'a' })).issues.sort()).toEqual([
      'fs201 value got "value"',
      'fs301 value',
    ]);
  });

  it('a slot of the base that is not a resource is an ordinary choice', async () => {
    // `note` is a string in the base; a profile that lists two types for it is read as
    // a choice, as before.
    const base = {
      url: `${T}Box`,
      name: 'Box',
      type: 'Box',
      kind: 'resource',
      elements: {
        resourceType: { type: 'code' },
        meta: { elements: { profile: { type: 'canonical', array: true } } },
        note: { type: 'string' },
      },
    };
    const profile = { ...narrowed('note', ['Practitioner', 'Organization']), required: ['note'] };
    const schemas = { ...registry(profile), [`${T}Box`]: base, Box: base } as Record<
      string,
      FHIRSchema
    >;
    const result = await validate(
      { resolve: fromSchemas((ref) => schemas[ref]) },
      [],
      { resourceType: 'Box', meta: { profile: [P] }, note: 'a' },
      { fhirpath: false },
    );
    expect(result.issues.map((i) => `${i.code} ${i.path.join('.')}`)).toEqual(['fs301 note']);
  });
});

const READY = packageFixturesAvailable('hl7.fhir.r4.core') && fhirTestCasesAvailable();
describe.skipIf(!READY)('fhir-test-cases profile-parameters-complex (R4)', () => {
  const NAME = 'profile-parameters-complex';
  const core = READY ? buildResolverMap(loadPackageFixtures('hl7.fhir.r4.core')) : new Map();
  const schema = READY ? (loadProfileSchema(`${NAME}.profile.xml`) as FHIRSchema) : undefined;
  const resolve = (ref: string) => (schema && ref === schema.url ? schema : core.get(ref));
  type Example = { parameter: Array<{ part: Array<{ resource?: unknown }> }> };
  const load = (): Example =>
    fhirXmlToJson(
      readFileSync(
        join(import.meta.dir, '..', '..', '..', 'fhir-test-cases', 'validator', `${NAME}.xml`),
        'utf8',
      ),
      resolve,
    ) as never;
  const errors = async (data: object) =>
    (await validate({ resolve: fromSchemas(resolve) }, [schema as FHIRSchema], data)).issues
      .filter((i) => i.severity === 'error')
      .map((i) => `${i.code} ${i.path.join('.')}${i.rule.key ? ` ${i.rule.key}` : ''}`);

  it('the example is valid, as the Java validator has it', async () => {
    expect(await errors(load())).toEqual([]);
  });

  it('a resource of another type is an error', async () => {
    const data = load();
    data.parameter[1].part[1].resource = { resourceType: 'Patient', id: 'x' };
    expect(await errors(data)).toEqual(['fs801 parameter.1.part.1.resource']);
  });

  it('a missing resource is an error', async () => {
    const data = load();
    delete data.parameter[1].part[1].resource;
    expect((await errors(data)).sort()).toEqual([
      'fs301 parameter.1.part.1.resource',
      'fs601 parameter.1.part.1 inv-1',
    ]);
  });
});
