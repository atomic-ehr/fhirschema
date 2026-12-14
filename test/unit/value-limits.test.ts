import { describe, expect, it } from 'bun:test';
import type { FHIRSchema, StructureDefinition } from '../../src/converter/types';
import {
  toStructureDefinition,
  translate,
  type ValidateSettings,
  validate,
  fromSchemas,
} from '../../src/index';
import { checkLimit, limitKey } from '../../src/validator/limits';
import { buildResolverMap, loadPackageFixtures, packageFixturesAvailable } from '../test-helpers';

// minValue[x] / maxValue[x] for every type that can be ordered: numbers, integer64, date,
// dateTime, instant, time, Quantity. A limit that cannot be compared with the value is not
// an error and not silence: the rule is listed in `notChecked`. DESIGN.md §5.11.

const UCUM = 'http://unitsofmeasure.org';
const q = (value: number, code?: string, more: Record<string, unknown> = {}) => ({
  value,
  ...(code ? { system: UCUM, code } : {}),
  ...more,
});
const outcome = (...args: Parameters<typeof checkLimit>) => checkLimit(...args).outcome;

describe('limitKey', () => {
  it('reads the side and the type out of the name', () => {
    expect(limitKey('minValueDate')).toEqual({ side: 'min', type: 'Date' });
    expect(limitKey('maxValueInteger64')).toEqual({ side: 'max', type: 'Integer64' });
    expect(limitKey('maxValueQuantity')).toEqual({ side: 'max', type: 'Quantity' });
  });

  it('is not fooled by the value sets of a binding or by other keys', () => {
    for (const key of ['minValueSet', 'maxValueSet', 'maxLength', 'min', 'minValue', 'value']) {
      expect(limitKey(key)).toBeUndefined();
    }
  });
});

describe('checkLimit: numbers', () => {
  it('integer, decimal, unsignedInt, positiveInt', () => {
    for (const type of ['Integer', 'Decimal', 'UnsignedInt', 'PositiveInt']) {
      expect(outcome('min', type, 10, 9)).toBe('broken');
      expect(outcome('min', type, 10, 10)).toBe('ok');
      expect(outcome('max', type, 10, 11)).toBe('broken');
      expect(outcome('max', type, 10, 10)).toBe('ok');
    }
    expect(checkLimit('max', 'Decimal', 100, 150.25)).toEqual({
      outcome: 'broken',
      expected: 100,
      got: 150.25,
    });
  });

  it('a value of another JSON type is a type error, not a limit', () => {
    expect(outcome('min', 'Integer', 10, '5')).toBe('not-applicable');
  });

  it('integer64 is a string and is compared as a whole number, not as a float', () => {
    expect(outcome('min', 'Integer64', '10', '5')).toBe('broken');
    expect(outcome('min', 'Integer64', '10', '9')).toBe('broken'); // as text '9' > '10'
    expect(outcome('min', 'Integer64', '10', '10')).toBe('ok');
    // 2^53 + 1 and 2^53 + 2 are the same JSON number.
    expect(outcome('max', 'Integer64', '9007199254740993', '9007199254740994')).toBe('broken');
    expect(outcome('max', 'Integer64', '9007199254740993', '9007199254740993')).toBe('ok');
    // 2^53 and 2^53 + 1 are the same JSON number too: only whole-number arithmetic tells.
    expect(outcome('max', 'Integer64', '9007199254740992', '9007199254740993')).toBe('broken');
    expect(outcome('min', 'Integer64', '9007199254740993', '9007199254740992')).toBe('broken');
    expect(outcome('max', 'Integer64', '10', 'ten')).toBe('not-applicable');
  });
});

