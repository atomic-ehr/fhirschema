import { describe, expect, it } from 'bun:test';
import type { StructureDefinition } from '../../src/converter/types';
import { validate } from '../../src/index';
import {
  CORE,
  packageAvailable,
  packageContext,
  type SdRows,
  sd,
  testContext,
} from '../support/sd';

// A profile constrains the elements its type has; it cannot add one. A row that names a
// child the type does not have is not applied: the child is not required, and a value
// under that name is an unknown property. (The Java validator: the same.) DESIGN.md §5.16.

const U = 'http://test/';
const primitive = (name: string) => sd({ type: name, kind: 'primitive-type' });

const TYPES = [
  sd(
    { type: 'T', base: 'Res' },
    {
      'T.name': { min: 0, max: '1', type: [{ code: 'string' }] },
      'T.thing[x]': { min: 0, max: '1', type: [{ code: 'Name' }, { code: 'string' }] },
      'T.contact': { min: 0, max: '*' },
      'T.contact.phone': { min: 0, max: '1', type: [{ code: 'string' }] },
      'T.who': { min: 0, max: '1', type: [{ code: 'Name' }] },
      'T.value[x]': { min: 0, max: '1', type: [{ code: 'string' }, { code: 'integer' }] },
    },
  ),
  sd(
    { type: 'Name', kind: 'complex-type' },
    {
      'Name.family': { min: 0, max: '1', type: [{ code: 'string' }] },
      'Name.given': { min: 0, max: '1', type: [{ code: 'string' }] },
    },
  ),
  // What T inherits: a child may be defined by any definition of the chain.
  sd({ type: 'Res' }, { 'Res.id': { min: 0, max: '1', type: [{ code: 'string' }] } }),
  primitive('string'),
  primitive('code'),
  primitive('integer'),
  primitive('date'),
];

const profile = (name: string, rows: SdRows, base = 'T') =>
  sd({ type: 'T', url: `${U}${name}`, name, base }, rows);

async function check(
  profiles: StructureDefinition | StructureDefinition[],
  data: Record<string, unknown>,
) {
  const applied = Array.isArray(profiles) ? profiles : [profiles];
  const ctx = await testContext([...TYPES, ...applied], { fhirpath: false });
  const result = await validate(
    ctx,
    { resourceType: 'T', ...data },
    { profiles: [(applied[applied.length - 1] as StructureDefinition).url] },
  );
  return {
    issues: result.issues.map((i) => `${i.code} ${i.path.join('.')}`),
    notChecked: result.notChecked ?? [],
  };
}

describe('a profile names a child its type does not have', () => {
  const top = profile('Top', { 'T.dob': { min: 1 } });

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
    const typed = profile('Typed', { 'T.dob': { min: 1, max: '1', type: [{ code: 'date' }] } });
    expect((await check(typed, {})).issues).toEqual([]);
    expect((await check(typed, { dob: '2000-01-01' })).issues).toEqual(['fs201 dob']);
  });

  it('… and no other rule of the row runs on it', async () => {
    const fixed = profile('Fixed', { 'T.nick': { fixedString: 'x' } as never });
    expect((await check(fixed, { nick: 'y' })).issues).toEqual(['fs201 nick']);
    expect((await check(fixed, {})).notChecked).toEqual([]);
  });

  it('required without a row for the child', async () => {
    const bare = profile('Bare', { 'T.dob': { min: 1 } });
    expect((await check(bare, {})).issues).toEqual([]);
    expect((await check(bare, { dob: 'x' })).issues).toEqual(['fs201 dob']);
  });

  it('inside a backbone element', async () => {
    const nested = profile('Nested', { 'T.contact.nickname': { min: 1 } });
    expect((await check(nested, { contact: [{ phone: '1' }] })).issues).toEqual([]);
    expect((await check(nested, { contact: [{ phone: '1', nickname: 'x' }] })).issues).toEqual([
      'fs201 contact.0.nickname',
    ]);
  });

  it('inside an element of a complex type', async () => {
    const inType = profile('InType', { 'T.who.nickname': { min: 1 } });
    expect((await check(inType, { who: { family: 'A' } })).issues).toEqual([]);
    expect((await check(inType, { who: { family: 'A', nickname: 'x' } })).issues).toEqual([
      'fs201 who.nickname',
    ]);
  });

  it('a profile of the profile does not make the child real', async () => {
    const derived = profile('Derived', { 'T.dob': { type: [{ code: 'date' }] } }, `${U}Top`);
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
    const named = profile('Named', { 'T.name': { min: 1 } });
    expect((await check(named, {})).issues).toEqual(['fs301 name']);
    expect((await check(named, { name: 'n' })).issues).toEqual([]);
    expect((await check(named, {})).notChecked).toEqual([]);
  });

  it('only the unknown child goes: the other rules of the same profile hold', async () => {
    const mixed = profile('Mixed', {
      'T.name': { min: 1 },
      'T.dob': { min: 1 },
      'T.contact.phone': { min: 1 },
    });
    expect((await check(mixed, { contact: [{}] })).issues.sort()).toEqual([
      'fs208 contact.0',
      'fs301 contact.0.phone',
      'fs301 name',
    ]);
  });

  it('a variant of a choice the type has; one the type does not list is a wrong type, not an unknown property', async () => {
    const narrowed = profile('Narrowed', {
      'T.value[x]': { min: 1, type: [{ code: 'string' }] },
    });
    expect((await check(narrowed, {})).issues).toEqual(['fs301 value']);
    expect((await check(narrowed, { valueString: 's' })).issues).toEqual([]);
    expect((await check(narrowed, { valueInteger: 1 })).issues).toEqual(['fs801 valueInteger']);

    const other = profile('Other', {
      'T.value[x]:valueDate': {
        path: 'T.value[x]',
        sliceName: 'valueDate',
        type: [{ code: 'date' }],
      },
    });
    expect((await check(other, { valueDate: '2000-01-01' })).issues).toEqual(['fs801 valueDate']);
  });

  it('a variant of a choice the type does not have is not an element', async () => {
    const made = profile('Made', { 'T.extra[x]': { type: [{ code: 'string' }] } });
    expect((await check(made, { extraString: 's' })).issues).toEqual(['fs201 extraString']);
  });

  it('the rows shared by the variants of a choice (`thing[x]`) are kept', async () => {
    const shared = profile('Shared', {
      'T.thing[x]': { type: [{ code: 'Name' }] },
      'T.thing[x].family': { min: 1 },
    });
    expect((await check(shared, { thingName: { given: 'g' } })).issues).toEqual([
      'fs301 thingName.family',
    ]);
  });

  it('a child the type inherits', async () => {
    const withId = profile('WithId', { 'T.id': { min: 1 } });
    expect((await check(withId, {})).issues).toEqual(['fs301 id']);
  });
});

