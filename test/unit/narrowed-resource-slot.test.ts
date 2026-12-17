import { describe, expect, it } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { FHIRSchema, StructureDefinition } from '../../src/converter/types';
import { translate, validate, type ValidateSettings } from '../../src/index';
import { fhirXmlToJson } from '../support/fhir-xml';
import {
  CORE,
  packageAvailable,
  packageContext,
  type SdRows,
  sd,
  testContext,
} from '../support/sd';
import { buildResolverMap, fhirTestCasesAvailable, loadPackageFixtures } from '../test-helpers';

// A profile narrows a slot that holds a resource (`Parameters.parameter.resource`,
// `contained`) to several resource types. translate() keeps an element with several types
// as a choice — `resource: { choices: [resourcePractitioner, …] }` — but the property is
// still `resource`: it satisfies `required` by itself, and the types say what
// `resourceType` may be. DESIGN.md §9.5.

const H = CORE;
const T = 'http://test/';
const P = `${T}P`;
const TYPES = ['Patient', 'Practitioner', 'Organization'];

const BOX_ROWS: SdRows = {
  'Box.meta': { min: 0, max: '1' },
  'Box.meta.profile': { min: 0, max: '*', type: [{ code: 'canonical' }] },
  'Box.resource': { min: 0, max: '1', type: [{ code: 'Resource' }] },
  'Box.contained': { min: 0, max: '*', type: [{ code: 'Resource' }] },
  'Box.value[x]': { min: 0, max: '1', type: [{ code: 'string' }, { code: 'boolean' }] },
};

const box = (rows: SdRows = BOX_ROWS) => sd({ type: 'Box' }, rows);
const profileOf = (rows: SdRows, url = P) => sd({ type: 'Box', url, base: 'Box' }, rows);

const definitions = (profile: StructureDefinition, more: StructureDefinition[] = []) => [
  box(),
  profile,
  sd({ type: 'Resource', abstract: true }),
  ...TYPES.map((name) =>
    sd(
      { type: name, base: 'Resource' },
      {
        [`${name}.id`]: { min: 0, max: '1', type: [{ code: 'string' }] },
        [`${name}.active`]: { min: 0, max: '1', type: [{ code: 'boolean' }] },
      },
    ),
  ),
  ...['code', 'string', 'canonical', 'boolean'].map((name) =>
    sd({ type: name, kind: 'primitive-type' }),
  ),
  ...more,
];

async function run(profile: StructureDefinition, data: object, settings?: ValidateSettings) {
  const ctx = await testContext(definitions(profile), {
    fhirpath: false,
    ...(settings ? { settings } : {}),
  });
  const result = await validate(ctx, { resourceType: 'Box', meta: { profile: [P] }, ...data });
  return {
    result,
    issues: result.issues.map((i) =>
      `${i.code} ${i.path.join('.')}${i.got === undefined ? '' : ` got ${JSON.stringify(i.got)}`}`.trim(),
    ),
  };
}

// A profile row that lists several types for `<slot>` (translate() reads it as a choice).
const narrowed = (
  slot: string,
  types: string[],
  more: Record<string, object> = {},
  row: object = {},
) =>
  profileOf({
    [`Box.${slot}`]: { type: types.map((code) => ({ code, ...(more[code] ?? {}) })), ...row },
  });
const TWO = narrowed('resource', ['Practitioner', 'Organization']);
const TWO_REQUIRED = narrowed('resource', ['Practitioner', 'Organization'], {}, { min: 1 });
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
    const { issues } = await run(TWO_REQUIRED, { resource: practitioner });
    expect(issues).toEqual([]);
  });

  it('a missing required resource is reported once, at the property', async () => {
    const { issues } = await run(TWO_REQUIRED, {});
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
    const { issues } = await run(TWO_REQUIRED, { resourcePractitioner: practitioner });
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
    const other = profileOf(
      { 'Box.resource': { type: [{ code: 'Organization' }, { code: 'Patient' }] } },
      Q,
    );
    const ctx = await testContext(definitions(TWO, [other]), { fhirpath: false });
    const check = async (resource: object) =>
      (
        await validate(ctx, { resourceType: 'Box', meta: { profile: [P, Q] }, resource })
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
      Practitioner: { profile: [`${T}ActivePractitioner`] },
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
    const profile = profileOf({ 'Box.value[x]': { min: 1, type: [{ code: 'string' }] } });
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
    const base = box({
      'Box.meta': { min: 0, max: '1' },
      'Box.meta.profile': { min: 0, max: '*', type: [{ code: 'canonical' }] },
      'Box.note': { min: 0, max: '1', type: [{ code: 'string' }] },
    });
    const profile = narrowed('note', ['Practitioner', 'Organization'], {}, { min: 1 });
    const defs = [base, ...definitions(profile).filter((d) => d.url !== base.url)];
    const ctx = await testContext(defs, { fhirpath: false });
    const result = await validate(ctx, {
      resourceType: 'Box',
      meta: { profile: [P] },
      note: 'a',
    });
    expect(result.issues.map((i) => `${i.code} ${i.path.join('.')}`)).toEqual(['fs301 note']);
  });
});

const READY = packageAvailable('hl7.fhir.r4.core') && fhirTestCasesAvailable();
describe.skipIf(!READY)('fhir-test-cases profile-parameters-complex (R4)', () => {
  const NAME = 'profile-parameters-complex';
  const DIR = join(import.meta.dir, '..', '..', '..', 'fhir-test-cases', 'validator');
  // The XML reader asks the core schemas what an element is (a list, a primitive).
  const core = READY ? buildResolverMap(loadPackageFixtures('hl7.fhir.r4.core')) : new Map();
  const resolve = (ref: string): FHIRSchema | undefined => core.get(ref);
  const profile = READY
    ? (fhirXmlToJson(
        readFileSync(join(DIR, `${NAME}.profile.xml`), 'utf8'),
        resolve,
      ) as unknown as StructureDefinition)
    : undefined;
  const context = READY
    ? packageContext(['hl7.fhir.r4.core'], [profile as StructureDefinition])
    : undefined;
  type Example = { parameter: Array<{ part: Array<{ resource?: unknown }> }> };
  const load = (): Example =>
    fhirXmlToJson(readFileSync(join(DIR, `${NAME}.xml`), 'utf8'), resolve) as never;
  const errors = async (data: object) =>
    (
      await validate(await (context as Promise<never>), data, {
        profiles: [(profile as StructureDefinition).url],
      })
    ).issues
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