describe('checkLimit: date, dateTime, instant', () => {
  it('the same precision: plain order', () => {
    expect(outcome('min', 'Date', '2025-01-01', '2024-12-31')).toBe('broken');
    expect(outcome('min', 'Date', '2025-01-01', '2025-01-01')).toBe('ok');
    expect(outcome('max', 'Date', '2025-01-01', '2025-01-02')).toBe('broken');
    expect(outcome('max', 'Date', '2025-01-01', '2025-01-01')).toBe('ok');
    expect(outcome('min', 'Date', '2025', '2024')).toBe('broken');
    expect(outcome('min', 'Date', '2025-03', '2025-03')).toBe('ok');
  });

  it('a partial date is a stretch of time: an error only when all of it is outside', () => {
    expect(outcome('min', 'Date', '2025-01-01', '2024')).toBe('broken');
    expect(outcome('min', 'Date', '2025-01-01', '2026')).toBe('ok');
    expect(outcome('min', 'Date', '2025-06-15', '2025')).toBe('unknown');
    expect(outcome('max', 'Date', '2025-06-15', '2025')).toBe('unknown');
    expect(outcome('max', 'Date', '2025-06-15', '2026')).toBe('broken');
    // A limit of a year is the whole year.
    expect(outcome('min', 'Date', '2025', '2025-06-01')).toBe('ok');
    expect(outcome('max', 'Date', '2025', '2025-12-31')).toBe('ok');
    expect(outcome('max', 'Date', '2025', '2026-01-01')).toBe('broken');
  });

  it('time zones: the moment is compared, not the text', () => {
    const limit = '2021-01-01T00:00:00+02:00'; // 2020-12-31T22:00:00Z
    expect(outcome('min', 'Instant', limit, '2020-12-31T22:00:00Z')).toBe('ok');
    expect(outcome('min', 'Instant', limit, '2020-12-31T21:59:59Z')).toBe('broken');
    expect(outcome('max', 'DateTime', limit, '2020-12-31T17:00:01-05:00')).toBe('broken');
    expect(outcome('max', 'DateTime', limit, '2020-12-31T17:00:00-05:00')).toBe('ok');
    expect(outcome('min', 'DateTime', limit, '2020-12-31T22:00:00.500Z')).toBe('ok');
  });

  it('one side has a zone, the other does not: sure only beyond the span of time zones', () => {
    // The day 2025-01-01 starts between 2024-12-31T10:00Z (UTC+14) and 2025-01-01T12:00Z.
    expect(outcome('min', 'DateTime', '2025-01-01', '2025-01-01T00:30:00+02:00')).toBe('unknown');
    expect(outcome('min', 'DateTime', '2025-01-01', '2024-12-31T05:00:00Z')).toBe('broken');
    expect(outcome('min', 'DateTime', '2025-01-01', '2025-01-01T12:00:00Z')).toBe('ok');
    expect(outcome('min', 'DateTime', '2025-01-01T00:00:00Z', '2024-12-31')).toBe('unknown');
    expect(outcome('min', 'DateTime', '2025-01-01T00:00:00Z', '2024-12-30')).toBe('broken');
    expect(outcome('max', 'DateTime', '2025-01-01T00:00:00Z', '2025-01-02')).toBe('broken');
  });

  it('years before 100 are not read as 19xx', () => {
    expect(outcome('min', 'Date', '0050-01-01', '0049-12-31')).toBe('broken');
    expect(outcome('min', 'Date', '0050-01-01', '1950-01-01')).toBe('ok');
    expect(outcome('min', 'Date', '0050-01-01', '1949-12-31')).toBe('ok');
    expect(outcome('max', 'Date', '0050-01-01', '1949-12-31')).toBe('broken');
  });

  it('what is not a date is a format error, reported elsewhere', () => {
    expect(outcome('min', 'Date', '2025-01-01', '2024-13-45')).toBe('not-applicable');
    expect(outcome('min', 'Date', '2025-01-01', 5)).toBe('not-applicable');
    expect(outcome('min', 'Date', 'soon', '2024-01-01')).toBe('unknown');
  });
});

