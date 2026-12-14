import { describe, expect, it } from 'bun:test';
import type { FHIRSchema, StructureDefinition } from '../../src/converter/types';
import {
  toOperationOutcome,
  toStructureDefinition,
  translate,
  type ValidateSettings,
  fromSchemas,
  validate,
} from '../../src/index';
import { ruleOfCode } from '../../src/validator/config';
import { buildResolverMap, loadPackageFixtures, packageFixturesAvailable } from '../test-helpers';

// The least number of characters of a primitive value. ElementDefinition has `maxLength`
// as a field; the minimum is the extension `…/StructureDefinition/minLength`
// (valueInteger) on the row. The schema keeps it as `minLength`, next to `maxLength`;
// a shorter value is fs214, rule `value-limit`. DESIGN.md §5.11.

const H = 'http://hl7.org/fhir/StructureDefinition/';
const MIN_LENGTH = `${H}minLength`;
const least = (n: unknown, field = 'valueInteger') => ({
  extension: [{ url: MIN_LENGTH, [field]: n }],
});

type Row = Record<string, unknown>;
let serial = 0;
const profileSd = (type: string, rows: Row[]): StructureDefinition =>
  ({
    resourceType: 'StructureDefinition',
    url: `http://example.org/StructureDefinition/least${++serial}`,
    name: 'Least',
    status: 'active',
    kind: 'resource',
    abstract: false,
    type,
    baseDefinition: `${H}${type}`,
    derivation: 'constraint',
    differential: {
      element: rows.map((r) => ({ ...r, id: `${type}.${r.path}`, path: `${type}.${r.path}` })),
    },
  }) as unknown as StructureDefinition;
const profile = (type: string, rows: Row[]): FHIRSchema => translate(profileSd(type, rows));
const rowOf = (sd: StructureDefinition, path: string) =>
  sd.differential?.element?.find((e) => e.path === path) as Row | undefined;

describe('translate: the minLength extension', () => {
  it('is kept as `minLength` of the element', () => {
    const schema = profile('Patient', [{ path: 'id', ...least(20) }]);
    expect(schema.elements?.id).toMatchObject({ minLength: 20 });
  });

  it('stands next to maxLength', () => {
    const schema = profile('Patient', [{ path: 'id', maxLength: 30, ...least(20) }]);
    expect(schema.elements?.id).toMatchObject({ minLength: 20, maxLength: 30 });
  });

  it('zero is kept: it is what the row says', () => {
    const schema = profile('Patient', [{ path: 'id', ...least(0) }]);
    expect(schema.elements?.id?.minLength).toBe(0);
  });

  it('a row without the extension has no `minLength`', () => {
    const schema = profile('Patient', [{ path: 'id', maxLength: 30 }]);
    expect(schema.elements?.id && 'minLength' in schema.elements.id).toBe(false);
  });

  it('a value that is not an integer is not a length', () => {
    const schema = profile('Patient', [{ path: 'id', short: 'x', ...least('20', 'valueString') }]);
    expect(schema.elements?.id && 'minLength' in schema.elements.id).toBe(false);
  });

  it('… also when it is written under valueInteger', () => {
    const schema = profile('Patient', [{ path: 'id', short: 'x', ...least('20') }]);
    expect(schema.elements?.id && 'minLength' in schema.elements.id).toBe(false);
  });

  it('another extension of the row is not read as a length', () => {
    const schema = profile('Patient', [
      { path: 'id', short: 'x', extension: [{ url: `${H}maxDecimalPlaces`, valueInteger: 2 }] },
    ]);
    expect(schema.elements?.id && 'minLength' in schema.elements.id).toBe(false);
  });

  it('on a nested element', () => {
    const schema = profile('Patient', [{ path: 'name.family', ...least(4) }]);
    expect(schema.elements?.name?.elements?.family).toMatchObject({ minLength: 4 });
  });

  it('on a choice narrowed to one type it reaches the variant', () => {
    const schema = profile('Patient', [
      { path: 'multipleBirth[x]', type: [{ code: 'integer' }], ...least(3) },
    ]);
    expect(schema.elements?.multipleBirthInteger).toMatchObject({ type: 'integer', minLength: 3 });
  });
});

