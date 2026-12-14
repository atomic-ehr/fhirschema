import { describe, expect, it } from 'bun:test';
import type { FHIRSchema, StructureDefinition } from '../../src/converter/types';
import { translate, validate, fromSchemas } from '../../src/index';
import { buildResolverMap, loadPackageFixtures, packageFixturesAvailable } from '../test-helpers';

// A profile constrains the elements its type has; it cannot add one. A row that names a
// child the type does not have is not applied: the child is not required, and a value
// under that name is an unknown property. (The Java validator: the same.) DESIGN.md §5.16.

const U = 'http://test/';
const primitive = (name: string) =>
  ({ url: `${U}${name}`, name, type: name, kind: 'primitive-type' }) as unknown as FHIRSchema;

const TYPES = [
  {
    url: `${U}T`,
    name: 'T',
    type: 'T',
    kind: 'resource',
    derivation: 'specialization',
    base: `${U}Res`,
    elements: {
      resourceType: { type: 'code' },
      name: { type: 'string' },
      thing: { choices: ['thingName', 'thingString'] },
      thingName: { type: 'Name', choiceOf: 'thing' },
      thingString: { type: 'string', choiceOf: 'thing' },
      contact: { array: true, elements: { phone: { type: 'string' } } },
      who: { type: 'Name' },
      value: { choices: ['valueString', 'valueInteger'] },
      valueString: { type: 'string', choiceOf: 'value' },
      valueInteger: { type: 'integer', choiceOf: 'value' },
    },
  },
  {
    url: `${U}Name`,
    name: 'Name',
    type: 'Name',
    kind: 'complex-type',
    derivation: 'specialization',
    elements: { family: { type: 'string' }, given: { type: 'string' } },
  },
  // What T inherits: a child may be defined by any definition of the chain.
  {
    url: `${U}Res`,
    name: 'Res',
    type: 'Res',
    kind: 'resource',
    derivation: 'specialization',
    elements: { id: { type: 'string' } },
  },
  primitive('string'),
  primitive('code'),
  primitive('integer'),
  primitive('date'),
] as unknown as FHIRSchema[];

const profile = (name: string, body: Record<string, unknown>, base = `${U}T`) =>
  ({
    url: `${U}${name}`,
    name,
    type: 'T',
    kind: 'resource',
    derivation: 'constraint',
    base,
    ...body,
  }) as unknown as FHIRSchema;

async function check(profiles: FHIRSchema | FHIRSchema[], data: Record<string, unknown>) {
  const applied = Array.isArray(profiles) ? profiles : [profiles];
  const map = buildResolverMap([...TYPES, ...applied]);
  const result = await validate(
    { resolve: fromSchemas((ref) => map.get(ref)) },
    [applied[applied.length - 1] as FHIRSchema],
    { resourceType: 'T', ...data },
    { fhirpath: false },
  );
  return {
    issues: result.issues.map((i) => `${i.code} ${i.path.join('.')}`),
    notChecked: result.notChecked ?? [],
  };
}