describe('where the comparison is not made', () => {
  it('a logical model written as a constraint defines its elements', async () => {
    const model = sd(
      {
        type: 'Model',
        url: `${U}Model`,
        kind: 'logical',
        derivation: 'constraint',
        base: `${U}Base`,
      },
      { 'Model.code': { min: 1, max: '1', type: [{ code: 'string' }] } },
    );
    const base = sd(
      { type: 'Base', url: `${U}Base`, kind: 'complex-type', derivation: 'specialization' },
      { 'Base.id': { min: 0, max: '1', type: [{ code: 'string' }] } },
    );
    const ctx = await testContext([...TYPES, model, base], { fhirpath: false });
    const run = async (data: unknown) =>
      (await validate(ctx, data, { profiles: [model.url] })).issues.map(
        (i) => `${i.code} ${i.path.join('.')}`,
      );
    expect(await run({ code: 'c' })).toEqual([]);
    expect(await run({})).toEqual(['fs301 code']);
  });

  it('the definition of the type is not found: the rows are applied as written', async () => {
    const lost = profile('Lost', { 'T.dob': { min: 1, max: '1', type: [{ code: 'date' }] } });
    const ctx = await testContext([primitive('date'), primitive('code'), lost], {
      fhirpath: false,
    });
    const run = async (data: Record<string, unknown>) =>
      (await validate(ctx, { resourceType: 'T', ...data }, { profiles: [lost.url] })).issues
        .filter((i) => i.code !== 'fs701')
        .map((i) => `${i.code} ${i.path.join('.')}`);
    expect(await run({})).toEqual(['fs301 dob']);
    expect(await run({ dob: '2000-01-01' })).toEqual([]);
  });
});

const REAL = packageAvailable('hl7.fhir.r4.core');

// The five profiles and seven resources the Java validator 7.0.10 was run on: it reports
// "Unrecognized property" for a value under the made-up name and nothing else.
describe.skipIf(!REAL)('on R4 core, as the Java validator answers', () => {
  const H = CORE;
  const patient = (id: string, element: Record<string, unknown>) =>
    ({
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
    }) as unknown as StructureDefinition;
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
      const ctx = await packageContext(['hl7.fhir.r4.core'], [applied]);
      for (const [data, expected] of DATA) {
        const result = await validate(
          ctx,
          { resourceType: 'Patient', id: 'p', ...data },
          { profiles: [applied.url] },
        );
        const errors = result.issues
          .filter((i) => (i.severity ?? 'error') === 'error')
          .map((i) => `${i.code} ${i.path.join('.')}`);
        expect(errors).toEqual(expected);
      }
    });
  }
});