describe('checkLimit: time', () => {
  it('order within a day', () => {
    expect(outcome('min', 'Time', '01:00:00', '00:30:00')).toBe('broken');
    expect(outcome('min', 'Time', '01:00:00', '02:15:00')).toBe('ok');
    expect(outcome('max', 'Time', '03:00:00', '14:12:00')).toBe('broken');
    expect(outcome('max', 'Time', '03:00:00', '03:00:00')).toBe('ok');
    expect(outcome('max', 'Time', '03:00:00', '03:00:00.001')).toBe('broken');
    expect(outcome('min', 'Time', '01:00:00', '25:00:00')).toBe('not-applicable');
  });
});

describe('checkLimit: Quantity', () => {
  it('the same unit: the numbers are compared', () => {
    expect(checkLimit('min', 'Quantity', q(0, 'kg'), q(-1, 'kg'))).toEqual({
      outcome: 'broken',
      expected: '0 kg',
      got: '-1 kg',
    });
    expect(outcome('min', 'Quantity', q(0, 'kg'), q(0, 'kg'))).toBe('ok');
    expect(outcome('max', 'Quantity', q(10, 'kg'), q(10.5, 'kg'))).toBe('broken');
    // No unit on either side is the same unit too.
    expect(outcome('min', 'Quantity', q(0), q(-1))).toBe('broken');
  });

  it('two UCUM units of one kind: the value is converted to the unit of the limit', () => {
    expect(outcome('min', 'Quantity', q(0, 'kg'), q(-1, 'g'))).toBe('broken');
    expect(outcome('max', 'Quantity', q(10, 'kg'), q(11000, 'g'))).toBe('broken');
    expect(outcome('max', 'Quantity', q(11, 'kg'), q(11000, 'g'))).toBe('ok');
    expect(outcome('max', 'Quantity', q(11, 'kg'), q(10999, 'g'))).toBe('ok');
  });

  it('a converted value that lands on the limit is at the limit', () => {
    // 37 Cel converts to 98.59999999999997 [degF].
    expect(outcome('min', 'Quantity', q(98.6, '[degF]'), q(37, 'Cel'))).toBe('ok');
    expect(outcome('max', 'Quantity', q(98.6, '[degF]'), q(37, 'Cel'))).toBe('ok');
    expect(outcome('min', 'Quantity', q(98.6, '[degF]'), q(36.9, 'Cel'))).toBe('broken');
  });

  it('cannot be compared: unknown, never an error', () => {
    const cases: Array<[unknown, unknown]> = [
      [q(0, 'kg'), q(5, '[in_i]')], // another kind of unit
      [q(1, 'mmol/L'), q(10, 'mg/dL')], // takes the molar mass
      [q(0, 'kg'), q(1, 'zzz')], // not a UCUM unit
      [q(0, 'kg'), { value: 5, system: 'http://example.org/units', code: 'kg' }], // not UCUM
      [q(0, 'kg'), q(-1)], // no unit in the data
      [q(0, 'kg'), q(-1, 'kg', { comparator: '<' })], // not a point
    ];
    for (const [limit, value] of cases) {
      expect(outcome('min', 'Quantity', limit, value)).toBe('unknown');
    }
  });

  it('a limit of a type with no order is unknown', () => {
    expect(outcome('max', 'Money', { value: 5, currency: 'USD' }, { value: 6 })).toBe('unknown');
  });
});