describe('a profile names a child its type does not have', () => {
  const top = profile('Top', { required: ['dob'], elements: { dob: {} } });

  it('the child is not required', async () => {
    expect((await check(top, {})).issues).toEqual([]);
  });

  it('the result says the rule was not applied', async () => {
    expect((await check(top, {})).notChecked).toEqual([
      { rule: 'required', schema: `${U}Top`, path: 'dob', count: 1 },
    ]);
  });

  it('a value under that name is an unknown property', async () => {
    expect((await check(top, { dob: '2000-01-01' })).issues).toEqual(['fs201 dob']);
  });

  it('… also when the row gives the child a type', async () => {
    const typed = profile('Typed', { required: ['dob'], elements: { dob: { type: 'date' } } });
    expect((await check(typed, {})).issues).toEqual([]);
    expect((await check(typed, { dob: '2000-01-01' })).issues).toEqual(['fs201 dob']);
  });

  it('… and no other rule of the row runs on it', async () => {
    const fixed = profile('Fixed', {
      elements: { nick: { fixed: { type: 'string', value: 'x' } } },
    });
    expect((await check(fixed, { nick: 'y' })).issues).toEqual(['fs201 nick']);
    expect((await check(fixed, {})).notChecked).toEqual([]);
  });

  it('required without a row for the child', async () => {
    const bare = profile('Bare', { required: ['dob'] });
    expect((await check(bare, {})).issues).toEqual([]);
    expect((await check(bare, { dob: 'x' })).issues).toEqual(['fs201 dob']);
  });

  it('inside a backbone element', async () => {
    const nested = profile('Nested', {
      elements: { contact: { required: ['nickname'], elements: { nickname: {} } } },
    });
    expect((await check(nested, { contact: [{ phone: '1' }] })).issues).toEqual([]);
    expect((await check(nested, { contact: [{ phone: '1', nickname: 'x' }] })).issues).toEqual([
      'fs201 contact.0.nickname',
    ]);
  });

  it('inside an element of a complex type', async () => {
    const inType = profile('InType', {
      elements: { who: { required: ['nickname'], elements: { nickname: {} } } },
    });
    expect((await check(inType, { who: { family: 'A' } })).issues).toEqual([]);
    expect((await check(inType, { who: { family: 'A', nickname: 'x' } })).issues).toEqual([
      'fs201 who.nickname',
    ]);
  });

  it('a profile of the profile does not make the child real', async () => {
    const derived = profile('Derived', { elements: { dob: { type: 'date' } } }, `${U}Top`);
    expect((await check([top, derived], {})).issues).toEqual([]);
    expect((await check([top, derived], { dob: '2000-01-01' })).issues).toEqual(['fs201 dob']);
  });

  it('the same answer on every validation', async () => {
    for (let i = 0; i < 3; i++) {
      expect((await check(top, { dob: 'x', name: 'n' })).issues).toEqual(['fs201 dob']);
    }
  });
});

describe('what the type does have stays a rule of the profile', () => {
  it('a required child of the type', async () => {
    const named = profile('Named', { required: ['name'], elements: { name: {} } });
    expect((await check(named, {})).issues).toEqual(['fs301 name']);
    expect((await check(named, { name: 'n' })).issues).toEqual([]);
    expect((await check(named, {})).notChecked).toEqual([]);
  });

  it('only the unknown child goes: the other rules of the same profile hold', async () => {
    const mixed = profile('Mixed', {
      required: ['name', 'dob'],
      elements: { name: {}, dob: {}, contact: { required: ['phone'] } },
    });
    expect((await check(mixed, { contact: [{}] })).issues.sort()).toEqual([
      'fs208 contact.0',
      'fs301 contact.0.phone',
      'fs301 name',
    ]);
  });

  it('a variant of a choice the type has; one the type does not list is a wrong type, not an unknown property', async () => {
    const narrowed = profile('Narrowed', {
      required: ['value'],
      elements: {
        value: { choices: ['valueString'] },
        valueString: { type: 'string', choiceOf: 'value' },
      },
    });
    expect((await check(narrowed, {})).issues).toEqual(['fs301 value']);
    expect((await check(narrowed, { valueString: 's' })).issues).toEqual([]);
    expect((await check(narrowed, { valueInteger: 1 })).issues).toEqual(['fs801 valueInteger']);

    const other = profile('Other', {
      elements: { valueDate: { type: 'date', choiceOf: 'value' } },
    });
    expect((await check(other, { valueDate: '2000-01-01' })).issues).toEqual(['fs801 valueDate']);
  });

  it('a variant of a choice the type does not have is not an element', async () => {
    const made = profile('Made', {
      elements: {
        extra: { choices: ['extraString'] },
        extraString: { type: 'string', choiceOf: 'extra' },
      },
    });
    expect((await check(made, { extraString: 's' })).issues).toEqual(['fs201 extraString']);
  });

  it('the rows shared by the variants of a choice (`thing[x]`) are kept', async () => {
    const shared = profile('Shared', {
      elements: {
        thing: { choices: ['thingName'] },
        thingName: { type: 'Name', choiceOf: 'thing' },
        'thing[x]': { required: ['family'] },
      },
    });
    expect((await check(shared, { thingName: { given: 'g' } })).issues).toEqual([
      'fs301 thingName.family',
    ]);
  });

  it('a child the type inherits', async () => {
    const withId = profile('WithId', { required: ['id'], elements: { id: {} } });
    expect((await check(withId, {})).issues).toEqual(['fs301 id']);
  });
});