describe('toStructureDefinition: `minLength` goes back to the extension', () => {
  it('as valueInteger on the row', () => {
    const sd = toStructureDefinition(profile('Patient', [{ path: 'id', ...least(20) }]));
    expect(rowOf(sd, 'Patient.id')?.extension).toEqual([{ url: MIN_LENGTH, valueInteger: 20 }]);
  });

  it('… and only there: the row gets no field `minLength`', () => {
    const sd = toStructureDefinition(profile('Patient', [{ path: 'id', ...least(20) }]));
    expect(Object.keys(rowOf(sd, 'Patient.id') ?? {}).sort()).toEqual(['extension', 'path']);
  });

  it('a row that states nothing else is still written', () => {
    const sd = toStructureDefinition(profile('Patient', [{ path: 'name.family', ...least(4) }]));
    expect(sd.differential?.element?.map((e) => e.path)).toEqual([
      'Patient',
      'Patient.name',
      'Patient.name.family',
    ]);
  });

  it('zero comes back too', () => {
    const sd = toStructureDefinition(profile('Patient', [{ path: 'id', ...least(0) }]));
    expect(rowOf(sd, 'Patient.id')?.extension).toEqual([{ url: MIN_LENGTH, valueInteger: 0 }]);
  });

  it('a row without it gets no extension', () => {
    const sd = toStructureDefinition(profile('Patient', [{ path: 'id', maxLength: 30 }]));
    expect(rowOf(sd, 'Patient.id')?.extension).toBeUndefined();
  });

  it('mode `all` keeps the extensions of the row verbatim: the extension is there once', () => {
    const other = { url: 'http://example.org/note', valueString: 'n' };
    const source = profileSd('Patient', [
      { path: 'id', extension: [other, { url: MIN_LENGTH, valueInteger: 20 }] },
    ]);
    const sd = toStructureDefinition(translate(source, { mode: 'all' }));
    expect(rowOf(sd, 'Patient.id')?.extension).toEqual([
      other,
      { url: MIN_LENGTH, valueInteger: 20 },
    ]);
  });

  it('extensions the schema keeps for the row stay, after the one written from the field', () => {
    const other = { url: 'http://example.org/note', valueString: 'n' };
    const schema = profile('Patient', [{ path: 'id', ...least(20) }]);
    (schema.elements as Record<string, Row>).id = { minLength: 20, fhir: { extension: [other] } };
    const sd = toStructureDefinition(schema);
    expect(rowOf(sd, 'Patient.id')?.extension).toEqual([
      { url: MIN_LENGTH, valueInteger: 20 },
      other,
    ]);
  });

  it('together with contentReferenceProfile both are written', () => {
    const heldTo = `${H}contentReferenceProfile`;
    const source = profileSd('Questionnaire', [
      {
        path: 'item.item',
        extension: [
          { url: heldTo, valueUri: 'http://example.org/p#Questionnaire.item' },
          { url: MIN_LENGTH, valueInteger: 1 },
        ],
      },
    ]);
    const sd = toStructureDefinition(translate(source));
    expect(rowOf(sd, 'Questionnaire.item.item')?.extension).toEqual([
      { url: heldTo, valueUri: 'http://example.org/p#Questionnaire.item' },
      { url: MIN_LENGTH, valueInteger: 1 },
    ]);
  });

  it('the round trip gives the same schema', () => {
    const schema = profile('Patient', [
      { path: 'id', ...least(20) },
      { path: 'name.given', ...least(3) },
    ]);
    const again = translate(toStructureDefinition(schema));
    expect(again.elements?.id?.minLength).toBe(20);
    expect(again.elements?.name?.elements?.given?.minLength).toBe(3);
  });
});

// A model of its own: runs without the package fixtures.
const primitive = (name: string) =>
  ({ url: `${H}${name}`, name, type: name, kind: 'primitive-type' }) as unknown as FHIRSchema;
const T = 'http://test/T';

async function check(elements: Row, data: Row, settings?: ValidateSettings) {
  const list = [
    {
      url: T,
      name: 'T',
      type: 'T',
      kind: 'resource',
      elements: { resourceType: { type: 'code' }, ...elements },
    },
    ...['code', 'string', 'boolean', 'integer', 'positiveInt', 'decimal', 'date'].map(primitive),
  ] as unknown as FHIRSchema[];
  const schemas: Record<string, FHIRSchema> = {};
  for (const schema of list) {
    schemas[schema.url as string] = schema;
    schemas[schema.name as string] = schema;
  }
  const result = await validate(
    { resolve: fromSchemas((ref) => schemas[ref as string]), ...(settings ? { settings } : {}) },
    [],
    { resourceType: 'T', ...data },
    { fhirpath: false },
  );
  return {
    valid: result.valid,
    issues: result.issues.map((i) => `${i.code}/${i.severity} ${i.path.join('.')}`),
    first: result.issues[0],
    notChecked: result.notChecked ?? [],
    outcome: toOperationOutcome(result).issue?.map((i) => `${i.severity} ${i.code}`),
  };
}