// `minValueDuration: 100 a` on a date: not earlier than 100 years before now.
describe('checkLimit: a limit counted from now', () => {
  const NOW = Date.UTC(2026, 0, 15, 12, 0, 0);
  const at = (side: 'min' | 'max', limit: unknown, value: string, now = NOW, type = 'Duration') =>
    checkLimit(side, type, limit, value, now);
  const limitOf = (side: 'min' | 'max', limit: unknown, now = NOW) => {
    const result = at(side, limit, side === 'min' ? '0001-01-01' : '9999-01-01', now);
    return result.outcome === 'broken' ? (result.expected as { limit: string }).limit : result;
  };

  it('minimum: that long before now', () => {
    // The limit is 1926-01-15T12:00Z.
    expect(at('min', q(100, 'a'), '1850-01-01')).toEqual({
      outcome: 'broken',
      expected: {
        limit: '1926-01-15T12:00:00.000Z',
        counted: '100 a before 2026-01-15T12:00:00.000Z',
      },
      got: '1850-01-01',
    });
    expect(at('min', q(100, 'a'), '1950-01-01').outcome).toBe('ok');
    expect(at('min', q(100, 'a'), '1926-01-15T11:59:59Z').outcome).toBe('broken');
    expect(at('min', q(100, 'a'), '1926-01-15T12:00:00Z').outcome).toBe('ok');
  });

  it('maximum: that long after now', () => {
    expect(at('max', q(10, 'a'), '2100-01-01')).toEqual({
      outcome: 'broken',
      expected: {
        limit: '2036-01-15T12:00:00.000Z',
        counted: '10 a after 2026-01-15T12:00:00.000Z',
      },
      got: '2100-01-01',
    });
    expect(at('max', q(10, 'a'), '2020-01-01').outcome).toBe('ok');
    expect(at('max', q(10, 'a'), '2036-01-15T12:00:01Z').outcome).toBe('broken');
  });

  it('a Quantity limit on a date is the same thing', () => {
    expect(at('min', q(100, 'a'), '1850-01-01', NOW, 'Quantity').outcome).toBe('broken');
    expect(at('min', q(100, 'a'), '1950-01-01', NOW, 'Quantity').outcome).toBe('ok');
  });

  it('a date is a stretch of time: an error only when all of it is outside', () => {
    expect(at('min', q(100, 'a'), '1925').outcome).toBe('broken');
    expect(at('min', q(100, 'a'), '1926').outcome).toBe('unknown'); // the limit is inside
    expect(at('min', q(100, 'a'), '1927').outcome).toBe('ok');
    // A day has no time zone: sure only beyond the span of time zones.
    expect(at('min', q(100, 'a'), '1926-01-13').outcome).toBe('broken');
    expect(at('min', q(100, 'a'), '1926-01-15').outcome).toBe('unknown');
    expect(at('min', q(100, 'a'), '1926-01-17').outcome).toBe('ok');
  });

  it('years and months are calendar steps', () => {
    expect(limitOf('min', q(1, 'mo'))).toBe('2025-12-15T12:00:00.000Z');
    expect(limitOf('max', q(13, 'mo'))).toBe('2027-02-15T12:00:00.000Z');
    // The day that does not exist in the month it lands in is the last day of it.
    expect(limitOf('min', q(1, 'mo'), Date.UTC(2026, 2, 31, 12))).toBe('2026-02-28T12:00:00.000Z');
    expect(limitOf('max', q(1, 'a'), Date.UTC(2024, 1, 29, 12))).toBe('2025-02-28T12:00:00.000Z');
    expect(limitOf('max', q(4, 'a'), Date.UTC(2024, 1, 29, 12))).toBe('2028-02-29T12:00:00.000Z');
  });

  it('the other units are fixed lengths', () => {
    expect(limitOf('max', q(1, 'wk'))).toBe('2026-01-22T12:00:00.000Z');
    expect(limitOf('max', q(1.5, 'd'))).toBe('2026-01-17T00:00:00.000Z');
    expect(limitOf('min', q(36, 'h'))).toBe('2026-01-14T00:00:00.000Z');
    expect(limitOf('min', q(90, 'min'))).toBe('2026-01-15T10:30:00.000Z');
    expect(limitOf('max', q(30, 's'))).toBe('2026-01-15T12:00:30.000Z');
    expect(limitOf('max', q(250, 'ms'))).toBe('2026-01-15T12:00:00.250Z');
  });

  it('what cannot be counted is unknown, never an error', () => {
    const cases: unknown[] = [
      q(1.5, 'a'), // a part of a year is not a calendar step
      q(0.5, 'mo'),
      q(0.5, 'ms'),
      q(100, 'kg'), // not a length of time
      q(100), // no unit
      { value: 100, system: 'http://example.org/units', code: 'a' }, // not UCUM
      q(-1, 'a'),
      q(100, 'a', { comparator: '<' }),
      q(1e9, 'a'), // further than a date can be
      '100 a',
      null,
    ];
    for (const limit of cases) expect(at('min', limit, '1850-01-01').outcome).toBe('unknown');
    // A value that is not a date (a time has no "now" to be counted from).
    expect(at('min', q(1, 'h'), '10:00:00').outcome).toBe('unknown');
  });

  it('without `now` it is the clock', () => {
    expect(checkLimit('min', 'Duration', q(100, 'a'), '1850-01-01').outcome).toBe('broken');
    expect(checkLimit('max', 'Duration', q(10, 'a'), '1850-01-01').outcome).toBe('ok');
  });
});