describe('where the comparison is not made', () => {
  it('a logical model written as a constraint defines its elements', async () => {
    const model = {
      url: `${U}Model`,
      name: 'Model',
      type: 'Model',
      kind: 'logical',
      derivation: 'constraint',
      base: `${U}Base`,
      required: ['code'],
      elements: { code: { type: 'string' } },
    } as unknown as FHIRSchema;
    const base = {
      url: `${U}Base`,
      name: 'Base',
      type: 'Base',
      kind: 'complex-type',
      derivation: 'specialization',
      elements: { id: { type: 'string' } },
    } as unknown as FHIRSchema;
    const map = buildResolverMap([...TYPES, model, base]);
    const run = async (data: unknown) =>
      (
        await validate({ resolve: fromSchemas((ref) => map.get(ref)) }, [model], data, {
          fhirpath: false,
        })
      ).issues.map((i) => `${i.code} ${i.path.join('.')}`);
    expect(await run({ code: 'c' })).toEqual([]);
    expect(await run({})).toEqual(['fs301 code']);
  });

  it('the definition of the type is not found: the rows are applied as written', async () => {
    const lost = profile('Lost', { required: ['dob'], elements: { dob: { type: 'date' } } });
    const map = buildResolverMap([primitive('date'), primitive('code'), lost]);
    const run = async (data: Record<string, unknown>) =>
      (
        await validate(
          { resolve: fromSchemas((ref) => map.get(ref)) },
          [lost],
          { resourceType: 'T', ...data },
          { fhirpath: false },
        )
      ).issues
        .filter((i) => i.code !== 'fs701')
        .map((i) => `${i.code} ${i.path.join('.')}`);
    expect(await run({})).toEqual(['fs301 dob']);
    expect(await run({ dob: '2000-01-01' })).toEqual([]);
  });
});

const REAL = packageFixturesAvailable('hl7.fhir.r4.core');

// The five profiles and seven resources the Java validator 7.0.10 was run on: it reports
// "Unrecognized property" for a value under the made-up name and nothing else.
describe.skipIf(!REAL)('on R4 core, as the Java validator answers', () => {
  const H = 'http://hl7.org/fhir/StructureDefinition/';
  const core = REAL ? loadPackageFixtures('hl7.fhir.r4.core') : [];
  const patient = (id: string, element: Record<string, unknown>) =>
    translate({
      resourceType: 'StructureDefinition',
      url: `${U}${id}`,
      name: id,
      status: 'active',
      fhirVersion: '4.0.1',
      kind: 'resource',
      abstract: false,
      type: 'Patient',
      baseDefinition: `${H}Patient`,
      derivation: 'constraint',
      differential: { element: [element] },
    } as unknown as StructureDefinition);
  const PROFILES = [
    patient('Top', { id: 'Patient.dateOfBirth', path: 'Patient.dateOfBirth', min: 1 }),
    patient('Nested', {
      id: 'Patient.contact.nickname',
      path: 'Patient.contact.nickname',
      min: 1,
    }),
    patient('InType', { id: 'Patient.name.nickname', path: 'Patient.name.nickname', min: 1 }),
    patient('Typed', {
      id: 'Patient.dateOfBirth',
      path: 'Patient.dateOfBirth',
      min: 1,
      max: '1',
      type: [{ code: 'date' }],
    }),
    patient('Fixed', { id: 'Patient.nick', path: 'Patient.nick', fixedString: 'x' }),
  ];
  const DATA: Array<[Record<string, unknown>, string[]]> = [
    [{}, []],
    [{ dateOfBirth: '2000-01-01' }, ['fs201 dateOfBirth']],
    [{ contact: [{ name: { family: 'A' } }] }, []],
    [{ contact: [{ name: { family: 'A' }, nickname: 'x' }] }, ['fs201 contact.0.nickname']],
    [{ name: [{ family: 'A' }] }, []],
    [{ name: [{ family: 'A', nickname: 'x' }] }, ['fs201 name.0.nickname']],
    [{ nick: 'y' }, ['fs201 nick']],
  ];

  for (const applied of PROFILES) {
    it(`${applied.name}: only the made-up property is reported`, async () => {
      const map = buildResolverMap([...core, applied]);
      for (const [data, expected] of DATA) {
        const result = await validate({ resolve: fromSchemas((ref) => map.get(ref)) }, [applied], {
          resourceType: 'Patient',
          id: 'p',
          ...data,
        });
        const errors = result.issues
          .filter((i) => (i.severity ?? 'error') === 'error')
          .map((i) => `${i.code} ${i.path.join('.')}`);
        expect(errors).toEqual(expected);
      }
    });
  }
});