describe('validate: minLength', () => {
  const note = { note: { type: 'string', minLength: 4 } };

  it('a shorter string is fs214, with the limit and the length found', async () => {
    const r = await check(note, { note: 'abc' });
    expect(r.issues).toEqual(['fs214/error note']);
    expect(r.valid).toBe(false);
    expect(r.first).toMatchObject({ expected: 4, got: 3 });
    expect(r.first?.rule).toEqual({ rule: 'value-limit', schema: T, path: 'note' });
  });

  it('a string of exactly that length is fine', async () => {
    const r = await check(note, { note: 'abcd' });
    expect(r.issues).toEqual([]);
    expect(r.notChecked).toEqual([]);
  });

  it('a longer one is fine', async () => {
    expect((await check(note, { note: 'abcdefgh' })).issues).toEqual([]);
  });

  it('an absent element is not too short', async () => {
    expect((await check(note, {})).issues).toEqual([]);
  });

  it('an element with extensions only has no value to measure', async () => {
    const r = await check(note, {
      _note: { extension: [{ url: 'http://example.org/e', valueString: 'x' }] },
    });
    expect(r.issues.filter((i) => i.startsWith('fs214'))).toEqual([]);
  });

  it('zero allows any value', async () => {
    const r = await check({ note: { type: 'string', minLength: 0 } }, { note: 'a' });
    expect(r.issues).toEqual([]);
  });

  it('without `minLength` nothing is measured', async () => {
    expect((await check({ note: { type: 'string' } }, { note: 'a' })).issues).toEqual([]);
  });

  it('each value of a list is measured by itself', async () => {
    const r = await check(
      { tags: { type: 'string', array: true, minLength: 3 } },
      { tags: ['Ann', 'Bo', 'C'] },
    );
    expect(r.issues).toEqual(['fs214/error tags.1', 'fs214/error tags.2']);
  });

  it('a date is measured as written', async () => {
    const when = { when: { type: 'date', minLength: 8 } };
    expect((await check(when, { when: '1990' })).issues).toEqual(['fs214/error when']);
    expect((await check(when, { when: '1990-01' })).issues).toEqual(['fs214/error when']);
    expect((await check(when, { when: '1990-01-01' })).issues).toEqual([]);
  });

  it('a boolean is measured as written: `true` is four characters', async () => {
    const flag = { flag: { type: 'boolean', minLength: 5 } };
    const r = await check(flag, { flag: true });
    expect(r.issues).toEqual(['fs214/error flag']);
    expect(r.first).toMatchObject({ expected: 5, got: 4 });
    expect((await check(flag, { flag: false })).issues).toEqual([]);
  });

  it('an integer is measured by its digits', async () => {
    const count = { count: { type: 'integer', minLength: 3 } };
    const r = await check(count, { count: 12 });
    expect(r.issues).toEqual(['fs214/error count']);
    expect(r.first).toMatchObject({ expected: 3, got: 2 });
    expect((await check(count, { count: 100 })).issues).toEqual([]);
    expect((await check(count, { count: -12 })).issues).toEqual([]);
  });

  it('… also of a type of integer', async () => {
    const count = { count: { type: 'positiveInt', minLength: 3 } };
    expect((await check(count, { count: 7 })).issues).toEqual(['fs214/error count']);
  });

  it('a decimal is not measured — JSON does not keep it as written — and the result says so', async () => {
    const amount = { amount: { type: 'decimal', minLength: 4 } };
    const r = await check(amount, { amount: 1.5 });
    expect(r.issues).toEqual([]);
    expect(r.notChecked).toEqual([{ rule: 'value-limit', schema: T, path: 'amount', count: 1 }]);
  });

  it('a value of the wrong JSON type is a type error, not a length', async () => {
    const r = await check(note, { note: { a: 1 } });
    expect(r.issues.filter((i) => i.startsWith('fs214'))).toEqual([]);
    expect(r.notChecked).toEqual([]);
  });

  it('both limits hold: too short and too long are two codes', async () => {
    const both = { note: { type: 'string', minLength: 3, maxLength: 5 } };
    expect((await check(both, { note: 'ab' })).issues).toEqual(['fs214/error note']);
    expect((await check(both, { note: 'abcdef' })).issues).toEqual(['fs210/error note']);
    expect((await check(both, { note: 'abcd' })).issues).toEqual([]);
  });

  it('characters are counted as JSON strings count them', async () => {
    // '😀' is two UTF-16 units, as in Java: 'Ёж😀' has length 4.
    expect((await check(note, { note: 'Ёж😀' })).issues).toEqual([]);
    expect((await check(note, { note: 'Ёж!' })).issues).toEqual(['fs214/error note']);
  });

  it('the code belongs to the rule type `value-limit`', () => {
    expect(ruleOfCode('fs214')).toBe('value-limit');
  });

  it('is reported as `structure` in an OperationOutcome, like fs210', async () => {
    expect((await check(note, { note: 'abc' })).outcome).toEqual(['error structure']);
  });
});