// ─── with the validator ───────────────────────────────────────────────────────

type Row = Record<string, unknown>;
let serial = 0;
const profileSd = (type: string, rows: Row[]): StructureDefinition =>
  ({
    resourceType: 'StructureDefinition',
    url: `http://example.org/StructureDefinition/limits${++serial}`,
    name: 'Limits',
    status: 'active',
    kind: 'resource',
    abstract: false,
    type,
    baseDefinition: `http://hl7.org/fhir/StructureDefinition/${type}`,
    derivation: 'constraint',
    differential: {
      element: rows.map((r) => ({ ...r, id: `${type}.${r.path}`, path: `${type}.${r.path}` })),
    },
  }) as unknown as StructureDefinition;
const profile = (type: string, rows: Row[]): FHIRSchema => translate(profileSd(type, rows));

const READY = packageFixturesAvailable('hl7.fhir.r4.core');
describe.skipIf(!READY)('validate(): minValue[x] / maxValue[x] (R4)', () => {
  const r4 = READY ? buildResolverMap(loadPackageFixtures('hl7.fhir.r4.core')) : new Map();
  const run = async (schema: FHIRSchema, data: Row, settings?: ValidateSettings, now?: Date) => {
    const all = new Map(r4);
    all.set(schema.url, schema);
    const result = await validate(
      { resolve: fromSchemas((ref) => all.get(ref)), ...(settings ? { settings } : {}) },
      [],
      { resourceType: schema.type, meta: { profile: [schema.url] }, ...data },
      { fhirpath: false, ...(now ? { now } : {}) },
    );
    return {
      issues: result.issues.map((i) => `${i.code} ${i.severity} ${i.path.join('.')}`),
      first: result.issues[0],
      notChecked: result.notChecked,
    };
  };
  const observation = (more: Row) => ({ status: 'final', code: { text: 'x' }, ...more });

  it('date', async () => {
    const schema = profile('Patient', [{ path: 'birthDate', minValueDate: '2025-01-01' }]);
    const broken = await run(schema, { birthDate: '2024-01-01' });
    expect(broken.issues).toEqual(['fs211 error birthDate']);
    expect(broken.first).toMatchObject({
      expected: '2025-01-01',
      got: '2024-01-01',
      rule: { rule: 'value-limit', schema: schema.url, path: 'birthDate' },
    });
    expect((await run(schema, { birthDate: '2025-01-01' })).issues).toEqual([]);
    expect((await run(schema, { birthDate: '2024' })).issues).toEqual(['fs211 error birthDate']);
  });

  it('a date that cannot be placed against the limit: no issue, listed in notChecked', async () => {
    const schema = profile('Patient', [{ path: 'birthDate', minValueDate: '2025-06-15' }]);
    const result = await run(schema, { birthDate: '2025' });
    expect(result.issues).toEqual([]);
    expect(result.notChecked).toEqual([
      { rule: 'value-limit', schema: schema.url, path: 'birthDate', count: 1 },
    ]);
    // Checked and fine: nothing is listed.
    expect((await run(schema, { birthDate: '2026' })).notChecked).toBeUndefined();
  });

  it('dateTime and instant', async () => {
    const schema = profile('Observation', [
      { path: 'effectiveDateTime', maxValueDateTime: '2021-01-01T00:00:00Z' },
      { path: 'issued', minValueInstant: '2021-01-01T00:00:00+02:00' },
    ]);
    expect(
      (
        await run(
          schema,
          observation({
            effectiveDateTime: '2021-01-01T03:00:00+02:00', // 01:00Z: after the maximum
            issued: '2020-12-31T21:59:59Z', // one second before the minimum
          }),
        )
      ).issues,
    ).toEqual(['fs212 error effectiveDateTime', 'fs211 error issued']);
    expect(
      (
        await run(
          schema,
          observation({
            effectiveDateTime: '2021-01-01T01:00:00+02:00',
            issued: '2020-12-31T22:00:00Z',
          }),
        )
      ).issues,
    ).toEqual([]);
  });

  it('time, in an array of parameters', async () => {
    const schema = profile('Parameters', [
      {
        path: 'parameter.value[x]',
        type: [{ code: 'time' }],
        minValueTime: '01:00:00',
        maxValueTime: '03:00:00',
      },
    ]);
    const data = {
      parameter: ['00:30:00', '02:15:00', '14:12:00'].map((valueTime) => ({
        name: 'value',
        valueTime,
      })),
    };
    expect((await run(schema, data)).issues).toEqual([
      'fs211 error parameter.0.valueTime',
      'fs212 error parameter.2.valueTime',
    ]);
  });

  it('Quantity: the same unit, and a UCUM unit converted', async () => {
    const schema = profile('Observation', [
      {
        path: 'valueQuantity',
        minValueQuantity: q(0, 'kg'),
        maxValueQuantity: q(10, 'kg'),
      },
    ]);
    const value = (v: number, code: string) => observation({ valueQuantity: q(v, code) });
    const below = await run(schema, value(-1, 'kg'));
    expect(below.issues).toEqual(['fs211 error valueQuantity']);
    expect(below.first).toMatchObject({ expected: '0 kg', got: '-1 kg' });
    expect((await run(schema, value(-1, 'g'))).issues).toEqual(['fs211 error valueQuantity']);
    const above = await run(schema, value(11000, 'g'));
    expect(above.issues).toEqual(['fs212 error valueQuantity']);
    expect(above.first).toMatchObject({ expected: '10 kg', got: '11000 g' });
    expect((await run(schema, value(9000, 'g'))).issues).toEqual([]);
  });

  it('Quantity in a unit that cannot be converted: no issue, both limits in notChecked', async () => {
    const schema = profile('Observation', [
      { path: 'valueQuantity', minValueQuantity: q(0, 'kg'), maxValueQuantity: q(10, 'kg') },
    ]);
    const result = await run(schema, observation({ valueQuantity: q(5, '[in_i]') }));
    expect(result.issues).toEqual([]);
    expect(result.notChecked).toEqual([
      { rule: 'value-limit', schema: schema.url, path: 'valueQuantity', count: 2 },
    ]);
  });

  it('a limit counted from now: counted from `options.now`, else from the clock', async () => {
    const schema = profile('Patient', [
      { path: 'birthDate', minValueDuration: q(100, 'a'), maxValueDuration: q(10, 'a') },
    ]);
    const now = new Date('2026-01-15T12:00:00Z');
    const old = await run(schema, { birthDate: '1850-01-01' }, undefined, now);
    expect(old.issues).toEqual(['fs211 error birthDate']);
    expect(old.first?.expected).toEqual({
      limit: '1926-01-15T12:00:00.000Z',
      counted: '100 a before 2026-01-15T12:00:00.000Z',
    });
    expect(old.notChecked).toBeUndefined();
    expect((await run(schema, { birthDate: '2100-01-01' }, undefined, now)).issues).toEqual([
      'fs212 error birthDate',
    ]);
    expect((await run(schema, { birthDate: '1950-01-01' }, undefined, now)).issues).toEqual([]);
    // The same data on another day.
    const later = new Date('2060-01-15T12:00:00Z');
    expect((await run(schema, { birthDate: '1950-01-01' }, undefined, later)).issues).toEqual([
      'fs211 error birthDate',
    ]);
    // No `now`: the clock. 1850 is more than 100 years ago on any day this runs.
    expect((await run(schema, { birthDate: '1850-01-01' })).issues).toEqual([
      'fs211 error birthDate',
    ]);
  });

  it('a limit that cannot be counted from now: no issue, listed in notChecked', async () => {
    const schema = profile('Patient', [{ path: 'birthDate', minValueDuration: q(1.5, 'a') }]);
    const result = await run(schema, { birthDate: '1850-01-01' });
    expect(result.issues).toEqual([]);
    expect(result.notChecked).toEqual([
      { rule: 'value-limit', schema: schema.url, path: 'birthDate', count: 1 },
    ]);
  });

  it('`options.now` that is not a date throws', async () => {
    const schema = profile('Patient', [{ path: 'birthDate', minValueDuration: q(100, 'a') }]);
    await expect(run(schema, {}, undefined, new Date('nonsense'))).rejects.toThrow(
      'fhirschema validator: options.now is not a date',
    );
  });

  it('`skip` and `severity` address the limit as before', async () => {
    const schema = profile('Patient', [{ path: 'birthDate', minValueDate: '2025-01-01' }]);
    const address = { rule: 'value-limit' as const, schema: schema.url, path: 'birthDate' };
    const data = { birthDate: '2024-01-01' };
    expect((await run(schema, data, { skip: [address] })).issues).toEqual([]);
    expect(
      (await run(schema, data, { severity: [{ ...address, level: 'warning' }] })).issues,
    ).toEqual(['fs211 warning birthDate']);
  });

  it('a value of the wrong JSON type gets its type error and no limit error', async () => {
    const schema = profile('Patient', [{ path: 'birthDate', minValueDate: '2025-01-01' }]);
    const result = await run(schema, { birthDate: 2024 });
    expect(result.issues.map((line) => line.split(' ')[0])).not.toContain('fs211');
    expect(result.issues.length).toBeGreaterThan(0);
  });
});

describe('validate(): integer64 (a schema of its own)', () => {
  it('compares the strings as whole numbers', async () => {
    const schema = {
      url: 'http://example.org/StructureDefinition/Counter',
      name: 'Counter',
      type: 'Counter',
      kind: 'resource',
      class: 'resource',
      elements: {
        resourceType: { type: 'code' },
        count: {
          type: 'integer64',
          minValueInteger64: '10',
          maxValueInteger64: '9007199254740993',
        },
      },
    } as unknown as FHIRSchema;
    const run = async (count: string) =>
      (
        await validate(
          {
            resolve: fromSchemas((ref) =>
              ref === 'Counter' || ref === schema.url ? schema : undefined,
            ),
          },
          [],
          { resourceType: 'Counter', count },
          { fhirpath: false },
        )
      ).issues.map((i) => `${i.code} ${i.path.join('.')}`);
    expect(await run('9')).toEqual(['fs211 count']);
    expect(await run('10')).toEqual([]);
    expect(await run('9007199254740994')).toEqual(['fs212 count']);
  });
});

// ─── the converter: a row for the choice and a row for its variant ────────────

describe('translate(): a choice row and a row of its variant are one element', () => {
  const limit = { minValueQuantity: q(0, 'kg'), mustSupport: true };
  const variant = (rows: Row[]) =>
    profile('Observation', rows).elements?.valueQuantity as Record<string, unknown> | undefined;

  it('one type: the variant row is merged into the variant the choice expands to', () => {
    const rows = [
      { path: 'value[x]', type: [{ code: 'Quantity' }] },
      { path: 'valueQuantity', ...limit },
    ];
    expect(variant(rows)).toMatchObject({
      type: 'Quantity',
      choiceOf: 'value',
      mustSupport: true,
      minValueQuantity: q(0, 'kg'),
    });
    // …whatever the order of the two rows.
    expect(variant([...rows].reverse())).toMatchObject({
      type: 'Quantity',
      choiceOf: 'value',
      mustSupport: true,
      minValueQuantity: q(0, 'kg'),
    });
  });

  it('several types: the variant keeps its type and what its own row says', () => {
    const schema = profile('Observation', [
      { path: 'value[x]', type: [{ code: 'Quantity' }, { code: 'string' }] },
      { path: 'valueQuantity', ...limit },
      { path: 'valueString', maxLength: 5 },
    ]);
    expect(schema.elements?.valueQuantity).toMatchObject({
      type: 'Quantity',
      choiceOf: 'value',
      minValueQuantity: q(0, 'kg'),
    });
    expect(schema.elements?.valueString).toMatchObject({
      type: 'string',
      choiceOf: 'value',
      maxLength: 5,
    });
    expect(schema.elements?.value?.choices).toEqual(['valueQuantity', 'valueString']);
  });

  it('children of the variant stay, with what they require', () => {
    const schema = profile('Observation', [
      { path: 'value[x]', type: [{ code: 'Quantity' }] },
      { path: 'valueQuantity', ...limit },
      { path: 'valueQuantity.code', min: 1 },
    ]);
    const element = schema.elements?.valueQuantity as Record<string, unknown>;
    expect(element).toMatchObject({ type: 'Quantity', mustSupport: true, required: ['code'] });
    expect(Object.keys(element.elements as object)).toEqual(['code']);
  });

  it('what the variant row states wins over what the choice row gave every variant', () => {
    const element = variant([
      { path: 'value[x]', type: [{ code: 'Quantity' }], short: 'of the choice' },
      { path: 'valueQuantity', short: 'of the variant' },
    ]);
    expect(element?.short).toBe('of the variant');
    // …also when the variant row comes first.
    const reversed = variant([
      { path: 'valueQuantity', short: 'of the variant' },
      { path: 'value[x]', type: [{ code: 'Quantity' }], short: 'of the choice' },
    ]);
    expect(reversed?.short).toBe('of the variant');
    expect(reversed?.type).toBe('Quantity');
  });

  it('children written before and after the choice row are all kept', () => {
    const schema = profile('Observation', [
      { path: 'valueQuantity', mustSupport: true },
      { path: 'valueQuantity.code', min: 1 },
      { path: 'value[x]', type: [{ code: 'Quantity' }] },
      { path: 'valueQuantity.system', min: 1, patternUri: UCUM },
    ]);
    const element = schema.elements?.valueQuantity as Record<string, unknown>;
    expect(element).toMatchObject({ type: 'Quantity', choiceOf: 'value', mustSupport: true });
    expect(Object.keys(element.elements as object).sort()).toEqual(['code', 'system']);
    expect([...(element.required as string[])].sort()).toEqual(['code', 'system']);
  });

  it('comes back as a differential that still has the limit', () => {
    const schema = profile('Observation', [
      { path: 'value[x]', type: [{ code: 'Quantity' }] },
      { path: 'valueQuantity', ...limit },
    ]);
    const rows = toStructureDefinition(schema).differential?.element ?? [];
    expect(rows.some((r) => (r as Row).minValueQuantity !== undefined)).toBe(true);
  });
});