describe('validate: minLength and the configuration', () => {
  const note = { note: { type: 'string', minLength: 4 } };

  it('`skip` of the rule type turns it off, and the result lists it', async () => {
    const r = await check(note, { note: 'abc' }, { skip: [{ rule: 'value-limit' }] });
    expect(r.issues).toEqual([]);
    expect(r.notChecked).toEqual([{ rule: 'value-limit', schema: T, path: 'note', count: 1 }]);
  });

  it('`skip` by address: an element that has only `minLength` is a rule of that type', async () => {
    const r = await check(
      note,
      { note: 'abc' },
      { skip: [{ rule: 'value-limit', schema: T, path: 'note' }] },
    );
    expect(r.issues).toEqual([]);
  });

  it('an address without the rule is refused', async () => {
    const run = check(
      { note: { type: 'string' } },
      { note: 'abc' },
      { skip: [{ rule: 'value-limit', schema: T, path: 'note' }] },
    );
    await expect(run).rejects.toThrow(/no value-limit at "note"/);
  });

  it('`severity` lowers it', async () => {
    const r = await check(
      note,
      { note: 'abc' },
      { severity: [{ rule: 'value-limit', schema: T, path: 'note', level: 'warning' }] },
    );
    expect(r.issues).toEqual(['fs214/warning note']);
    expect(r.valid).toBe(true);
  });

  it('a skipped decimal is counted once, not twice', async () => {
    const r = await check(
      { amount: { type: 'decimal', minLength: 4 } },
      { amount: 1.5 },
      { skip: [{ rule: 'value-limit' }] },
    );
    expect(r.notChecked).toEqual([{ rule: 'value-limit', schema: T, path: 'amount', count: 1 }]);
  });
});

const READY = packageFixturesAvailable('hl7.fhir.r4.core');
describe.skipIf(!READY)('validate: minLength of a profile (R4)', () => {
  const r4 = READY ? buildResolverMap(loadPackageFixtures('hl7.fhir.r4.core')) : new Map();
  const run = async (schema: FHIRSchema, data: Row) => {
    const all = new Map(r4);
    all.set(schema.url, schema);
    const result = await validate({ resolve: fromSchemas((ref) => all.get(ref)) }, [schema], {
      resourceType: schema.type,
      ...data,
    });
    return result.issues
      .filter((i) => i.severity !== 'warning')
      .map((i) => `${i.code} ${i.path.join('.')} ${i.rule?.schema === schema.url}`);
  };
  // The rows the Java validator was run on (7.0.10): the same findings.
  const p = profile('Patient', [
    { path: 'id', ...least(5) },
    { path: 'active', ...least(5) },
    { path: 'name.family', ...least(4) },
    { path: 'name.given', ...least(3) },
    { path: 'birthDate', ...least(8) },
    { path: 'multipleBirth[x]', type: [{ code: 'integer' }], ...least(3) },
  ]);
  const good = { id: 'abcde' };

  it('a resource that keeps every minimum is valid', async () => {
    const data = {
      ...good,
      birthDate: '1990-01-01',
      active: false,
      multipleBirthInteger: 123,
      name: [{ family: 'Smith', given: ['Ann', 'Bob'] }],
    };
    expect(await run(p, data)).toEqual([]);
  });

  it('the id', async () => {
    expect(await run(p, { id: 'abc' })).toEqual(['fs214 id true']);
  });

  it('a date', async () => {
    expect(await run(p, { ...good, birthDate: '1990-01' })).toEqual(['fs214 birthDate true']);
  });

  it('a boolean', async () => {
    expect(await run(p, { ...good, active: true })).toEqual(['fs214 active true']);
  });

  it('the variant of a choice', async () => {
    expect(await run(p, { ...good, multipleBirthInteger: 12 })).toEqual([
      'fs214 multipleBirthInteger true',
    ]);
  });

  it('inside a complex type, and every value of a list', async () => {
    expect(await run(p, { ...good, name: [{ family: 'Li', given: ['Ann', 'Bo', 'C'] }] })).toEqual([
      'fs214 name.0.family true',
      'fs214 name.0.given.1 true',
      'fs214 name.0.given.2 true',
    ]);
  });

  it('an element with only an extension is not measured', async () => {
    const absent = { url: `${H}data-absent-reason`, valueCode: 'unknown' };
    expect(await run(p, { ...good, name: [{ _family: { extension: [absent] } }] })).toEqual([]);
  });
});
